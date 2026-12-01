import { ApiException, Monei } from '@monei-js/node-sdk';
import { getConfig } from '../config/config';
import { log } from '../libs/logger';
import { getMoneiClient } from '../libs/monei';
import { paymentSDK } from '../payment-sdk';

const container = 'monei-customers';
const customerRequestOptions = { timeout: 15_000 };
const maxWriteAttempts = 3;

type CustomerMapping = { version: number; value: Record<string, string> };

function statusCode(error: unknown): number | undefined {
  if (error instanceof Object && 'statusCode' in error && typeof error.statusCode === 'number') {
    return error.statusCode;
  }
}

function isWriteConflict(error: unknown): boolean {
  const status = statusCode(error);
  const code = status === 409 ? 'ConcurrentModification' : 'DuplicateField';
  if (status !== 409 && status !== 400) return false;
  const { body } = error as { body?: { errors?: { code: string }[] } };
  return body?.errors?.some((entry) => entry.code === code) ?? false;
}

function mappingDetails(mappingKey: string, moneiCustomerId?: string) {
  const [accountId, mode] = mappingKey.split(':');
  return { moneiCustomerId, accountId, mode };
}

export class CustomerService {
  constructor(private readonly moneiClient: Monei = getMoneiClient()) {}

  private get mappingKey(): string {
    const { moneiAccountId, moneiMode } = getConfig();
    return `${moneiAccountId}:${moneiMode}`;
  }

  public async getOrCreateCustomerId(
    platformCustomerId: string,
    email?: string,
    name?: string,
    phone?: string,
  ): Promise<string | null> {
    const key = this.mappingKey;
    try {
      const mapping = await this.readMapping(platformCustomerId);
      const existingId = mapping?.value[key];
      if (existingId) return existingId;

      // Cart checkout has the Customer ID. Load the profile only when creating a link.
      if (email === undefined && name === undefined) {
        const customer = await this.readCustomer(platformCustomerId);
        email = customer.email;
        name = [customer.firstName, customer.lastName].filter(Boolean).join(' ');
      }
      const { id } = await this.moneiClient.customers.create(
        {
          ...(email && { email }),
          ...(name && { name }),
          ...(phone && { phone }),
          metadata: { platform: 'commercetools', platformCustomerId },
        },
        customerRequestOptions,
      );
      if (!id) throw new Error('MONEI did not return a customer ID.');

      let savedId: string;
      try {
        savedId = await this.saveMapping(platformCustomerId, key, id, mapping);
      } catch (error) {
        await this.cleanupCustomer(key, id);
        log.error('[MONEI Customers] Could not save the customer mapping', {
          ...mappingDetails(key, id),
          platformCustomerId,
          statusCode: statusCode(error),
        });
        return null;
      }
      if (savedId !== id) {
        await this.cleanupCustomer(key, id);
        return savedId;
      }

      try {
        await this.readCustomer(platformCustomerId);
      } catch (error) {
        if (statusCode(error) !== 404) throw error;
        await this.cleanupCustomer(key, id);
        await this.forgetCustomerId(platformCustomerId, id);
        return null;
      }
      return id;
    } catch (error) {
      log.error('[MONEI Customers] Could not link the customer', { platformCustomerId, statusCode: statusCode(error) });
      return null;
    }
  }

  public async forgetCustomerId(platformCustomerId: string, staleCustomerId: string): Promise<void> {
    const key = this.mappingKey;
    try {
      await this.removeMapping(platformCustomerId, key, staleCustomerId);
    } catch (error) {
      log.error('[MONEI Customers] Could not remove the customer mapping', {
        ...mappingDetails(key, staleCustomerId),
        platformCustomerId,
        statusCode: statusCode(error),
      });
    }
  }

  public async deletePaymentMethod(platformCustomerId: string, paymentToken: string): Promise<void> {
    const key = this.mappingKey;
    let moneiCustomerId: string | undefined;
    try {
      moneiCustomerId = (await this.readMapping(platformCustomerId))?.value[key];
      if (!moneiCustomerId) return;
      await this.moneiClient.customers.deletePaymentMethod(moneiCustomerId, paymentToken, customerRequestOptions);
    } catch (error) {
      const status = error instanceof ApiException ? error.statusCode : undefined;
      const details = { ...mappingDetails(key, moneiCustomerId), platformCustomerId, statusCode: statusCode(error) };
      if (status === 404) {
        log.debug('[MONEI Customers] Payment method already absent at MONEI', details);
      } else if (status === 409) {
        log.warn('[MONEI Customers] MONEI refused to delete the payment method', details);
      } else {
        log.error('[MONEI Customers] Could not delete the payment method', details);
      }
    }
  }

  /** The events app calls this after confirming the commercetools Customer is gone. */
  public async deleteCustomer(platformCustomerId: string): Promise<void> {
    const key = this.mappingKey;
    const mapping = await this.readMapping(platformCustomerId);
    if (!mapping) return;

    for (const [otherKey, id] of Object.entries(mapping.value)) {
      if (otherKey === key) continue;
      log.error('[MONEI Customers] No configured key for the customer mapping', mappingDetails(otherKey, id));
    }

    const id = mapping.value[key];
    if (!id) return;
    try {
      await this.deleteAtMonei(key, id);
      await this.removeMapping(platformCustomerId, key, id);
    } catch (error) {
      log.error('[MONEI Customers] Could not erase the customer', {
        ...mappingDetails(key, id),
        statusCode: statusCode(error),
      });
      throw error;
    }
  }

  private async readCustomer(platformCustomerId: string) {
    const { body } = await paymentSDK.ctAPI.client.customers().withId({ ID: platformCustomerId }).get().execute();
    return body;
  }

  private async readMapping(platformCustomerId: string): Promise<CustomerMapping | undefined> {
    try {
      const { body } = await paymentSDK.ctAPI.client
        .customObjects()
        .withContainerAndKey({ container, key: platformCustomerId })
        .get()
        .execute();
      return body;
    } catch (error) {
      if (statusCode(error) !== 404) throw error;
    }
  }

  private async writeMapping(platformCustomerId: string, version: number, value: Record<string, string>) {
    await paymentSDK.ctAPI.client
      .customObjects()
      .post({ body: { container, key: platformCustomerId, version, value } })
      .execute();
  }

  private async saveMapping(
    platformCustomerId: string,
    key: string,
    id: string,
    mapping: CustomerMapping | undefined,
  ): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.writeMapping(platformCustomerId, mapping?.version ?? 0, { ...mapping?.value, [key]: id });
        return id;
      } catch (error) {
        const latest = await this.readMapping(platformCustomerId);
        const storedId = latest?.value[key];
        if (storedId) return storedId;
        if (!latest || !isWriteConflict(error) || attempt >= maxWriteAttempts) throw error;
        mapping = latest;
      }
    }
  }

  private async removeMapping(platformCustomerId: string, key: string, id: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const mapping = await this.readMapping(platformCustomerId);
      if (!mapping || mapping.value[key] !== id) return;

      const value = { ...mapping.value };
      delete value[key];
      try {
        // A versioned POST preserves entries written by another request, including on the last removal.
        await this.writeMapping(platformCustomerId, mapping.version, value);
        return;
      } catch (error) {
        if (!isWriteConflict(error) || attempt >= maxWriteAttempts) throw error;
      }
    }
  }

  private async deleteAtMonei(key: string, id: string): Promise<void> {
    try {
      await this.moneiClient.customers.delete(id, customerRequestOptions);
    } catch (error) {
      if (!(error instanceof ApiException && error.statusCode === 404)) throw error;
      log.debug('[MONEI Customers] Customer already absent at MONEI', mappingDetails(key, id));
    }
  }

  private async cleanupCustomer(key: string, id: string): Promise<void> {
    try {
      await this.deleteAtMonei(key, id);
    } catch (error) {
      log.error('[MONEI Customers] Could not clean up the new customer', {
        ...mappingDetails(key, id),
        statusCode: statusCode(error),
      });
    }
  }
}
