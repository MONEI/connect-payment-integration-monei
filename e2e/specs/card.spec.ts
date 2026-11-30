import { expect } from '@playwright/test';
import {
  answerChallenge,
  cards,
  challengeButton,
  createdPayment,
  expectPaymentResult,
  finishCard,
  openCheckout,
  payCard,
  paymentError,
  paymentResult,
  submitCard,
} from '../utils/checkout';
import { expectCartPayments, expectTransactions, row, test } from '../utils/ct';
import { expectMoneiPayment } from '../utils/monei';

test.describe('Onsite card', { tag: '@sale' }, () => {
  test('pays and completes 3DS when prompted', async ({ checkout, ct, page }) => {
    const ref = await payCard(page, checkout);
    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [row('Charge', 'Success')]);
    await expectMoneiPayment(checkout, ref, 'card', 'SUCCEEDED');
  });

  test('a failed 3DS challenge records a failed charge', async ({ checkout, ct, page }) => {
    await openCheckout(page, checkout);
    const ref = await createdPayment(await submitCard(page, checkout, cards.challenge));
    await answerChallenge(page, 'fail');
    await expectPaymentResult(page, ref, 'failed');
    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [row('Charge', 'Failure')]);
    await expectMoneiPayment(checkout, ref, 'card', 'FAILED');
  });

  test('a processor decline allows payment on the same cart', async ({ checkout, ct, page }) => {
    await openCheckout(page, checkout);
    const declined = await createdPayment(await submitCard(page, checkout, cards.declined));
    await finishCard(page);
    await expectPaymentResult(page, declined, 'failed');
    await expectTransactions(ct, declined, [row('Charge', 'Failure')]);
    await expectMoneiPayment(checkout, declined, 'card', 'FAILED');

    const paid = await payCard(page, checkout);
    await expectCartPayments(ct, checkout, [declined, paid]);
    await expectTransactions(ct, declined, [row('Charge', 'Failure')]);
    await expectTransactions(ct, paid, [row('Charge', 'Success')]);
    await expectMoneiPayment(checkout, paid, 'card', 'SUCCEEDED');
  });

  test('retrying an abandoned 3DS payment returns in_progress', async ({
    checkout,
    ct,
    page,
    context,
  }) => {
    await openCheckout(page, checkout);
    const ref = await createdPayment(await submitCard(page, checkout, cards.challenge));
    await expect(challengeButton(page)).toBeVisible({ timeout: 60_000 });
    await expectMoneiPayment(checkout, ref, 'card', 'PENDING');
    await page.close();

    const retryPage = await context.newPage();
    await openCheckout(retryPage, checkout);
    const retry = await submitCard(retryPage, checkout, cards.success);
    expect(retry.status()).toBe(409);
    expect(await retry.json()).toMatchObject({ code: 'in_progress' });
    await expect(paymentError(retryPage)).toContainText(/in progress/i);
    await expect(paymentResult(retryPage)).toBeHidden();
    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [row('Charge', 'Pending')]);
    await expectMoneiPayment(checkout, ref, 'card', 'PENDING');
  });

  test('a paid cart returns already_paid and completes with the original reference', async ({
    checkout,
    ct,
    page,
  }) => {
    const ref = await payCard(page, checkout);
    await expectTransactions(ct, ref, [row('Charge', 'Success')]);
    await openCheckout(page, checkout);
    const retry = await submitCard(page, checkout, cards.success);
    expect(retry.status()).toBe(409);
    expect(await retry.json()).toMatchObject({
      code: 'already_paid',
      paymentReference: ref.paymentReference,
    });
    await expectPaymentResult(page, ref, 'successful');
    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [row('Charge', 'Success')]);
    await expectMoneiPayment(checkout, ref, 'card', 'SUCCEEDED');
  });
});
