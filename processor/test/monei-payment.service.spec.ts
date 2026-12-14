import { ApiException, Monei } from '@monei-js/node-sdk';
import type { CentPrecisionMoney, CustomObject, Payment, Transaction } from '@commercetools/platform-sdk';
import type { SessionHeaderAuthenticationHook } from '@commercetools/connect-payments-sdk';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { config } from '../src/config/config';
import * as context from '../src/libs/fastify/context/context';
import { errorHandler } from '../src/libs/fastify/error-handler';
import { acquireLease, releaseLease } from '../src/libs/lease';
import { log } from '../src/libs/logger';
import { paymentSDK } from '../src/payment-sdk';
import { paymentRoutes } from '../src/routes/monei-payment.route';
import { operationsRoute } from '../src/routes/operation.route';
import { MoneiPaymentService } from '../src/services/monei-payment.service';
import { mockGetCartResult } from './utils/mock-cart-data';
import { mockGetPaymentResultWithoutTransactions } from './utils/mock-payment-results';

const cartId = 'test-cart';
const newPaymentId = 'new-payment';
const newMoneiId = 'monei-new-payment';
const originalConfig = { ...config };
const money = (centAmount: number): CentPrecisionMoney => ({
  type: 'centPrecision',
  centAmount,
  currencyCode: 'EUR',
  fractionDigits: 2,
});

const makePayment = (
  id: string,
  {
    method = 'card',
    amount = 100,
    type = 'Charge',
    state = 'Success',
    paymentInterface = 'monei',
  }: {
    method?: string;
    amount?: number;
    type?: Transaction['type'];
    state?: Transaction['state'] | 'none';
    paymentInterface?: string;
  } = {},
): Payment => ({
  ...mockGetPaymentResultWithoutTransactions,
  id,
  createdAt: new Date().toISOString(),
  interfaceId: state === 'none' ? undefined : `monei-${id}`,
  paymentMethodInfo: { paymentInterface, method },
  amountPlanned: money(amount),
  transactions:
    state === 'none'
      ? []
      : [
          {
            id: `row-${id}`,
            type,
            state,
            amount: money(amount),
            interactionId: `monei-${id}`,
            interfaceId: `monei-${id}`,
          },
        ],
});

type MoneiPayment = Awaited<ReturnType<Monei['payments']['get']>>;
const snapshot = (payment: Payment, status: MoneiPayment['status']): MoneiPayment => ({
  id: `monei-${payment.id}`,
  accountId: config.moneiAccountId,
  orderId: payment.id,
  status,
  amount: payment.amountPlanned.centAmount,
  currency: 'EUR',
  livemode: false,
  metadata: {
    ctPaymentId: payment.id,
    transactionType: payment.transactions[0]?.type === 'Authorization' ? 'AUTH' : 'SALE',
  },
});

const apiError = (statusCode: number, message = 'Upstream error detail') =>
  new ApiException({ status: 'ERROR', statusCode, message, requestId: '', requestTime: '' });

describe('Task 8 payment routes', () => {
  let server: ReturnType<typeof Fastify>;
  let service: MoneiPaymentService;
  let cart: ReturnType<typeof mockGetCartResult>;
  let payments: Map<string, Payment>;
  let snapshots: Map<string, MoneiPayment>;
  const cartLeaseKey = `cart-${cartId}`;
  let leases: Map<string, CustomObject>;
  const writeLease = vi.fn();
  const getMonei = vi.fn<Monei['payments']['get']>();
  const createMonei = vi.fn<Monei['payments']['create']>();
  const cancelMonei = vi.fn<Monei['payments']['cancel']>();
  const createCustomer = vi.fn<Monei['customers']['create']>();
  const customerId = 'ct-customer';
  const mappingKey = `${originalConfig.moneiAccountId}:test`;
  const readCustomer = vi.fn();
  const writeCustomerMapping = vi.fn<(version: number, value: Record<string, string>) => void>();
  let customerMapping: { version: number; value: Record<string, string> } | undefined;

  function attach(payment: Payment) {
    payments.set(payment.id, payment);
    cart = {
      ...cart,
      paymentInfo: { payments: [...(cart.paymentInfo?.payments ?? []), { typeId: 'payment', id: payment.id }] },
    };
  }

  function attachMonei(payment: Payment, status: MoneiPayment['status']) {
    attach(payment);
    snapshots.set(`monei-${payment.id}`, snapshot(payment, status));
  }

  const create = (method = 'card') => server.inject({ method: 'POST', url: '/payments', payload: { method } });
  const sync = (id: string) => server.inject({ method: 'POST', url: `/payments/${id}/sync` });
  const createCtPayment = () => vi.mocked(paymentSDK.ctPaymentService.createPayment);
  const getAmount = () => vi.mocked(paymentSDK.ctCartService.getPaymentAmount);
  const updateCtPayment = () => vi.mocked(paymentSDK.ctAPI.payment.updatePayment);

  beforeEach(async () => {
    Object.assign(config, {
      moneiMethods: new Map([
        ['card', 'onsite'],
        ['bizum', 'onsite'],
        ['mbway', 'hosted'],
        ['multibanco', 'hosted'],
      ]),
      connectServiceUrl: 'https://processor.example.com/',
      merchantReturnUrl: 'https://shop.example.com/checkout?existing=value',
      moneiTransactionType: 'SALE',
    });
    cart = { ...mockGetCartResult(), id: cartId, cartState: 'Active', totalPrice: money(100) };
    payments = new Map();
    snapshots = new Map();
    leases = new Map();
    customerMapping = undefined;
    readCustomer.mockResolvedValue({
      body: { email: 'buyer@example.com', firstName: 'CT', lastName: 'Customer' },
    });
    writeCustomerMapping.mockImplementation((version, value) => {
      if (version !== (customerMapping?.version ?? 0)) {
        throw { statusCode: 409, body: { errors: [{ code: 'ConcurrentModification' }] } };
      }
      customerMapping = { version: version + 1, value };
    });
    vi.spyOn(context, 'getCartIdFromContext').mockReturnValue(cartId);
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    vi.spyOn(log, 'error').mockImplementation(() => undefined);
    vi.spyOn(paymentSDK.ctCartService, 'getCart').mockImplementation(async () => cart);
    vi.spyOn(paymentSDK.ctCartService, 'getPaymentAmount').mockResolvedValue(money(100));
    vi.spyOn(paymentSDK.ctCartService, 'addPayment').mockImplementation(async ({ paymentId }) => {
      attach(payments.get(paymentId)!);
      return cart;
    });
    vi.spyOn(paymentSDK.ctPaymentService, 'createPayment').mockImplementation(
      async ({ amountPlanned, paymentMethodInfo }) => {
        const payment = makePayment(newPaymentId, {
          state: 'none',
          amount: amountPlanned.centAmount,
          method: paymentMethodInfo?.method,
        });
        payments.set(payment.id, payment);
        return payment;
      },
    );
    vi.spyOn(paymentSDK.ctPaymentService, 'getPayment').mockImplementation(async ({ id }) => payments.get(id)!);
    vi.spyOn(paymentSDK.ctAPI.payment, 'getPaymentById').mockImplementation(async (id) => payments.get(id)!);
    vi.spyOn(paymentSDK.ctAPI.payment, 'updatePayment').mockImplementation(async ({ resource, actions }) => {
      let payment = payments.get(resource.id)!;
      for (const action of actions) {
        switch (action.action) {
          case 'setInterfaceId':
            payment = { ...payment, interfaceId: action.interfaceId };
            break;
          case 'addTransaction':
            payment = {
              ...payment,
              transactions: [
                ...payment.transactions,
                {
                  ...action.transaction,
                  id: `row-${payment.transactions.length}`,
                  state: action.transaction.state ?? 'Initial',
                  amount: money(action.transaction.amount.centAmount),
                },
              ],
            };
            break;
          case 'changeTransactionState':
            payment = {
              ...payment,
              transactions: payment.transactions.map((row) =>
                row.id === action.transactionId ? { ...row, state: action.state } : row,
              ),
            };
            break;
          default:
            throw new Error(`Unexpected commercetools action ${action.action}`);
        }
      }
      payment = { ...payment, version: payment.version + 1 };
      payments.set(resource.id, payment);
      return payment;
    });

    writeLease.mockImplementation(({ body }) => ({
      execute: async () => {
        if ((leases.get(body.key)?.version ?? 0) !== body.version) {
          throw { statusCode: 409, body: { errors: [{ code: 'ConcurrentModification' }] } };
        }
        leases.set(body.key, { ...body, version: body.version + 1 });
      },
    }));
    const customObjects = {
      post: (request: Parameters<typeof writeLease>[0]) =>
        request.body.container === 'monei-customers'
          ? {
              execute: async () => {
                expect(request.body.key).toBe(customerId);
                writeCustomerMapping(request.body.version, request.body.value);
              },
            }
          : writeLease(request),
      withContainerAndKey: ({ container, key }: { container: string; key: string }) => ({
        get: () => ({
          execute: async () => {
            if (container === 'monei-customers') {
              expect(key).toBe(customerId);
              if (!customerMapping) throw { statusCode: 404 };
              return { body: customerMapping };
            }
            return { body: leases.get(key) };
          },
        }),
      }),
    };
    vi.spyOn(paymentSDK.ctAPI.client, 'customObjects').mockReturnValue(
      customObjects as unknown as ReturnType<typeof paymentSDK.ctAPI.client.customObjects>,
    );
    vi.spyOn(paymentSDK.ctAPI.client, 'paymentMethods').mockReturnValue({
      get: () => ({ execute: async () => ({ body: { results: [] } }) }),
    } as unknown as ReturnType<typeof paymentSDK.ctAPI.client.paymentMethods>);
    vi.spyOn(paymentSDK.ctAPI.client, 'customers').mockReturnValue({
      withId: ({ ID }: { ID: string }) => {
        expect(ID).toBe(customerId);
        return { get: () => ({ execute: readCustomer }) };
      },
    } as unknown as ReturnType<typeof paymentSDK.ctAPI.client.customers>);

    getMonei.mockImplementation(async (id) => {
      const payment = snapshots.get(id);
      if (!payment) throw new Error('Unexpected MONEI payment id');
      return payment;
    });
    cancelMonei.mockImplementation(async (id) => ({ ...snapshots.get(id)!, status: 'CANCELED' }));
    createMonei.mockImplementation(async () => snapshot(payments.get(newPaymentId)!, 'PENDING'));
    service = new MoneiPaymentService({
      ctCartService: paymentSDK.ctCartService,
      ctPaymentService: paymentSDK.ctPaymentService,
      ctPaymentMethodService: paymentSDK.ctPaymentMethodService,
      ctRecurringPaymentJobService: paymentSDK.ctRecurringPaymentJobService,
      moneiClient: {
        payments: { create: createMonei, get: getMonei, cancel: cancelMonei },
        customers: { create: createCustomer },
      } as unknown as Monei,
    });
    const sessionHeaderAuthHook = { authenticate: () => async () => {} } as unknown as SessionHeaderAuthenticationHook;
    const authHooks = {
      sessionHeaderAuthHook,
      oauth2AuthHook: { authenticate: () => async () => {} },
      jwtAuthHook: { authenticate: () => async () => {} },
      authorizationHook: { authorize: () => async () => {} },
    } as Parameters<typeof operationsRoute>[1];
    server = Fastify();
    server.setErrorHandler(errorHandler);
    await server.register(paymentRoutes, { paymentService: service, sessionHeaderAuthHook });
    await server.register(operationsRoute, { ...authHooks, prefix: '/operations', paymentService: service });
  });

  afterEach(async () => {
    await server.close();
    vi.useRealTimers();
    vi.resetAllMocks();
    vi.restoreAllMocks();
    Object.assign(config, originalConfig);
  });

  test('contract 1: a guest payment creates no orphan MONEI customer', async () => {
    expect((await create()).statusCode).toBe(200);
    expect(createMonei.mock.calls[0][0]).not.toHaveProperty('customerId');
    expect(createCustomer).not.toHaveBeenCalled();
    expect(readCustomer).not.toHaveBeenCalled();
  });

  test('contract 2: reuses the logged-in buyer’s mapping so each payment does not create another customer', async () => {
    cart.customerId = customerId;
    customerMapping = { version: 1, value: { [mappingKey]: 'stored-monei-customer' } };

    expect((await create()).statusCode).toBe(200);
    expect(createMonei.mock.calls[0][0]).toHaveProperty('customerId', 'stored-monei-customer');
    expect(createCustomer).not.toHaveBeenCalled();
  });

  test('contract 3: a plain customer SDK error cannot block checkout or store an empty mapping', async () => {
    cart.customerId = customerId;
    createCustomer.mockRejectedValueOnce(new Error('Network failed'));

    expect((await create()).statusCode).toBe(200);
    expect(createMonei.mock.calls[0][0]).not.toHaveProperty('customerId');
    expect(writeCustomerMapping).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/^\[MONEI Customers\]/), expect.any(Object));
  });

  test('contract 4: a live payment on the same account cannot send a test customer ID', async () => {
    Object.assign(config, { moneiApiKey: 'pk_live_example', moneiMode: 'live' });
    cart.customerId = customerId;
    cart.billingAddress = { country: 'ES', firstName: 'Billing', phone: '600 123 456' };
    customerMapping = { version: 7, value: { [mappingKey]: 'test-customer' } };
    createCustomer.mockResolvedValueOnce({ id: 'live-customer' } as Awaited<ReturnType<typeof createCustomer>>);

    expect((await create('mbway')).statusCode).toBe(200);
    expect(createCustomer.mock.calls[0][0]).toEqual({
      email: 'buyer@example.com',
      name: 'CT Customer',
      phone: '600 123 456',
      metadata: { platform: 'commercetools', platformCustomerId: customerId },
    });
    expect(createMonei.mock.calls[0][0]).toMatchObject({
      customerId: 'live-customer',
      customer: { name: 'Billing', phone: '600 123 456' },
    });
    expect(customerMapping).toEqual({
      version: 8,
      value: { [mappingKey]: 'test-customer', [`${config.moneiAccountId}:live`]: 'live-customer' },
    });
  });

  test('contract 6: a stale customer cannot block payment or attach the stale ID on retry', async () => {
    cart.customerId = customerId;
    customerMapping = { version: 1, value: { [mappingKey]: 'stale-id', 'another-account:test': 'other-id' } };
    createMonei.mockRejectedValueOnce(apiError(404, 'Customer not found'));
    createMonei.mockImplementationOnce(async () => {
      expect(customerMapping?.value).toEqual({ 'another-account:test': 'other-id' });
      return snapshot(payments.get(newPaymentId)!, 'PENDING');
    });

    expect((await create()).statusCode).toBe(200);
    expect(createMonei).toHaveBeenCalledTimes(2);
    const [first, retry] = createMonei.mock.calls.map(([request]) => request);
    expect(first).toHaveProperty('customerId', 'stale-id');
    expect(retry).not.toHaveProperty('customerId');
    expect(first).toEqual({ ...retry, customerId: 'stale-id' });
    expect(createCustomer).not.toHaveBeenCalled();
  });

  test('contract 6: forgetting a stale customer cannot erase a newer link saved during the removal', async () => {
    cart.customerId = customerId;
    customerMapping = { version: 1, value: { [mappingKey]: 'stale-id' } };
    createMonei.mockRejectedValueOnce(apiError(404, 'Customer not found'));
    writeCustomerMapping.mockImplementationOnce(() => {
      customerMapping = { version: 2, value: { [mappingKey]: 'replacement-id' } };
      throw { statusCode: 409, body: { errors: [{ code: 'ConcurrentModification' }] } };
    });

    expect((await create()).statusCode).toBe(200);
    expect(createMonei).toHaveBeenCalledTimes(2);
    expect(createMonei.mock.calls[1][0]).not.toHaveProperty('customerId');
    expect(customerMapping.value).toEqual({ [mappingKey]: 'replacement-id' });
  });

  test.each([
    ['unrelated 404', true, 404, 'Payment not found'],
    ['non-exact 404', true, 404, 'Customer not found.'],
    ['different HTTP status', true, 400, 'Customer not found'],
    ['missing customerId', false, 404, 'Customer not found'],
  ] as const)('contract 6: avoids a repeated create on %s', async (_case, linked, status, message) => {
    if (linked) {
      cart.customerId = customerId;
      customerMapping = { version: 1, value: { [mappingKey]: 'stored-id' } };
    }
    createMonei.mockRejectedValueOnce(apiError(status, message));

    const result = await create();
    expect(result.statusCode).toBe(400);
    expect(result.json()).toMatchObject({ code: 'refused' });
    expect(createMonei).toHaveBeenCalledTimes(1);
    expect(writeCustomerMapping).not.toHaveBeenCalled();
  });

  test.each([
    [404, 400, 'refused'],
    [503, 503, 'status_unknown'],
  ])(
    'contract 6: a retry that fails with HTTP %i surfaces the error without another create',
    async (status, expected, code) => {
      cart.customerId = customerId;
      customerMapping = { version: 1, value: { [mappingKey]: 'stale-id' } };
      createMonei
        .mockRejectedValueOnce(apiError(404, 'Customer not found'))
        .mockRejectedValueOnce(apiError(status, 'Customer not found'));

      const result = await create();
      expect(result.statusCode).toBe(expected);
      expect(result.json()).toMatchObject({ code });
      expect(createMonei).toHaveBeenCalledTimes(2);
      expect(createMonei.mock.calls[1][0]).not.toHaveProperty('customerId');
      expect(customerMapping.value).toEqual({});
    },
  );

  test('contract 8: the create request does not send an empty phone for a buyer without a billing phone', async () => {
    cart.customerId = customerId;
    cart.billingAddress = { country: 'ES', phone: '' };
    readCustomer.mockResolvedValue({ body: { email: '', firstName: '', lastName: '' } });
    createCustomer.mockResolvedValueOnce({ id: 'new-customer' } as Awaited<ReturnType<typeof createCustomer>>);

    expect((await create()).statusCode).toBe(200);
    expect(createCustomer.mock.calls[0][0]).toEqual({
      metadata: { platform: 'commercetools', platformCustomerId: customerId },
    });
    expect(createMonei.mock.calls[0][0]).toHaveProperty('customerId', 'new-customer');
  });

  test('blocks a second payment when a late SUCCEEDED result still has an Initial Charge in commercetools', async () => {
    const paid = makePayment('late-success', { state: 'Initial' });
    attachMonei(paid, 'SUCCEEDED');

    const result = await create();

    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'already_paid', paymentReference: paid.id });
    expect(payments.get(paid.id)?.transactions[0].state).toBe('Success');
    expect(createMonei).not.toHaveBeenCalled();
  });

  test('cancels an open card payment before issuing a new tokenless, expiring onsite payment', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const requestTime = new Date('2026-01-01T00:00:00Z');
    vi.setSystemTime(requestTime);
    createMonei.mockImplementationOnce(async () => {
      vi.setSystemTime(requestTime.getTime() + 2_000);
      return snapshot(payments.get(newPaymentId)!, 'PENDING');
    });
    const pending = makePayment('open-card', { state: 'Initial' });
    attachMonei(pending, 'PENDING');

    const result = await create();
    const request = createMonei.mock.calls[0][0];
    const url = `https://shop.example.com/checkout?existing=value&ctPaymentReference=${newPaymentId}`;

    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ paymentReference: newPaymentId, moneiPaymentId: newMoneiId });
    expect(cancelMonei).toHaveBeenCalledExactlyOnceWith(
      pending.interfaceId,
      {},
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(cancelMonei).toHaveBeenCalledBefore(createMonei);
    expect(request).toMatchObject({
      orderId: newPaymentId,
      allowedPaymentMethods: ['card'],
      amount: 100,
      currency: 'EUR',
      sessionId: expect.stringMatching(/^[0-9a-f]{40}$/),
      callbackUrl: 'https://processor.example.com/webhooks/monei',
      completeUrl: url,
      failUrl: url,
      cancelUrl: url,
    });
    expect(request.metadata).toEqual({ ctPaymentId: newPaymentId, transactionType: 'SALE' });
    expect(request).not.toHaveProperty('paymentToken');
    expect(request.expireAt).toBe(requestTime.getTime() / 1000 + 1_800);
    expect(payments.get(newPaymentId)).toMatchObject({
      interfaceId: newMoneiId,
      transactions: [{ type: 'Charge', state: 'Initial', interactionId: newMoneiId, interfaceId: newMoneiId }],
    });
  });

  test('returns in_progress when MONEI refuses to cancel an open card payment', async () => {
    attachMonei(makePayment('busy-card', { state: 'Pending' }), 'PENDING');
    cancelMonei.mockRejectedValueOnce(apiError(400));

    const result = await create();

    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'in_progress' });
    expect(createCtPayment()).not.toHaveBeenCalled();
    expect(createMonei).not.toHaveBeenCalled();
  });

  test('preserves a pending Multibanco reference instead of canceling it to issue another', async () => {
    attachMonei(makePayment('outstanding-reference', { method: 'multibanco', state: 'Pending' }), 'PENDING');

    const result = await create();

    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'in_progress' });
    expect(cancelMonei).not.toHaveBeenCalled();
    expect(createMonei).not.toHaveBeenCalled();
  });

  test('uses exact approved coverage to distinguish paid carts from carts that grew or shrank', async () => {
    const authorized = makePayment('authorized', { type: 'Authorization' });
    attachMonei(authorized, 'AUTHORIZED');

    const equal = await create();
    expect(equal.statusCode).toBe(409);
    expect(equal.json()).toMatchObject({ code: 'already_paid', paymentReference: authorized.id });

    for (const changedTotal of [80, 120]) {
      cart = { ...cart, totalPrice: money(changedTotal) };
      const changed = await create();
      expect(changed.statusCode).toBe(409);
      expect(changed.json()).toMatchObject({ code: 'cart_changed' });
      expect(changed.json()).not.toHaveProperty('paymentReference');
    }
    expect(getAmount()).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith('Cart changed after MONEI payment', { cartId });
  });

  test('rechecks paid coverage when a refund commits while the guard cancels another payment', async () => {
    const paid = makePayment('paid-before-refund');
    const pending = makePayment('pending-at-checkout', { state: 'Pending' });
    attachMonei(paid, 'SUCCEEDED');
    attachMonei(pending, 'PENDING');
    cancelMonei.mockImplementationOnce(async () => {
      payments.set(paid.id, {
        ...paid,
        transactions: [...paid.transactions, { id: 'refunded', type: 'Refund', state: 'Success', amount: money(30) }],
      });
      return snapshot(pending, 'CANCELED');
    });

    const result = await create();

    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'cart_changed' });
    expect(createMonei).not.toHaveBeenCalled();
  });

  test('refuses to decide paid coverage while a payment operation holds a contributing lease', async () => {
    const first = makePayment('first-contribution', { amount: 40 });
    const second = makePayment('second-contribution', { amount: 60 });
    attachMonei(first, 'SUCCEEDED');
    attachMonei(second, 'SUCCEEDED');
    const activeOperation = (await acquireLease(`payment-${second.id}`))!;

    try {
      const result = await create();
      expect(result.statusCode).toBe(409);
      expect(result.json()).toMatchObject({ code: 'in_progress' });
      expect(leases.get(`payment-${first.id}`)?.value.expiresAt).toBe(0);
      expect(leases.get(activeOperation.key)?.value).toEqual({
        owner: activeOperation.owner,
        expiresAt: activeOperation.expiresAt,
      });
    } finally {
      await releaseLease(activeOperation);
    }
  });

  test('writes Failure before pricing a replacement so the old Pending Charge cannot count as paid', async () => {
    const pending = makePayment('pending-charge', { state: 'Pending' });
    attachMonei(pending, 'PENDING');
    getAmount().mockImplementationOnce(async () => {
      expect(payments.get(pending.id)?.transactions[0].state).toBe('Failure');
      return money(100);
    });

    expect((await create()).statusCode).toBe(200);
    expect(updateCtPayment()).toHaveBeenCalledBefore(createCtPayment());
  });

  test('subtracts a full refund on an earlier attempt when a new paid attempt covers the cart', async () => {
    const reversed = makePayment('refunded-sale');
    attachMonei(
      {
        ...reversed,
        transactions: [
          ...reversed.transactions,
          { id: 'refund-row', type: 'Refund', state: 'Success', amount: money(100) },
        ],
      },
      'REFUNDED',
    );
    const paid = makePayment('later-sale');
    attachMonei(paid, 'SUCCEEDED');

    const result = await create();

    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'already_paid', paymentReference: paid.id });
  });

  test('compares coverage with the gross total on a net-price cart', async () => {
    cart = {
      ...cart,
      totalPrice: money(80),
      taxedPrice: { totalNet: money(80), totalGross: money(100), taxPortions: [] },
    };
    attachMonei(makePayment('gross-paid'), 'SUCCEEDED');

    const result = await create();

    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'already_paid', paymentReference: 'gross-paid' });
  });

  test('returns cart_changed after a partial refund instead of creating a second full payment', async () => {
    attachMonei(makePayment('partly-refunded'), 'PARTIALLY_REFUNDED');

    const result = await create();

    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'cart_changed' });
    expect(createMonei).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith('Cart changed after MONEI payment', { cartId });
  });

  test('records a 2xx FAILED create as Failure and refuses browser confirmation', async () => {
    createMonei.mockImplementationOnce(async () => snapshot(payments.get(newPaymentId)!, 'FAILED'));

    const result = await create();

    expect(result.statusCode).toBe(400);
    expect(result.json()).toMatchObject({ code: 'refused' });
    expect(payments.get(newPaymentId)?.transactions).toMatchObject([
      { type: 'Charge', state: 'Failure', interactionId: newMoneiId, interfaceId: newMoneiId },
    ]);
  });

  test('holds a cart lease through the MONEI call so a concurrent request cannot create a second payment', async () => {
    const entered = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<MoneiPayment>();
    createMonei.mockImplementationOnce(() => {
      entered.resolve();
      return complete.promise;
    });
    const first = create();
    await entered.promise;
    try {
      const second = await create();
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'in_progress' });
      expect(createCtPayment()).toHaveBeenCalledTimes(1);
      expect(createMonei).toHaveBeenCalledTimes(1);
      expect(leases.get(cartLeaseKey)?.value.expiresAt).toBeGreaterThan(Date.now());
    } finally {
      complete.resolve(snapshot(payments.get(newPaymentId)!, 'PENDING'));
      expect((await first).statusCode).toBe(200);
    }
  });

  test('blocks a 1 h 59 min unknown create but logs and ignores it at 2 h 1 min', async () => {
    const old = makePayment('unknown', { state: 'none' });
    attach({ ...old, createdAt: new Date(Date.now() - 119 * 60_000).toISOString() });

    const blocked = await create();
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ code: 'in_progress' });
    expect(createCtPayment()).not.toHaveBeenCalled();

    payments.set(old.id, { ...old, createdAt: new Date(Date.now() - 121 * 60_000).toISOString() });
    expect((await create()).statusCode).toBe(200);
    expect(log.error).toHaveBeenCalledWith('MONEI payment still has no transaction after two hours', {
      cartId,
      ctPaymentId: old.id,
    });
  });

  test('cancels only a PENDING create after a commercetools write error and leaves a SUCCEEDED one for the callback', async () => {
    cancelMonei.mockResolvedValueOnce(snapshot(makePayment(newPaymentId), 'CANCELED'));
    for (const status of ['PENDING', 'SUCCEEDED'] as const) {
      cart = { ...cart, paymentInfo: undefined };
      createMonei.mockImplementationOnce(async () => snapshot(payments.get(newPaymentId)!, status));
      updateCtPayment().mockRejectedValueOnce(new Error('commercetools write failed'));
      const result = await create();
      expect(result.statusCode).toBe(500);
      expect(result.json()).toMatchObject({ code: 'status_unknown' });
      expect(payments.get(newPaymentId)?.transactions).toEqual([]);
      expect(cancelMonei).toHaveBeenCalledExactlyOnceWith(newMoneiId, {}, { timeout: expect.any(Number) });
    }
  });

  test('leaves a timed-out create unresolved so a retry cannot create another payment', async () => {
    createMonei.mockRejectedValueOnce(new Error('MONEI request timed out'));

    const result = await create();
    expect(result.statusCode).toBe(503);
    expect(result.json()).toMatchObject({ code: 'status_unknown' });
    expect(updateCtPayment()).not.toHaveBeenCalled();

    const retry = await create();
    expect(retry.statusCode).toBe(409);
    expect(retry.json()).toMatchObject({ code: 'in_progress' });
    expect(createMonei).toHaveBeenCalledTimes(1);
  });

  test('closes the attached attempt when its deadline expires before the MONEI create was sent', async () => {
    const controller = new AbortController();
    const abortTimeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
    const addPayment = vi.mocked(paymentSDK.ctCartService.addPayment);
    const attachPayment = addPayment.getMockImplementation()!;
    addPayment.mockImplementationOnce(async (request) => {
      const updated = await attachPayment(request);
      controller.abort();
      return updated;
    });
    createMonei.mockRejectedValueOnce(new Error('Already aborted'));

    const result = await create();

    expect(result.statusCode).toBe(503);
    expect(createMonei).not.toHaveBeenCalled();
    expect(result.json()).toMatchObject({ code: 'refused' });
    expect(payments.get(newPaymentId)?.transactions).toMatchObject([{ type: 'Charge', state: 'Failure' }]);

    abortTimeout.mockRestore();
    createMonei.mockReset();
    createMonei.mockImplementation(async () => snapshot(payments.get(newPaymentId)!, 'PENDING'));
    expect((await create()).statusCode).toBe(200);
    expect(createMonei).toHaveBeenCalledTimes(1);
  });

  test('counts gift-card coverage but never asks MONEI to look up the gift card', async () => {
    attach(makePayment('gift-card', { paymentInterface: 'gift-cards', amount: 40 }));
    const paid = makePayment('card-remainder', { amount: 60 });
    attachMonei(paid, 'SUCCEEDED');

    const result = await create();

    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'already_paid', paymentReference: paid.id });
    expect(getMonei).toHaveBeenCalledExactlyOnceWith(
      paid.interfaceId,
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
  });

  test('releases the cart lease after a guard refusal, a MONEI error, and a commercetools error', async () => {
    attach(makePayment('unknown', { state: 'none' }));
    expect((await create()).statusCode).toBe(409);
    expect(leases.get(cartLeaseKey)?.value.expiresAt).toBe(0);

    cart = { ...cart, paymentInfo: undefined };
    createMonei.mockRejectedValueOnce(apiError(400));
    expect((await create()).statusCode).toBe(400);
    expect(leases.get(cartLeaseKey)?.value.expiresAt).toBe(0);

    vi.mocked(paymentSDK.ctCartService.getCart).mockRejectedValueOnce(new Error('commercetools unreachable'));
    expect((await create()).statusCode).toBe(500);
    expect(leases.get(cartLeaseKey)?.value.expiresAt).toBe(0);
    expect(writeLease.mock.calls.filter(([{ body }]) => body.value.expiresAt === 0)).toHaveLength(3);
  });

  test('fails closed with 503 when the guard cannot verify an existing payment at MONEI', async () => {
    attachMonei(makePayment('unverifiable', { state: 'Pending' }), 'PENDING');
    getMonei.mockRejectedValueOnce(apiError(503));

    const result = await create();

    expect(result.statusCode).toBe(503);
    expect(result.json()).toMatchObject({ code: 'status_unknown' });
    expect(createCtPayment()).not.toHaveBeenCalled();
    expect(createMonei).not.toHaveBeenCalled();
  });

  test('sync refuses a foreign Payment reference before reading or fetching it', async () => {
    attach(makePayment('this-cart'));

    const result = await sync('other-cart-payment');

    expect(result.statusCode).toBe(404);
    expect(paymentSDK.ctPaymentService.getPayment).not.toHaveBeenCalled();
    expect(getMonei).not.toHaveBeenCalled();
    expect(updateCtPayment()).not.toHaveBeenCalled();
  });

  test('sync polls a pending card for ten seconds but immediately accepts a pending MB WAY payment', async () => {
    const card = makePayment('card-waiting', { state: 'Initial' });
    const mbway = makePayment('mbway-waiting', { method: 'mbway', state: 'Initial' });
    attachMonei(card, 'PENDING');
    attachMonei(mbway, 'PENDING');

    const mbwayResult = await sync(mbway.id);
    expect(mbwayResult.statusCode).toBe(200);
    expect(mbwayResult.json()).toEqual({ status: 'PENDING', outcome: 'success' });
    expect(getMonei).toHaveBeenCalledExactlyOnceWith(mbway.interfaceId, { timeout: expect.any(Number) });
    expect(payments.get(mbway.id)?.transactions[0].state).toBe('Pending');

    vi.useFakeTimers();
    const start = Date.now();
    const cardResult = service.syncPayment(card.id);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(cardResult).resolves.toEqual({ status: 'PENDING', outcome: 'processing' });
    expect(Date.now() - start).toBe(10_000);
    expect(getMonei.mock.calls.filter(([id]) => id === card.interfaceId).length).toBeGreaterThan(1);
    expect(payments.get(card.id)?.transactions[0].state).toBe('Pending');
  });

  test('records a definitive MONEI 4xx create as Failure and keeps upstream details out of the reply', async () => {
    createMonei.mockRejectedValueOnce(apiError(422));

    const result = await create();

    expect(result.statusCode).toBe(400);
    expect(result.json()).toMatchObject({ code: 'refused' });
    expect(result.body).not.toContain('Upstream error detail');
    expect(payments.get(newPaymentId)?.transactions).toMatchObject([{ type: 'Charge', state: 'Failure' }]);
  });

  test('keeps Bizum on SALE and writes a Charge when authorization is configured', async () => {
    config.moneiTransactionType = 'AUTH';

    expect((await create('bizum')).statusCode).toBe(200);
    expect(createMonei).toHaveBeenCalledWith(
      expect.objectContaining({ allowedPaymentMethods: ['bizum'], transactionType: 'SALE' }),
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
    expect(payments.get(newPaymentId)?.transactions).toMatchObject([{ type: 'Charge', state: 'Initial' }]);
  });

  test('serializes public config without exposing API or signing credentials', async () => {
    config.moneiApiKey = 'mk_test_config_fixture';
    config.moneiSigningSecrets = ['mksec_old_fixture', 'mksec_new_fixture'];

    const result = await server.inject({ method: 'GET', url: '/operations/config' });
    expect(result.statusCode).toBe(200);
    const publicConfig = result.json();
    expect(publicConfig).toEqual({
      accountId: config.moneiAccountId,
      sessionId: expect.stringMatching(/^[0-9a-f]{40}$/),
      amount: 100,
      currency: 'EUR',
      methods: [
        { method: 'card', mode: 'onsite', transactionType: 'SALE' },
        { method: 'bizum', mode: 'onsite', transactionType: 'SALE' },
        { method: 'mbway', mode: 'hosted', transactionType: 'SALE' },
        { method: 'multibanco', mode: 'hosted', transactionType: 'SALE' },
      ],
      storedPaymentMethodsConfig: { isEnabled: false },
    });
    for (const value of [config.moneiApiKey, ...config.moneiSigningSecrets]) {
      expect(result.body.includes(value)).toBe(false);
    }

    expect((await create()).statusCode).toBe(200);
    expect(createMonei.mock.calls[0][0].sessionId).toBe(publicConfig.sessionId);
  });

  test('exposes AUTH to PayPal before tokenization and keeps Bizum on SALE', async () => {
    config.moneiTransactionType = 'AUTH';
    config.moneiMethods.set('paypal', 'onsite');

    const result = await server.inject({ method: 'GET', url: '/operations/config' });

    expect(result.statusCode).toBe(200);
    expect(result.json().methods).toEqual(
      expect.arrayContaining([
        { method: 'paypal', mode: 'onsite', transactionType: 'AUTH' },
        { method: 'bizum', mode: 'onsite', transactionType: 'SALE' },
      ]),
    );
  });

  test('returns the exact MONEI onsite deadline so the enabler can stop polling', async () => {
    const result = await create();
    const [{ expireAt }] = createMonei.mock.calls[0];

    expect(result.statusCode).toBe(200);
    expect(result.json()).toHaveProperty('expireAt', expireAt);
    expect(expireAt).toEqual(expect.any(Number));
  });

  test('hosted card create omits the onsite fields and returns the MONEI redirect', async () => {
    config.moneiMethods.set('card', 'hosted');
    vi.spyOn(context, 'getMerchantReturnUrlFromContext').mockReturnValue('https://shop.example.com/return?cart=1');
    const redirectUrl = 'https://secure.monei.com/payments/hosted-fixture';
    const returnUrl = `https://shop.example.com/return?cart=1&ctPaymentReference=${newPaymentId}`;
    createMonei.mockImplementationOnce(async () => ({
      ...snapshot(payments.get(newPaymentId)!, 'PENDING'),
      nextAction: { type: 'CONFIRM', redirectUrl },
    }));

    const result = await create();
    const [[request]] = createMonei.mock.calls;

    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ paymentReference: newPaymentId, moneiPaymentId: newMoneiId, redirectUrl });
    expect(request).not.toHaveProperty('sessionId');
    expect(request).not.toHaveProperty('expireAt');
    expect(request).toMatchObject({ completeUrl: returnUrl, failUrl: returnUrl, cancelUrl: returnUrl });
  });

  test('hosted checkout refuses to create a payment when the shopper cannot return', async () => {
    config.moneiMethods.set('card', 'hosted');
    config.merchantReturnUrl = undefined;

    const result = await create();

    expect(result.statusCode).toBe(400);
    expect(result.json()).toMatchObject({ code: 'refused' });
    expect(createCtPayment()).not.toHaveBeenCalled();
    expect(createMonei).not.toHaveBeenCalled();
  });
});
