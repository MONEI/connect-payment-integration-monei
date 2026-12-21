import { createHmac } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { CustomObjectDraft, Payment, PaymentDraft, PaymentUpdateAction } from '@commercetools/platform-sdk';
import type { CreatePaymentRequest, Payment as MoneiPayment, RecurringPaymentRequest } from '@monei-js/node-sdk';
import { mockGetCartResult } from './utils/mock-cart-data';

const cartId = 'c0a00000-0000-4000-8000-000000000001';
const customerId = 'c0a00000-0000-4000-8000-000000000002';
const methodId = 'c0a00000-0000-4000-8000-000000000003';
const ctPaymentId = 'c0a00000-0000-4000-8000-000000000004';
const checkoutTransactionItemId = 'c0a00000-0000-4000-8000-000000000005';
const account = 'c0a00000-0000-4000-8000-000000000006';
const token = 'example-saved-token';
const pspId = 'monei-payment';
const apiKey = 'pk_test_example';
const ct = 'https://platform.example.test/project';
const auth = 'https://auth.example.test';
const checkout = 'https://checkout.example.test/project/recurring-payment-jobs';
const monei = 'https://monei.example.test/v1';
const objects = new Map<string, { version: number; value: unknown }>();
const sequenceKey = `monei-sequences/${methodId}`;
const recordKey = `monei-recurring-tx/${checkoutTransactionItemId}`;
const jobMarker = `monei-hooks/${ctPaymentId}-recurring-job`;
const saveMarker = `monei-hooks/${ctPaymentId}-save-card`;
const leaseKey = `monei-leases/rtx-${checkoutTransactionItemId}`;
const amount = { centAmount: 100, currencyCode: 'EUR', fractionDigits: 2, type: 'centPrecision' } as const;

let app: FastifyInstance;
let cart: ReturnType<typeof mockGetCartResult>;
let payment: Payment | undefined;
let nextPaymentId: string;
let snapshot: MoneiPayment;
let savedCard: typeof cardDraft | undefined;
let job: { id: string } | undefined;
const cardDraft = {
  id: methodId,
  version: 1,
  customer: { typeId: 'customer', id: customerId },
  paymentInterface: 'monei',
  interfaceAccount: `${account}:test`,
  paymentMethodStatus: 'Active',
  method: 'card',
  token: { value: token },
};
const create = vi.fn<(draft: CreatePaymentRequest) => Response>();
const charge = vi.fn<(sequence: string, draft: RecurringPaymentRequest) => Response | Promise<Response>>();
const postJob = vi.fn<(body: unknown) => Response>();
const getJob = vi.fn<() => Response>();
const storeObject = vi.fn<(draft: CustomObjectDraft) => Response>();
const deleteCard = vi.fn<() => Response>();

function fail(status: number, code: string, message = code) {
  return HttpResponse.json({ statusCode: status, message, errors: [{ code, message }] }, { status });
}

function updatePayment(actions: PaymentUpdateAction[], current: Payment): Payment {
  let updated = { ...current, version: current.version + 1 };
  for (const action of actions) {
    switch (action.action) {
      case 'setInterfaceId':
        updated = { ...updated, interfaceId: action.interfaceId };
        break;
      case 'addTransaction':
        updated.transactions = [...updated.transactions, { ...action.transaction, id: 'charge-row' }];
        break;
      case 'changeTransactionState':
        updated.transactions = updated.transactions.map((row) =>
          row.id === action.transactionId ? { ...row, state: action.state } : row,
        );
        break;
      default:
        throw new Error(`Unexpected payment update ${action.action}`);
    }
  }
  return updated;
}

const server = setupServer(
  http.post(`${auth}/oauth/token`, () =>
    HttpResponse.json({ access_token: 'api-token', expires_in: 600, token_type: 'Bearer' }),
  ),
  http.post(`${auth}/oauth/introspect`, () =>
    HttpResponse.json({ active: true, scope: 'manage_checkout_transactions:project' }),
  ),
  http.get('https://session.example.test/project/sessions/shopper', () =>
    HttpResponse.json({ state: 'ACTIVE', activeCart: { cartRef: { id: cartId } } }),
  ),
  http.get('https://session.example.test/project/sessions/checkout-shopper', () =>
    HttpResponse.json({
      state: 'ACTIVE',
      activeCart: { cartRef: { id: cartId } },
      metadata: { checkoutTransactionItemId },
    }),
  ),
  http.get(`${ct}/carts/:id`, ({ request, params }) => {
    if (params.id !== cart.id) return fail(404, 'ResourceNotFound');
    const expansions = new URL(request.url).searchParams.getAll('expand');
    return HttpResponse.json({
      ...cart,
      customLineItems: cart.customLineItems.map((item) =>
        item.recurrenceInfo && expansions.includes('customLineItems[*].recurrenceInfo.recurrencePolicy')
          ? {
              ...item,
              recurrenceInfo: {
                ...item.recurrenceInfo,
                recurrencePolicy: {
                  ...item.recurrenceInfo.recurrencePolicy,
                  obj: { schedule: { type: 'standard', intervalUnit: 'Weeks', value: 2 } },
                },
              },
            }
          : item,
      ),
    });
  }),
  http.get(`${ct}/carts`, ({ request }) => {
    const where = new URL(request.url).searchParams.get('where') ?? '';
    const results = cart.paymentInfo?.payments.some(({ id }) => where.includes(id)) ? [cart] : [];
    return HttpResponse.json({ results, count: results.length });
  }),
  http.post(`${ct}/carts/:id`, async ({ request, params }) => {
    if (params.id !== cart.id) return fail(404, 'ResourceNotFound');
    const body = (await request.json()) as { actions: { payment: { id: string; typeId: 'payment' } }[] };
    cart = { ...cart, paymentInfo: { payments: [...(cart.paymentInfo?.payments ?? []), body.actions[0].payment] } };
    return HttpResponse.json(cart);
  }),
  http.get(`${ct}/customers/${customerId}`, () => HttpResponse.json({ id: customerId })),
  http.get(`${ct}/payment-methods`, ({ request }) => {
    const query = new URL(request.url).searchParams;
    return HttpResponse.json({
      results:
        savedCard &&
        (query.get('var.customerId') === savedCard.customer.id ||
          query.get('where')?.includes(`customer(id="${savedCard.customer.id}")`))
          ? [savedCard]
          : [],
    });
  }),
  http.head(`${ct}/payment-methods`, () => new HttpResponse(null, { status: savedCard ? 200 : 404 })),
  http.get(`${ct}/payment-methods/${methodId}`, () =>
    savedCard ? HttpResponse.json(savedCard) : fail(404, 'ResourceNotFound'),
  ),
  http.post(`${ct}/payment-methods`, async ({ request }) => {
    savedCard = { ...((await request.json()) as typeof cardDraft), id: methodId, version: 1 };
    return HttpResponse.json(savedCard, { status: 201 });
  }),
  http.delete(`${ct}/payment-methods/${methodId}`, () => deleteCard()),
  http.get(`${ct}/payments/:id`, ({ params }) =>
    payment && (params.id === payment.id || params.id === `key=${payment.key}`)
      ? HttpResponse.json(payment)
      : fail(404, 'ResourceNotFound'),
  ),
  http.get(`${ct}/payments`, ({ request }) => {
    const where = new URL(request.url).searchParams.get('where') ?? '';
    const results = payment?.interfaceId && where.includes(payment.interfaceId) ? [payment] : [];
    return HttpResponse.json({ results, count: results.length });
  }),
  http.post(`${ct}/payments`, async ({ request }) => {
    const draft = (await request.json()) as PaymentDraft;
    if (payment) return fail(400, 'DuplicateField');
    payment = { ...draft, id: nextPaymentId, version: 1, transactions: [] } as Payment;
    return HttpResponse.json(payment, { status: 201 });
  }),
  http.post(`${ct}/payments/:id`, async ({ request, params }) => {
    const { actions, version } = (await request.json()) as { actions: PaymentUpdateAction[]; version: number };
    if (!payment || params.id !== payment.id) return fail(404, 'ResourceNotFound');
    if (version !== payment.version) return fail(409, 'ConcurrentModification');
    payment = updatePayment(actions, payment);
    return HttpResponse.json(payment);
  }),
  http.get(`${ct}/custom-objects/:container/:key`, ({ params }) => {
    const object = objects.get(`${params.container}/${params.key}`);
    return object ? HttpResponse.json(object) : fail(404, 'ResourceNotFound');
  }),
  http.post(`${ct}/custom-objects`, async ({ request }) => storeObject((await request.json()) as CustomObjectDraft)),
  http.delete(`${ct}/custom-objects/:container/:key`, ({ params }) =>
    objects.delete(`${params.container}/${params.key}`) ? HttpResponse.json({}) : fail(404, 'ResourceNotFound'),
  ),
  http.post(`${monei}/payments`, async ({ request }) => create((await request.json()) as CreatePaymentRequest)),
  http.get(`${monei}/payments/${pspId}`, () => HttpResponse.json(snapshot)),
  http.post(`${monei}/payments/:sequence/recurring`, async ({ params, request }) =>
    charge(String(params.sequence), (await request.json()) as RecurringPaymentRequest),
  ),
  http.get(`${checkout}/key=${ctPaymentId}`, ({ request }) =>
    request.headers.get('authorization') === 'Bearer api-token' ? getJob() : fail(401, 'Unauthorized'),
  ),
  http.post(checkout, async ({ request }) => postJob(await request.json())),
);

beforeAll(async () => {
  server.listen({ onUnhandledRequest: 'error' });
  vi.stubEnv('LOGGER_LEVEL', 'silent');
  vi.stubEnv('CTP_PROJECT_KEY', 'project');
  vi.stubEnv('CTP_API_URL', 'https://platform.example.test');
  vi.stubEnv('CTP_AUTH_URL', auth);
  vi.stubEnv('CTP_CHECKOUT_URL', 'https://checkout.example.test');
  vi.stubEnv('CTP_SESSION_URL', 'https://session.example.test');
  vi.stubEnv('MONEI_API_URL', monei);
  vi.stubEnv('MONEI_ACCOUNT_ID', account);
  vi.stubEnv('MONEI_API_KEY', apiKey);
  vi.stubEnv('STORED_PAYMENT_METHODS_ENABLED', 'true');
  vi.stubEnv('MONEI_TRANSACTION_TYPE', 'AUTH');
  vi.stubEnv('CONNECT_SERVICE_URL', 'https://processor.example.test/');
  const { requestContextPlugin } = await import('../src/libs/fastify/context/context');
  const { errorHandler } = await import('../src/libs/fastify/error-handler');
  const { default: paymentPlugin } = await import('../src/server/plugins/monei-payment.plugin');
  const { default: operationsPlugin } = await import('../src/server/plugins/operation.plugin');
  app = Fastify();
  app.setErrorHandler(errorHandler);
  await app.register(requestContextPlugin);
  await app.register(paymentPlugin);
  await app.register(operationsPlugin);
});

beforeEach(() => {
  cart = {
    ...mockGetCartResult(),
    id: cartId,
    customerId,
    totalPrice: amount,
    cartState: 'Active',
    lineItems: [],
    customLineItems: [],
  };
  payment = undefined;
  nextPaymentId = ctPaymentId;
  snapshot = {
    id: pspId,
    orderId: ctPaymentId,
    status: 'SUCCEEDED',
    amount: 100,
    currency: 'EUR',
    accountId: account,
    livemode: false,
    paymentToken: token,
  };
  savedCard = undefined;
  job = undefined;
  objects.clear();
  objects.set(`monei-customers/${customerId}`, { version: 1, value: { [`${account}:test`]: 'monei-customer' } });
  create.mockReset().mockImplementation(({ metadata }) => {
    snapshot = { ...snapshot, metadata, sequenceId: 'new-sequence' };
    return HttpResponse.json({ ...snapshot, status: 'PENDING' });
  });
  charge.mockReset().mockImplementation((_sequence, { metadata, amount }) => {
    snapshot = { ...snapshot, metadata, amount: amount ?? 100 };
    return HttpResponse.json(snapshot);
  });
  getJob.mockReset().mockImplementation(() => (job ? HttpResponse.json(job) : fail(404, 'ResourceNotFound')));
  postJob.mockReset().mockImplementation(() => {
    job = { id: 'checkout-job' };
    return HttpResponse.json(job, { status: 201 });
  });
  storeObject.mockReset().mockImplementation(writeObject);
  deleteCard.mockReset().mockImplementation(() => {
    const deleted = savedCard;
    savedCard = undefined;
    return deleted ? HttpResponse.json(deleted) : fail(404, 'ResourceNotFound');
  });
});

afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  server.close();
  vi.unstubAllEnvs();
});

function writeObject({ container, key, version, value }: CustomObjectDraft) {
  const name = `${container}/${key}`;
  const current = objects.get(name)?.version ?? 0;
  if (version !== current) return fail(409, 'ConcurrentModification');
  const written = { version: current + 1, value };
  objects.set(name, written);
  return HttpResponse.json(written);
}

function setRecurringCart() {
  const [item] = mockGetCartResult().customLineItems;
  cart = {
    ...cart,
    customLineItems: [
      {
        ...item,
        recurrenceInfo: {
          recurrencePolicy: { typeId: 'recurrence-policy', id: 'fortnightly' },
          priceSelectionMode: 'Fixed',
        },
      },
    ],
  };
}

function setRenewalCard(sequenceId?: string, frequency?: number) {
  savedCard = cardDraft;
  if (sequenceId) objects.set(sequenceKey, { version: 1, value: { EUR: { sequenceId, frequency } } });
}

function pay(
  payload: Partial<{ storedPaymentMethodId: string; storePaymentMethod: boolean }> = {},
  sessionId = 'shopper',
) {
  return app.inject({
    method: 'POST',
    url: '/payments',
    headers: { 'x-session-id': sessionId },
    payload: { method: 'card', ...payload },
  });
}

function getPaymentConfig() {
  return app.inject({ method: 'GET', url: '/operations/config', headers: { 'x-session-id': 'shopper' } });
}

function renew() {
  return app.inject({
    method: 'POST',
    url: '/operations/transactions',
    headers: { authorization: 'Bearer checkout-token' },
    payload: { type: 'Recurring', cartId: cart.id, paymentMethodId: methodId, checkoutTransactionItemId },
  });
}

function callback() {
  const payload = JSON.stringify({ id: pspId });
  const timestamp = 1700000000;
  const signature = createHmac('sha256', apiKey).update(`${timestamp}.${payload}`).digest('hex');
  return app.inject({
    method: 'POST',
    url: '/webhooks/monei',
    payload,
    headers: { 'content-type': 'application/json', 'monei-signature': `t=${timestamp},v1=${signature}` },
  });
}

function expectCharge(state: 'Success' | 'Pending' | 'Failure') {
  expect(payment).toMatchObject({
    interfaceId: 'monei-payment',
    transactions: [
      {
        type: 'Charge',
        state,
        amount: { centAmount: 100, currencyCode: 'EUR' },
        interactionId: 'monei-payment',
        interfaceId: 'monei-payment',
      },
    ],
  });
}

it('uses SALE for the first recurring Checkout payment under AUTH, saves the card, and creates a keyed job after success', async () => {
  setRecurringCart();
  postJob.mockImplementationOnce((body) => {
    expect(objects.get(sequenceKey)?.value).toEqual({ EUR: { sequenceId: 'new-sequence', frequency: 14 } });
    expect(body).toEqual({
      key: 'c0a00000-0000-4000-8000-000000000004',
      originPayment: { typeId: 'payment', id: 'c0a00000-0000-4000-8000-000000000004' },
      paymentMethod: { typeId: 'payment-method', id: 'c0a00000-0000-4000-8000-000000000003' },
      status: { state: 'Initial' },
    });
    job = { id: 'checkout-job' };
    return HttpResponse.json(job, { status: 201 });
  });

  expect((await getPaymentConfig()).json()).toMatchObject({ methods: [{ method: 'card', transactionType: 'SALE' }] });
  expect((await pay({}, 'checkout-shopper')).statusCode).toBe(200);
  expect(create.mock.calls[0][0]).toMatchObject({
    transactionType: 'SALE',
    sequence: { type: 'recurring', recurring: { frequency: 14 } },
    generatePaymentToken: true,
    customerId: 'monei-customer',
    metadata: { saveCard: true },
  });
  expect((await callback()).statusCode).toBe(200);
  expect(savedCard).toMatchObject({ customer: { id: customerId }, token: { value: 'example-saved-token' } });
  expect(objects.get(jobMarker)?.value).toEqual({ jobId: 'checkout-job' });
  expect((await callback()).statusCode).toBe(200);
  expect(getJob).toHaveBeenCalledTimes(1);
  expect(postJob).toHaveBeenCalledTimes(1);
});

it('saves the card sequence for a storefront recurring payment without creating a Checkout job', async () => {
  setRecurringCart();

  expect((await pay()).statusCode).toBe(200);
  expect((await callback()).statusCode).toBe(200);
  expect(objects.get(sequenceKey)?.value).toEqual({ EUR: { sequenceId: 'new-sequence', frequency: 14 } });
  expect(postJob).not.toHaveBeenCalled();
});

it('keeps AUTH for an ordinary card payment without recurring parameters or a forced save', async () => {
  expect((await getPaymentConfig()).json()).toMatchObject({
    methods: expect.arrayContaining([expect.objectContaining({ method: 'card', transactionType: 'AUTH' })]),
  });
  expect((await pay()).statusCode).toBe(200);
  expect(create.mock.calls[0][0]).toHaveProperty('transactionType', 'AUTH');
  expect(create.mock.calls[0][0]).not.toHaveProperty('sequence');
  expect(create.mock.calls[0][0]).not.toHaveProperty('generatePaymentToken');
});

it('recovers the job by key after losing the marker write', async () => {
  setRecurringCart();
  storeObject.mockImplementation((draft) =>
    draft.key.endsWith('-recurring-job') &&
    draft.container === 'monei-hooks' &&
    !objects.has(jobMarker) &&
    getJob.mock.calls.length === 1
      ? fail(500, 'General')
      : writeObject(draft),
  );

  expect((await pay({}, 'checkout-shopper')).statusCode).toBe(200);
  expect((await callback()).statusCode).toBe(500);
  expect(objects.has(jobMarker)).toBe(false);
  expect((await callback()).statusCode).toBe(200);
  expect(objects.get(jobMarker)?.value).toEqual({ jobId: 'checkout-job' });
  expect(postJob).toHaveBeenCalledTimes(1);
});

it('recovers when a keyed POST reports a duplicate after the first lookup missed the job', async () => {
  setRecurringCart();
  postJob.mockImplementationOnce(() => {
    job = { id: 'racing-job' };
    return fail(400, 'DuplicateFieldWithConflictingResource');
  });

  expect((await pay({}, 'checkout-shopper')).statusCode).toBe(200);
  expect((await callback()).statusCode).toBe(200);
  expect(objects.get(jobMarker)?.value).toEqual({ jobId: 'racing-job' });
});

it('returns 500 if the Checkout job POST fails and no job can be found', async () => {
  setRecurringCart();
  postJob.mockReturnValueOnce(fail(503, 'General'));

  expect((await pay({}, 'checkout-shopper')).statusCode).toBe(200);
  expect((await callback()).statusCode).toBe(500);
  expect(getJob).toHaveBeenCalledTimes(2);
  expect(objects.has(jobMarker)).toBe(false);
});

it('reuses a saved card sequence whose minimum is shorter than the new cart interval', async () => {
  setRecurringCart();
  setRenewalCard('original-sequence', 7);

  expect((await pay({ storedPaymentMethodId: methodId }, 'checkout-shopper')).statusCode).toBe(200);
  expect(create.mock.calls[0][0]).toHaveProperty('paymentToken', 'example-saved-token');
  expect(create.mock.calls[0][0]).not.toHaveProperty('sequence');
  expect((await callback()).statusCode).toBe(200);
  expect(objects.get(sequenceKey)).toEqual({
    version: 1,
    value: { EUR: { sequenceId: 'original-sequence', frequency: 7 } },
  });
  expect(postJob).toHaveBeenCalledWith(
    expect.objectContaining({ paymentMethod: { typeId: 'payment-method', id: methodId } }),
  );
});

it('starts a USD sequence for a card with an EUR sequence and uses it for the USD renewal', async () => {
  setRecurringCart();
  cart.totalPrice = { ...amount, currencyCode: 'USD' };
  snapshot = { ...snapshot, currency: 'USD' };
  setRenewalCard('eur-sequence', 14);

  expect((await pay({ storedPaymentMethodId: methodId }, 'checkout-shopper')).statusCode).toBe(200);
  expect(create.mock.calls[0][0]).toMatchObject({
    currency: 'USD',
    paymentToken: 'example-saved-token',
    sequence: { type: 'recurring', recurring: { frequency: 14 } },
  });
  expect((await callback()).statusCode).toBe(200);
  expect(objects.get(sequenceKey)?.value).toEqual({
    EUR: { sequenceId: 'eur-sequence', frequency: 14 },
    USD: { sequenceId: 'new-sequence', frequency: 14 },
  });
  expect(objects.get(jobMarker)?.value).toEqual({ jobId: 'checkout-job' });

  cart = { ...cart, id: 'c0a00000-0000-4000-8000-000000000007', paymentInfo: undefined };
  payment = undefined;
  nextPaymentId = 'c0a00000-0000-4000-8000-000000000008';
  charge.mockImplementationOnce((sequence, { orderId, amount, metadata }) =>
    HttpResponse.json({
      ...snapshot,
      id: 'monei-usd-renewal',
      currency: sequence === 'new-sequence' ? 'USD' : 'EUR',
      orderId,
      amount,
      metadata,
    }),
  );

  const renewal = await renew();
  expect(charge).toHaveBeenCalledExactlyOnceWith('new-sequence', expect.objectContaining({ amount: 100 }));
  expect(renewal.json()).toEqual({
    paymentId: 'c0a00000-0000-4000-8000-000000000008',
    transactionStatus: { state: 'Completed', errors: [] },
  });
});

it('sends a saved token with a shorter sequence and replaces the mapping before creating the job', async () => {
  setRecurringCart();
  setRenewalCard('original-sequence', 28);
  postJob.mockImplementationOnce(() => {
    expect(objects.get(sequenceKey)).toEqual({
      version: 2,
      value: { EUR: { sequenceId: 'new-sequence', frequency: 14 } },
    });
    return HttpResponse.json({ id: 'checkout-job' }, { status: 201 });
  });

  expect((await pay({ storedPaymentMethodId: methodId }, 'checkout-shopper')).statusCode).toBe(200);
  expect(create.mock.calls[0][0]).toMatchObject({
    paymentToken: 'example-saved-token',
    sequence: { type: 'recurring', recurring: { frequency: 14 } },
  });
  expect((await callback()).statusCode).toBe(200);
  expect(objects.get(jobMarker)?.value).toEqual({ jobId: 'checkout-job' });
});

it('replaces an older mapping with a one-day minimum when its frequency is unknown', async () => {
  setRecurringCart();
  setRenewalCard('old-sequence');

  expect((await pay({ storedPaymentMethodId: methodId })).statusCode).toBe(200);
  expect(create.mock.calls[0][0]).toMatchObject({
    paymentToken: 'example-saved-token',
    sequence: { type: 'recurring', recurring: { frequency: 1 } },
  });
  expect((await callback()).statusCode).toBe(200);
  expect(objects.get(sequenceKey)).toEqual({
    version: 2,
    value: { EUR: { sequenceId: 'new-sequence', frequency: 1 } },
  });
});

it('keeps the shorter sequence when a different checkout updates the mapping during a callback', async () => {
  setRecurringCart();
  setRenewalCard('original-sequence', 28);
  storeObject.mockImplementation((draft) => {
    if (draft.container === 'monei-sequences' && draft.key === methodId && draft.version === 1) {
      objects.set(sequenceKey, { version: 2, value: { EUR: { sequenceId: 'weekly-sequence', frequency: 7 } } });
      return fail(409, 'ConcurrentModification');
    }
    return writeObject(draft);
  });

  expect((await pay({ storedPaymentMethodId: methodId }, 'checkout-shopper')).statusCode).toBe(200);
  expect((await callback()).statusCode).toBe(200);
  expect(objects.get(sequenceKey)).toEqual({
    version: 2,
    value: { EUR: { sequenceId: 'weekly-sequence', frequency: 7 } },
  });
  expect(objects.get(jobMarker)?.value).toEqual({ jobId: 'checkout-job' });
});

it('keeps an incoming Pending charge pending on replay and finishes it from the callback without running either success hook', async () => {
  setRecurringCart();
  setRenewalCard('sequence-1');
  charge.mockImplementationOnce((_sequence, { metadata }) => {
    snapshot = {
      ...snapshot,
      status: 'PENDING',
      metadata: { ...metadata, recurringFirstPayment: true, saveCard: true },
    };
    return HttpResponse.json(snapshot);
  });

  expect((await renew()).json()).toEqual({
    paymentId: ctPaymentId,
    transactionStatus: { state: 'Pending', errors: [] },
  });
  expectCharge('Pending');
  expect(objects.get(recordKey)?.value).toEqual({ ctPaymentId, state: 'Pending', moneiPaymentId: pspId });
  expect((await renew()).json()).toEqual({
    paymentId: ctPaymentId,
    transactionStatus: { state: 'Pending', errors: [] },
  });
  expect(charge).toHaveBeenCalledTimes(1);

  snapshot = { ...snapshot, status: 'SUCCEEDED' };
  expect((await callback()).statusCode).toBe(200);
  expectCharge('Success');
  expect(objects.get(recordKey)?.value).toEqual({ ctPaymentId, state: 'Completed', moneiPaymentId: pspId });
  expect(objects.has(saveMarker)).toBe(false);
  expect(postJob).not.toHaveBeenCalled();
});

it('settles a pending renewal that expires without a callback when Checkout retries', async () => {
  setRenewalCard('sequence-1');
  charge.mockImplementationOnce((_sequence, { metadata }) => {
    snapshot = { ...snapshot, status: 'PENDING', metadata };
    return HttpResponse.json(snapshot);
  });

  expect((await renew()).json()).toMatchObject({ transactionStatus: { state: 'Pending' } });
  snapshot = { ...snapshot, status: 'EXPIRED' };

  expect((await renew()).json()).toMatchObject({ paymentId: ctPaymentId, transactionStatus: { state: 'Failed' } });
  expectCharge('Failure');
  expect(objects.get(recordKey)?.value).toEqual({ ctPaymentId, state: 'Failed', moneiPaymentId: pspId });
  expect(charge).toHaveBeenCalledTimes(1);
});

it('settles the record of an earlier pending renewal when synchronizing its commercetools payment', async () => {
  setRenewalCard('sequence-1');
  charge.mockImplementationOnce((_sequence, { metadata }) => {
    snapshot = { ...snapshot, status: 'PENDING_PROCESSING', metadata };
    return HttpResponse.json(snapshot);
  });

  expect((await renew()).json()).toMatchObject({ transactionStatus: { state: 'Pending' } });
  snapshot = { ...snapshot, status: 'SUCCEEDED' };

  const synced = await app.inject({
    method: 'POST',
    url: `/payments/${ctPaymentId}/sync`,
    headers: { 'x-session-id': 'shopper' },
  });
  expect(synced.json()).toEqual({ status: 'SUCCEEDED', outcome: 'success' });
  expect(objects.get(recordKey)?.value).toEqual({ ctPaymentId, state: 'Completed', moneiPaymentId: pspId });
});

it('keeps the same renewal retryable until all four transient MONEI 4xx responses clear', async () => {
  setRenewalCard('sequence-1');
  for (const status of [408, 409, 425, 429]) {
    charge.mockReturnValueOnce(fail(status, 'Temporary rejection'));
    expect((await renew()).statusCode, `after MONEI returned ${status}`).toBe(500);
    expect(objects.get(recordKey)?.value).toMatchObject({ ctPaymentId, state: 'charging' });
    expect(payment?.transactions).toEqual([]);
  }
  expect((await renew()).json()).toMatchObject({ paymentId: ctPaymentId, transactionStatus: { state: 'Completed' } });
  expect(charge.mock.calls.map(([, { orderId }]) => orderId)).toEqual(Array(5).fill(ctPaymentId));
});

it('returns Failed with the MONEI rejection for an E999 4xx without adding a CT transaction', async () => {
  setRenewalCard('sequence-1');
  charge.mockReturnValueOnce(
    HttpResponse.json({ statusCode: 400, message: 'E999: Payment method unavailable' }, { status: 400 }),
  );

  const response = await renew();
  expect(response.statusCode).toBe(201);
  expect(response.json()).toEqual({
    paymentId: ctPaymentId,
    transactionStatus: {
      state: 'Failed',
      errors: [{ code: 'PaymentRejected', message: 'E999: Payment method unavailable' }],
    },
  });
  expect(payment?.transactions).toEqual([]);
});

it('records a failed MONEI payment with its transaction identifiers', async () => {
  setRenewalCard('sequence-1');
  snapshot = { ...snapshot, status: 'FAILED' };
  expect((await renew()).json()).toMatchObject({ transactionStatus: { state: 'Failed' } });
  expectCharge('Failure');
});

it('holds one active charge per Checkout transaction, then replays Completed on the now-paid cart after lease expiry', async () => {
  setRenewalCard('sequence-1');
  const called = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  charge.mockImplementationOnce(async (_sequence, { metadata }) => {
    called.resolve();
    await finish.promise;
    return HttpResponse.json({ ...snapshot, metadata });
  });

  const first = renew();
  try {
    await Promise.race([
      called.promise,
      first.then(({ body }) => {
        throw new Error(body);
      }),
    ]);
    expect((await renew()).json()).toEqual({ transactionStatus: { state: 'Pending', errors: [] } });
  } finally {
    finish.resolve();
  }
  expect((await first).json()).toEqual({
    paymentId: ctPaymentId,
    transactionStatus: { state: 'Completed', errors: [] },
  });
  expect(charge).toHaveBeenCalledExactlyOnceWith('sequence-1', {
    transactionType: 'SALE',
    orderId: ctPaymentId,
    amount: 100,
    callbackUrl: 'https://processor.example.test/webhooks/monei',
    metadata: { ctPaymentId, recurringCharge: true, checkoutTransactionItemId },
  });
  expectCharge('Success');
  expect(cart.paymentInfo?.payments.map(({ id }) => id)).toEqual([ctPaymentId]);
  expect(objects.get(leaseKey)?.value).toMatchObject({ expiresAt: 0 });
  // An operation that validates the amount before reading its record would reject the paid cart.
  expect((await renew()).json()).toEqual({
    paymentId: ctPaymentId,
    transactionStatus: { state: 'Completed', errors: [] },
  });
  expect(charge).toHaveBeenCalledTimes(1);
});

it.each([`The order "${ctPaymentId}" has already been paid`, 'The order is already being processed'])(
  'retries a charge with the same order id after a 5xx and reports Pending for a 400 with "%s"',
  async (message) => {
    setRenewalCard('sequence-1');
    charge.mockReturnValueOnce(fail(503, 'General')).mockReturnValueOnce(fail(400, 'BadRequestError', message));

    expect((await renew()).statusCode).toBe(500);
    expect(objects.get(recordKey)?.value).toMatchObject({ ctPaymentId, state: 'charging' });
    expect((await renew()).json()).toEqual({
      paymentId: ctPaymentId,
      transactionStatus: { state: 'Pending', errors: [] },
    });
    expect((await renew()).json()).toMatchObject({ paymentId: ctPaymentId, transactionStatus: { state: 'Pending' } });
    expect(charge.mock.calls.map(([, { orderId }]) => orderId)).toEqual([ctPaymentId, ctPaymentId]);
    expect(payment?.transactions).toEqual([]);
    expect(payment?.interfaceId).toBeUndefined();

    snapshot = { ...snapshot, metadata: { ctPaymentId, recurringCharge: true, checkoutTransactionItemId } };
    expect((await callback()).statusCode).toBe(200);
    expectCharge('Success');
    expect(objects.get(recordKey)?.value).toEqual({ ctPaymentId, state: 'Completed', moneiPaymentId: pspId });
  },
);

it('fails a retried charge on a definitive 400 after a 429 that created no payment', async () => {
  setRenewalCard('sequence-1');
  charge
    .mockReturnValueOnce(fail(429, 'TooManyRequests'))
    .mockReturnValueOnce(fail(400, 'BadRequestError', 'E999: Payment method unavailable'));

  expect((await renew()).statusCode).toBe(500);
  expect(objects.get(recordKey)?.value).toMatchObject({ ctPaymentId, state: 'charging' });
  expect((await renew()).json()).toEqual({
    paymentId: ctPaymentId,
    transactionStatus: {
      state: 'Failed',
      errors: [{ code: 'PaymentRejected', message: 'E999: Payment method unavailable' }],
    },
  });
  expect(objects.get(recordKey)?.value).toMatchObject({ ctPaymentId, state: 'Failed' });
});

it('preserves a final record when a callback wins the race against an earlier Pending response', async () => {
  setRenewalCard('sequence-1');
  charge.mockImplementationOnce(async (_sequence, { metadata }) => {
    snapshot = { ...snapshot, metadata };
    expect((await callback()).statusCode).toBe(200);
    return HttpResponse.json({ ...snapshot, status: 'PENDING' });
  });

  expect((await renew()).json()).toEqual({
    paymentId: ctPaymentId,
    transactionStatus: { state: 'Completed', errors: [] },
  });
  expectCharge('Success');
  expect(objects.get(recordKey)?.value).toEqual({ ctPaymentId, state: 'Completed', moneiPaymentId: pspId });
});

it('refuses another customer’s card without creating a payment', async () => {
  setRenewalCard('sequence-1');
  savedCard = { ...cardDraft, customer: { typeId: 'customer', id: 'other-shopper' } };
  expect((await renew()).statusCode).toBe(404);
  expect(payment).toBeUndefined();
  expect(charge).not.toHaveBeenCalled();
});

it('fails clearly when a saved card has no sequence', async () => {
  setRenewalCard();
  expect((await renew()).json()).toEqual({
    transactionStatus: {
      state: 'Failed',
      errors: [{ code: 'PaymentRejected', message: 'The saved card has no recurring payment sequence.' }],
    },
  });
  expect(charge).not.toHaveBeenCalled();
});

it('returns 409 when a buyer removes a saved card with a sequence mapping', async () => {
  setRenewalCard('sequence-1');
  const response = await app.inject({
    method: 'DELETE',
    url: `/stored-payment-methods/${methodId}`,
    headers: { 'x-session-id': 'shopper' },
  });
  expect(response.statusCode).toBe(409);
  expect(response.json().message).toContain('linked to recurring payments');
  expect(deleteCard).not.toHaveBeenCalled();
});

it('retires the saved card and its mapping when the MONEI customer no longer exists', async () => {
  setRenewalCard('sequence-1');
  create.mockReturnValueOnce(fail(404, 'NotFound', 'Customer not found'));

  expect((await pay()).statusCode).toBe(200);
  expect(deleteCard).toHaveBeenCalledTimes(1);
  expect(objects.has(sequenceKey)).toBe(false);
});
