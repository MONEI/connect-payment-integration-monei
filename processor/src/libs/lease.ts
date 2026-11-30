import { randomUUID } from 'node:crypto';
import { paymentSDK } from '../payment-sdk';

type LeaseKey = `cart-${string}` | `payment-${string}` | `hook-${string}-${string}` | `rtx-${string}`;
export type Lease = { key: string; owner: string; expiresAt: number };
type LeaseValue = { owner: string; expiresAt: number };

const container = 'monei-leases';
const leaseDurationMs = 2 * 60 * 1000;

function customObjects() {
  return paymentSDK.ctAPI.client.customObjects();
}

function isCustomObjectError(error: unknown, statusCode: number, code: string): boolean {
  if (!(error instanceof Object) || !('statusCode' in error) || error.statusCode !== statusCode) {
    return false;
  }
  const { body } = error as { body?: { errors?: { code?: string }[] } };
  return body?.errors?.some((entry) => entry.code === code) ?? false;
}

async function readLease(key: string) {
  return (await customObjects().withContainerAndKey({ container, key }).get().execute()).body;
}

async function writeLease(key: string, version: number, value: LeaseValue): Promise<void> {
  await customObjects().post({ body: { container, key, version, value } }).execute();
}

export async function acquireLease(key: LeaseKey): Promise<Lease | undefined> {
  // Escape unsupported characters and the escape marker itself so distinct keys stay distinct.
  const encodedKey = key.replace(/[^a-zA-Z0-9-]/g, (character) => `_${character.charCodeAt(0).toString(16)}_`);
  const owner = randomUUID();
  const lease = { key: encodedKey, owner, expiresAt: Date.now() + leaseDurationMs };
  try {
    await writeLease(encodedKey, 0, { owner, expiresAt: lease.expiresAt });
    return lease;
  } catch (error) {
    if (
      !isCustomObjectError(error, 409, 'ConcurrentModification') &&
      !isCustomObjectError(error, 400, 'DuplicateField')
    ) {
      throw error;
    }
  }

  const current = await readLease(encodedKey);
  const value: LeaseValue = current.value;
  const now = Date.now();
  if (value.expiresAt > now) return undefined;

  try {
    const expiresAt = now + leaseDurationMs;
    await writeLease(encodedKey, current.version, { owner, expiresAt });
    return { ...lease, expiresAt };
  } catch (error) {
    if (isCustomObjectError(error, 409, 'ConcurrentModification')) return undefined;
    throw error;
  }
}

export async function holdsLease({ key, owner }: Lease): Promise<boolean> {
  const { value } = await readLease(key);
  return value.owner === owner && value.expiresAt > Date.now();
}

export async function releaseLease({ key, owner }: Lease): Promise<void> {
  const current = await readLease(key);
  const value: LeaseValue = current.value;
  if (value.owner !== owner) return;

  try {
    await writeLease(key, current.version, { owner, expiresAt: 0 });
  } catch (error) {
    if (!isCustomObjectError(error, 409, 'ConcurrentModification')) throw error;
  }
}
