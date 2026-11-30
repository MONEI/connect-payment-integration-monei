import { expect, type Frame, type Page } from '@playwright/test';
import { createdPayment, expectPaymentResult, openCheckout, paymentCreation } from './checkout';
import type { Checkout } from './ct';

// Public buyer fixture from https://docs.monei.com/testing#test-paypal
const buyer = { email: 'paypal-personal@monei.net', password: 'monei12345' };
const stepTimeout = 90_000;
export const paypalTimeout = 300_000;

function isPayPalCheckout(value: string) {
  const url = new URL(value || 'about:blank');
  return (
    /(^|\.)sandbox\.paypal\.com$/.test(url.hostname) && !url.pathname.includes('smart/buttons')
  );
}

async function openPayPal(page: Page) {
  const button = page
    .frameLocator('iframe[name^="__zoid__paypal_buttons"]')
    .locator('[data-funding-source="paypal"], .paypal-button')
    .first();
  await expect(button, 'The PayPal button mounted').toBeVisible({ timeout: 60_000 });
  await button.click();

  let surface: Page | Frame | undefined;
  let nextClick = Date.now() + 10_000;
  await expect
    .poll(
      async () => {
        const popups = page
          .context()
          .pages()
          .filter((other) => other !== page);
        surface =
          popups.find((popup) => isPayPalCheckout(popup.url())) ??
          page.frames().find((frame) => isPayPalCheckout(frame.url()));
        if (surface) return true;
        // The sandbox occasionally ignores the first click without opening even a blank popup.
        if (
          !popups.length &&
          Date.now() >= nextClick &&
          !(await page.locator('[id^="paypal-overlay-"]').count())
        ) {
          await button.click();
          nextClick = Date.now() + 10_000;
        }
        return false;
      },
      { message: 'PayPal opens its sandbox checkout', timeout: stepTimeout, intervals: [500] },
    )
    .toBe(true);
  return surface!;
}

async function approvePayPal(surface: Page | Frame) {
  const email = surface.locator('#email:visible, [name="login_email"]:visible').first();
  const confirm = surface
    .locator(
      [
        '[data-testid="submit-button-initial"]',
        '#payment-submit-btn',
        '[data-testid="continue-button"]',
        '#one-time-cta',
        'button[data-atomic-wait-intent="Pay_With_PayPal"]',
      ]
        .map((selector) => selector + ':visible')
        .join(', '),
    )
    .first();
  await expect(email.or(confirm).first()).toBeVisible({ timeout: stepTimeout });
  if (await email.isVisible()) {
    await expect(async () => {
      await email.fill('');
      await email.pressSequentially(buyer.email, { delay: 20 });
      expect((await email.inputValue()) === buyer.email).toBe(true);
    }).toPass({ timeout: 30_000 });
    await surface
      .locator('#btnNext, [name="btnNext"], button[data-atomic-wait-intent="Submit_Email"]')
      .first()
      .click();

    const password = surface.locator('#password:visible, [name="login_password"]:visible').first();
    const login = surface
      .locator(
        [
          '#btnLogin:visible',
          '[name="btnLogin"]:visible',
          'button[data-atomic-wait-intent="Submit_Password"]:visible',
          'button:text-is("Log In"):visible',
        ].join(', '),
      )
      .first();
    await expect(login).toBeVisible({ timeout: stepTimeout });
    await password.fill(buyer.password);
    await login.click();
  }
  await confirm.click({ timeout: stepTimeout });
}

export async function payPayPal(page: Page, checkout: Checkout) {
  await openCheckout(page, checkout, 'paypal');
  const surface = await openPayPal(page);
  // Begin watching before approval because the storefront can create the payment right away.
  const [response] = await Promise.all([
    paymentCreation(page, checkout, paypalTimeout),
    approvePayPal(surface),
  ]);
  const ref = await createdPayment(response);
  await expectPaymentResult(page, ref, 'successful');
  return ref;
}
