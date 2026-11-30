import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { monei } from '../scripts/api.mjs';
import type { Checkout, PaymentRef } from './ct';

export function authProcessorMoneiRequests(
  { moneiPaymentId }: PaymentRef,
  source: 'intent' | 'callback',
) {
  const compose = fileURLToPath(new URL('../compose.yaml', import.meta.url));
  let logs: string;
  try {
    logs = execFileSync(
      'docker',
      ['compose', '-f', compose, 'logs', '--no-log-prefix', 'processor-auth'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch {
    throw new Error('Could not read the AUTH processor’s request observations.');
  }
  const hash = createHash('sha256').update(encodeURIComponent(moneiPaymentId)).digest('hex');
  return logs.split('\n').filter((line) => line === `e2e-monei-request ${source} ${hash}`).length;
}

export async function replayAuthCallback(
  { processorUrl }: Checkout,
  { moneiPaymentId }: PaymentRef,
) {
  const key = process.env.MONEI_TEST_PK_KEY;
  if (!key?.startsWith('pk_test_'))
    throw new Error('The AUTH callback requires a sandbox partner key.');
  const body = JSON.stringify({ id: moneiPaymentId });
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', key).update(`${timestamp}.${body}`).digest('hex');
  const response = await fetch(`${processorUrl}/webhooks/monei`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'MONEI-Signature': `t=${timestamp},v1=${digest}`,
    },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  expect(response.status, 'The AUTH processor accepts the replayed sandbox callback').toBe(200);
}

type PaymentStatus =
  | 'PENDING'
  | 'AUTHORIZED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELED'
  | 'PARTIALLY_REFUNDED'
  | 'REFUNDED';
type Method = 'card' | 'bizum' | 'paypal' | 'mbway' | 'multibanco';

export async function expectMoneiPayment(
  { profile }: Checkout,
  { paymentReference, moneiPaymentId }: PaymentRef,
  method: Method | undefined,
  status: PaymentStatus,
  { amount = 100, refundedAmount = 0 } = {},
) {
  await expect
    .poll(
      async () => {
        const payment = await monei(
          'Read MONEI payment',
          `/payments/${encodeURIComponent(moneiPaymentId)}`,
          'GET',
          undefined,
          profile,
        );
        return {
          id: payment.id,
          orderId: payment.orderId,
          ctPaymentId: payment.metadata?.ctPaymentId,
          transactionType: payment.metadata?.transactionType,
          paymentMethod: payment.paymentMethod?.method,
          currency: payment.currency,
          amount: payment.amount,
          livemode: payment.livemode,
          status: payment.status,
          refundedAmount: payment.refundedAmount ?? 0,
        };
      },
      { message: 'MONEI API reports the expected sandbox payment', timeout: 60_000 },
    )
    .toMatchObject({
      id: moneiPaymentId,
      orderId: paymentReference,
      ctPaymentId: paymentReference,
      transactionType: profile === 'auth' ? 'AUTH' : 'SALE',
      ...(status !== 'PENDING' && { paymentMethod: method }),
      currency: 'EUR',
      amount,
      livemode: false,
      status,
      refundedAmount,
    });
}
