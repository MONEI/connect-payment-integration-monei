import { expect, type Page } from '@playwright/test';
import { hasV2Credentials } from '../scripts/api.mjs';
import {
  answerChallenge,
  cards,
  challengeButton,
  createdPayment,
  openCheckout,
  paymentResult,
  submitCard,
} from '../utils/checkout';
import { expectCartPayments, expectTransactions, row, test, type Checkout } from '../utils/ct';
import { expectMoneiPayment } from '../utils/monei';

async function blockBrowserReturn(page: Page, checkout: Checkout) {
  let blockedSync = false;
  await page.route(/\/\?.*\bctPaymentReference=/, (route) => route.abort());
  await page.route(
    (url) => url.origin === checkout.processorUrl && /\/payments\/[^/]+\/sync$/.test(url.pathname),
    async (route) => {
      blockedSync = true;
      await route.abort();
    },
  );
  return () => blockedSync;
}

for (const { profile, version, type, status } of [
  { profile: 'auth', version: 'v1', type: 'Authorization', status: 'AUTHORIZED' },
  { profile: 'sale', version: 'v2', type: 'Charge', status: 'SUCCEEDED' },
] as const) {
  test(
    `${version} signed callback alone settles the CT Payment with the browser return blocked`,
    { tag: `@${profile}` },
    async ({ checkout, ct, page }) => {
      test.skip(
        version === 'v2' && !hasV2Credentials(),
        'Requires MONEI_TEST_MK_KEY and MONEI_TEST_SIGNING_SECRET.',
      );
      const blockedSync = await blockBrowserReturn(page, checkout);
      await openCheckout(page, checkout);
      const ref = await createdPayment(await submitCard(page, checkout, cards.challenge));
      await expect(challengeButton(page)).toBeVisible({ timeout: 60_000 });
      await expectTransactions(ct, ref, [row(type, 'Initial')]);
      await expectMoneiPayment(checkout, ref, 'card', 'PENDING');

      await answerChallenge(page);
      await expect
        .poll(blockedSync, { message: 'The browser sync was blocked', timeout: 60_000 })
        .toBe(true);
      await expectMoneiPayment(checkout, ref, 'card', status);
      await expectTransactions(ct, ref, [row(type, 'Success')]);
      await expectCartPayments(ct, checkout, [ref]);
      await expect(paymentResult(page)).toBeHidden();
    },
  );
}
