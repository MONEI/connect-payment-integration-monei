import { expect, type Page, type Route } from '@playwright/test';
import { readGenerated } from '../scripts/api.mjs';
import { cards, expectPaymentResult, openCheckout, paymentCreation } from '../utils/checkout';
import {
  expectCartPayments,
  expectTransactions,
  row,
  test,
  type Checkout,
  type PaymentRef,
} from '../utils/ct';
import { expectMoneiPayment } from '../utils/monei';

type HostedMethod = 'card' | 'mbway' | 'multibanco';

const labels = { card: 'card', mbway: 'MB WAY', multibanco: 'Multibanco' };
const hostedCharge = (state: 'Initial' | 'Pending' | 'Success' | 'Failure') =>
  row('Charge', state, 200);
const unavailable = 'not offered by the e2e MONEI account';

const hostedButton = (page: Page, method: HostedMethod) =>
  page.getByRole('button', { name: `Pay with ${labels[method]}`, exact: true });

async function startHostedPayment(page: Page, checkout: Checkout, method: HostedMethod) {
  await page.getByLabel('I agree to the terms and conditions').check();
  const paymentUrl = `${checkout.processorUrl}/payments`;
  let created: (PaymentRef & { redirectUrl: string }) | undefined;
  const captureCreate = async (route: Route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    // Chromium discards the fetch response body when the browser leaves the checkout.
    if (response.ok()) created = await response.json();
    await route.fulfill({ response });
  };
  await page.route(paymentUrl, captureCreate);
  try {
    const [response, hosted] = await Promise.all([
      paymentCreation(page, checkout),
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          response.request().isNavigationRequest() &&
          response.request().frame() === page.mainFrame() &&
          url.hostname === 'secure.monei.com' &&
          url.pathname.startsWith('/payments/')
        );
      }),
      hostedButton(page, method).click(),
    ]);
    expect(response.status(), 'The connector created a payment').toBe(200);
    expect(created).toMatchObject({
      paymentReference: expect.any(String),
      moneiPaymentId: expect.any(String),
      redirectUrl: expect.any(String),
    });
    const { redirectUrl, ...ref } = created!;
    expect(
      hosted.url() === redirectUrl,
      'The browser follows the redirect from POST /payments',
    ).toBe(true);
    expect(hosted.status()).toBeLessThan(400);
    return ref;
  } finally {
    await page.unroute(paymentUrl, captureCreate);
  }
}

async function completeHostedChallenge(page: Page) {
  const card = page.frameLocator('iframe[title="monei_card_input"]');
  await page.getByTestId('cardholder-name-input').fill('Test Shopper');
  for (const [field, value] of [
    ['card-number-input', cards.challenge],
    ['expiry-date-input', '1234'],
    ['cvc-input', '123'],
  ]) {
    const input = card.getByTestId(field);
    await expect(input).toBeEditable({ timeout: 60_000 });
    await input.click();
    await input.pressSequentially(value, { delay: 40 });
  }
  await expect(card.getByTestId('expiry-date-input')).toHaveValue('12 / 34');
  await page.getByTestId('pay-button').click();

  const challenge = page.getByTestId('complete-button');
  await expect(challenge, 'The full-page MONEI 3DS simulator opened').toBeVisible({
    timeout: 60_000,
  });
  await challenge.click();
}

function countSyncRequests(page: Page, checkout: Checkout, ref: PaymentRef) {
  let count = 0;
  const url = `${checkout.processorUrl}/payments/${ref.paymentReference}/sync`;
  page.on('request', (request) => {
    if (request.url() === url && request.method() === 'POST') count++;
  });
  return () => count;
}

test.describe('Hosted checkout', { tag: '@hosted' }, () => {
  test('hosted card completes a full-page 3DS challenge and syncs once on return', async ({
    checkout,
    ct,
    page,
  }) => {
    await openCheckout(page, checkout);
    const ref = await startHostedPayment(page, checkout, 'card');
    const syncCount = countSyncRequests(page, checkout, ref);

    await completeHostedChallenge(page);

    await expectPaymentResult(page, ref, 'successful');
    expect(syncCount()).toBe(1);
    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [hostedCharge('Success')]);
    await expectMoneiPayment(checkout, ref, 'card', 'SUCCEEDED', { amount: 200 });
  });

  test('leaving the hosted card page via its cancel link still lets the buyer pay the same cart', async ({
    checkout,
    ct,
    page,
  }) => {
    await openCheckout(page, checkout);
    const abandoned = await startHostedPayment(page, checkout, 'card');
    const syncCount = countSyncRequests(page, checkout, abandoned);
    await page.getByTestId('pp-header').getByRole('link').click();
    await expect(hostedButton(page, 'card')).toBeVisible();
    expect(syncCount()).toBe(1);

    const paid = await startHostedPayment(page, checkout, 'card');
    await completeHostedChallenge(page);
    await expectPaymentResult(page, paid, 'successful');
    await expectCartPayments(ct, checkout, [abandoned, paid]);
    await expectTransactions(ct, abandoned, [hostedCharge('Failure')]);
    await expectTransactions(ct, paid, [hostedCharge('Success')]);
    await expectMoneiPayment(checkout, abandoned, undefined, 'CANCELED', { amount: 200 });
    await expectMoneiPayment(checkout, paid, 'card', 'SUCCEEDED', { amount: 200 });
  });

  test('MB WAY starts its own hosted payment on MONEI', async ({ checkout, ct, page }) => {
    test.skip(!JSON.parse(readGenerated('payment-methods.json')).mbway, unavailable);
    await openCheckout(page, checkout, 'mbway');

    const ref = await startHostedPayment(page, checkout, 'mbway');

    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [hostedCharge('Initial')]);
    await expectMoneiPayment(checkout, ref, 'mbway', 'PENDING', { amount: 200 });
  });

  test('returning with an unpaid Multibanco payment reports success and leaves a Pending Charge', async ({
    checkout,
    ct,
    page,
  }) => {
    test.skip(!JSON.parse(readGenerated('payment-methods.json')).multibanco, unavailable);
    await openCheckout(page, checkout, 'multibanco');
    const ref = await startHostedPayment(page, checkout, 'multibanco');
    const syncCount = countSyncRequests(page, checkout, ref);
    await expectMoneiPayment(checkout, ref, 'multibanco', 'PENDING', { amount: 200 });

    // Return to the merchant without submitting a bank payment.
    const query = new URLSearchParams({
      cartId: checkout.cartId,
      ctPaymentReference: ref.paymentReference,
    });
    await page.goto(`/?${query}`);

    await expectPaymentResult(page, ref, 'successful');
    expect(syncCount()).toBe(1);
    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [hostedCharge('Pending')]);
  });
});
