import type { Payment, PaymentStatus } from '@monei-js/node-sdk';
import type { TransactionResponseDTO } from '../dtos/operations/transaction.dto';
import { isCustomObjectError } from '../libs/ct-errors';
import { readCustomObject, writeCustomObject } from '../libs/custom-objects';

export const RECURRING_TRANSACTION_CONTAINER = 'monei-recurring-tx';

type TransactionOutcome = TransactionResponseDTO['transactionStatus']['state'];

export type RecurringOutcome = {
  ctPaymentId: string;
  state: TransactionOutcome;
  moneiPaymentId?: string;
  message?: string;
};
type RecurringTransaction =
  { ctPaymentId: string; state: 'charging'; cartId: string; sequenceId: string } | RecurringOutcome;

type RecurringRecord = { version: number; value: RecurringTransaction };

export function readRecurringTransaction(key: string) {
  return readCustomObject<RecurringTransaction>(RECURRING_TRANSACTION_CONTAINER, key);
}

export function buildRecurringResponse(
  state: TransactionOutcome,
  paymentId?: string,
  message?: string,
): TransactionResponseDTO {
  return {
    transactionStatus: {
      state,
      errors:
        state === 'Failed'
          ? [{ code: 'PaymentRejected', message: message ?? 'MONEI refused the recurring charge.' }]
          : [],
    },
    ...(paymentId && { paymentId }),
  };
}

export function buildRecurringOutcome(
  ctPaymentId: string,
  payment: Pick<Payment, 'id' | 'status'>,
): RecurringOutcome | undefined {
  const state = mapRecurringStatus(payment.status);
  if (state) return { ctPaymentId, state, moneiPaymentId: payment.id };
}

function mapRecurringStatus(status: PaymentStatus): TransactionOutcome | undefined {
  switch (status) {
    case 'SUCCEEDED':
    case 'PAID_OUT':
      return 'Completed';
    case 'FAILED':
    case 'CANCELED':
    case 'EXPIRED':
      return 'Failed';
    case 'PENDING':
    case 'PENDING_PROCESSING':
      return 'Pending';
  }
}

export async function settleRecurringTransaction(
  key: string,
  record: RecurringRecord,
  result: RecurringOutcome,
): Promise<RecurringOutcome> {
  for (let attempt = 1; ; attempt++) {
    const { value, version } = record;
    if (value.state === 'Completed' || value.state === 'Failed') return value;
    if (value.state === result.state && (value.moneiPaymentId || !result.moneiPaymentId)) return value;
    try {
      await writeCustomObject(RECURRING_TRANSACTION_CONTAINER, key, version, result);
      return result;
    } catch (error) {
      if (attempt >= 3 || !isCustomObjectError(error, 409, 'ConcurrentModification')) throw error;
      const latest = await readRecurringTransaction(key);
      if (!latest || latest.value.ctPaymentId !== value.ctPaymentId) throw error;
      record = latest;
    }
  }
}
