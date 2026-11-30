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
import { mockGetPaymentResult } from './utils/mock-payment-results';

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

describe('Existing MONEI operations', () => {
  let client: Mocked<Monei>;
  let service: MoneiPaymentService;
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

    test('supported components follow MONEI_METHODS', async () => {
      const components = await service.getSupportedPaymentComponents();
      expect(components.components.map((c) => c.type)).toEqual(['bizum', 'card', 'applePay']);
      expect(components.dropins).toEqual([{ type: 'embedded' }]);
    });
  });
});
