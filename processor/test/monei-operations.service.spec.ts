import { ApiException, Monei } from '@monei-js/node-sdk';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Mocked } from 'vitest';
import * as Config from '../src/config/config';
import * as FastifyContext from '../src/libs/fastify/context/context';
import { paymentSDK } from '../src/payment-sdk';
import { MoneiPaymentService } from '../src/services/monei-payment.service';
import { mockGetCartResult } from './utils/mock-cart-data';

const originalConfig = { ...Config.config };
const baseConfig = {
  moneiMethods: new Map([
    ['bizum', 'onsite'],
    ['card', 'onsite'],
    ['paypal', 'onsite'],
    ['applePay', 'onsite'],
    ['mbway', 'hosted'],
    ['multibanco', 'hosted'],
  ]),
  connectServiceUrl: 'https://processor.example.com',
  merchantReturnUrl: 'https://shop.example.com/return',
  storedPaymentMethodsEnabled: false,
  moneiTransactionType: 'SALE',
} satisfies Partial<typeof Config.config>;

const fakeClient = () =>
  ({
    paymentMethods: {
      getAllowed: vi.fn<Monei['paymentMethods']['getAllowed']>(),
    },
  }) as unknown as Mocked<Monei>;

describe('Existing MONEI operations', () => {
  let client: Mocked<Monei>;
  let service: MoneiPaymentService;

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
        scope: [
          'manage_orders',
          'manage_payments',
          'manage_payment_methods',
          'manage_types',
          'view_customers',
          'view_sessions',
          'introspect_oauth_tokens',
        ]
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

    test('component discovery includes the configured hosted-only methods', async () => {
      const components = await service.getSupportedPaymentComponents();
      expect(components.components.map((c) => c.type)).toEqual([
        'bizum',
        'card',
        'paypal',
        'applePay',
        'mbway',
        'multibanco',
      ]);
      expect(components.dropins).toEqual([{ type: 'embedded' }]);
    });
  });
});
