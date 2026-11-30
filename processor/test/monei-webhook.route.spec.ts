import { ErrorGeneral, ErrorResourceNotFound } from '@commercetools/connect-payments-sdk';
import type { Payment } from '@commercetools/platform-sdk';
import { ApiException, Monei } from '@monei-js/node-sdk';
import Fastify, { FastifyInstance } from 'fastify';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Config from '../src/config/config';
import { log } from '../src/libs/logger';
import * as MoneiClient from '../src/libs/monei';
import { paymentSDK } from '../src/payment-sdk';
import { webhookRoutes } from '../src/routes/monei-webhook.route';
import { MoneiPaymentService } from '../src/services/monei-payment.service';
import { mockGetPaymentResultWithoutTransactions } from './utils/mock-payment-results';

const partnerKey = 'pk_test_example';
const merchantKey = 'mk_test_example';
const currentSecret = 'mksec_current';
const oldSecret = 'mksec_previous';
const moneiPaymentId = 'monei-payment-id';
const body = JSON.stringify({ id: moneiPaymentId, status: 'SUCCEEDED' });
const baseChargeId = 'base-charge-id';
const ctPayment: Payment = {
  ...mockGetPaymentResultWithoutTransactions,
  interfaceId: moneiPaymentId,
  transactions: [
    {
      id: baseChargeId,
      type: 'Charge',
      state: 'Pending',
      amount: mockGetPaymentResultWithoutTransactions.amountPlanned,
      interactionId: moneiPaymentId,
      interfaceId: moneiPaymentId,
    },
  ],
};

type MoneiPayment = Awaited<ReturnType<Monei['payments']['get']>>;
const snapshot: MoneiPayment = {
  id: moneiPaymentId,
  accountId: Config.config.moneiAccountId,
  orderId: ctPayment.id,
  amount: ctPayment.amountPlanned.centAmount,
  currency: ctPayment.amountPlanned.currencyCode,
  status: 'PENDING',
  livemode: false,
  metadata: { ctPaymentId: ctPayment.id },
};

function sign(payload: string, key = partnerKey, version = 'v1') {
  const timestamp = 1700000000;
  const digest = createHmac('sha256', key).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},${version}=${digest}`;
}

function apiError(statusCode: number) {
  return new ApiException({ status: 'ERROR', statusCode, message: 'Upstream error', requestId: '', requestTime: '' });
}

describe('POST /webhooks/monei', () => {
  let app: FastifyInstance;
  const fetchPayment = vi.fn<Monei['payments']['get']>();

  function configureSigning(key: string, secrets: string[] = []) {
    vi.spyOn(Config, 'getConfig').mockReturnValue({
      ...Config.config,
      moneiApiKey: key,
      moneiSigningSecrets: secrets,
    });
    const monei = new Monei(key);
    vi.spyOn(monei.payments, 'get').mockImplementation(fetchPayment);
    vi.spyOn(MoneiClient, 'getMoneiClient').mockReturnValue(monei);
  }

  beforeEach(async () => {
    fetchPayment.mockReset().mockResolvedValue(snapshot);
    configureSigning(partnerKey);
    vi.spyOn(paymentSDK.ctPaymentService, 'findPaymentsByInterfaceId').mockResolvedValue([ctPayment]);
    vi.spyOn(paymentSDK.ctAPI.payment, 'getPaymentById').mockResolvedValue(ctPayment);
    vi.spyOn(paymentSDK.ctAPI.payment, 'updatePayment').mockResolvedValue(ctPayment);
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    vi.spyOn(log, 'error').mockImplementation(() => undefined);

    app = Fastify();
    await app.register(webhookRoutes, {
      paymentService: new MoneiPaymentService({
        ctCartService: paymentSDK.ctCartService,
        ctPaymentService: paymentSDK.ctPaymentService,
        ctPaymentMethodService: paymentSDK.ctPaymentMethodService,
        ctRecurringPaymentJobService: paymentSDK.ctRecurringPaymentJobService,
        moneiClient: MoneiClient.getMoneiClient(),
      }),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  function post(payload: string, signature?: string) {
    return app.inject({
      method: 'POST',
      url: '/webhooks/monei',
      payload,
      headers: {
        'content-type': 'application/json',
        ...(signature === undefined ? {} : { 'monei-signature': signature }),
      },
    });
  }

  test('accepts a v2 callback signed with the second secret during mk_ rotation', async () => {
    configureSigning(merchantKey, [currentSecret, oldSecret]);

    expect((await post(body, sign(body, oldSecret, 'v2'))).statusCode).toBe(200);
  });

  test('rejects a v1-only header with an mk_ key even when the HMAC uses that key', async () => {
    configureSigning(merchantKey, [currentSecret]);

    expect((await post(body, sign(body, merchantKey))).statusCode).toBe(401);
    expect(fetchPayment).not.toHaveBeenCalled();
  });

  test('accepts a pk_ callback signed with just v1 and acknowledges a missing CT Payment', async () => {
    vi.mocked(paymentSDK.ctPaymentService.findPaymentsByInterfaceId).mockResolvedValue([]);
    vi.mocked(paymentSDK.ctAPI.payment.getPaymentById).mockRejectedValue(new ErrorResourceNotFound(ctPayment.id));
    const payload = JSON.stringify({ id: moneiPaymentId });

    expect((await post(payload, sign(payload))).statusCode).toBe(200);
    expect(paymentSDK.ctAPI.payment.getPaymentById).toHaveBeenCalledWith(ctPayment.id);
    expect(log.warn).toHaveBeenCalledWith(expect.any(String), { moneiPaymentId });
  });

  test('rejects a missing signature before fetching the payment', async () => {
    expect((await post(body)).statusCode).toBe(401);
    expect(fetchPayment).not.toHaveBeenCalled();
  });

  test('applies FAILED from the re-fetch when a signed callback says SUCCEEDED', async () => {
    fetchPayment.mockResolvedValue({ ...snapshot, status: 'FAILED' });

    expect((await post(body, sign(body))).statusCode).toBe(200);
    expect(fetchPayment).toHaveBeenCalledExactlyOnceWith(moneiPaymentId, expect.any(Object));
    expect(paymentSDK.ctPaymentService.findPaymentsByInterfaceId).toHaveBeenCalledWith({
      interfaceId: moneiPaymentId,
    });
    expect(paymentSDK.ctAPI.payment.updatePayment).toHaveBeenCalledExactlyOnceWith({
      resource: { id: ctPayment.id, version: ctPayment.version },
      actions: [{ action: 'changeTransactionState', transactionId: baseChargeId, state: 'Failure' }],
    });
  });

  test('acknowledges a MONEI re-fetch 404 but returns 500 on an outage so MONEI retries', async () => {
    fetchPayment.mockRejectedValueOnce(apiError(404)).mockRejectedValueOnce(apiError(503));
    const signature = sign(body);

    expect((await post(body, signature)).statusCode).toBe(200);
    expect(log.warn).toHaveBeenCalledWith(expect.any(String), { moneiPaymentId });
    expect((await post(body, signature)).statusCode).toBe(500);
    expect(paymentSDK.ctPaymentService.findPaymentsByInterfaceId).not.toHaveBeenCalled();
  });

  test('returns 500 when commercetools fails to write the applied result so MONEI retries', async () => {
    fetchPayment.mockResolvedValue({ ...snapshot, status: 'FAILED' });
    vi.mocked(paymentSDK.ctAPI.payment.updatePayment).mockRejectedValue(new ErrorGeneral());

    expect((await post(body, sign(body))).statusCode).toBe(500);
  });

  test('verifies the exact UTF-8 body with extra spaces and rejects the same JSON re-serialized', async () => {
    const spacedBody = JSON.stringify({ id: moneiPaymentId, description: 'Pago válido' }, null, 2);
    const signature = sign(spacedBody);

    expect((await post(spacedBody, signature)).statusCode).toBe(200);
    expect((await post(JSON.stringify(JSON.parse(spacedBody)), signature)).statusCode).toBe(401);
    expect(fetchPayment).toHaveBeenCalledOnce();
  });
});
