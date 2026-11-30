import type { Payment } from '@commercetools/connect-payments-sdk';
import { ApiException, Monei } from '@monei-js/node-sdk';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Mocked, MockInstance } from 'vitest';
import * as Config from '../src/config/config';
import * as FastifyContext from '../src/libs/fastify/context/context';
import { paymentSDK } from '../src/payment-sdk';
import { MoneiPaymentService } from '../src/services/monei-payment.service';
import { MoneiPayment } from '../src/services/types/monei-payment.type';
import { mockGetCartResult } from './utils/mock-cart-data';
import { mockGetPaymentResult, mockGetPaymentResultWithoutTransactions } from './utils/mock-payment-results';

const originalConfig = { ...Config.config };
const baseConfig = {
  moneiMethods: new Map([
    ['bizum', 'onsite'],
    ['card', 'onsite'],
    ['applePay', 'onsite'],
  ]),
  connectServiceUrl: 'https://processor.example.com',
  merchantReturnUrl: 'https://shop.example.com/return',
  storedPaymentMethodsEnabled: false,
  moneiTransactionType: 'SALE',
} satisfies Partial<typeof Config.config>;

const moneiPayment = (over: Partial<MoneiPayment> = {}): MoneiPayment => ({
  id: 'mp_1',
  amount: 150000,
  currency: 'EUR',
  accountId: Config.config.moneiAccountId,
  livemode: false,
  orderId: '123456',
  status: 'PENDING',
  transactionType: 'SALE',
  ...over,
});

const fakeClient = () =>
  ({
    payments: {
      create: vi.fn<Monei['payments']['create']>(),
      get: vi.fn<Monei['payments']['get']>(),
      capture: vi.fn<Monei['payments']['capture']>(),
      cancel: vi.fn<Monei['payments']['cancel']>(),
      refund: vi.fn<Monei['payments']['refund']>(),
    },
    paymentMethods: {
      getAllowed: vi.fn<Monei['paymentMethods']['getAllowed']>(),
    },
  }) as unknown as Mocked<Monei>;

describe('MoneiPaymentService', () => {
  let client: Mocked<Monei>;
  let service: MoneiPaymentService;
  let createCtPayment: MockInstance<(typeof paymentSDK.ctPaymentService)['createPayment']>;
  let updateCtPayment: MockInstance<(typeof paymentSDK.ctPaymentService)['updatePayment']>;

  beforeEach(() => {
    Object.assign(Config.config, baseConfig);
    vi.spyOn(FastifyContext, 'getCartIdFromContext').mockReturnValue('cart-1');
    vi.spyOn(FastifyContext, 'getCheckoutTransactionItemIdFromContext').mockReturnValue(undefined);
    vi.spyOn(FastifyContext, 'getMerchantReturnUrlFromContext').mockReturnValue(undefined);
    vi.spyOn(paymentSDK.ctCartService, 'getCart').mockResolvedValue(mockGetCartResult());
    vi.spyOn(paymentSDK.ctCartService, 'addPayment').mockResolvedValue(mockGetCartResult());
    vi.spyOn(paymentSDK.ctCartService, 'getPaymentAmount').mockResolvedValue({
      centAmount: 150000,
      currencyCode: 'EUR',
      fractionDigits: 2,
    });
    createCtPayment = vi
      .spyOn(paymentSDK.ctPaymentService, 'createPayment')
      .mockResolvedValue(mockGetPaymentResultWithoutTransactions);
    updateCtPayment = vi.spyOn(paymentSDK.ctPaymentService, 'updatePayment').mockResolvedValue(mockGetPaymentResult);

    client = fakeClient();
    service = new MoneiPaymentService({
      ctCartService: paymentSDK.ctCartService,
      ctPaymentService: paymentSDK.ctPaymentService,
      ctPaymentMethodService: paymentSDK.ctPaymentMethodService,
      ctRecurringPaymentJobService: paymentSDK.ctRecurringPaymentJobService,
      moneiClient: client,
    });
  });

  afterEach(() => {
    Object.assign(Config.config, originalConfig);
    vi.restoreAllMocks();
  });

  describe('createPayment', () => {
    test('Bizum: creates the CT Payment, a PENDING Charge and returns the redirect URL', async () => {
      client.payments.create.mockResolvedValue(
        moneiPayment({
          nextAction: { type: 'BIZUM_CHALLENGE', redirectUrl: 'https://bizum/redirect', mustRedirect: true },
        }),
      );

      const res = await service.createPayment({
        data: { paymentMethod: { type: 'bizum' as never }, returnUrl: 'https://shop.example.com/return' },
      });

      expect(createCtPayment).toHaveBeenCalledTimes(1);
      const moneiReq = client.payments.create.mock.calls[0][0];
      // amount/currency come from the commercetools Payment that was just created, never from the request body
      expect(moneiReq).toMatchObject({
        amount: mockGetPaymentResultWithoutTransactions.amountPlanned.centAmount,
        currency: mockGetPaymentResultWithoutTransactions.amountPlanned.currencyCode,
        orderId: mockGetPaymentResultWithoutTransactions.id,
        allowedPaymentMethods: ['bizum'],
        transactionType: 'SALE',
        callbackUrl: 'https://processor.example.com/webhooks/monei',
        completeUrl: 'https://shop.example.com/return',
      });

      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          pspReference: 'mp_1',
          paymentMethod: 'bizum',
          transaction: expect.objectContaining({ type: 'Charge', state: 'Pending', interactionId: 'mp_1' }),
        }),
      );
      expect(res).toEqual({
        paymentReference: mockGetPaymentResultWithoutTransactions.id,
        moneiPaymentId: 'mp_1',
        status: 'PENDING',
        redirectUrl: 'https://bizum/redirect',
      });
    });

    test('substitutes the {paymentReference} placeholder in the return URL with the CT payment id', async () => {
      client.payments.create.mockResolvedValue(moneiPayment());
      await service.createPayment({
        data: {
          paymentMethod: { type: 'bizum' as never },
          returnUrl: 'https://shop.example.com/return?ctPaymentReference=%7BpaymentReference%7D',
        },
      });
      expect(client.payments.create.mock.calls[0][0].completeUrl).toBe(
        `https://shop.example.com/return?ctPaymentReference=${mockGetPaymentResultWithoutTransactions.id}`,
      );
    });

    test('return URL: enabler value, else the session merchant return URL, else MERCHANT_RETURN_URL', async () => {
      client.payments.create.mockResolvedValue(moneiPayment());
      const create = () => service.createPayment({ data: { paymentMethod: { type: 'bizum' as never } } });

      await create();
      expect(client.payments.create.mock.calls[0][0].completeUrl).toBe('https://shop.example.com/return');

      vi.spyOn(FastifyContext, 'getMerchantReturnUrlFromContext').mockReturnValue('https://shop.example.com/session');
      await create();
      expect(client.payments.create.mock.calls[1][0].completeUrl).toBe('https://shop.example.com/session');
    });

    test('card with MONEI.js token: forwards the token and records a successful Charge', async () => {
      client.payments.create.mockResolvedValue(moneiPayment({ status: 'SUCCEEDED', nextAction: { type: 'COMPLETE' } }));

      const res = await service.createPayment({
        data: { paymentMethod: { type: 'card' as never, paymentToken: 'tok_1', sessionId: 'sess_1' } },
      });

      expect(client.payments.create.mock.calls[0][0]).toMatchObject({ paymentToken: 'tok_1', sessionId: 'sess_1' });
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({ transaction: expect.objectContaining({ type: 'Charge', state: 'Success' }) }),
      );
      expect(res.redirectUrl).toBeUndefined();
      expect(res.status).toBe('SUCCEEDED');
    });

    test('MONEI_TRANSACTION_TYPE=AUTH authorizes cards and Bizum, and records an Authorization', async () => {
      Config.config.moneiTransactionType = 'AUTH';
      client.payments.create.mockResolvedValue(moneiPayment({ status: 'AUTHORIZED', transactionType: 'AUTH' }));

      await service.createPayment({ data: { paymentMethod: { type: 'card' as never } } });
      expect(client.payments.create.mock.calls[0][0].transactionType).toBe('AUTH');
      expect(updateCtPayment).toHaveBeenLastCalledWith(
        expect.objectContaining({ transaction: expect.objectContaining({ type: 'Authorization', state: 'Success' }) }),
      );

      await service.createPayment({ data: { paymentMethod: { type: 'bizum' as never } } });
      expect(client.payments.create.mock.calls[1][0].transactionType).toBe('AUTH');
    });

    test('SEPA Direct Debit is always a SALE, because MONEI cannot authorize it', async () => {
      Config.config.moneiTransactionType = 'AUTH';
      Config.config.moneiMethods = new Map([['sepaDirectDebit', 'onsite']]);
      client.payments.create.mockResolvedValue(moneiPayment());
      await service.createPayment({ data: { paymentMethod: { type: 'sepaDirectDebit' as never } } });
      expect(client.payments.create.mock.calls[0][0].transactionType).toBe('SALE');
    });

    test('SEPA Direct Debit is sent to MONEI as `sepa`', async () => {
      Config.config.moneiMethods = new Map([['sepaDirectDebit', 'onsite']]);
      client.payments.create.mockResolvedValue(moneiPayment());
      await service.createPayment({ data: { paymentMethod: { type: 'sepaDirectDebit' as never } } });
      expect(client.payments.create.mock.calls[0][0].allowedPaymentMethods).toEqual(['sepa']);
    });

    test('rejects a method that is not enabled on the connector', async () => {
      await expect(
        service.createPayment({ data: { paymentMethod: { type: 'sepaDirectDebit' as never } } }),
      ).rejects.toThrow(/paymentMethod.type/);
      expect(client.payments.create).not.toHaveBeenCalled();
    });

    test('when MONEI rejects the request, the CT Payment gets a Failure transaction and the error propagates', async () => {
      client.payments.create.mockRejectedValue(new Error('boom'));
      await expect(service.createPayment({ data: { paymentMethod: { type: 'card' as never } } })).rejects.toThrow(
        'boom',
      );
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({ transaction: expect.objectContaining({ type: 'Charge', state: 'Failure' }) }),
      );
    });
  });

  describe('modifications', () => {
    test('capture calls MONEI then records a Charge/Success', async () => {
      client.payments.capture.mockResolvedValue(moneiPayment({ status: 'SUCCEEDED' }));
      const res = await service.capturePayment({
        payment: mockGetPaymentResult,
        amount: { centAmount: 1000, currencyCode: 'GBP' },
        merchantReference: 'ref',
      });
      expect(client.payments.capture).toHaveBeenCalledWith(mockGetPaymentResult.interfaceId as string, {
        amount: 1000,
      });
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({ transaction: expect.objectContaining({ type: 'Charge', state: 'Success' }) }),
      );
      expect(res.outcome).toBe('approved');
    });

    test('refund failure at MONEI is recorded as a Refund/Failure and reported as rejected', async () => {
      client.payments.refund.mockRejectedValue(new Error('cannot refund'));
      const res = await service.refundPayment({
        payment: mockGetPaymentResult,
        amount: { centAmount: 500, currencyCode: 'GBP' },
        merchantReference: 'ref',
      });
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({ transaction: expect.objectContaining({ type: 'Refund', state: 'Failure' }) }),
      );
      expect(res.outcome).toBe('rejected');
    });

    test('capture that MONEI answers with FAILED is recorded as Charge/Failure and rejected', async () => {
      client.payments.capture.mockResolvedValue(moneiPayment({ status: 'FAILED' }));
      const res = await service.capturePayment({
        payment: mockGetPaymentResult,
        amount: { centAmount: 1000, currencyCode: 'GBP' },
        merchantReference: 'ref',
      });
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({ transaction: expect.objectContaining({ type: 'Charge', state: 'Failure' }) }),
      );
      expect(res.outcome).toBe('rejected');
    });

    test('refund still in progress at MONEI is recorded as Refund/Pending and reported as received', async () => {
      client.payments.refund.mockResolvedValue(moneiPayment({ status: 'SUCCEEDED' }));
      const res = await service.refundPayment({
        payment: mockGetPaymentResult,
        amount: { centAmount: 500, currencyCode: 'GBP' },
        merchantReference: 'ref',
      });
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({ transaction: expect.objectContaining({ type: 'Refund', state: 'Pending' }) }),
      );
      expect(res.outcome).toBe('received');
    });

    test('a commercetools write error after a successful MONEI refund propagates instead of reporting a rejection', async () => {
      // MONEI already refunded; a "rejected" answer would invite a second refund.
      client.payments.refund.mockResolvedValue(moneiPayment({ status: 'REFUNDED' }));
      updateCtPayment.mockRejectedValue(new Error('ct down'));
      await expect(
        service.refundPayment({
          payment: mockGetPaymentResult,
          amount: { centAmount: 500, currencyCode: 'GBP' },
          merchantReference: 'ref',
        }),
      ).rejects.toThrow('ct down');
      expect(updateCtPayment).toHaveBeenCalledTimes(1);
      expect(updateCtPayment).not.toHaveBeenCalledWith(
        expect.objectContaining({ transaction: expect.objectContaining({ state: 'Failure' }) }),
      );
    });

    test('cancel releases the authorization', async () => {
      client.payments.cancel.mockResolvedValue(moneiPayment({ status: 'CANCELED' }));
      const res = await service.cancelPayment({ payment: mockGetPaymentResult });
      expect(client.payments.cancel).toHaveBeenCalledWith(mockGetPaymentResult.interfaceId, {});
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({ type: 'CancelAuthorization', state: 'Success' }),
        }),
      );
      expect(res.outcome).toBe('approved');
    });

    test('a payment without interfaceId cannot be modified', async () => {
      const noInterface = { ...mockGetPaymentResult, interfaceId: undefined } as Payment;
      await expect(service.cancelPayment({ payment: noInterface })).rejects.toThrow(/interfaceId/);
    });
  });

  describe('applyMoneiPayment (webhook / poll)', () => {
    const pendingCtPayment: Payment = {
      ...mockGetPaymentResultWithoutTransactions,
      interfaceId: 'mp_1',
      amountPlanned: { type: 'centPrecision', centAmount: 150000, currencyCode: 'EUR', fractionDigits: 2 },
      transactions: [
        {
          id: 't1',
          type: 'Charge',
          state: 'Pending',
          amount: { type: 'centPrecision', centAmount: 150000, currencyCode: 'EUR', fractionDigits: 2 },
        },
      ],
    };

    test('SUCCEEDED moves the CT Payment to Charge/Success, looked up by interfaceId', async () => {
      const find = vi
        .spyOn(paymentSDK.ctPaymentService, 'findPaymentsByInterfaceId')
        .mockResolvedValue([pendingCtPayment]);
      const res = await service.applyMoneiPayment(moneiPayment({ status: 'SUCCEEDED' }));
      expect(find).toHaveBeenCalledWith({ interfaceId: 'mp_1' });
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          id: pendingCtPayment.id,
          transaction: expect.objectContaining({ type: 'Charge', state: 'Success', interactionId: 'mp_1' }),
        }),
      );
      expect(res).toEqual({ ctPaymentId: pendingCtPayment.id, applied: true });
    });

    test('is idempotent: a state already on the Payment is not added twice', async () => {
      vi.spyOn(paymentSDK.ctPaymentService, 'findPaymentsByInterfaceId').mockResolvedValue([
        { ...pendingCtPayment, transactions: [{ ...pendingCtPayment.transactions[0], state: 'Success' }] },
      ]);
      const res = await service.applyMoneiPayment(moneiPayment({ status: 'SUCCEEDED' }));
      expect(updateCtPayment).not.toHaveBeenCalled();
      expect(res.applied).toBe(false);
    });

    test('falls back to orderId (= CT payment id) when interfaceId lookup finds nothing', async () => {
      vi.spyOn(paymentSDK.ctPaymentService, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      const get = vi.spyOn(paymentSDK.ctPaymentService, 'getPayment').mockResolvedValue(pendingCtPayment);
      const res = await service.applyMoneiPayment(moneiPayment({ status: 'FAILED', orderId: pendingCtPayment.id }));
      expect(get).toHaveBeenCalledWith({ id: pendingCtPayment.id });
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({ transaction: expect.objectContaining({ type: 'Charge', state: 'Failure' }) }),
      );
      expect(res.applied).toBe(true);
    });

    test('unknown payments are acknowledged without touching commercetools', async () => {
      vi.spyOn(paymentSDK.ctPaymentService, 'findPaymentsByInterfaceId').mockResolvedValue([]);
      vi.spyOn(paymentSDK.ctPaymentService, 'getPayment').mockRejectedValue(new Error('404'));
      const res = await service.applyMoneiPayment(moneiPayment({ status: 'SUCCEEDED', orderId: 'nope' }));
      expect(updateCtPayment).not.toHaveBeenCalled();
      expect(res).toEqual({ applied: false });
    });

    test('partial refunds record only the delta not yet in commercetools', async () => {
      const paid: Payment = {
        ...pendingCtPayment,
        transactions: [
          { ...pendingCtPayment.transactions[0], state: 'Success' },
          {
            id: 't2',
            type: 'Refund',
            state: 'Success',
            amount: { type: 'centPrecision', centAmount: 20000, currencyCode: 'EUR', fractionDigits: 2 },
          },
        ],
      };
      vi.spyOn(paymentSDK.ctPaymentService, 'findPaymentsByInterfaceId').mockResolvedValue([paid]);
      await service.applyMoneiPayment(moneiPayment({ status: 'PARTIALLY_REFUNDED', refundedAmount: 50000 }));
      expect(updateCtPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          transaction: expect.objectContaining({
            type: 'Refund',
            state: 'Success',
            amount: { centAmount: 30000, currencyCode: 'EUR' },
          }),
        }),
      );
    });

    test('PAID_OUT is ignored', async () => {
      vi.spyOn(paymentSDK.ctPaymentService, 'findPaymentsByInterfaceId').mockResolvedValue([pendingCtPayment]);
      const res = await service.applyMoneiPayment(moneiPayment({ status: 'PAID_OUT' }));
      expect(updateCtPayment).not.toHaveBeenCalled();
      expect(res.applied).toBe(false);
    });
  });

  describe('getPaymentStatus', () => {
    const cartWith = (paymentId: string) =>
      ({
        ...mockGetCartResult(),
        paymentInfo: { payments: [{ typeId: 'payment', id: paymentId }] },
      }) as ReturnType<typeof mockGetCartResult>;

    test('syncs a payment attached to the session cart', async () => {
      vi.spyOn(paymentSDK.ctCartService, 'getCart').mockResolvedValue(cartWith(mockGetPaymentResult.id));
      vi.spyOn(paymentSDK.ctPaymentService, 'getPayment').mockResolvedValue(mockGetPaymentResult);
      client.payments.get.mockResolvedValue(moneiPayment({ id: 'mp_1', status: 'SUCCEEDED' }));
      await expect(service.getPaymentStatus(mockGetPaymentResult.id)).resolves.toEqual({
        moneiPaymentId: 'mp_1',
        status: 'SUCCEEDED',
      });
    });

    test('refuses a payment that is not on the session cart, without calling MONEI', async () => {
      // A shopper session must not read or sync another shopper's payment by guessing its id.
      vi.spyOn(paymentSDK.ctCartService, 'getCart').mockResolvedValue(cartWith('other-payment'));
      const getCtPayment = vi.spyOn(paymentSDK.ctPaymentService, 'getPayment');
      await expect(service.getPaymentStatus(mockGetPaymentResult.id)).rejects.toThrow();
      expect(getCtPayment).not.toHaveBeenCalled();
      expect(client.payments.get).not.toHaveBeenCalled();
    });
  });

  describe('getPaymentAmount', () => {
    test('reads the display amount from the current session cart', async () => {
      const cart = mockGetCartResult();
      vi.mocked(paymentSDK.ctCartService.getCart).mockResolvedValueOnce(cart);
      await expect(service.getPaymentAmount()).resolves.toEqual({
        centAmount: 150000,
        currencyCode: 'EUR',
        fractionDigits: 2,
      });
      expect(paymentSDK.ctCartService.getCart).toHaveBeenCalledWith({ id: 'cart-1' });
      expect(paymentSDK.ctCartService.getPaymentAmount).toHaveBeenCalledWith({ cart });
    });
  });

  describe('operations', () => {
    test('reports a configured key as DOWN when MONEI refuses it with 401', async () => {
      const project = Config.config.projectKey;
      vi.spyOn(paymentSDK.ctAuthorizationService, 'getAccessToken').mockResolvedValue({
        access_token: 'test-token',
        token_type: 'Bearer',
        expires_in: 300,
        scope: ['manage_orders', 'manage_payments', 'view_sessions', 'introspect_oauth_tokens']
          .map((scope) => `${scope}:${project}`)
          .join(' '),
      });
      client.paymentMethods.getAllowed.mockRejectedValue(
        new ApiException({
          status: 'ERROR',
          statusCode: 401,
          message: 'Unauthorized',
          requestId: '',
          requestTime: '',
        }),
      );

      await expect(service.status()).resolves.toMatchObject({
        status: 'Partially Available',
        checks: [
          { name: 'commercetools permissions', status: 'UP' },
          { name: 'MONEI API', status: 'DOWN', details: { statusCode: 401 } },
        ],
      });
    });

    test('config exposes the account id and environment, never the API key', async () => {
      vi.spyOn(paymentSDK.ctCartService, 'getCart').mockResolvedValue(mockGetCartResult());
      const cfg = await service.config();
      expect(cfg).toMatchObject({ clientKey: originalConfig.moneiAccountId, environment: 'test' });
      expect(JSON.stringify(cfg)).not.toContain('pk_test_key');
    });

    test('supported components follow MONEI_METHODS', async () => {
      const components = await service.getSupportedPaymentComponents();
      expect(components.components.map((c) => c.type)).toEqual(['bizum', 'card', 'applePay']);
      expect(components.dropins).toEqual([{ type: 'embedded' }]);
    });
  });
});
