import { ApiException, Monei } from '@monei-js/node-sdk';
import type { CustomObjectDraft } from '@commercetools/platform-sdk';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { config } from '../src/config/config';
import { log } from '../src/libs/logger';
import { paymentSDK } from '../src/payment-sdk';
import { CustomerService } from '../src/services/customer.service';

const platformCustomerId = 'ct-customer';
const mappingKey = `${config.moneiAccountId}:test`;
const container = 'monei-customers';
const createCustomer = vi.fn<Monei['customers']['create']>();
const deleteCustomer = vi.fn<Monei['customers']['delete']>();
const deletePaymentMethod = vi.fn<Monei['customers']['deletePaymentMethod']>();
const postMapping = vi.fn<(draft: CustomObjectDraft) => void>();
const getCustomer = vi.fn();
const service = new CustomerService({
  customers: { create: createCustomer, delete: deleteCustomer, deletePaymentMethod },
} as unknown as Monei);

let mapping: { version: number; value: Record<string, string> } | undefined;
let conflict: { statusCode: number; body: { errors: { code: string }[] } };

const conflictError = (statusCode: number, code: string) => ({ statusCode, body: { errors: [{ code }] } });
const customer = (id: string) => ({ id }) as Awaited<ReturnType<typeof createCustomer>>;
const link = () => service.getOrCreateCustomerId(platformCustomerId, undefined, undefined, '600 123 456');

beforeEach(() => {
  mapping = undefined;
  conflict = conflictError(409, 'ConcurrentModification');
  vi.spyOn(log, 'debug').mockImplementation(() => undefined);
  vi.spyOn(log, 'error').mockImplementation(() => undefined);
  getCustomer.mockResolvedValue({ body: { email: 'buyer@example.com', firstName: 'CT', lastName: 'Customer' } });
  postMapping.mockImplementation(({ key, container: draftContainer, version, value }) => {
    expect(draftContainer).toBe(container);
    expect(key).toBe(platformCustomerId);
    if (version !== (mapping?.version ?? 0)) throw conflict;
    mapping = { version: version + 1, value };
  });
  vi.spyOn(paymentSDK.ctAPI.client, 'customObjects').mockReturnValue({
    withContainerAndKey: (args: { key: string; container: string }) => ({
      get: () => ({
        execute: async () => {
          expect(args).toEqual({ container, key: platformCustomerId });
          if (!mapping) throw { statusCode: 404 };
          return { body: mapping };
        },
      }),
    }),
    post: ({ body }: { body: CustomObjectDraft }) => ({ execute: async () => postMapping(body) }),
  } as unknown as ReturnType<typeof paymentSDK.ctAPI.client.customObjects>);
  vi.spyOn(paymentSDK.ctAPI.client, 'customers').mockReturnValue({
    withId: ({ ID }: { ID: string }) => {
      expect(ID).toBe(platformCustomerId);
      return { get: () => ({ execute: getCustomer }) };
    },
  } as unknown as ReturnType<typeof paymentSDK.ctAPI.client.customers>);
});

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

test('contract 5: an absent MONEI token logs at debug and cannot block card deletion or clear the mapping', async () => {
  mapping = { version: 3, value: { [mappingKey]: 'linked-id' } };
  deletePaymentMethod.mockRejectedValueOnce(
    new ApiException({
      status: 'NotFoundError',
      statusCode: 404,
      message: 'Payment method not found',
      requestId: '',
      requestTime: '',
    }),
  );

  await expect(service.deletePaymentMethod(platformCustomerId, 'stored-payment-token')).resolves.toBeUndefined();

  expect(deletePaymentMethod).toHaveBeenCalledWith('linked-id', 'stored-payment-token', expect.any(Object));
  expect(log.debug).toHaveBeenCalledWith(
    expect.stringMatching(/^\[MONEI Customers\]/),
    expect.objectContaining({ moneiCustomerId: 'linked-id', accountId: config.moneiAccountId, mode: 'test' }),
  );
  expect(log.error).not.toHaveBeenCalled();
  expect(postMapping).not.toHaveBeenCalled();
  expect(mapping.value).toEqual({ [mappingKey]: 'linked-id' });
});

test.each([
  [409, 'ConcurrentModification'],
  [400, 'DuplicateField'],
])(
  'contract 10: a concurrent HTTP %i %s cannot orphan the losing customer or overwrite the winner',
  async (status, code) => {
    conflict = conflictError(status, code);
    createCustomer.mockResolvedValueOnce(customer('winner-id')).mockResolvedValueOnce(customer('loser-id'));

    await expect(Promise.all([link(), link()])).resolves.toEqual(['winner-id', 'winner-id']);

    expect(postMapping.mock.calls.map(([draft]) => draft.version)).toEqual([0, 0]);
    expect(deleteCustomer).toHaveBeenCalledExactlyOnceWith('loser-id', expect.any(Object));
    expect(mapping).toEqual({ version: 1, value: { [mappingKey]: 'winner-id' } });
  },
);

test('contract 10: a failed save with an empty fresh read cannot leave a MONEI customer with no mapping', async () => {
  createCustomer.mockResolvedValueOnce(customer('unsaved-id'));
  postMapping.mockImplementationOnce(() => {
    throw conflictError(409, 'ConcurrentModification');
  });

  await expect(link()).resolves.toBeNull();

  expect(deleteCustomer).toHaveBeenCalledExactlyOnceWith('unsaved-id', expect.any(Object));
  expect(mapping).toBeUndefined();
});

test('contract 11: a card delete for an unlinked buyer cannot call MONEI with an empty customer ID', async () => {
  mapping = { version: 1, value: { [`${config.moneiAccountId}:live`]: 'live-id' } };

  await service.deletePaymentMethod(platformCustomerId, 'stored-payment-token');

  expect(deletePaymentMethod).not.toHaveBeenCalled();
});

test('contract 14: a deletion before the mapping save cannot leave the new MONEI customer behind', async () => {
  createCustomer.mockImplementationOnce(async () => {
    getCustomer.mockRejectedValue({ statusCode: 404 });
    // The erasure event has already confirmed that the Customer is gone.
    await service.deleteCustomer(platformCustomerId);
    expect(deleteCustomer).not.toHaveBeenCalled();
    return customer('created-after-erasure');
  });

  await expect(link()).resolves.toBeNull();

  expect(getCustomer).toHaveBeenCalledTimes(2);
  expect(deleteCustomer).toHaveBeenCalledExactlyOnceWith('created-after-erasure', expect.any(Object));
  expect(mapping).toEqual({ version: 2, value: {} });
});

test('only erases the deployment’s link so its key cannot delete customer mappings from another account or mode', async () => {
  const liveKey = `${config.moneiAccountId}:live`;
  const foreignAccount = '99999999-1234-4123-8123-123456789012';
  const foreignKey = `${foreignAccount}:test`;
  mapping = { version: 2, value: { [mappingKey]: 'own-id', [liveKey]: 'live-id', [foreignKey]: 'foreign-id' } };

  await service.deleteCustomer(platformCustomerId);

  expect(deleteCustomer).toHaveBeenCalledExactlyOnceWith('own-id', expect.any(Object));
  expect(mapping).toEqual({ version: 3, value: { [liveKey]: 'live-id', [foreignKey]: 'foreign-id' } });
  expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/^\[MONEI Customers\]/), {
    moneiCustomerId: 'live-id',
    accountId: config.moneiAccountId,
    mode: 'live',
  });
  expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/^\[MONEI Customers\]/), {
    moneiCustomerId: 'foreign-id',
    accountId: foreignAccount,
    mode: 'test',
  });
});
