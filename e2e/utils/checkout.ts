import { expect, type Page, type Response } from '@playwright/test';
import type { Checkout, PaymentRef } from './ct';

export const cards = {
  success: '4444444444444422',
  challenge: '4444444444444406',
  declined: '4444444444444505',
};

type Method = 'card' | 'bizum' | 'paypal' | 'applePay' | 'googlePay' | 'mbway' | 'multibanco';
type Storefront = Pick<Checkout, 'cartId' | 'sessionId' | 'processorUrl'>;

export async function openCheckout(
  page: Page,
  { cartId, sessionId, processorUrl }: Storefront,
  method: Method = 'card',
) {
  const response = page.waitForResponse(`${processorUrl}/operations/config`);
  const query = new URLSearchParams({ cartId, sessionId, processorUrl, method });
  const [config] = await Promise.all([
    response,
    page.goto(`/?${query}`, { waitUntil: 'domcontentloaded' }).catch(() => {
      throw new Error('Could not open the checkout harness.');
    }),
  ]);
  expect(config.status(), 'The real commercetools Session loads').toBe(200);
}

/**
 * Sends `countryCode` with monei.js's account-mode payment-methods request. Without a country,
 * MONEI locates the buyer by IP and offers Bizum only to buyers in Spain, so a CI runner
 * elsewhere would never see the Bizum button.
 */
export async function locateBuyer(page: Page, country = 'ES') {
  await page.route(/\/client-payment-methods\?/, async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has('accountId')) return route.continue();
    url.searchParams.set('countryCode', country);
    await route.continue({ url: url.toString() });
  });
}

export const cardFrame = (page: Page) =>
  page.frameLocator('#monei-card-input iframe[title="monei_card_input"]');

export const paymentResult = (page: Page) => page.locator('#payment-result');
export const paymentError = (page: Page) => page.locator('[data-monei-error]');

export function paymentCreation(page: Page, { processorUrl }: Checkout, timeout = 60_000) {
  return page.waitForResponse(
    (response) =>
      response.url() === `${processorUrl}/payments` && response.request().method() === 'POST',
    { timeout },
  );
}

export async function createdPayment(response: Response): Promise<PaymentRef> {
  expect(response.status(), 'The connector created a payment').toBe(200);
  const { paymentReference, moneiPaymentId } = await response.json();
  expect(typeof paymentReference).toBe('string');
  expect(typeof moneiPaymentId).toBe('string');
  return { paymentReference, moneiPaymentId };
}

export async function submitCard(page: Page, checkout: Checkout, number: string) {
  const frame = cardFrame(page);
  await page.getByLabel('Name on card').fill('Test Shopper');
  for (const [field, text] of [
    ['card-number-input', number],
    ['expiry-date-input', '1234'],
    ['cvc-input', '123'],
  ]) {
    const input = frame.getByTestId(field);
    await expect(input).toBeEditable();
    await input.click();
    await input.press('ControlOrMeta+a');
    await input.pressSequentially(text, { delay: 40 });
  }
  await expect(frame.getByTestId('expiry-date-input')).toHaveValue('12 / 34');
  await expect(frame.getByTestId('cvc-input')).toHaveValue('123');
  await page.getByLabel('I agree to the terms and conditions').check();
  const [response] = await Promise.all([
    paymentCreation(page, checkout),
    page.getByRole('button', { name: 'Pay with component-card' }).click(),
  ]);
  return response;
}

const paymentModal = 'iframe[title="monei_payment_modal"]';

export const challengeButton = (page: Page, outcome: 'complete' | 'fail' = 'complete') =>
  page.frameLocator(paymentModal).frameLocator('iframe').getByTestId(`${outcome}-button`);

export async function answerChallenge(page: Page, outcome: 'complete' | 'fail' = 'complete') {
  const modal = page.locator(paymentModal);
  await expect(modal, 'The monei.js payment modal opened').toBeVisible({ timeout: 60_000 });
  const button = challengeButton(page, outcome);
  await expect(button, 'The MONEI 3DS simulator opened').toBeVisible({ timeout: 60_000 });
  // The simulator can show its HTML before its frame has finished loading.
  await expect
    .poll(() => button.evaluate((element) => element.ownerDocument.readyState), {
      timeout: 60_000,
      message: 'The 3DS simulator frame finished loading',
    })
    .toBe('complete');
  await expect(button).toBeEnabled();
  // Keyboard input follows focus into the nested cross-origin frame.
  await button.focus();
  await expect(button).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(modal, 'monei.js settled the confirmation and removed the modal').toHaveCount(0, {
    timeout: 60_000,
  });
}

export async function finishCard(page: Page) {
  // A fast confirm can finish on its own. Keep the outcome of the wait for the caller.
  let simulatorOpened = false;
  await expect
    .poll(
      async () => {
        if (await paymentResult(page).isVisible()) return true;
        simulatorOpened = await challengeButton(page).isVisible();
        return simulatorOpened;
      },
      { timeout: 60_000, message: 'A checkout result or 3DS challenge appears' },
    )
    .toBe(true);
  if (simulatorOpened) await answerChallenge(page);
}

export async function expectPaymentResult(
  page: Page,
  ref: PaymentRef,
  result: 'successful' | 'failed',
) {
  await expect(paymentResult(page)).toHaveText(`Payment ${result}`, { timeout: 60_000 });
  await expect(paymentResult(page)).toHaveAttribute('data-payment-reference', ref.paymentReference);
}

export async function payCard(page: Page, checkout: Checkout) {
  await openCheckout(page, checkout);
  const ref = await createdPayment(await submitCard(page, checkout, cards.success));
  await finishCard(page);
  await expectPaymentResult(page, ref, 'successful');
  return ref;
}
