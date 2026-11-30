import { expectCartPayments, expectTransactions, row, test } from '../utils/ct';
import { expectMoneiPayment } from '../utils/monei';
import { payPayPal, paypalTimeout } from '../utils/paypal';

test.describe('Onsite PayPal', { tag: '@sale' }, () => {
  test.describe.configure({ retries: process.env.CI ? 1 : 0, timeout: paypalTimeout });

  test('the sandbox buyer pays with PayPal', async ({ checkout, ct, page }) => {
    const ref = await payPayPal(page, checkout);
    await expectCartPayments(ct, checkout, [ref]);
    await expectTransactions(ct, ref, [row('Charge', 'Success')]);
    await expectMoneiPayment(checkout, ref, 'paypal', 'SUCCEEDED');
  });
});
