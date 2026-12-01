import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { eventsUrl, monei, readGenerated } from '../scripts/api.mjs';
import { createCheckout } from '../scripts/fixtures.mjs';
import {
  cards,
  createdPayment,
  expectPaymentResult,
  finishCard,
  openCheckout,
  payCard,
  submitCard,
} from '../utils/checkout';
import { test, type Checkout, type PaymentRef } from '../utils/ct';

type Mapping = { value: Record<string, string> };
type SavedCard = { id: string; token: { value: string } };
type DeletedMessage = { type: 'CustomerDeleted'; resource: { typeId: 'customer'; id: string } };

function readMoneiPayment({ moneiPaymentId }: PaymentRef) {
  return monei(
    'Read linked MONEI payment',
    `/payments/${moneiPaymentId}`,
    'GET',
    undefined,
    'sale',
  );
}

test(
  'registered payments reuse the MONEI customer and recover after its deletion',
  { tag: '@sale' },
  async ({ ct, page }) => {
    test.setTimeout(240_000);
    const { linkedShopper } = JSON.parse(readGenerated('fixtures.json'));
    const mappingPath = `/custom-objects/monei-customers/${linkedShopper.customerId}`;
    const pay = async () => {
      const checkout: Checkout = {
        ...(await createCheckout(ct, linkedShopper, 'sale', randomUUID())),
        profile: 'sale',
      };
      return readMoneiPayment(await payCard(page, checkout));
    };

    const first = await pay();
    const originalId = first.customerId;
    expect(Boolean(originalId), 'The first signed-in payment links a MONEI customer').toBe(true);
    const mappingKey = `${first.accountId}:test`;
    const mappedId = async () =>
      (await ct.platform<Mapping>('Read customer mapping', mappingPath)).value[mappingKey];
    expect(await mappedId()).toBe(originalId);
    expect((await pay()).customerId, 'The next payment reuses the link').toBe(originalId);

    await monei(
      'Delete the linked MONEI customer',
      `/customers/${originalId}`,
      'DELETE',
      undefined,
      'sale',
    );
    const recovered = await pay();
    expect(
      recovered.customerId ?? null,
      'The first payment after deletion succeeds without a customer link',
    ).toBeNull();
    expect(await mappedId(), 'The stale link was removed').toBeUndefined();

    const relinked = await pay();
    expect(Boolean(relinked.customerId), 'A later payment creates a new customer link').toBe(true);
    expect(relinked.customerId).not.toBe(originalId);
    expect(await mappedId()).toBe(relinked.customerId);
  },
);

test(
  'a CustomerDeleted message removes the linked MONEI customer and saved cards',
  { tag: '@sale' },
  async ({ ct, page, request }) => {
    test.setTimeout(180_000);
    const { deletedShopper } = JSON.parse(readGenerated('fixtures.json'));
    const { customerId } = deletedShopper;
    const checkout: Checkout = {
      ...(await createCheckout(ct, deletedShopper, 'sale', randomUUID())),
      profile: 'sale',
    };
    await openCheckout(page, checkout);
    await page.getByLabel('Save this card').check();
    const payment = await createdPayment(await submitCard(page, checkout, cards.success));
    await finishCard(page);
    await expectPaymentResult(page, payment, 'successful');
    const { customerId: moneiCustomerId } = await readMoneiPayment(payment);
    expect(Boolean(moneiCustomerId), 'The save payment is linked to a MONEI customer').toBe(true);

    const cardQuery = new URLSearchParams({ where: `customer(id="${customerId}")` });
    async function ctCards() {
      const { results } = await ct.platform<{ results: SavedCard[] }>(
        'List saved CT cards',
        `/payment-methods?${cardQuery}`,
      );
      return results;
    }
    await expect
      .poll(async () => (await ctCards()).length, {
        message: 'The signed callback saved one card for the buyer',
        timeout: 60_000,
      })
      .toBe(1);
    const [savedCard] = await ctCards();
    const moneiCustomerPath = `/customers/${moneiCustomerId}`;
    const moneiCardsPath = `${moneiCustomerPath}/payment-methods`;
    await expect
      .poll(
        async () => {
          const methods = await monei(
            'List MONEI customer payment methods',
            moneiCardsPath,
            'GET',
            undefined,
            'sale',
          );
          return methods.some(({ id }: { id: string }) => id === savedCard.token.value);
        },
        { message: 'MONEI holds the card saved by commercetools' },
      )
      .toBe(true);

    const customerPath = `/customers/${customerId}`;
    const { version } = await ct.platform<{ version: number }>(
      'Read the CT customer',
      customerPath,
    );
    await ct.platform('Delete the CT customer', `${customerPath}?version=${version}`, 'DELETE');
    await expect(
      ct.platform('Look up the surviving CT card', `/payment-methods/${savedCard.id}`),
    ).resolves.toMatchObject({ id: savedCard.id });

    const messageQuery = new URLSearchParams({
      where: `resource(id="${customerId}") and type="CustomerDeleted"`,
      limit: '1',
    });
    let message: DeletedMessage | undefined;
    await expect
      .poll(
        async () => {
          const { results } = await ct.platform<{ results: DeletedMessage[] }>(
            'Find the CustomerDeleted Message',
            `/messages?${messageQuery}`,
          );
          [message] = results;
          return message?.type;
        },
        { message: 'Messages Query returns the deletion event for this buyer', timeout: 90_000 },
      )
      .toBe('CustomerDeleted');

    const response = await request.post(eventsUrl, {
      data: { message: { data: Buffer.from(JSON.stringify(message)).toString('base64') } },
    });
    expect(response.status(), 'The events app acknowledges the Pub/Sub push').toBe(204);
    await expect(
      monei('Look up the deleted MONEI customer', moneiCustomerPath, 'GET', undefined, 'sale'),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      monei(
        'Look up MONEI cards for the deleted customer',
        moneiCardsPath,
        'GET',
        undefined,
        'sale',
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      ct.platform('Look up the removed CT card', `/payment-methods/${savedCard.id}`),
    ).rejects.toMatchObject({ status: 404 });
    expect(await ctCards()).toEqual([]);
  },
);
