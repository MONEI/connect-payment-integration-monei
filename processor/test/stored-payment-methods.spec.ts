import { SessionHeaderAuthenticationHook } from '@commercetools/connect-payments-sdk';
import type {
  CustomObjectDraft,
  Payment,
  PaymentMethod,
  PaymentMethodPagedQueryResponse,
} from '@commercetools/platform-sdk';
import { ApiException, Monei } from '@monei-js/node-sdk';
import Fastify, { FastifyInstance } from 'fastify';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as config from '../src/config/config';
import * as context from '../src/libs/fastify/context/context';
import { errorHandler } from '../src/libs/fastify/error-handler';
import { log } from '../src/libs/logger';
import * as moneiClient from '../src/libs/monei';
import { paymentSDK } from '../src/payment-sdk';
import { paymentRoutes } from '../src/routes/monei-payment.route';
import { webhookRoutes } from '../src/routes/monei-webhook.route';
import { MoneiPaymentService } from '../src/services/monei-payment.service';
import { mockGetCartResult } from './utils/mock-cart-data';
import { mockGetPaymentResultWithoutTransactions } from './utils/mock-payment-results';

const apiKey = 'pk_test_example';
const customerId = 'ct-buyer';
const otherCustomerId = 'ct-other-buyer';
const moneiCustomerId = 'monei-buyer';
const token = 'example-server-only-token';
const account = config.config.moneiAccountId;
const interfaceAccount = `${account}:test`;
const cardId = '2a0a297b-cda6-4148-909e-773056649cdd';
const paymentId = 'ct-payment';
const moneiPaymentId = 'monei-payment';
const hookKey = `hook-${customerId}-save-card`;
const markerKey = `monei-hooks/${paymentId}-save-card`;
const customFields = { brand: 'visa', lastFour: '4422', expiryMonth: 12, expiryYear: 2034 };
const savedCard: PaymentMethod = {
  id: cardId,
  version: 7,
  createdAt: '2026-12-01T10:00:00Z',
  lastModifiedAt: '2026-12-01T10:00:00Z',
  customer: { typeId: 'customer', id: customerId },
  paymentInterface: 'monei',
  interfaceAccount,
  method: 'card',
  paymentMethodStatus: 'Active',
  default: false,
  token: { value: token },
  custom: { type: { typeId: 'type', id: 'card-details-type' }, fields: customFields },
};
const firstPageOfCards = () =>
  Array.from({ length: 100 }, (_, index) => ({
    ...savedCard,
    id: `1a0a297b-cda6-4148-909e-${String(index).padStart(12, '0')}`,
    token: { value: `other-token-${index}` },
  }));
const payment: Payment = {
  ...mockGetPaymentResultWithoutTransactions,
  id: paymentId,
  interfaceId: moneiPaymentId,
  paymentMethodInfo: { method: 'card', paymentInterface: 'monei' },
  customer: { typeId: 'customer', id: customerId },
};
type MoneiPayment = Awaited<ReturnType<Monei['payments']['get']>>;
const success: MoneiPayment = {
  id: moneiPaymentId,
  orderId: paymentId,
  accountId: account,
  amount: payment.amountPlanned.centAmount,
  currency: payment.amountPlanned.currencyCode,
  status: 'SUCCEEDED',
  livemode: false,
  metadata: { ctPaymentId: paymentId, transactionType: 'SALE', saveCard: true },
  paymentToken: token,
  paymentMethod: {
    method: 'card',
    card: { brand: 'visa', last4: '4422', expiration: Date.UTC(2034, 11, 1) / 1000 },
  },
};

describe('saved card routes', () => {
  let app: FastifyInstance;
  let cart: ReturnType<typeof mockGetCartResult>;
  let cards: PaymentMethod[];
  const objects = new Map<string, { version: number; value: CustomObjectDraft['value'] }>();
  const mappingKey = `monei-customers/${customerId}`;
  const writeObject = vi.fn<(draft: CustomObjectDraft) => void>();
  const getCustomer = vi.fn();
  const monei = new Monei(apiKey);

  beforeEach(async () => {
    cart = { ...mockGetCartResult(), customerId };
    cards = [];
    objects.clear();
    objects.set(mappingKey, { version: 1, value: { [interfaceAccount]: moneiCustomerId } });
    writeObject.mockClear();
    writeObject.mockImplementation(({ container, key, version, value }) => {
      const objectKey = `${container}/${key}`;
      const currentVersion = objects.get(objectKey)?.version ?? 0;
      if (currentVersion !== version) {
        throw { statusCode: 409, body: { errors: [{ code: 'ConcurrentModification' }] } };
      }
      objects.set(objectKey, { version: currentVersion + 1, value });
    });
    getCustomer.mockReset().mockResolvedValue({ body: { id: customerId } });
    vi.spyOn(config, 'getConfig').mockReturnValue({
      ...config.config,
      moneiApiKey: apiKey,
      moneiMode: 'test',
      storedPaymentMethodsEnabled: true,
    });
    vi.spyOn(context, 'getCartIdFromContext').mockReturnValue(cart.id);
    vi.spyOn(moneiClient, 'getMoneiClient').mockReturnValue(monei);
    vi.spyOn(monei.payments, 'get').mockResolvedValue(success);
    vi.spyOn(monei.payments, 'create').mockResolvedValue({ ...success, status: 'PENDING' });
    vi.spyOn(monei.customers, 'create').mockRejectedValue(new Error('MONEI customer creation failed'));
    vi.spyOn(monei.customers, 'deletePaymentMethod').mockResolvedValue(undefined);
    vi.spyOn(log, 'debug').mockImplementation(() => undefined);
    vi.spyOn(log, 'error').mockImplementation(() => undefined);

    vi.spyOn(paymentSDK.ctCartService, 'getCart').mockImplementation(async () => cart);
    vi.spyOn(paymentSDK.ctCartService, 'getPaymentAmount').mockResolvedValue(payment.amountPlanned);
    vi.spyOn(paymentSDK.ctCartService, 'addPayment').mockImplementation(async () => cart);
    vi.spyOn(paymentSDK.ctPaymentService, 'createPayment').mockResolvedValue(payment);
    vi.spyOn(paymentSDK.ctPaymentService, 'findPaymentsByInterfaceId').mockResolvedValue([payment]);
    vi.spyOn(paymentSDK.ctAPI.payment, 'getPaymentById').mockResolvedValue(payment);
    vi.spyOn(paymentSDK.ctAPI.payment, 'updatePayment').mockResolvedValue(payment);

    const api = paymentSDK.ctAPI.paymentMethod;
    vi.spyOn(api, 'find').mockImplementation(async ({ queryString }) => {
      const results = cards.filter(
        (card) =>
          queryString.includes(`customer(id="${card.customer?.id}")`) &&
          queryString.includes(`paymentInterface="${card.paymentInterface}"`) &&
          queryString.includes(`interfaceAccount="${card.interfaceAccount}"`),
      );
      return {
        results: results.slice(0, 20),
        total: results.length,
        count: Math.min(results.length, 20),
        offset: 0,
        limit: 20,
      };
    });
    vi.spyOn(api, 'create').mockImplementation(async () => {
      cards.push(savedCard);
      return savedCard;
    });
    vi.spyOn(api, 'checkIfExistsByPredicate').mockImplementation(async ({ queryString }) =>
      cards.some(({ id, customer }) => queryString === `id="${id}" and customer(id="${customer?.id}")`),
    );
    vi.spyOn(api, 'delete').mockImplementation(async ({ id }) => {
      const index = cards.findIndex((card) => card.id === id);
      if (index === -1) throw { statusCode: 404 };
      return cards.splice(index, 1)[0];
    });
    const cardClient = {
      get: ({ queryArgs }: { queryArgs: Record<string, string | number | boolean> }) => ({
        execute: async () => {
          expect(queryArgs.where).toBe(
            'customer(id=:customerId) and paymentInterface=:paymentInterface and interfaceAccount=:interfaceAccount' +
              (queryArgs['var.lastId'] ? ' and id > :lastId' : ''),
          );
          expect(queryArgs.sort).toBe('id asc');
          const limit = Number(queryArgs.limit ?? 20);
          const results = cards
            .filter(
              (card) =>
                card.customer?.id === queryArgs['var.customerId'] &&
                card.paymentInterface === queryArgs['var.paymentInterface'] &&
                card.interfaceAccount === queryArgs['var.interfaceAccount'] &&
                card.id > String(queryArgs['var.lastId'] ?? ''),
            )
            .sort((a, b) => a.id.localeCompare(b.id))
            .slice(0, limit);
          const body: PaymentMethodPagedQueryResponse = { results, count: results.length, offset: 0, limit };
          return { body };
        },
      }),
      withId: ({ ID }: { ID: string }) => ({
        get: () => ({
          execute: async () => {
            const body = cards.find(({ id }) => id === ID);
            if (!body) throw { statusCode: 404 };
            return { body };
          },
        }),
      }),
    };
    vi.spyOn(paymentSDK.ctAPI.client, 'paymentMethods').mockReturnValue(
      cardClient as unknown as ReturnType<typeof paymentSDK.ctAPI.client.paymentMethods>,
    );
    vi.spyOn(paymentSDK.ctAPI.client, 'customers').mockReturnValue({
      withId: ({ ID }: { ID: string }) => {
        expect(ID).toBe(customerId);
        return { get: () => ({ execute: getCustomer }) };
      },
    } as unknown as ReturnType<typeof paymentSDK.ctAPI.client.customers>);

    const customObjects = {
      post: ({ body }: { body: CustomObjectDraft }) => ({
        execute: async () => {
          writeObject(body);
          return { body: objects.get(`${body.container}/${body.key}`) };
        },
      }),
      withContainerAndKey: ({ container, key }: { container: string; key: string }) => ({
        delete: () => ({
          execute: async () => {
            if (!objects.delete(`${container}/${key}`)) throw { statusCode: 404 };
          },
        }),
        get: () => ({
          execute: async () => {
            const body = objects.get(`${container}/${key}`);
            if (!body) throw { statusCode: 404 };
            return { body };
          },
        }),
      }),
    };
    vi.spyOn(paymentSDK.ctAPI.client, 'customObjects').mockReturnValue(
      customObjects as unknown as ReturnType<typeof paymentSDK.ctAPI.client.customObjects>,
    );

    const paymentService = new MoneiPaymentService({
      ctCartService: paymentSDK.ctCartService,
      ctPaymentService: paymentSDK.ctPaymentService,
      ctPaymentMethodService: paymentSDK.ctPaymentMethodService,
      ctRecurringPaymentJobService: paymentSDK.ctRecurringPaymentJobService,
      moneiClient: monei,
    });
    const sessionHeaderAuthHook = { authenticate: () => async () => {} } as unknown as SessionHeaderAuthenticationHook;
    app = Fastify();
    app.setErrorHandler(errorHandler);
    await app.register(paymentRoutes, { paymentService, sessionHeaderAuthHook });
    await app.register(webhookRoutes, { paymentService });
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  function createPayment(options: { storePaymentMethod?: boolean; storedPaymentMethodId?: string } = {}) {
    return app.inject({ method: 'POST', url: '/payments', payload: { method: 'card', ...options } });
  }

  async function callback() {
    const payload = JSON.stringify({ id: moneiPaymentId });
    const timestamp = 1700000000;
    const signature = createHmac('sha256', apiKey).update(`${timestamp}.${payload}`).digest('hex');
    return app.inject({
      method: 'POST',
      url: '/webhooks/monei',
      payload,
      headers: { 'content-type': 'application/json', 'monei-signature': `t=${timestamp},v1=${signature}` },
    });
  }

  async function listCards() {
    const response = await app.inject({ method: 'GET', url: '/stored-payment-methods' });
    expect(response.statusCode).toBe(200);
    return response.json().storedPaymentMethods;
  }

  test('a buyer cannot charge another buyer’s card by guessing the stored method ID', async () => {
    cards = [{ ...savedCard, customer: { typeId: 'customer', id: otherCustomerId } }];
    const response = await createPayment({ storedPaymentMethodId: cardId });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'refused' });
    expect(paymentSDK.ctPaymentService.createPayment).not.toHaveBeenCalled();
    expect(monei.payments.create).not.toHaveBeenCalled();
  });

  test('deleting another buyer’s card returns 404 before deleting the CT method or MONEI token', async () => {
    cards = [{ ...savedCard, customer: { typeId: 'customer', id: otherCustomerId } }];

    const response = await app.inject({ method: 'DELETE', url: `/stored-payment-methods/${cardId}` });

    expect(response.statusCode).toBe(404);
    expect(paymentSDK.ctAPI.paymentMethod.delete).not.toHaveBeenCalled();
    expect(monei.customers.deletePaymentMethod).not.toHaveBeenCalled();
  });

  test('a failed callback save returns 500 and a retry creates exactly one stored card', async () => {
    const createCard = vi.mocked(paymentSDK.ctAPI.paymentMethod.create);
    createCard.mockRejectedValueOnce(new Error('Temporary CT write failure'));
    vi.mocked(monei.payments.get).mockResolvedValue({ ...success, status: 'AUTHORIZED' });

    expect((await callback()).statusCode).toBe(500);
    expect(objects.get(`monei-leases/${hookKey}`)?.value.expiresAt).toBe(0);
    expect((await callback()).statusCode).toBe(200);
    expect((await callback()).statusCode).toBe(200);
    expect(cards).toHaveLength(1);
    expect(createCard).toHaveBeenCalledTimes(2);
  });

  test('a held hook lease prevents two concurrent callbacks from creating duplicate cards', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const createCard = vi.mocked(paymentSDK.ctAPI.paymentMethod.create);
    createCard.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      cards.push(savedCard);
      return savedCard;
    });

    const first = callback();
    await entered.promise;
    try {
      expect((await callback()).statusCode).toBe(500);
      expect(createCard).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
    }
    expect((await first).statusCode).toBe(200);
    expect((await callback()).statusCode).toBe(200);
    expect(cards).toHaveLength(1);
    expect(createCard).toHaveBeenCalledTimes(1);
  });

  test('capture does not restore a saved card deleted after authorization', async () => {
    const metadata = { ...success.metadata, transactionType: 'AUTH' };
    const authorized: Payment = {
      ...payment,
      version: payment.version + 1,
      transactions: [
        {
          id: 'auth-transaction',
          type: 'Authorization',
          state: 'Success',
          amount: payment.amountPlanned,
          interactionId: moneiPaymentId,
          interfaceId: moneiPaymentId,
        },
      ],
    };
    vi.mocked(paymentSDK.ctAPI.payment.updatePayment).mockResolvedValueOnce(authorized);
    vi.mocked(monei.payments.get).mockResolvedValue({ ...success, status: 'AUTHORIZED', metadata });
    expect((await callback()).statusCode).toBe(200);
    expect(cards).toEqual([savedCard]);
    expect((await app.inject({ method: 'DELETE', url: `/stored-payment-methods/${cardId}` })).statusCode).toBe(200);

    vi.mocked(paymentSDK.ctAPI.payment.getPaymentById).mockResolvedValue(authorized);
    vi.mocked(monei.payments.get).mockResolvedValue({ ...success, metadata });
    expect((await callback()).statusCode).toBe(200);
    expect(await listCards()).toEqual([]);
    expect(paymentSDK.ctAPI.paymentMethod.create).toHaveBeenCalledTimes(1);
  });

  test('a callback after commercetools customer deletion acknowledges without saving a card', async () => {
    getCustomer.mockRejectedValue({ statusCode: 404 });

    expect((await callback()).statusCode).toBe(200);
    expect(paymentSDK.ctAPI.paymentMethod.create).not.toHaveBeenCalled();
  });

  test('contract 5: an absent MONEI token cannot block the prior CT delete or clear the buyer mapping', async () => {
    cards = [savedCard];
    vi.mocked(monei.customers.deletePaymentMethod).mockImplementation(async () => {
      expect(cards).toHaveLength(0);
      throw new ApiException({
        status: 'ERROR',
        statusCode: 404,
        message: 'Not found',
        requestId: '',
        requestTime: '',
      });
    });

    const response = await app.inject({ method: 'DELETE', url: `/stored-payment-methods/${cardId}` });

    expect(response.statusCode).toBe(200);
    expect(paymentSDK.ctAPI.paymentMethod.delete).toHaveBeenCalledExactlyOnceWith({ id: cardId, version: 7 });
    expect(paymentSDK.ctAPI.paymentMethod.delete).toHaveBeenCalledBefore(monei.customers.deletePaymentMethod);
    expect(monei.customers.deletePaymentMethod).toHaveBeenCalledExactlyOnceWith(
      moneiCustomerId,
      token,
      expect.any(Object),
    );
    expect(log.debug).toHaveBeenCalledWith(
      '[MONEI Customers] Payment method already absent at MONEI',
      expect.objectContaining({ moneiCustomerId, accountId: account, mode: 'test' }),
    );
    expect(await listCards()).toEqual([]);
    expect(objects.get(mappingKey)).toEqual({ version: 1, value: { [interfaceAccount]: moneiCustomerId } });
  });

  test('a guest cannot request a reusable card token', async () => {
    cart = { ...cart, customerId: undefined, anonymousId: 'guest' };

    const response = await createPayment({ storePaymentMethod: true });

    expect(response.statusCode).toBe(400);
    expect(monei.payments.create).not.toHaveBeenCalled();
    expect(paymentSDK.ctAPI.paymentMethod.create).not.toHaveBeenCalled();
  });

  test('a signed-in buyer who omits consent neither generates a token nor saves a card on callback', async () => {
    expect((await createPayment()).statusCode).toBe(200);
    const [request] = vi.mocked(monei.payments.create).mock.calls[0];
    expect(request).not.toHaveProperty('generatePaymentToken');
    expect(request.metadata).not.toHaveProperty('saveCard');
    vi.mocked(monei.payments.get).mockResolvedValue({ ...success, metadata: request.metadata });

    expect((await callback()).statusCode).toBe(200);
    expect(objects.has(`monei-leases/${hookKey}`)).toBe(false);
    expect(paymentSDK.ctAPI.paymentMethod.create).not.toHaveBeenCalled();
  });

  test('a stale customer retry drops the customer ID, token request and save-card metadata', async () => {
    vi.mocked(monei.payments.create).mockRejectedValueOnce(
      new ApiException({
        status: 'ERROR',
        statusCode: 404,
        message: 'Customer not found',
        requestId: '',
        requestTime: '',
      }),
    );

    expect((await createPayment({ storePaymentMethod: true })).statusCode).toBe(200);
    expect(monei.payments.create).toHaveBeenCalledTimes(2);
    const [first, retry] = vi.mocked(monei.payments.create).mock.calls.map(([request]) => request);
    expect(first).toMatchObject({
      customerId: moneiCustomerId,
      generatePaymentToken: true,
      metadata: { saveCard: true },
    });
    expect(retry).not.toHaveProperty('customerId');
    expect(retry).not.toHaveProperty('generatePaymentToken');
    expect(retry.metadata).toEqual({ ctPaymentId: paymentId, transactionType: 'SALE' });
  });

  // Bug: cards whose tokens died with the stale MONEI customer stayed in checkout and always failed.
  test('a stale customer retry retires the buyer’s saved cards for this account', async () => {
    const otherAccountCard = { ...savedCard, id: 'b0a297b-other-account', interfaceAccount: `${account}:live` };
    cards = [savedCard, otherAccountCard];
    vi.mocked(monei.payments.create).mockRejectedValueOnce(
      new ApiException({
        status: 'ERROR',
        statusCode: 404,
        message: 'Customer not found',
        requestId: '',
        requestTime: '',
      }),
    );

    expect((await createPayment()).statusCode).toBe(200);
    expect(cards).toEqual([otherAccountCard]);
  });

  test('failed customer linkage still permits payment without requesting a reusable token', async () => {
    objects.delete(mappingKey);

    expect((await createPayment({ storePaymentMethod: true })).statusCode).toBe(200);
    expect(monei.customers.create).toHaveBeenCalledOnce();
    const [request] = vi.mocked(monei.payments.create).mock.calls[0];
    expect(request).not.toHaveProperty('customerId');
    expect(request).not.toHaveProperty('generatePaymentToken');
    expect(request.metadata).not.toHaveProperty('saveCard');
  });

  test('a callback replay marks the hook done when its token is already saved beyond the first page', async () => {
    cards = [...firstPageOfCards(), savedCard];

    expect((await callback()).statusCode).toBe(200);
    expect(paymentSDK.ctAPI.paymentMethod.create).not.toHaveBeenCalled();
    expect(objects.has(markerKey)).toBe(true);
  });

  test('saving without an account-and-mode suffix would expose test cards in live checkout', async () => {
    expect((await createPayment({ storePaymentMethod: true })).statusCode).toBe(200);
    expect(monei.payments.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ generatePaymentToken: true, metadata: expect.objectContaining({ saveCard: true }) }),
      expect.any(Object),
    );
    expect((await callback()).statusCode).toBe(200);
    expect(paymentSDK.ctAPI.paymentMethod.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        method: 'card',
        interfaceAccount,
        token: { value: token },
        custom: { type: { typeId: 'type', key: 'commercetools-checkout-card-details' }, fields: customFields },
      }),
    );
    expect(await listCards()).toHaveLength(1);

    vi.mocked(config.getConfig).mockReturnValue({ ...config.getConfig(), moneiMode: 'live' });
    expect(await listCards()).toEqual([]);
  });

  test('the list exposes display fields without leaking the reusable payment token', async () => {
    cards = [savedCard];

    expect(await listCards()).toEqual([
      {
        id: cardId,
        type: 'card',
        isDefault: false,
        createdAt: savedCard.createdAt,
        displayOptions: { brand: { key: 'visa' }, endDigits: '4422', expiryMonth: 12, expiryYear: 2034 },
      },
    ]);
  });

  test('a card beyond the first page can be listed, charged and deleted', async () => {
    cards = [...firstPageOfCards(), savedCard];

    expect.soft(await listCards()).toEqual(expect.arrayContaining([expect.objectContaining({ id: cardId })]));
    expect.soft((await createPayment({ storedPaymentMethodId: cardId })).statusCode).toBe(200);
    expect
      .soft(monei.payments.create)
      .toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ paymentToken: token }), expect.any(Object));
    expect
      .soft((await app.inject({ method: 'DELETE', url: `/stored-payment-methods/${cardId}` })).statusCode)
      .toBe(200);
    expect.soft(cards.map(({ id }) => id)).not.toContain(cardId);
    expect(monei.customers.deletePaymentMethod).toHaveBeenCalledExactlyOnceWith(
      moneiCustomerId,
      token,
      expect.any(Object),
    );
  });
});
