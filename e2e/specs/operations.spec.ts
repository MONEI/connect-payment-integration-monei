import { expect } from '@playwright/test';
import { payCard } from '../utils/checkout';
import { euros, expectCartPayments, expectTransactions, readPayment, row, test } from '../utils/ct';
import { authProcessorMoneiRequests, expectMoneiPayment, replayAuthCallback } from '../utils/monei';
import { payPayPal, paypalTimeout } from '../utils/paypal';

for (const [method, authorize] of [
  ['card', payCard],
  ['paypal', payPayPal],
] as const) {
  test.describe(`Operations on an authorized ${method} payment`, { tag: '@auth' }, () => {
    if (method === 'paypal') {
      test.describe.configure({ retries: process.env.CI ? 1 : 0, timeout: paypalTimeout });
      test('refuses a partial capture without MONEI requests even when a callback fetches the payment', async ({
        checkout,
        ct,
        page,
      }) => {
        const ref = await payPayPal(page, checkout);
        const authorization = row('Authorization', 'Success');
        await expectTransactions(ct, ref, [authorization]);
        await expectMoneiPayment(checkout, ref, 'paypal', 'AUTHORIZED');

        const before = authProcessorMoneiRequests(ref, 'intent');
        const callbacks = authProcessorMoneiRequests(ref, 'callback');
        await replayAuthCallback(checkout, ref);
        expect(authProcessorMoneiRequests(ref, 'callback')).toBeGreaterThan(callbacks);

        const capture = await ct.paymentIntent(checkout.processorUrl, ref.paymentReference, {
          action: 'capturePayment',
          amount: euros(60),
        });
        expect(capture).toEqual({
          outcome: 'rejected',
          message: 'PayPal payments can only be captured in full',
        });
        expect(authProcessorMoneiRequests(ref, 'intent')).toBe(before);
        await expectCartPayments(ct, checkout, [ref]);
        await expectTransactions(ct, ref, [authorization]);
        await expectMoneiPayment(checkout, ref, 'paypal', 'AUTHORIZED');
      });
    }
    for (const amount of method === 'card' ? [60, 100] : [100]) {
      test(`captures €${(amount / 100).toFixed(2)} and records the exact charge`, async ({
        checkout,
        ct,
        page,
      }) => {
        const ref = await authorize(page, checkout);
        await expectTransactions(ct, ref, [row('Authorization', 'Success')]);
        await expectMoneiPayment(checkout, ref, method, 'AUTHORIZED');

        const capture = await ct.paymentIntent(checkout.processorUrl, ref.paymentReference, {
          action: 'capturePayment',
          amount: euros(amount),
        });
        expect(capture.outcome).toBe('approved');
        expect(authProcessorMoneiRequests(ref, 'intent')).toBeGreaterThan(0);
        await expectCartPayments(ct, checkout, [ref]);
        await expectTransactions(ct, ref, [
          row('Authorization', 'Success'),
          row('Charge', 'Success', amount),
        ]);
        await expectMoneiPayment(checkout, ref, method, 'SUCCEEDED', { amount });
      });
    }

    test('cancels the authorization', async ({ checkout, ct, page }) => {
      const ref = await authorize(page, checkout);
      await expectTransactions(ct, ref, [row('Authorization', 'Success')]);
      await expectMoneiPayment(checkout, ref, method, 'AUTHORIZED');

      const cancellation = await ct.paymentIntent(checkout.processorUrl, ref.paymentReference, {
        action: 'cancelPayment',
      });
      expect(cancellation.outcome).toBe('approved');
      await expectCartPayments(ct, checkout, [ref]);
      await expectTransactions(ct, ref, [
        row('Authorization', 'Success'),
        row('CancelAuthorization', 'Success'),
      ]);
      await expectMoneiPayment(checkout, ref, method, 'CANCELED');
    });
  });
}

test.describe('Refunds on a charged cart', { tag: '@sale' }, () => {
  test('refunds part of a sale and then the rest', async ({ checkout, ct, page }) => {
    const ref = await payCard(page, checkout);
    const refund = (amount: number) =>
      ct.paymentIntent(checkout.processorUrl, ref.paymentReference, {
        action: 'refundPayment',
        amount: euros(amount),
      });
    const charge = row('Charge', 'Success');

    expect((await refund(40)).outcome).toBe('approved');
    await expectTransactions(ct, ref, [charge, row('Refund', 'Success', 40)]);
    await expectMoneiPayment(checkout, ref, 'card', 'PARTIALLY_REFUNDED', { refundedAmount: 40 });

    expect((await refund(60)).outcome).toBe('approved');
    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [
      charge,
      row('Refund', 'Success', 40),
      row('Refund', 'Success', 60),
    ]);
    await expectMoneiPayment(checkout, ref, 'card', 'REFUNDED', { refundedAmount: 100 });
  });

  test('equal back-to-back refunds preserve the first successful transaction', async ({
    checkout,
    ct,
    page,
  }) => {
    const ref = await payCard(page, checkout);
    const refund = () =>
      ct.paymentIntent(checkout.processorUrl, ref.paymentReference, {
        action: 'refundPayment',
        amount: euros(30),
      });
    expect((await refund()).outcome).toBe('approved');
    const before = await readPayment(ct, ref);
    const second = await refund();
    expect(second.outcome).toMatch(/^(approved|rejected)$/);

    const success = second.outcome === 'approved';
    const charge = row('Charge', 'Success');
    const first = row('Refund', 'Success', 30);
    const secondState = success ? 'Success' : 'Failure';
    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [charge, first, row('Refund', secondState, 30)]);

    const after = await readPayment(ct, ref);
    const firstRefund = before.transactions.find(({ type }) => type === 'Refund');
    expect(firstRefund?.state).toBe('Success');
    expect(after.transactions.find(({ id }) => id === firstRefund?.id)?.state).toBe('Success');
    await expectMoneiPayment(checkout, ref, 'card', 'PARTIALLY_REFUNDED', {
      refundedAmount: success ? 60 : 30,
    });
    console.log(
      `Back-to-back refunds: CT Refund Success + Refund ${secondState}; MONEI refunded €${success ? '0.60' : '0.30'}.`,
    );
  });
});
