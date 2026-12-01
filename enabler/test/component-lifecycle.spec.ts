// @vitest-environment happy-dom
import { describe, expect, test, vi } from 'vitest';
import { CardBuilder } from '../src/components/payment-methods/card/card';
import { DropinEmbeddedBuilder } from '../src/dropin/dropin-embedded';
import {
  MoneiPaymentEnabler,
  type BaseOptions,
} from '../src/payment-enabler/payment-enabler-monei';
import { ProcessorClient } from '../src/monei/processor-client';

const config: BaseOptions['config'] = {
  accountId: 'account',
  sessionId: 'monei-session',
  amount: 100,
  currency: 'EUR',
  methods: [{ method: 'card', mode: 'onsite', transactionType: 'SALE' }],
};

describe('component lifecycle', () => {
  test('explicit false overrides the enabler’s saved-card consent for hosted checkout', async () => {
    document.body.innerHTML = '<div id="target"></div>';
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        ...config,
        methods: [{ method: 'card', mode: 'hosted', transactionType: 'SALE' }],
        storedPaymentMethodsConfig: { isEnabled: true },
      }))
      .mockResolvedValueOnce(Response.json({
        paymentReference: 'payment-1',
        moneiPaymentId: 'monei-1',
        redirectUrl: 'https://secure.monei.com/payments/test',
      }));
    const processor = new ProcessorClient('https://processor.example.com', 'ct-session', fetchFn);
    const navigate = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    try {
      const enabler = new MoneiPaymentEnabler(
        { processorUrl: 'https://processor.example.com', sessionId: 'ct-session' },
        { processor },
      );
      enabler.setStorePaymentDetails(true);
      const component = (await enabler.createComponentBuilder('card')).build({});
      await component.mount('#target');
      await component.submit({ storePaymentDetails: false });

      expect(fetchFn).toHaveBeenLastCalledWith('https://processor.example.com/payments', expect.objectContaining({
        body: JSON.stringify({ method: 'card' }),
      }));
    } finally {
      navigate.mockRestore();
    }
  });

  test('a saved-card payment requiring buyer action redirects without browser confirmation', async () => {
    document.body.innerHTML = '<div id="target"></div>';
    const redirectUrl = 'https://secure.monei.com/payments/saved-card-challenge';
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...config, storedPaymentMethodsConfig: { isEnabled: true } }))
      .mockResolvedValueOnce(Response.json({ paymentReference: 'payment-1', moneiPaymentId: 'monei-1', redirectUrl }));
    const processor = new ProcessorClient('https://processor.example.com', 'ct-session', fetchFn);
    const confirmPayment = vi.fn();
    const onComplete = vi.fn();
    const navigate = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    try {
      const enabler = new MoneiPaymentEnabler(
        { processorUrl: 'https://processor.example.com', sessionId: 'ct-session', onComplete },
        { processor, loadMonei: vi.fn().mockResolvedValue({ confirmPayment }) },
      );
      const component = (await enabler.createStoredPaymentMethodBuilder('card')).build({
        id: 'stored-card-id', brands: ['visa'],
      });
      await component.mount('#target');
      await component.submit();

      expect(navigate).toHaveBeenCalledExactlyOnceWith(redirectUrl);
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(fetchFn).toHaveBeenLastCalledWith('https://processor.example.com/payments', expect.objectContaining({
        body: JSON.stringify({ method: 'card', storedPaymentMethodId: 'stored-card-id' }),
      }));
      expect(confirmPayment).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      navigate.mockRestore();
    }
  });

  test.each(['mbway', 'multibanco'] as const)(
    '%s can start hosted checkout without a MONEI.js token component',
    async (method) => {
      document.body.innerHTML = '<div id="target"></div>';
      const redirectUrl = 'https://secure.monei.com/payments/test';
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({
            ...config,
            methods: [{ method, mode: 'hosted', transactionType: 'SALE' }],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({ paymentReference: 'payment-1', moneiPaymentId: 'monei-1', redirectUrl }),
        );
      const processor = new ProcessorClient('https://processor.example.com', 'ct-session', fetchFn);
      const loadMonei = vi.fn(async () => {
        throw new Error('Hosted checkout must run without MONEI.js');
      });
      const navigate = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
      try {
        const enabler = new MoneiPaymentEnabler(
          { processorUrl: 'https://processor.example.com', sessionId: 'ct-session' },
          { processor, loadMonei },
        );
        const builder = await enabler.createComponentBuilder(method);
        const component = builder.build({ showPayButton: true });
        await component.mount('#target');
        document.querySelector<HTMLButtonElement>('[data-monei-pay]')!.click();

        await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith(redirectUrl));
        expect(fetchFn).toHaveBeenLastCalledWith(
          'https://processor.example.com/payments',
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ method }),
          }),
        );
        expect(loadMonei).not.toHaveBeenCalled();
      } finally {
        navigate.mockRestore();
      }
    },
  );

  // Bug: with mixed modes, a failed MONEI.js load rejected the shared setup, so hosted methods failed too.
  test('a hosted builder still works when MONEI.js fails to load for an onsite method', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        ...config,
        methods: [
          { method: 'card', mode: 'onsite', transactionType: 'SALE' },
          { method: 'mbway', mode: 'hosted', transactionType: 'SALE' },
        ],
      }),
    );
    const processor = new ProcessorClient('https://processor.example.com', 'ct-session', fetchFn);
    const enabler = new MoneiPaymentEnabler(
      { processorUrl: 'https://processor.example.com', sessionId: 'ct-session' },
      {
        processor,
        loadMonei: vi.fn(async () => {
          throw new Error('CDN unavailable');
        }),
      },
    );

    await expect(enabler.createComponentBuilder('mbway')).resolves.toBeDefined();
    await expect(enabler.createComponentBuilder('card')).rejects.toThrow('CDN unavailable');
  });

  // Bug: the lock was released right after location.assign(), so a click during a slow navigation
  // created a second payment while the browser was still loading the hosted page.
  test('stays locked after the hosted redirect starts', async () => {
    document.body.innerHTML = '<div id="target"></div>';
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          ...config,
          methods: [{ method: 'mbway', mode: 'hosted', transactionType: 'SALE' }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          paymentReference: 'payment-1',
          moneiPaymentId: 'monei-1',
          redirectUrl: 'https://secure.monei.com/payments/test',
        }),
      );
    const processor = new ProcessorClient('https://processor.example.com', 'ct-session', fetchFn);
    const navigate = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    try {
      const enabler = new MoneiPaymentEnabler(
        { processorUrl: 'https://processor.example.com', sessionId: 'ct-session' },
        { processor, loadMonei: vi.fn() },
      );
      const component = (await enabler.createComponentBuilder('mbway')).build({
        showPayButton: true,
      });
      await component.mount('#target');
      const button = document.querySelector<HTMLButtonElement>('[data-monei-pay]')!;
      button.click();
      await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());

      expect(button.disabled).toBe(true);
      button.click();
      await component.submit({});
      expect(fetchFn).toHaveBeenCalledTimes(2);

      // Bug: a page restored from the back/forward cache after the redirect stayed locked for good.
      const restored = new Event('pageshow') as PageTransitionEvent;
      Object.defineProperty(restored, 'persisted', { value: true });
      window.dispatchEvent(restored);
      expect(button.disabled).toBe(false);
    } finally {
      navigate.mockRestore();
    }
  });

  // Bug: a second mount() overwrote the first MONEI component, so destroy() never released it.
  test('a second mount releases the first, and destroy releases the last', async () => {
    document.body.innerHTML = '<div id="target"></div>';
    const created: { destroy: ReturnType<typeof vi.fn> }[] = [];
    const monei = {
      CardInput: vi.fn(() => {
        const component = { render: vi.fn(), destroy: vi.fn(), submit: vi.fn() };
        created.push(component);
        return component;
      }),
    };
    const card = new CardBuilder({ config, monei } as unknown as BaseOptions).build({});

    await card.mount('#target');
    await card.mount('#target');

    expect(created[0].destroy).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('#monei-card-input')).toHaveLength(1);

    await card.destroy();

    expect(created[1].destroy).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('#monei-card-input')).toHaveLength(0);
  });

  // Bug: a second drop-in mount left the first drop-in wrapper and its card component alive.
  test('a second drop-in mount leaves one drop-in and releases the first card', async () => {
    document.body.innerHTML = '<div id="target"></div>';
    const cards: { destroy: ReturnType<typeof vi.fn> }[] = [];
    const monei = {
      CardInput: vi.fn(() => {
        const component = { render: vi.fn(), destroy: vi.fn(), submit: vi.fn() };
        cards.push(component);
        return component;
      }),
    };
    const dropin = new DropinEmbeddedBuilder({
      config,
      monei,
      countryCode: 'FR',
    } as unknown as BaseOptions).build({});

    await dropin.mount('#target');
    await dropin.mount('#target');

    expect(document.querySelectorAll('#monei-dropin')).toHaveLength(1);
    expect(cards[0].destroy).toHaveBeenCalledTimes(1);
    expect(cards[1].destroy).not.toHaveBeenCalled();
  });

  // Bug: a remount kept `complete` from the earlier card fields, so empty new fields passed validation.
  test('a remounted card is not valid until its new fields are complete', async () => {
    document.body.innerHTML = '<div id="target"></div>';
    let onChange: ((event: { complete?: boolean }) => void) | undefined;
    const monei = {
      CardInput: vi.fn((options: { onChange: (event: { complete?: boolean }) => void }) => {
        onChange = options.onChange;
        return { render: vi.fn(), destroy: vi.fn(), submit: vi.fn() };
      }),
    };
    const card = new CardBuilder({ config, monei } as unknown as BaseOptions).build({});

    await card.mount('#target');
    document.querySelector<HTMLInputElement>('input[name="cardholderName"]')!.value = 'Test Buyer';
    onChange?.({ complete: true });
    expect(await card.isValid?.()).toBe(true);

    await card.mount('#target');
    document.querySelector<HTMLInputElement>('input[name="cardholderName"]')!.value = 'Test Buyer';
    expect(await card.isValid?.()).toBe(false);
  });
});
