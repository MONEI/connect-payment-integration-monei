import { randomUUID } from 'node:crypto';
import { expect, test as base } from '@playwright/test';
import { commercetools, profiles, readGenerated } from '../scripts/api.mjs';
import { createCheckout } from '../scripts/fixtures.mjs';

export type Profile = keyof typeof profiles;
export type PaymentRef = { paymentReference: string; moneiPaymentId: string };
export type Checkout = {
  cartId: string;
  sessionId: string;
  processorUrl: string;
  profile: Profile;
};
export type Transaction = {
  id: string;
  type: 'Authorization' | 'Charge' | 'CancelAuthorization' | 'Refund';
  state: 'Initial' | 'Pending' | 'Success' | 'Failure';
  amount: { centAmount: number; currencyCode: string };
};
type Payment = { interfaceId: string; transactions: Transaction[] };
type Cart = { paymentInfo?: { payments: { id: string }[] } };
type PaymentAction =
  | { action: 'capturePayment' | 'refundPayment'; amount: Transaction['amount'] }
  | { action: 'cancelPayment' };

type Ct = {
  platform<T = Cart | Payment>(
    label: string,
    path: string,
    method?: string,
    body?: unknown,
  ): Promise<T>;
  checkout<T>(label: string, path: string, method?: string): Promise<T>;
  createTransaction(
    processorUrl: string,
    draft: { type: 'Recurring'; cartId: string; checkoutTransactionItemId: string; paymentMethodId: string },
  ): Promise<{ paymentId: string; transactionStatus: { state: string; errors: { code: string; message: string }[] } }>;
  paymentIntent(
    processorUrl: string,
    paymentId: string,
    action: PaymentAction,
  ): Promise<{ outcome: 'approved' | 'rejected' | 'received'; message?: string }>;
};

export const test = base.extend<{ checkout: Checkout; ct: Ct }>({
  ct: async ({}, use) => {
    await use(await commercetools());
  },
  checkout: async ({ ct }, use, { project }) => {
    const profile = project.name as Profile;
    const { setup } = JSON.parse(readGenerated('fixtures.json'));
    const fixture = await createCheckout(ct, setup, profile, randomUUID());
    await use({ ...fixture, profile });
  },
});

export const euros = (centAmount: number) => ({ centAmount, currencyCode: 'EUR' });

export function row(type: Transaction['type'], state: Transaction['state'], cents = 100) {
  return { type, state, amount: euros(cents) };
}

export async function expectCartPayments(ct: Ct, { cartId }: Checkout, refs: PaymentRef[]) {
  const cart = (await ct.platform('Read test cart', `/carts/${cartId}`)) as Cart;
  expect((cart.paymentInfo?.payments ?? []).map(({ id }) => id)).toEqual(
    refs.map(({ paymentReference }) => paymentReference),
  );
}

export async function readPayment(ct: Ct, { paymentReference }: PaymentRef) {
  return (await ct.platform('Read CT Payment', `/payments/${paymentReference}`)) as Payment;
}

export async function expectTransactions(ct: Ct, ref: PaymentRef, rows: ReturnType<typeof row>[]) {
  await expect
    .poll(
      async () => {
        const payment = await readPayment(ct, ref);
        return {
          interfaceId: payment.interfaceId,
          transactions: payment.transactions.map(({ type, state, amount }) => ({
            type,
            state,
            amount: { centAmount: amount.centAmount, currencyCode: amount.currencyCode },
          })),
        };
      },
      { message: 'CT Payment has exactly the expected transactions', timeout: 60_000 },
    )
    .toEqual({
      interfaceId: ref.moneiPaymentId,
      transactions: rows,
    });
}
