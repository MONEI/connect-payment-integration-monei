import { ApiException, Monei } from '@monei-js/node-sdk';
import type { CentPrecisionMoney, CustomObject, Payment, Transaction } from '@commercetools/platform-sdk';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PaymentIntentRequestSchemaDTO } from '../src/dtos/operations/payment-intents.dto';
import * as context from '../src/libs/fastify/context/context';
import { errorHandler } from '../src/libs/fastify/error-handler';
import { log } from '../src/libs/logger';
import { paymentSDK } from '../src/payment-sdk';
import { operationsRoute } from '../src/routes/operation.route';
import { MoneiPaymentService } from '../src/services/monei-payment.service';
import type { MoneiPayment } from '../src/services/types/monei-payment.type';
import { mockGetCartResult } from './utils/mock-cart-data';
import { mockGetPaymentResultWithoutTransactions } from './utils/mock-payment-results';

const paymentId = 'ct-payment';
const moneiId = 'monei-payment';
const leaseKey = `payment-${paymentId}`;
const amount = (centAmount: number) => ({ centAmount, currencyCode: 'EUR' });
const money = (centAmount: number): CentPrecisionMoney => ({
  ...amount(centAmount),
  type: 'centPrecision',
  fractionDigits: 2,
});
const approved = { outcome: 'approved', pspReference: moneiId };
const rejected = { outcome: 'rejected', pspReference: moneiId };

const transaction = (
  type: Transaction['type'],
  state: Transaction['state'],
  centAmount: number,
  interactionId: string,
): Transaction => ({ id: interactionId, type, state, amount: money(centAmount), interactionId });

const authorization = {
  ...transaction('Authorization', 'Success', 100, moneiId),
  interfaceId: moneiId,
};
const captureId = `${moneiId}:capture:80dcb65b-cfe5-4b04-b7a1-6f575263e819`;
const refundId = (before: number) => `${moneiId}:refund:5542a8e7-eb65-4daf-a130-564a6a7fc880:${before}`;
const apiError = (statusCode: number, message = 'MONEI error') =>
  new ApiException({ statusCode, message, status: 'ERROR', requestId: '', requestTime: '' });

describe('Task 11 payment operations', () => {
  let service: MoneiPaymentService;
  let server: ReturnType<typeof Fastify>;
  let payment: Payment;
  let snapshot: MoneiPayment;
  let leases: Map<string, CustomObject>;
  const getMonei = vi.fn<Monei['payments']['get']>();
  const captureMonei = vi.fn<Monei['payments']['capture']>();
  const cancelMonei = vi.fn<Monei['payments']['cancel']>();
  const refundMonei = vi.fn<Monei['payments']['refund']>();
  const writePayment = () => vi.mocked(paymentSDK.ctAPI.payment.updatePayment);

  const capture = (centAmount: number) => service.capturePayment({ payment, amount: amount(centAmount) });
  const refund = (centAmount: number) => service.refundPayment({ payment, amount: amount(centAmount) });
  const cancel = () => service.cancelPayment({ payment });
  const reverse = () => service.reversePayment({ payment });
  const rows = (type: Transaction['type']) => payment.transactions.filter((row) => row.type === type);
  const statesAndAmounts = (type: Transaction['type']) => rows(type).map((row) => [row.state, row.amount.centAmount]);

  const intent = (action: PaymentIntentRequestSchemaDTO['actions'][number]) =>
    server.inject({
      method: 'POST',
      url: `/operations/payment-intents/${paymentId}`,
      payload: { actions: [action] },
    });

  function charged(centAmount = 100, refunded = 0) {
    payment.transactions = [authorization, transaction('Charge', 'Success', centAmount, captureId)];
    snapshot = {
      ...snapshot,
      status: refunded ? 'PARTIALLY_REFUNDED' : 'SUCCEEDED',
      amount: centAmount,
      refundedAmount: refunded,
    };
  }

  function pending() {
    payment.transactions = [{ ...transaction('Charge', 'Pending', 100, moneiId), interfaceId: moneiId }];
    snapshot = { ...snapshot, status: 'PENDING', metadata: { ctPaymentId: paymentId, transactionType: 'SALE' } };
  }

  function failFinalWrite() {
    const error = new Error('commercetools write failed after the MONEI call');
    const write = writePayment().getMockImplementation()!;
    writePayment().mockImplementationOnce(write).mockRejectedValueOnce(error);
    return error;
  }

  beforeEach(async () => {
    payment = {
      ...mockGetPaymentResultWithoutTransactions,
      id: paymentId,
      version: 1,
      interfaceId: moneiId,
      amountPlanned: money(100),
      paymentMethodInfo: { method: 'card', paymentInterface: 'monei' },
      transactions: [authorization],
    };
    snapshot = {
      id: moneiId,
      status: 'AUTHORIZED',
      amount: 100,
      currency: 'EUR',
      accountId: 'test-account',
      orderId: paymentId,
      livemode: false,
      metadata: { ctPaymentId: paymentId, transactionType: 'AUTH' },
    };
    leases = new Map();

    getMonei.mockImplementation(async () => snapshot);
    captureMonei.mockImplementation(async (_, request) => {
      snapshot = { ...snapshot, status: 'SUCCEEDED', amount: request?.amount ?? snapshot.amount };
      return snapshot;
    });
    cancelMonei.mockImplementation(async () => {
      snapshot = { ...snapshot, status: 'CANCELED' };
      return snapshot;
    });
    refundMonei.mockImplementation(async (_, request) => {
      const refundedAmount = (snapshot.refundedAmount ?? 0) + (request?.amount ?? snapshot.amount);
      snapshot = {
        ...snapshot,
        status: refundedAmount < snapshot.amount ? 'PARTIALLY_REFUNDED' : 'REFUNDED',
        refundedAmount,
      };
      return snapshot;
    });
    vi.spyOn(log, 'error').mockImplementation(() => undefined);
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    vi.spyOn(paymentSDK.ctPaymentService, 'getPayment').mockImplementation(async () => payment);
    vi.spyOn(paymentSDK.ctAPI.payment, 'getPaymentById').mockImplementation(async () => payment);
    vi.spyOn(paymentSDK.ctAPI.payment, 'updatePayment').mockImplementation(async ({ resource, actions }) => {
      expect(resource).toEqual({ id: paymentId, version: payment.version });
      const transactions = [...payment.transactions];
      for (const action of actions) {
        switch (action.action) {
          case 'addTransaction':
            transactions.push({
              ...action.transaction,
              id: `row-${transactions.length}`,
              amount: money(action.transaction.amount.centAmount),
              state: action.transaction.state ?? 'Initial',
            });
            break;
          case 'changeTransactionState': {
            const index = transactions.findIndex((row) => row.id === action.transactionId);
            transactions[index] = { ...transactions[index], state: action.state };
            break;
          }
          default:
            throw new Error(`Unexpected commercetools action ${action.action}`);
        }
      }
      payment = { ...payment, version: payment.version + 1, transactions };
      return payment;
    });

    const customObjects = {
      post: ({ body }: { body: CustomObject }) => ({
        execute: async () => {
          const version = leases.get(body.key)?.version ?? 0;
          if (version !== body.version) {
            throw { statusCode: 409, body: { errors: [{ code: 'ConcurrentModification' }] } };
          }
          leases.set(body.key, { ...body, version: version + 1 });
        },
      }),
      withContainerAndKey: ({ key }: { key: string }) => ({
        get: () => ({ execute: async () => ({ body: leases.get(key) }) }),
      }),
    };
    vi.spyOn(paymentSDK.ctAPI.client, 'customObjects').mockReturnValue(
      customObjects as unknown as ReturnType<typeof paymentSDK.ctAPI.client.customObjects>,
    );

    service = new MoneiPaymentService({
      ctCartService: paymentSDK.ctCartService,
      ctPaymentService: paymentSDK.ctPaymentService,
      ctPaymentMethodService: paymentSDK.ctPaymentMethodService,
      ctRecurringPaymentJobService: paymentSDK.ctRecurringPaymentJobService,
      moneiClient: {
        payments: { get: getMonei, capture: captureMonei, cancel: cancelMonei, refund: refundMonei },
      } as unknown as Monei,
    });
    const auth = {
      sessionHeaderAuthHook: { authenticate: () => async () => {} },
      oauth2AuthHook: { authenticate: () => async () => {} },
      jwtAuthHook: { authenticate: () => async () => {} },
      authorizationHook: { authorize: () => async () => {} },
    } as Parameters<typeof operationsRoute>[1];
    server = Fastify();
    server.setErrorHandler(errorHandler);
    await server.register(operationsRoute, { ...auth, prefix: '/operations', paymentService: service });
  });

  afterEach(async () => {
    await server.close();
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  test('records the requested 60 before capture and settles that Charge instead of writing the authorized 100', async () => {
    captureMonei.mockImplementationOnce(async () => {
      expect(statesAndAmounts('Charge')).toEqual([['Initial', 60]]);
      return { ...snapshot, status: 'SUCCEEDED', amount: 60 };
    });

    const response = await intent({ action: 'capturePayment', amount: amount(60) });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ outcome: 'approved' });
    expect(captureMonei).toHaveBeenCalledExactlyOnceWith(moneiId, { amount: 60 }, expect.any(Object));
    expect(statesAndAmounts('Charge')).toEqual([['Success', 60]]);
  });

  test('a partial PayPal capture reached MONEI and failed with a 400 the merchant cannot act on', async () => {
    payment.paymentMethodInfo.method = 'paypal';
    captureMonei.mockRejectedValueOnce(apiError(400, 'You can only capture the full amount for PayPal payments'));

    const response = await intent({ action: 'capturePayment', amount: amount(60) });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ outcome: 'rejected', message: 'PayPal payments can only be captured in full' });
    expect(getMonei).not.toHaveBeenCalled();
    expect(captureMonei).not.toHaveBeenCalled();
    expect(writePayment()).not.toHaveBeenCalled();
    expect(rows('Charge')).toEqual([]);
  });

  test.each([
    { failure: 'a 503 response', error: apiError(503) },
    { failure: 'a timeout', error: new Error('MONEI timed out') },
  ])('records only the re-fetched MONEI amount as a successful capture after $failure', async ({ error }) => {
    getMonei.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, status: 'SUCCEEDED', amount: 60 });
    captureMonei.mockRejectedValueOnce(error);

    await expect(capture(80)).resolves.toEqual(approved);

    expect(getMonei).toHaveBeenCalledTimes(2);
    expect(captureMonei).toHaveBeenCalledExactlyOnceWith(moneiId, { amount: 80 }, expect.any(Object));
    expect(statesAndAmounts('Charge')).toEqual([
      ['Failure', 80],
      ['Success', 60],
    ]);
    expect(writePayment()).toHaveBeenCalledTimes(2);
  });

  test('settles the original row when a capture timeout re-fetch confirms the requested amount', async () => {
    getMonei.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, status: 'SUCCEEDED', amount: 60 });
    captureMonei.mockRejectedValueOnce(new Error('MONEI timed out'));

    await expect(capture(60)).resolves.toEqual(approved);

    expect(getMonei).toHaveBeenCalledTimes(2);
    expect(statesAndAmounts('Charge')).toEqual([['Success', 60]]);
  });

  // Bug: a Charge Failure left by a PENDING capture blocked recording the capture MONEI later completed.
  test('records a capture MONEI completed after its attempt was settled as Failure', async () => {
    payment.transactions.push(transaction('Charge', 'Failure', 60, captureId));
    snapshot = { ...snapshot, status: 'SUCCEEDED', amount: 60 };

    await expect(capture(60)).resolves.toMatchObject(rejected);

    expect(captureMonei).not.toHaveBeenCalled();
    expect(statesAndAmounts('Charge')).toEqual([
      ['Failure', 60],
      ['Success', 60],
    ]);
  });

  test('records an untracked MONEI capture at its actual amount and refuses the new capture', async () => {
    snapshot = { ...snapshot, status: 'SUCCEEDED', amount: 60 };

    await expect(capture(50)).resolves.toMatchObject(rejected);

    expect(captureMonei).not.toHaveBeenCalled();
    expect(writePayment()).toHaveBeenCalledTimes(1);
    expect(statesAndAmounts('Charge')).toEqual([['Success', 60]]);
    expect(rows('Charge')[0].interfaceId).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith('Recorded a capture already completed at MONEI.', {
      ctPaymentId: paymentId,
      moneiPaymentId: moneiId,
    });
  });

  test('throws the final commercetools write error instead of reporting a successful MONEI capture as rejected', async () => {
    const error = failFinalWrite();

    await expect(capture(60)).rejects.toBe(error);

    expect(captureMonei).toHaveBeenCalledTimes(1);
    expect(statesAndAmounts('Charge')).toEqual([['Initial', 60]]);
    expect(writePayment()).toHaveBeenCalledTimes(2);
  });

  test('shares the CancelAuthorization id so a later CANCELED apply cannot add a second row', async () => {
    vi.spyOn(paymentSDK.ctPaymentService, 'findPaymentsByInterfaceId').mockImplementation(async () => [payment]);
    cancelMonei.mockImplementationOnce(async () => {
      expect(statesAndAmounts('CancelAuthorization')).toEqual([['Initial', 100]]);
      return { ...snapshot, status: 'CANCELED' };
    });
    await expect(cancel()).resolves.toEqual(approved);
    await expect(service.applyMoneiPayment({ ...snapshot, status: 'CANCELED' })).resolves.toMatchObject({
      applied: false,
    });

    expect(statesAndAmounts('CancelAuthorization')).toEqual([['Success', 100]]);
    expect(rows('CancelAuthorization')[0].interactionId).toBe(moneiId);
  });

  test('compares a 5xx refund re-fetch with the dashboard baseline of 50 so an unchanged total cannot prove success', async () => {
    charged(100, 50);
    getMonei.mockImplementation(async () => {
      expect(leases.get(leaseKey)?.value.expiresAt).toBeGreaterThan(Date.now());
      return snapshot;
    });
    refundMonei.mockRejectedValueOnce(apiError(502));

    await expect(refund(30)).rejects.toMatchObject({ httpErrorStatus: 503, code: 'status_unknown' });

    expect(getMonei).toHaveBeenCalledTimes(2);
    expect(statesAndAmounts('Refund')).toEqual([['Initial', 30]]);
    expect(rows('Refund')[0].interactionId).toMatch(/:50$/);
    expect(log.error).toHaveBeenCalledWith('MONEI refund may have been applied', expect.any(Object));
  });

  test('refuses a second capture after a Charge Success even when the MONEI snapshot still says AUTHORIZED', async () => {
    payment.transactions.push(transaction('Charge', 'Success', 60, captureId));

    await expect(capture(40)).resolves.toMatchObject(rejected);

    expect(captureMonei).not.toHaveBeenCalled();
    expect(statesAndAmounts('Charge')).toEqual([['Success', 60]]);
  });

  test('keeps interfaceId off capture, refund and cancel rows so operation ids cannot collide in the SDK', async () => {
    await capture(60);
    await refund(20);
    const [chargeRow] = rows('Charge');
    const [refundRow] = rows('Refund');

    payment.transactions = [authorization];
    snapshot = { ...snapshot, status: 'AUTHORIZED', amount: 100, refundedAmount: 0 };
    await cancel();
    const [cancelRow] = rows('CancelAuthorization');

    expect([chargeRow, refundRow, cancelRow].map((row) => row.interfaceId)).toEqual([undefined, undefined, undefined]);
    expect(chargeRow.interactionId).toMatch(/^monei-payment:capture:[\da-f-]{36}$/);
    expect(refundRow.interactionId).toMatch(/^monei-payment:refund:[\da-f-]{36}:0$/);
    expect(cancelRow.interactionId).toBe(moneiId);
  });

  test('settles a non-SUCCEEDED capture as Charge Failure instead of leaving a false Pending charge', async () => {
    captureMonei.mockResolvedValueOnce({ ...snapshot, status: 'PENDING' });

    await expect(capture(100)).resolves.toEqual(rejected);

    expect(statesAndAmounts('Charge')).toEqual([['Failure', 100]]);
  });

  test('refuses a refund above captured minus refunded instead of using the original authorization', async () => {
    charged(60, 20);
    payment.transactions.push(transaction('Refund', 'Success', 20, refundId(0)));

    await expect(refund(41)).resolves.toMatchObject(rejected);

    expect(refundMonei).not.toHaveBeenCalled();
    expect(statesAndAmounts('Refund')).toEqual([['Success', 20]]);
  });

  test('records a 400 in-progress refund on its own row without overwriting the earlier Refund Success', async () => {
    charged(100, 10);
    payment.transactions.push(transaction('Refund', 'Success', 10, refundId(0)));
    refundMonei.mockRejectedValueOnce(apiError(400, 'Refund in progress'));

    await expect(refund(10)).resolves.toEqual(rejected);

    expect(getMonei).toHaveBeenCalledTimes(1);
    expect(statesAndAmounts('Refund')).toEqual([
      ['Success', 10],
      ['Failure', 10],
    ]);
    expect(rows('Refund')[1].interactionId).not.toBe(refundId(0));
  });

  test('reconciles the persisted refund after a lost final write before sending another refund', async () => {
    charged();
    failFinalWrite();

    await expect(refund(20)).rejects.toThrow('commercetools write failed');
    expect(statesAndAmounts('Refund')).toEqual([['Initial', 20]]);
    const [initial] = rows('Refund');

    await expect(refund(5)).resolves.toMatchObject(rejected);
    expect(rows('Refund')).toEqual([{ ...initial, state: 'Success' }]);
    expect(refundMonei).toHaveBeenCalledTimes(1);
  });

  test('recovers a lost capture write with the Initial amount instead of the new request amount', async () => {
    payment.transactions.push(transaction('Charge', 'Initial', 60, captureId));
    snapshot = { ...snapshot, status: 'SUCCEEDED', amount: 60 };

    await expect(capture(40)).resolves.toMatchObject({
      ...rejected,
      message: 'A previous capture of 60 completed.',
    });

    expect(captureMonei).not.toHaveBeenCalled();
    expect(rows('Charge')).toEqual([transaction('Charge', 'Success', 60, captureId)]);
  });

  // Bug: a lost capture write was never repaired once MONEI moved the payment from SUCCEEDED to PAID_OUT.
  test('recovers a lost capture write after MONEI has advanced the payment to PAID_OUT', async () => {
    payment.transactions.push(transaction('Charge', 'Initial', 60, captureId));
    snapshot = { ...snapshot, status: 'PAID_OUT', amount: 60 };

    await expect(capture(40)).resolves.toMatchObject({
      ...rejected,
      message: 'A previous capture of 60 completed.',
    });

    expect(captureMonei).not.toHaveBeenCalled();
    expect(rows('Charge')).toEqual([transaction('Charge', 'Success', 60, captureId)]);
  });

  test('recovers a capture at the MONEI amount when the provisional row overstates it', async () => {
    payment.transactions.push(transaction('Charge', 'Initial', 80, captureId));
    snapshot = { ...snapshot, status: 'SUCCEEDED', amount: 60 };

    await expect(capture(40)).resolves.toEqual({
      ...rejected,
      message: 'A previous capture of 60 completed.',
    });

    expect(captureMonei).not.toHaveBeenCalled();
    expect(statesAndAmounts('Charge')).toEqual([
      ['Failure', 80],
      ['Success', 60],
    ]);
    expect(writePayment()).toHaveBeenCalledTimes(1);
  });

  test('fails an abandoned Initial capture before writing a separate row for a different amount', async () => {
    payment.transactions.push(transaction('Charge', 'Initial', 60, captureId));

    await expect(capture(40)).resolves.toEqual(approved);

    expect(statesAndAmounts('Charge')).toEqual([
      ['Failure', 60],
      ['Success', 40],
    ]);
    expect(rows('Charge')[0].interactionId).toBe(captureId);
    expect(rows('Charge')[1].interactionId).not.toBe(captureId);
    expect(captureMonei).toHaveBeenCalledExactlyOnceWith(moneiId, { amount: 40 }, expect.any(Object));
  });

  test('keeps a crashed refund unresolved when only refunds already counted in its baseline are visible', async () => {
    charged(100, 50);
    payment.transactions.push(transaction('Refund', 'Initial', 30, refundId(50)));
    await expect(refund(10)).rejects.toMatchObject({ httpErrorStatus: 409, code: 'in_progress' });
    expect(refundMonei).not.toHaveBeenCalled();
    expect(statesAndAmounts('Refund')).toEqual([['Initial', 30]]);
  });

  test('answers a merchant retry with a recovered-refund refusal and guidance instead of refunding the same amount again', async () => {
    charged(100, 30);
    payment.transactions.push(transaction('Refund', 'Initial', 30, refundId(0)));

    const response = await intent({ action: 'refundPayment', amount: amount(30) });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      outcome: 'rejected',
      message: 'A previous refund of 30 completed. Send a new refund only if one is still wanted.',
    });
    expect(refundMonei).not.toHaveBeenCalled();
    expect(statesAndAmounts('Refund')).toEqual([['Success', 30]]);
  });

  function attachToCart() {
    const cart = {
      ...mockGetCartResult(),
      totalPrice: money(100),
      taxedPrice: undefined,
      paymentInfo: { payments: [{ typeId: 'payment' as const, id: paymentId }] },
    };
    vi.spyOn(context, 'getCartIdFromContext').mockReturnValue(cart.id);
    vi.spyOn(paymentSDK.ctCartService, 'getCart').mockResolvedValue(cart);
  }

  test('counts a captured AUTH payment once so Authorization 100 and Charge 100 cover only 100', async () => {
    charged();
    attachToCart();

    await expect(service.createPayment({ data: { method: 'card' } })).rejects.toMatchObject({
      statusCode: 409,
      code: 'already_paid',
      paymentReference: paymentId,
    });
  });

  test('keeps the Authorization 100 covering the cart when its only capture row failed', async () => {
    payment.transactions.push(transaction('Charge', 'Failure', 60, captureId));
    attachToCart();

    await expect(service.createPayment({ data: { method: 'card' } })).rejects.toMatchObject({
      statusCode: 409,
      code: 'already_paid',
      paymentReference: paymentId,
    });
  });

  test('records a merged 2xx refund as Failure when the cumulative amount did not grow', async () => {
    charged(100, 10);
    refundMonei.mockResolvedValueOnce(snapshot);

    await expect(refund(10)).resolves.toEqual(rejected);

    expect(statesAndAmounts('Refund')).toEqual([['Failure', 10]]);
    expect(getMonei).toHaveBeenCalledTimes(1);
  });

  test('blocks reverse with HTTP 409 while a capture holds the same payment lease', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<MoneiPayment>();
    captureMonei.mockImplementationOnce(() => {
      entered.resolve();
      return finish.promise;
    });
    const first = capture(60);
    await entered.promise;
    try {
      expect(leases.get(leaseKey)?.value.expiresAt).toBeGreaterThan(Date.now());
      const response = await intent({ action: 'reversePayment' });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ errors: [{ code: 'in_progress' }] });
      expect(getMonei).toHaveBeenCalledTimes(1);
      expect(refundMonei).not.toHaveBeenCalled();
      expect(cancelMonei).not.toHaveBeenCalled();
    } finally {
      finish.resolve({ ...snapshot, status: 'SUCCEEDED', amount: 60 });
      await expect(first).resolves.toEqual(approved);
    }
    expect(leases.get(leaseKey)?.value.expiresAt).toBe(0);
  });

  test('persists two successful partial refunds as distinct rows of 10 and 20 instead of collapsing their amounts', async () => {
    charged();

    await expect(refund(10)).resolves.toEqual(approved);
    await expect(refund(20)).resolves.toEqual(approved);

    expect(statesAndAmounts('Refund')).toEqual([
      ['Success', 10],
      ['Success', 20],
    ]);
    expect(rows('Refund')[0].interactionId).toMatch(/:0$/);
    expect(rows('Refund')[1].interactionId).toMatch(/:10$/);
  });

  test('settles a 5xx refund as Success when its re-fetch shows the expected growth', async () => {
    charged(100, 20);
    getMonei.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, refundedAmount: 50 });
    refundMonei.mockRejectedValueOnce(apiError(503));

    await expect(refund(30)).resolves.toEqual(approved);

    expect(statesAndAmounts('Refund')).toEqual([['Success', 30]]);
    expect(getMonei).toHaveBeenCalledTimes(2);
  });

  test('blocks duplicate refunds while a timed-out refund settles at MONEI', async () => {
    charged();
    refundMonei.mockRejectedValueOnce(apiError(503));

    await expect(refund(30)).rejects.toMatchObject({ httpErrorStatus: 503, code: 'status_unknown' });
    expect(statesAndAmounts('Refund')).toEqual([['Initial', 30]]);
    await expect(refund(30)).rejects.toMatchObject({ httpErrorStatus: 409, code: 'in_progress' });

    snapshot = { ...snapshot, status: 'PARTIALLY_REFUNDED', refundedAmount: 30 };
    await expect(refund(30)).resolves.toEqual({
      ...rejected,
      message: 'A previous refund of 30 completed. Send a new refund only if one is still wanted.',
    });
    expect(statesAndAmounts('Refund')).toEqual([['Success', 30]]);
    expect(refundMonei).toHaveBeenCalledTimes(1);
  });

  test('prevents an expired refund holder from writing an old baseline after a takeover', async () => {
    charged();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(paymentSDK.ctAPI.payment.getPaymentById).mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return payment;
    });
    const first = refund(30);
    const stale = expect(first).rejects.toMatchObject({ httpErrorStatus: 409, code: 'in_progress' });
    await entered.promise;
    try {
      const current = leases.get(leaseKey)!;
      leases.set(leaseKey, { ...current, value: { ...current.value, expiresAt: Date.now() - 1 } });
      await expect(refund(30)).resolves.toEqual(approved);
    } finally {
      resume.resolve();
    }

    await stale;
    expect(refundMonei).toHaveBeenCalledTimes(1);
    expect(statesAndAmounts('Refund')).toEqual([['Success', 30]]);
  });

  test('requires a new refund snapshot if an in-flight write wins immediately after lease expiry', async () => {
    charged();
    const writing = Promise.withResolvers<void>();
    const resumeWrite = Promise.withResolvers<void>();
    const fetch = Promise.withResolvers<void>();
    const resumeFetch = Promise.withResolvers<void>();
    const write = writePayment().getMockImplementation()!;
    writePayment().mockImplementationOnce(async (request) => {
      writing.resolve();
      await resumeWrite.promise;
      return write(request);
    });

    const first = refund(30);
    const stale = expect(first).rejects.toMatchObject({ httpErrorStatus: 409, code: 'in_progress' });
    await writing.promise;
    const current = leases.get(leaseKey)!;
    leases.set(leaseKey, { ...current, value: { ...current.value, expiresAt: Date.now() - 1 } });
    getMonei.mockImplementationOnce(async () => {
      fetch.resolve();
      await resumeFetch.promise;
      return snapshot;
    });
    const second = refund(30);
    const changed = expect(second).rejects.toMatchObject({ httpErrorStatus: 409, code: 'in_progress' });
    await fetch.promise;
    try {
      resumeWrite.resolve();
      await stale;
    } finally {
      resumeFetch.resolve();
    }

    await changed;
    expect(refundMonei).not.toHaveBeenCalled();
    expect(statesAndAmounts('Refund')).toEqual([['Initial', 30]]);
  });

  test('propagates a commercetools write error after a successful MONEI refund instead of inviting a merchant retry', async () => {
    charged();
    const error = failFinalWrite();

    await expect(refund(20)).rejects.toBe(error);

    expect(refundMonei).toHaveBeenCalledTimes(1);
    expect(writePayment()).toHaveBeenCalledTimes(2);
  });

  test('refuses to cancel a SUCCEEDED payment before calling MONEI or writing a cancellation', async () => {
    charged();

    await expect(cancel()).resolves.toMatchObject(rejected);

    expect(cancelMonei).not.toHaveBeenCalled();
    expect(rows('CancelAuthorization')).toEqual([]);
  });

  test('reverses a PENDING payment by closing its base Charge and leaves it open when MONEI refuses cancellation', async () => {
    pending();
    cancelMonei.mockRejectedValueOnce(apiError(400, 'Payment with processor'));

    await expect(reverse()).resolves.toEqual(rejected);
    expect(statesAndAmounts('Charge')).toEqual([['Pending', 100]]);
    expect(log.error).toHaveBeenCalledWith('MONEI refused to cancel the pending payment', expect.any(Object));

    await expect(reverse()).resolves.toEqual(approved);

    expect(cancelMonei).toHaveBeenCalledTimes(2);
    expect(statesAndAmounts('Charge')).toEqual([['Failure', 100]]);
    expect(rows('CancelAuthorization')).toEqual([]);
  });

  test('reverses a successful SALE before callback or sync settles the base Charge', async () => {
    pending();
    payment.transactions[0].state = 'Initial';
    snapshot = { ...snapshot, status: 'SUCCEEDED' };

    await expect(reverse()).resolves.toEqual(approved);

    expect(cancelMonei).not.toHaveBeenCalled();
    expect(refundMonei).toHaveBeenCalledExactlyOnceWith(moneiId, { amount: 100 }, expect.any(Object));
    expect(statesAndAmounts('Charge')).toEqual([['Success', 100]]);
    expect(statesAndAmounts('Refund')).toEqual([['Success', 100]]);
  });

  test('reverses a partly refunded capture by sending only captured minus refunded, not the planned amount', async () => {
    charged(60, 20);
    payment.transactions.push(transaction('Refund', 'Success', 20, refundId(0)));

    await expect(reverse()).resolves.toEqual(approved);

    expect(refundMonei).toHaveBeenCalledExactlyOnceWith(moneiId, { amount: 40 }, expect.any(Object));
    expect(statesAndAmounts('Refund')).toEqual([
      ['Success', 20],
      ['Success', 40],
    ]);
  });
});
