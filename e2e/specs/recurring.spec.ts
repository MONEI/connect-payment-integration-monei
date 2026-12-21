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
  'an enabler payment saves a card for recurring charges without creating a Checkout job',
  { tag: '@sale' },
  async ({ ct, page }) => {
    test.setTimeout(240_000);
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

    const savedCardsQuery = new URLSearchParams({
      where: `customer(id="${customer.id}") and paymentInterface="monei"`,
    });
    let paymentMethodId: string | undefined;
    await expect
      .poll(
        async () => {
          const { results } = await ct.platform<{ results: { id: string }[] }>(
            'Find the recurring shopper’s saved cards',
            `/payment-methods?${savedCardsQuery}`,
          );
          if (results.length !== 1) return false;
          paymentMethodId = results[0].id;
          const sequence = await ifPresent(() =>
            ct.platform(
              'Read the recurring card sequence',
              `/custom-objects/monei-sequences/${paymentMethodId}`,
            ),
          );
          return Boolean(sequence);
        },
        { message: 'The callback saved a recurring card sequence', timeout: 60_000 },
      )
      .toBe(true);
    if (!paymentMethodId) throw new Error('The recurring shopper’s saved card is missing.');

    const renewal: Checkout = {
      ...(await createCheckout(ct, shopper, 'sale', 'recurring-renewal')),
      profile: 'sale',
    };
    const draft = {
      type: 'Recurring',
      cartId: renewal.cartId,
      checkoutTransactionItemId: randomUUID(),
      paymentMethodId,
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
    await expect(
      ct.checkout(
        'Read Checkout recurring payment job',
        `/recurring-payment-jobs/key=${first.paymentReference}`,
      ),
    ).rejects.toMatchObject({ status: 404 });
  },
);
