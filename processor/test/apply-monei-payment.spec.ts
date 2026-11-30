import { ErrorConcurrentModification } from '@commercetools/connect-payments-sdk';
import type { Payment, Transaction, TransactionState, TransactionType } from '@commercetools/platform-sdk';
import type { PaymentStatus } from '@monei-js/node-sdk';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { computeTransactionActions, writeTransactions } from '../src/libs/write-transactions';
import { paymentSDK } from '../src/payment-sdk';
import { computeMoneiPaymentActions, resolveCtPaymentId } from '../src/services/apply-monei-payment';
import { mockGetPaymentResultWithoutTransactions } from './utils/mock-payment-results';

const moneiId = 'monei-payment-id';
const payment: Payment = { ...mockGetPaymentResultWithoutTransactions, interfaceId: moneiId };
const { centAmount, currencyCode } = payment.amountPlanned;
const amount = { centAmount, currencyCode };

function moneiPayment(status: PaymentStatus, transactionType: 'AUTH' | 'SALE' = 'SALE') {
  return {
    id: moneiId,
    amount: centAmount,
    currency: currencyCode,
    status,
    metadata: { ctPaymentId: payment.id, transactionType },
  };
}

function row(type: TransactionType, state: TransactionState): Transaction {
  return { id: `${type}-id`, type, state, amount: payment.amountPlanned, interactionId: moneiId, interfaceId: moneiId };
}

function addBase(type: TransactionType, state: TransactionState) {
  return {
    action: 'addTransaction',
    transaction: { type, state, amount, interactionId: moneiId, interfaceId: moneiId },
  };
}

function changeCharge(state: TransactionState) {
  return { action: 'changeTransactionState', transactionId: 'Charge-id', state };
}

describe('MONEI payment apply plan', () => {
  test.each([
    ['ctPaymentId', { metadata: { ctPaymentId: 'other-payment' } }],
    ['currency', { currency: 'USD' }],
    ['amount', { amount: centAmount + 1 }],
  ])('rejects a %s mismatch before recording money on the payment', (field, mismatch) => {
    const plan = computeMoneiPaymentActions({ ...moneiPayment('SUCCEEDED'), ...mismatch }, payment);

    expect(plan.actions).toEqual([]);
    expect(plan.error).toContain(field);
  });

  // Bug: MONEI reports the captured amount after a partial capture, so an unconditional amount check
  // turned every later sync and cart guard into a mismatch (503).
  test('a partial capture amount after Authorization Success is not a mismatch', () => {
    const authorized = { ...payment, transactions: [row('Authorization', 'Success')] };
    const plan = computeMoneiPaymentActions(
      { ...moneiPayment('SUCCEEDED', 'AUTH'), amount: centAmount - 40 },
      authorized,
    );

    expect(plan.mismatch).toBeFalsy();
    expect(plan.error).toBeUndefined();
  });

  test('SUCCEEDED after Authorization Success does not invent a full capture', () => {
    const authorized = { ...payment, transactions: [row('Authorization', 'Success')] };

    expect(computeMoneiPaymentActions(moneiPayment('SUCCEEDED', 'AUTH'), authorized).actions).toEqual([]);
  });

  test('CANCELED on an authorization records the released hold once with the operation identifier', () => {
    const authorized = { ...payment, transactions: [row('Authorization', 'Success')] };
    const canceled = moneiPayment('CANCELED', 'AUTH');

    expect(computeMoneiPaymentActions(canceled, authorized).actions).toEqual([
      {
        action: 'addTransaction',
        transaction: { type: 'CancelAuthorization', amount, interactionId: moneiId, state: 'Success' },
      },
    ]);

    const cancellation = { ...row('CancelAuthorization', 'Success'), interfaceId: undefined };
    expect(
      computeMoneiPaymentActions(canceled, { ...authorized, transactions: [...authorized.transactions, cancellation] })
        .actions,
    ).toEqual([]);
  });

  test('CANCELED without an authorization clears the pending charge instead of leaving it payable', () => {
    const pending = { ...payment, transactions: [row('Charge', 'Pending')] };

    expect(computeMoneiPaymentActions(moneiPayment('CANCELED'), pending).actions).toEqual([changeCharge('Failure')]);
  });

  test('EXPIRED releases a successful hold for its authorized amount without failing the authorization', () => {
    const authorizedAmount = { ...payment.amountPlanned, centAmount: centAmount - 1 };
    const authorized = { ...payment, transactions: [{ ...row('Authorization', 'Success'), amount: authorizedAmount }] };

    expect(computeMoneiPaymentActions(moneiPayment('EXPIRED', 'AUTH'), authorized).actions).toEqual([
      {
        action: 'addTransaction',
        transaction: {
          type: 'CancelAuthorization',
          amount: { ...amount, centAmount: centAmount - 1 },
          interactionId: moneiId,
          state: 'Success',
        },
      },
    ]);
  });

  test('a stale FAILED result cannot downgrade a successful charge', () => {
    const charged = { ...payment, transactions: [row('Charge', 'Success')] };

    expect(computeMoneiPaymentActions(moneiPayment('FAILED'), charged).actions).toEqual([]);
  });

  test.each(['PENDING', 'PENDING_PROCESSING'] as const)(
    '%s advances the initial charge instead of leaving it initial',
    (status) => {
      const initial = { ...payment, transactions: [row('Charge', 'Initial')] };

      expect(computeMoneiPaymentActions(moneiPayment(status), initial).actions).toEqual([changeCharge('Pending')]);
    },
  );

  test('REFUNDED never invents a refund from a payment snapshot', () => {
    const charged = { ...payment, transactions: [row('Charge', 'Success')] };

    expect(computeMoneiPaymentActions(moneiPayment('REFUNDED'), charged).actions).toEqual([]);
  });

  test('a callback recovers a payment without a persisted interfaceId through metadata.ctPaymentId', () => {
    const incoming = moneiPayment('PENDING');
    const unresolved = { ...payment, interfaceId: undefined };

    expect(resolveCtPaymentId(incoming, [])).toBe(unresolved.id);
    expect(computeMoneiPaymentActions(incoming, unresolved).actions).toEqual([
      { action: 'setInterfaceId', interfaceId: moneiId },
      addBase('Charge', 'Pending'),
    ]);
  });

  test('FAILED creates a Charge Failure with both identifiers when create wrote no transaction', () => {
    expect(computeMoneiPaymentActions(moneiPayment('FAILED'), payment).actions).toEqual([addBase('Charge', 'Failure')]);
  });

  test('SUCCEEDED recovers a missing transaction as a Charge Success even when metadata says AUTH', () => {
    expect(computeMoneiPaymentActions(moneiPayment('SUCCEEDED', 'AUTH'), payment).actions).toEqual([
      addBase('Charge', 'Success'),
    ]);
  });

  test('PENDING on an empty AUTH payment uses metadata to avoid creating a Charge', () => {
    expect(computeMoneiPaymentActions(moneiPayment('PENDING', 'AUTH'), payment).actions).toEqual([
      addBase('Authorization', 'Pending'),
    ]);
  });

  test('AUTHORIZED on an empty SALE payment records the hold and reports the conflicting metadata', () => {
    expect(computeMoneiPaymentActions(moneiPayment('AUTHORIZED'), payment)).toEqual({
      actions: [addBase('Authorization', 'Success')],
      error: 'MONEI metadata.transactionType conflicts with the payment status',
    });
  });
});

describe('versioned transaction writer', () => {
  afterEach(() => vi.restoreAllMocks());

  test('a successful charge committed during a 409 is re-read and never overwritten by stale Failure', async () => {
    const initial = { ...payment, transactions: [row('Charge', 'Initial')] };
    const charged = { ...payment, version: initial.version + 1, transactions: [row('Charge', 'Success')] };
    const paymentAPI = paymentSDK.ctAPI.payment;
    const get = vi.spyOn(paymentAPI, 'getPaymentById').mockResolvedValueOnce(initial).mockResolvedValueOnce(charged);
    const update = vi
      .spyOn(paymentAPI, 'updatePayment')
      .mockRejectedValueOnce(new ErrorConcurrentModification(payment.id, initial.version, charged.version));
    const failure = { type: 'Charge', state: 'Failure', amount, interactionId: moneiId, interfaceId: moneiId } as const;

    await expect(
      writeTransactions(payment.id, (current) => computeTransactionActions(current, failure)),
    ).resolves.toEqual({
      payment: charged,
      applied: false,
    });

    expect(get.mock.calls).toEqual([[payment.id], [payment.id]]);
    expect(update.mock.calls).toEqual([
      [{ resource: { id: initial.id, version: initial.version }, actions: [changeCharge('Failure')] }],
    ]);
  });
});
