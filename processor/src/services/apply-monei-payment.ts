import { Errorx } from '@commercetools/connect-payments-sdk';
import type { TransactionData } from '@commercetools/connect-payments-sdk';
import type { Payment, PaymentUpdateAction, TransactionState } from '@commercetools/platform-sdk';
import type { Payment as MoneiPayment } from '@monei-js/node-sdk';
import { log } from '../libs/logger';
import { computeTransactionActions, writeTransactions } from '../libs/write-transactions';
import { paymentSDK } from '../payment-sdk';

type PaymentSnapshot = Pick<MoneiPayment, 'id' | 'amount' | 'currency' | 'status' | 'metadata'>;
type MoneiMetadata = { ctPaymentId?: unknown; transactionType?: unknown };
type PaymentPlan = { actions: PaymentUpdateAction[]; error?: string; mismatch?: true };

export function resolveCtPaymentId(
  moneiPayment: PaymentSnapshot,
  paymentsByInterfaceId: readonly Pick<Payment, 'id'>[],
): string | undefined {
  const metadata = moneiPayment.metadata as MoneiMetadata | undefined;
  const fallbackId = typeof metadata?.ctPaymentId === 'string' ? metadata.ctPaymentId : undefined;
  return paymentsByInterfaceId[0]?.id ?? fallbackId;
}

function baseTransactionState(status: MoneiPayment['status']): TransactionState | undefined {
  switch (status) {
    case 'PENDING':
    case 'PENDING_PROCESSING':
      return 'Pending';
    case 'AUTHORIZED':
    case 'SUCCEEDED':
    case 'PAID_OUT':
      return 'Success';
    case 'FAILED':
    case 'CANCELED':
    case 'EXPIRED':
      return 'Failure';
    case 'REFUNDED':
    case 'PARTIALLY_REFUNDED':
      return undefined;
  }
}

export function computeMoneiPaymentActions(moneiPayment: PaymentSnapshot, payment: Payment): PaymentPlan {
  const metadata = moneiPayment.metadata as MoneiMetadata | undefined;
  const { centAmount, currencyCode } = payment.amountPlanned;
  if (metadata?.ctPaymentId !== payment.id)
    return {
      actions: [],
      mismatch: true,
      error: 'MONEI metadata.ctPaymentId does not match the commercetools Payment',
    };
  if (moneiPayment.currency !== currencyCode)
    return { actions: [], mismatch: true, error: 'MONEI currency does not match the commercetools Payment' };
  // After a capture MONEI reports the captured amount, so the amount is only checked before the first success.
  const hasSuccess = payment.transactions.some(
    (row) => (row.type === 'Authorization' || row.type === 'Charge') && row.state === 'Success',
  );
  if (!hasSuccess && moneiPayment.amount !== centAmount)
    return { actions: [], mismatch: true, error: 'MONEI amount does not match the commercetools Payment' };

  const { id, status } = moneiPayment;
  const state = baseTransactionState(status);
  if (!state) return { actions: [] };

  const baseDraft = { amount: { centAmount, currencyCode }, interactionId: id, interfaceId: id };
  const transactions: TransactionData[] = [];
  let error: string | undefined;

  if (payment.transactions.length === 0) {
    const metadataType = metadata.transactionType === 'AUTH' ? 'Authorization' : 'Charge';
    const type = status === 'AUTHORIZED' ? 'Authorization' : status === 'SUCCEEDED' ? 'Charge' : metadataType;
    if (type !== metadataType) error = 'MONEI metadata.transactionType conflicts with the payment status';
    transactions.push({ ...baseDraft, type, state });
  } else {
    const authorization = payment.transactions.find((row) => row.type === 'Authorization' && row.state === 'Success');
    // Operations append their own rows. Apply follows the original Authorization or Charge.
    const base = payment.transactions.find((row) => row.type === 'Authorization' || row.type === 'Charge');
    const openBase = base?.state === 'Initial' || base?.state === 'Pending' ? base : undefined;

    switch (status) {
      case 'AUTHORIZED':
        transactions.push({ ...baseDraft, type: 'Authorization', state: 'Success' });
        break;
      case 'SUCCEEDED':
      case 'PAID_OUT':
        if (!authorization) transactions.push({ ...baseDraft, type: 'Charge', state: 'Success' });
        break;
      case 'CANCELED':
      case 'EXPIRED':
        if (authorization) {
          const { centAmount, currencyCode } = authorization.amount;
          transactions.push({
            type: 'CancelAuthorization',
            state: 'Success',
            interactionId: id,
            amount: { centAmount, currencyCode },
          });
          if (status === 'CANCELED') break;
        }
        if (openBase) transactions.push({ ...baseDraft, type: openBase.type, state });
        break;
      case 'PENDING':
      case 'PENDING_PROCESSING':
      case 'FAILED':
        if (openBase) transactions.push({ ...baseDraft, type: openBase.type, state });
        break;
    }
  }

  const actions = transactions.flatMap((transaction) => computeTransactionActions(payment, transaction));
  if (transactions.length > 0 && !payment.interfaceId) actions.unshift({ action: 'setInterfaceId', interfaceId: id });
  return { actions, error };
}

export async function applyMoneiPaymentToCtPayment(
  moneiPayment: PaymentSnapshot,
  ctPaymentId: string,
  beforeWrite?: () => Promise<void>,
) {
  let mismatch: boolean | undefined;
  const result = await writeTransactions(
    ctPaymentId,
    (payment) => {
      const plan = computeMoneiPaymentActions(moneiPayment, payment);
      mismatch = plan.mismatch;
      if (plan.error)
        log.error(plan.error, { ctPaymentId, moneiPaymentId: moneiPayment.id, status: moneiPayment.status });
      return plan.actions;
    },
    beforeWrite,
  );
  return { ...result, mismatch };
}

export async function applyMoneiPayment(
  moneiPayment: PaymentSnapshot,
): Promise<{ ctPaymentId: string; applied: boolean } | undefined> {
  const matches = await paymentSDK.ctPaymentService.findPaymentsByInterfaceId({ interfaceId: moneiPayment.id });
  const ctPaymentId = resolveCtPaymentId(moneiPayment, matches);
  if (!ctPaymentId) return undefined;

  try {
    const { applied } = await applyMoneiPaymentToCtPayment(moneiPayment, ctPaymentId);
    return { ctPaymentId, applied };
  } catch (error) {
    if (error instanceof Errorx && error.httpErrorStatus === 404) return undefined;
    throw error;
  }
}
