import { expect } from '@playwright/test';
import { monei } from '../scripts/api.mjs';
import { openCheckout, paymentError } from '../utils/checkout';
import { expectCartPayments, test } from '../utils/ct';

test(
  'Apple Pay and Google Pay mount the wallet component without creating a payment',
  { tag: '@sale' },
  async ({ checkout, ct, page }) => {
    const { paymentMethods, livemode } = await monei(
      'Read sandbox wallet availability',
      '/allowed-payment-methods',
      'GET',
      undefined,
      checkout.profile,
    );
    expect(livemode).toBe(false);
    expect(paymentMethods).toEqual(expect.arrayContaining(['applePay', 'googlePay']));

    let createRequests = 0;
    page.on('request', (request) => {
      if (request.url() === `${checkout.processorUrl}/payments` && request.method() === 'POST') {
        createRequests++;
      }
    });
    for (const method of ['applePay', 'googlePay'] as const) {
      await openCheckout(page, checkout, method);
      const wallet = page.frameLocator('iframe[title="monei_payment_request"]');
      await expect(wallet.getByRole('button', { name: 'Google Pay' })).toBeVisible({
        timeout: 60_000,
      });
      await expect(paymentError(page)).toBeEmpty();
    }
    await expectCartPayments(ct, checkout, []);
    expect(createRequests).toBe(0);
  },
);
