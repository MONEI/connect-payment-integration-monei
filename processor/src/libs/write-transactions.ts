import { Errorx, TransactionData } from '@commercetools/connect-payments-sdk';
import type { Payment, PaymentUpdateAction, TransactionState } from '@commercetools/platform-sdk';
import { paymentSDK } from '../payment-sdk';

const transitions: Record<TransactionState, readonly TransactionState[]> = {
  Initial: ['Pending', 'Success', 'Failure'],
  Pending: ['Success', 'Failure'],
  Failure: ['Success'],
  Success: [],
};

export function computeTransactionActions(payment: Payment, transaction: TransactionData): PaymentUpdateAction[] {
  const matches = paymentSDK.ctPaymentService.findMatchingTransactions(payment, transaction);
  if (matches.length > 1) {
    throw new Error(`Multiple matching ${transaction.type} transactions on payment ${payment.id}`);
  }
  const existing = matches[0];
  if (!existing) return [{ action: 'addTransaction', transaction }];

  // Discard the whole stale failure, including any identifier changes.
  if (existing.state === 'Success' && transaction.state === 'Failure') return [];

  const actions: PaymentUpdateAction[] = [];
  if (transitions[existing.state].includes(transaction.state)) {
    actions.push({ action: 'changeTransactionState', transactionId: existing.id, state: transaction.state });
  }
  if (!existing.interactionId && transaction.interactionId) {
    actions.push({
      action: 'changeTransactionInteractionId',
      transactionId: existing.id,
      interactionId: transaction.interactionId,
    });
  }
  if (!existing.interfaceId && transaction.interfaceId) {
    actions.push({
      action: 'setTransactionInterfaceId',
      transactionId: existing.id,
      interfaceId: transaction.interfaceId,
    });
  }
  return actions;
}

export async function writeTransactions(
  paymentId: string,
  compute: (payment: Payment) => PaymentUpdateAction[],
  beforeWrite?: () => Promise<void>,
): Promise<{ payment: Payment; applied: boolean }> {
  const paymentAPI = paymentSDK.ctAPI.payment;
  for (let attempt = 1; ; attempt++) {
    const payment = await paymentAPI.getPaymentById(paymentId);
    const actions = compute(payment);
    if (actions.length === 0) return { payment, applied: false };

    await beforeWrite?.();
    try {
      const updated = await paymentAPI.updatePayment({
        resource: { id: payment.id, version: payment.version },
        actions,
      });
      return { payment: updated, applied: true };
    } catch (error) {
      if (attempt >= 3 || !(error instanceof Errorx && error.httpErrorStatus === 409)) throw error;
    }
  }
}
