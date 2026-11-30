import { Monei } from '@monei-js/node-sdk';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Mock } from 'vitest';
import { createHmac } from 'crypto';
import Fastify, { FastifyInstance } from 'fastify';
import * as Config from '../src/config/config';
import * as MoneiClient from '../src/libs/monei';
import { webhookRoutes } from '../src/routes/monei-webhook.route';
import { MoneiPaymentService } from '../src/services/monei-payment.service';

const KEY = Config.config.moneiApiKey;
const sign = (payload: string, key = KEY, version = 'v1', t = 1700000000) =>
  `t=${t},${version}=${createHmac('sha256', key).update(`${t}.${payload}`).digest('hex')}`;

describe('POST /webhooks/monei', () => {
  let app: FastifyInstance;
  let apply: Mock<MoneiPaymentService['applyMoneiPayment']>;

  beforeEach(async () => {
    apply = vi.fn<MoneiPaymentService['applyMoneiPayment']>().mockResolvedValue({ ctPaymentId: 'ct1', applied: true });
    app = Fastify();
    await app.register(webhookRoutes, {
      paymentService: { applyMoneiPayment: apply } as unknown as MoneiPaymentService,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  const post = (payload: string, headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/webhooks/monei',
      payload,
      headers: { 'content-type': 'application/json', ...headers },
    });

  test('accepts and applies a bare Payment only when the exact request bytes match the signature', async () => {
    const payment = { id: 'mp_1', status: 'SUCCEEDED', orderId: 'ct1' };
    const body = JSON.stringify(payment, null, 2);
    const headers = { 'MONEI-Signature': sign(body) };
    const res = await post(body, headers);
    expect(res.statusCode).toBe(200);
    expect(apply).toHaveBeenCalledWith(payment);
    expect(res.json()).toEqual({ received: true, ctPaymentId: 'ct1', applied: true });

    expect((await post(JSON.stringify(payment), headers)).statusCode).toBe(401);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  test('unwraps an account-webhook event envelope', async () => {
    const body = JSON.stringify({ type: 'charge.succeeded', object: { id: 'mp_3', status: 'SUCCEEDED' } });
    const res = await post(body, { 'MONEI-Signature': sign(body) });
    expect(res.statusCode).toBe(200);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ id: 'mp_3' }));
  });

  test('rejects a bad signature with 401 and does not touch commercetools', async () => {
    const body = JSON.stringify({ id: 'mp_1', status: 'SUCCEEDED' });
    expect((await post(body, { 'MONEI-Signature': sign(body, 'wrong') })).statusCode).toBe(401);
    expect((await post(body, { 'MONEI-Signature': sign(body).replace('1700000000', '1700000001') })).statusCode).toBe(
      401,
    );
    expect((await post(body, { 'MONEI-Signature': 'deadbeef' })).statusCode).toBe(401);
    expect((await post(body, {})).statusCode).toBe(401);
    expect(apply).not.toHaveBeenCalled();
  });

  test('checks the previous signing secret when a rotated mk_ callback fails verification with the new one', async () => {
    vi.spyOn(Config, 'getConfig').mockReturnValue({
      ...Config.config,
      moneiApiKey: 'mk_test_example',
      moneiSigningSecrets: ['mksec_current', 'mksec_previous'],
    });
    const body = JSON.stringify({ id: 'mp_1', status: 'SUCCEEDED' });
    expect((await post(body, { 'MONEI-Signature': sign(body, 'mksec_previous', 'v2') })).statusCode).toBe(200);
    expect(apply).toHaveBeenCalledOnce();
  });

  test('rejects a v1 signature for an mk_ key even when signed with the API key', async () => {
    const scopedKey = 'mk_test_example';
    vi.spyOn(MoneiClient, 'getMoneiClient').mockReturnValue(new Monei(scopedKey));
    vi.spyOn(Config, 'getConfig').mockReturnValue({
      ...Config.config,
      moneiApiKey: scopedKey,
      moneiSigningSecrets: ['mksec_current'],
    });
    const body = JSON.stringify({ id: 'mp_1', status: 'SUCCEEDED' });
    expect((await post(body, { 'MONEI-Signature': sign(body, scopedKey) })).statusCode).toBe(401);
    expect(apply).not.toHaveBeenCalled();
  });

  test('returns 400 when a valid signature covers malformed JSON', async () => {
    const body = '{"id":';
    expect((await post(body, { 'MONEI-Signature': sign(body) })).statusCode).toBe(400);
  });

  test('returns 400 for a signed body that is not a payment', async () => {
    const body = JSON.stringify({ hello: 'world' });
    expect((await post(body, { 'MONEI-Signature': sign(body) })).statusCode).toBe(400);
  });

  test('returns 500 so MONEI retries when commercetools fails', async () => {
    apply.mockRejectedValue(new Error('ct down'));
    const body = JSON.stringify({ id: 'mp_1', status: 'SUCCEEDED' });
    expect((await post(body, { 'MONEI-Signature': sign(body) })).statusCode).toBe(500);
  });
});
