import { Cart, ErrorInvalidOperation } from '@commercetools/connect-payments-sdk';
import type { RecurrencePolicySchedule } from '@commercetools/platform-sdk';
import type { PaymentSequence } from '@monei-js/node-sdk';
import { getConfig } from '../config/config';
import { hasStatusCode } from '../libs/ct-errors';
import { readCustomObject } from '../libs/custom-objects';
import { paymentSDK } from '../payment-sdk';

export const SEQUENCE_CONTAINER = 'monei-sequences';

export async function readSequence(paymentMethodId: string): Promise<string | undefined> {
  return (await readCustomObject<{ sequenceId: string }>(SEQUENCE_CONTAINER, paymentMethodId))?.value.sequenceId;
}

export async function deleteSequence(paymentMethodId: string): Promise<void> {
  try {
    await paymentSDK.ctAPI.client
      .customObjects()
      .withContainerAndKey({ container: SEQUENCE_CONTAINER, key: paymentMethodId })
      .delete()
      .execute();
  } catch (error) {
    if (!hasStatusCode(error, 404)) throw error;
  }
}

function getScheduleDays(schedule: RecurrencePolicySchedule): number {
  // Use the shortest possible calendar month so February does not delay a renewal.
  if (schedule.type === 'dayOfMonth') return 28;
  switch (schedule.intervalUnit) {
    case 'Days':
      return schedule.value;
    case 'Weeks':
      return schedule.value * 7;
    case 'Months':
      return schedule.value * 28;
    default:
      throw new ErrorInvalidOperation('The recurring cart has an unsupported recurrence interval.');
  }
}

export function buildRecurringSequence(cart: Cart): PaymentSequence {
  const policies = [...cart.lineItems, ...cart.customLineItems].flatMap(({ recurrenceInfo }) =>
    recurrenceInfo ? [recurrenceInfo.recurrencePolicy] : [],
  );
  const days = policies.map(({ obj }) => {
    if (!obj) throw new Error('Could not read the recurrence policy of the cart.');
    return getScheduleDays(obj.schedule);
  });
  const frequency = Math.min(...days);
  if (!Number.isSafeInteger(frequency) || frequency < 1) {
    throw new ErrorInvalidOperation('The cart has no valid recurrence interval.');
  }
  return { type: 'recurring', recurring: { frequency } };
}

export async function getRecurringJobByKey(key: string): Promise<{ id: string } | undefined> {
  const { checkoutUrl, projectKey } = getConfig();
  const token = await paymentSDK.ctAuthorizationService.getAccessToken();
  const response = await fetch(`${checkoutUrl}/${projectKey}/recurring-payment-jobs/key=${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token.access_token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Could not look up the recurring payment job (HTTP ${response.status}).`);
  return (await response.json()) as { id: string };
}
