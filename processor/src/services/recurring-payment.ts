import { Cart, ErrorInvalidOperation } from '@commercetools/connect-payments-sdk';
import type { RecurrencePolicySchedule } from '@commercetools/platform-sdk';
import { getConfig } from '../config/config';
import { hasStatusCode, isCustomObjectCreateConflict } from '../libs/ct-errors';
import { readCustomObject, writeCustomObject } from '../libs/custom-objects';
import { paymentSDK } from '../payment-sdk';

export const SEQUENCE_CONTAINER = 'monei-sequences';

type CardSequence = { sequenceId: string; frequency?: number };
type CardSequencesByCurrency = Partial<Record<string, CardSequence>>;

export async function readSequence(paymentMethodId: string, currency: string): Promise<CardSequence | undefined> {
  const current = await readCustomObject<CardSequencesByCurrency>(SEQUENCE_CONTAINER, paymentMethodId);
  return current?.value[currency];
}

export async function saveSequence(paymentMethodId: string, currency: string, sequence: CardSequence): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const current = await readCustomObject<CardSequencesByCurrency>(SEQUENCE_CONTAINER, paymentMethodId);
    const existing = current?.value[currency];
    if (existing) {
      const { frequency } = sequence;
      const currentFrequency = existing.frequency;
      if (frequency === undefined || (currentFrequency !== undefined && currentFrequency <= frequency)) return;
      if (currentFrequency === undefined && frequency !== 1) {
        throw new Error('The saved card needs a sequence with a one-day minimum to serve its existing orders.');
      }
    }

    try {
      await writeCustomObject(SEQUENCE_CONTAINER, paymentMethodId, current?.version ?? 0, {
        ...current?.value,
        [currency]: sequence,
      });
      return;
    } catch (error) {
      if (attempt >= 3 || !isCustomObjectCreateConflict(error)) throw error;
    }
  }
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

export function getRecurringFrequency(cart: Cart): number {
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
  return frequency;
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
