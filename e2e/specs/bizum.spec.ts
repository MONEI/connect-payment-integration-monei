import { expect } from '@playwright/test';
import {
  createdPayment,
  expectPaymentResult,
  locateBuyer,
  openCheckout,
  paymentCreation,
} from '../utils/checkout';
import { expectCartPayments, expectTransactions, row, test } from '../utils/ct';
import { expectMoneiPayment } from '../utils/monei';

test('Bizum pays with the sandbox phone', { tag: '@sale' }, async ({ checkout, ct, page }) => {
  await locateBuyer(page, 'ES');
  await openCheckout(page, checkout, 'bizum');
  await page.frameLocator('iframe[title="monei_bizum_button"]').getByTestId('bizum-button').click();
  const modal = page.frameLocator('iframe[title="monei_bizum"]');
  const phone = modal.getByTestId('bizum-phone-input');
  await expect(async () => {
    // The modal initializes the input after it paints.
    await phone.fill('');
    await phone.pressSequentially('+34500000000', { delay: 30 });
    expect((await phone.inputValue()).replace(/\D/g, '')).toBe('34500000000');
  }).toPass({ timeout: 30_000 });

  const [response] = await Promise.all([
    paymentCreation(page, checkout),
    modal.getByTestId('bizum-pay-button').click(),
  ]);
  const ref = await createdPayment(response);
  await expectPaymentResult(page, ref, 'successful');
  await expectCartPayments(ct, checkout, [ref]);
  await expectTransactions(ct, ref, [row('Charge', 'Success')]);
  await expectMoneiPayment(checkout, ref, 'bizum', 'SUCCEEDED');
});
