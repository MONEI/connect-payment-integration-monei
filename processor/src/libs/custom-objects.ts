import { paymentSDK } from '../payment-sdk';
import { hasStatusCode, isCustomObjectCreateConflict } from './ct-errors';

export async function readCustomObject<T>(
  container: string,
  key: string,
): Promise<{ version: number; value: T } | undefined> {
  try {
    return (await paymentSDK.ctAPI.client.customObjects().withContainerAndKey({ container, key }).get().execute()).body;
  } catch (error) {
    if (!hasStatusCode(error, 404)) throw error;
  }
}

export async function writeCustomObject<T>(
  container: string,
  key: string,
  version: number,
  value: T,
): Promise<{ version: number; value: T }> {
  return (await paymentSDK.ctAPI.client.customObjects().post({ body: { container, key, version, value } }).execute())
    .body;
}

export async function createCustomObject<T>(container: string, key: string, value: T): Promise<void> {
  try {
    await writeCustomObject(container, key, 0, value);
  } catch (error) {
    if (!isCustomObjectCreateConflict(error)) throw error;
  }
}
