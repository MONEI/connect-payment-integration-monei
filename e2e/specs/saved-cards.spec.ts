import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { monei, readGenerated } from '../scripts/api.mjs';
import { createCheckout } from '../scripts/fixtures.mjs';
import {
  cards,
  createdPayment,
  expectPaymentResult,
  finishCard,
  openCheckout,
  paymentCreation,
  submitCard,
} from '../utils/checkout';
import { expectCartPayments, expectTransactions, row, test, type Checkout } from '../utils/ct';
import { expectMoneiPayment } from '../utils/monei';

type DisplayedCard = {
  id: string;
  displayOptions: { endDigits: string; expiryMonth: number; expiryYear: number };
};

function storedCards(checkout: Checkout) {
  return `${checkout.processorUrl}/stored-payment-methods`;
}

function sessionHeaders(checkout: Checkout) {
  return { 'X-Session-Id': checkout.sessionId };
}

test(
  'a buyer saves, reuses, and deletes a card that another buyer cannot see or charge',
  { tag: '@sale' },
  async ({ checkout, ct, page, request }) => {
    test.setTimeout(180_000);
    const { setup, otherShopper } = JSON.parse(readGenerated('fixtures.json'));
    await openCheckout(page, checkout);
    await page.getByLabel('Save this card').check();
    const first = await createdPayment(await submitCard(page, checkout, cards.success));
    await finishCard(page);
    await expectPaymentResult(page, first, 'successful');

    async function list(session: Checkout): Promise<DisplayedCard[]> {
      const response = await request.get(storedCards(session), {
        headers: sessionHeaders(session),
      });
      expect(response.status()).toBe(200);
      const { storedPaymentMethods } = await response.json();
      expect(storedPaymentMethods.some((card: object) => 'token' in card)).toBe(false);
      return storedPaymentMethods;
    }

    await expect
      .poll(async () => (await list(checkout)).length, {
        message: 'The signed callback saved one card for the buyer',
        timeout: 60_000,
      })
      .toBe(1);
    const [storedCard] = await list(checkout);
    expect(storedCard.displayOptions).toMatchObject({
      endDigits: '4422',
      expiryMonth: 12,
      expiryYear: 2034,
    });
    const paymentMethodPath = `/payment-methods/${storedCard.id}`;
    const ctCard = (await ct.platform('Read saved CT PaymentMethod', paymentMethodPath)) as {
      token?: { value: string };
    };
    const token = ctCard.token?.value;
    expect(Boolean(token), 'commercetools stores the payment token').toBe(true);

    const firstPayment = await monei(
      'Read first payment for saved card',
      `/payments/${first.moneiPaymentId}`,
      'GET',
      undefined,
      'sale',
    );
    expect(Boolean(firstPayment.customerId), 'The save payment is linked to a MONEI customer').toBe(
      true,
    );
    const moneiCardsPath = `/customers/${firstPayment.customerId}/payment-methods`;
    const moneiHasCard = async () => {
      const methods = await monei(
        'List MONEI customer payment methods',
        moneiCardsPath,
        'GET',
        undefined,
        'sale',
      );
      return methods.some(({ id }: { id: string }) => id === token);
    };
    await expect.poll(moneiHasCard, { message: 'MONEI holds the same saved card' }).toBe(true);

    const other: Checkout = {
      ...(await createCheckout(ct, otherShopper, 'sale', randomUUID())),
      profile: 'sale',
    };
    expect(await list(other), 'The second buyer cannot list the saved card').toEqual([]);
    const forbidden = await request.post(`${other.processorUrl}/payments`, {
      headers: sessionHeaders(other),
      data: { method: 'card', storedPaymentMethodId: storedCard.id },
    });
    expect(forbidden.status(), 'The second buyer cannot charge the saved card by ID').toBe(400);
    expect(await forbidden.json()).toMatchObject({ code: 'refused' });
    await expectCartPayments(ct, other, []);

    const reuse: Checkout = {
      ...(await createCheckout(ct, setup, 'sale', randomUUID())),
      profile: 'sale',
    };
    await openCheckout(page, reuse);
    await page.getByRole('radio', { name: 'Saved card ending in 4422' }).check();
    await page.getByLabel('I agree to the terms and conditions').check();
    const [response] = await Promise.all([
      paymentCreation(page, reuse),
      page.getByRole('button', { name: 'Pay with saved card' }).click(),
    ]);
    const submitted = response.request().postDataJSON();
    expect(Object.keys(submitted).sort()).toEqual(['method', 'storedPaymentMethodId']);
    expect(submitted.method === 'card' && submitted.storedPaymentMethodId === storedCard.id).toBe(
      true,
    );
    const second = await createdPayment(response);
    expect(
      Object.hasOwn(await response.json(), 'redirectUrl'),
      'The sandbox saved-token payment is frictionless',
    ).toBe(false);
    await expectPaymentResult(page, second, 'successful');
    await expectTransactions(ct, second, [row('Charge', 'Success')]);
    await expectMoneiPayment(reuse, second, 'card', 'SUCCEEDED');

    const [deleted] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url() === `${storedCards(reuse)}/${storedCard.id}` &&
          response.request().method() === 'DELETE',
      ),
      page.getByRole('button', { name: 'Remove saved card' }).click(),
    ]);
    expect(deleted.status()).toBe(200);
    await expect(page.getByRole('radio', { name: 'Saved card ending in 4422' })).toHaveCount(0);
    expect(await list(reuse)).toEqual([]);
    await expect(
      ct.platform('Look up the deleted CT PaymentMethod', paymentMethodPath),
    ).rejects.toMatchObject({ status: 404 });
    await expect
      .poll(moneiHasCard, { message: 'The deleted card is also gone at MONEI' })
      .toBe(false);
  },
);
