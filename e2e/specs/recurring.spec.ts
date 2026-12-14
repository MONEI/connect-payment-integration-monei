import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { ifPresent, readGenerated, runId } from '../scripts/api.mjs';
import { createCheckout } from '../scripts/fixtures.mjs';
import {
  cards,
  createdPayment,
  expectPaymentResult,
  finishCard,
  openCheckout,
  submitCard,
} from '../utils/checkout';
import { expectCartPayments, expectTransactions, row, test, type Checkout } from '../utils/ct';

test(
  'a recurring cart starts a Checkout job and the processor charges its saved card for a renewal',
  { tag: '@sale' },
  async ({ ct, page }) => {
    test.setTimeout(180_000);
    const { setup } = JSON.parse(readGenerated('fixtures.json'));
    const key = `${runId()}-recurring`;
    const address = { ...setup.address, email: `${key}@example.com` };
    const { customer } = await ct.platform<{ customer: { id: string } }>(
      'Create recurring test shopper',
      '/customers',
      'POST',
      { key, email: address.email, password: randomUUID(), addresses: [address] },
    );
    const shopper = { ...setup, customerId: customer.id, address };
    const policy = await ct.platform<{ id: string }>(
      'Create daily recurrence policy',
      '/recurrence-policies',
      'POST',
      {
        key: `${runId()}-daily`,
        schedule: { type: 'standard', intervalUnit: 'Days', value: 1 },
      },
    );
    const origin: Checkout = {
      ...(await createCheckout(ct, shopper, 'sale', 'recurring-origin', {
        recurrencePolicyId: policy.id,
      })),
      profile: 'sale',
    };
    await openCheckout(page, origin);
    await expect(page.getByLabel('Save this card')).not.toBeChecked();
    const first = await createdPayment(await submitCard(page, origin, cards.success));
    await finishCard(page);
    await expectPaymentResult(page, first, 'successful');
    await expectTransactions(ct, first, [row('Charge', 'Success')]);

    type Job = { key: string; originPayment: { id: string }; paymentMethod: { id: string } };
    const lookup = () =>
      ifPresent(() =>
        ct.checkout<Job>(
          'Read Checkout recurring payment job',
          `/recurring-payment-jobs/key=${first.paymentReference}`,
        ),
      ) as Promise<Job | undefined>;
    await expect
      .poll(async () => (await lookup())?.key, {
        message: 'The signed callback created the job with the origin payment id as its key',
        timeout: 60_000,
      })
      .toBe(first.paymentReference);
    const job = await lookup();
    if (!job) throw new Error('Checkout no longer returned the recurring payment job.');
    expect(job.originPayment.id).toBe(first.paymentReference);

    const renewal: Checkout = {
      ...(await createCheckout(ct, shopper, 'sale', 'recurring-renewal')),
      profile: 'sale',
    };
    const draft = {
      type: 'Recurring',
      cartId: renewal.cartId,
      checkoutTransactionItemId: randomUUID(),
      paymentMethodId: job.paymentMethod.id,
    } as const;

    const result = await ct.createTransaction(renewal.processorUrl, draft);
    expect(result.transactionStatus).toEqual({ state: 'Completed', errors: [] });
    const payment = await ct.platform<{ interfaceId: string }>(
      'Read recurring payment',
      `/payments/${result.paymentId}`,
    );
    const ref = { paymentReference: result.paymentId, moneiPaymentId: payment.interfaceId };
    await expectTransactions(ct, ref, [row('Charge', 'Success')]);
    await expectCartPayments(ct, renewal, [ref]);
    expect(await ct.createTransaction(renewal.processorUrl, draft)).toEqual(result);
  },
);
