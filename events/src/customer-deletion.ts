import type { ByProjectKeyRequestBuilder, PaymentMethod } from '@commercetools/platform-sdk';
import type { Monei } from '@monei-js/node-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { requestTimeout, statusCode } from './clients';
import type { Config } from './config';

const container = 'monei-customers';
const maxWriteAttempts = 3;
const logPrefix = '[MONEI Customers]';
type CustomerMapping = { version: number; value: Record<string, string> };

function isRetryable(error: unknown) {
  const status = statusCode(error);
  return (
    status === undefined ||
    status < 400 ||
    status >= 500 ||
    [401, 403, 408, 409, 429].includes(status)
  );
}

function mappingDetails(key: string, moneiCustomerId?: string) {
  const [accountId, mode] = key.split(':');
  return { moneiCustomerId, accountId, mode };
}

export class CustomerDeletion {
  private readonly interfaceAccount: string;

  constructor(
    private readonly ct: ByProjectKeyRequestBuilder,
    private readonly monei: Monei,
    private readonly config: Config,
  ) {
    this.interfaceAccount = `${config.accountId}:${config.mode}`;
  }

  async handle(customerId: string, log: FastifyBaseLogger): Promise<204 | 500> {
    const key = this.interfaceAccount;
    let moneiCustomerId: string | undefined;
    try {
      try {
        await this.ct.customers().withId({ ID: customerId }).get().execute();
        log.error({ customerId }, `${logPrefix} Customer still exists in commercetools`);
        return 204;
      } catch (error) {
        if (statusCode(error) !== 404) throw error;
      }

      const mapping = await this.readMapping(customerId);
      for (const [otherKey, id] of Object.entries(mapping?.value ?? {})) {
        if (otherKey !== key) {
          log.error(
            mappingDetails(otherKey, id),
            `${logPrefix} No configured key for the customer mapping`,
          );
        }
      }
      moneiCustomerId = mapping?.value[key];

      if (moneiCustomerId) {
        try {
          await this.monei.customers.delete(moneiCustomerId, { timeout: requestTimeout });
        } catch (error) {
          const status = statusCode(error);
          if (status === 409) {
            log.error(
              mappingDetails(key, moneiCustomerId),
              `${logPrefix} MONEI refused the delete`,
            );
            return 204;
          }
          if (status !== 404) throw error;
          log.debug(
            mappingDetails(key, moneiCustomerId),
            `${logPrefix} Customer already absent at MONEI`,
          );
        }
      }
      // Cards can outlive a mapping that the processor forgot after a stale MONEI customer.
      // Keep the mapping until card cleanup succeeds so redelivery can finish it.
      await this.deletePaymentMethods(customerId);
      if (moneiCustomerId) await this.removeMapping(customerId, moneiCustomerId);
      return 204;
    } catch (error) {
      log.error(
        { customerId, ...mappingDetails(key, moneiCustomerId), statusCode: statusCode(error) },
        `${logPrefix} Could not erase the customer`,
      );
      return isRetryable(error) ? 500 : 204;
    }
  }

  private async readMapping(customerId: string): Promise<CustomerMapping | undefined> {
    try {
      const { body } = await this.ct
        .customObjects()
        .withContainerAndKey({ container, key: customerId })
        .get()
        .execute();
      return body;
    } catch (error) {
      if (statusCode(error) !== 404) throw error;
    }
  }

  private async removeMapping(customerId: string, moneiCustomerId: string) {
    for (let attempt = 1; ; attempt++) {
      const mapping = await this.readMapping(customerId);
      if (!mapping || mapping.value[this.interfaceAccount] !== moneiCustomerId) return;
      const value = { ...mapping.value };
      delete value[this.interfaceAccount];
      try {
        await this.ct
          .customObjects()
          .post({ body: { container, key: customerId, version: mapping.version, value } })
          .execute();
        return;
      } catch (error) {
        if (statusCode(error) !== 409 || attempt >= maxWriteAttempts) throw error;
      }
    }
  }

  private async deletePaymentMethods(customerId: string) {
    const paymentMethods = this.ct.paymentMethods();
    const limit = 100;
    const owned =
      'customer(id=:customerId) and paymentInterface=:paymentInterface and interfaceAccount=:interfaceAccount';
    let lastId: string | undefined;
    for (;;) {
      const {
        body: { results },
      } = await paymentMethods
        .get({
          queryArgs: {
            where: lastId ? `${owned} and id > :lastId` : owned,
            'var.customerId': customerId,
            'var.paymentInterface': this.config.paymentInterface,
            'var.interfaceAccount': this.interfaceAccount,
            ...(lastId && { 'var.lastId': lastId }),
            sort: 'id asc',
            withTotal: false,
            limit,
          },
        })
        .execute();
      for (const method of results) await this.deletePaymentMethod(customerId, method);
      if (results.length < limit) return;
      lastId = results[results.length - 1].id;
    }
  }

  private async deletePaymentMethod(customerId: string, method: PaymentMethod) {
    const resource = this.ct.paymentMethods().withId({ ID: method.id });
    for (let attempt = 1; ; attempt++) {
      if (
        method.customer?.id !== customerId ||
        method.paymentInterface !== this.config.paymentInterface ||
        method.interfaceAccount !== this.interfaceAccount
      ) {
        return;
      }
      // A retry can still find the card if the sequence mapping could not be removed.
      try {
        await this.ct
          .customObjects()
          .withContainerAndKey({ container: 'monei-sequences', key: method.id })
          .delete()
          .execute();
      } catch (error) {
        if (statusCode(error) !== 404) throw error;
      }
      try {
        await resource.delete({ queryArgs: { version: method.version } }).execute();
        return;
      } catch (error) {
        if (statusCode(error) === 404) return;
        if (statusCode(error) !== 409 || attempt >= maxWriteAttempts) throw error;
      }
      try {
        ({ body: method } = await resource.get().execute());
      } catch (error) {
        if (statusCode(error) === 404) return;
        throw error;
      }
    }
  }
}
