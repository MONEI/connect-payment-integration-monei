import type { CustomObjectDraft } from '@commercetools/platform-sdk';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { acquireLease, releaseLease } from '../src/libs/lease';

const { get, post, withContainerAndKey } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  withContainerAndKey: vi.fn(),
}));

vi.mock('../src/payment-sdk', () => ({
  paymentSDK: { ctAPI: { client: { customObjects: () => ({ post, withContainerAndKey }) } } },
}));

const container = 'monei-leases';
const key = 'cart-cart-id';
const concurrentModification = { statusCode: 409, body: { errors: [{ code: 'ConcurrentModification' }] } };
const duplicateField = { statusCode: 400, body: { errors: [{ code: 'DuplicateField', key }] } };
const leaseBody = (version: number, owner: string, expiresAt: number) => ({
  body: { version, key, container, value: { owner, expiresAt } },
});

describe('commercetools leases', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    withContainerAndKey.mockReturnValue({ get: () => ({ execute: get }) });
  });

  test('a DuplicateField loser refuses an unexpired lease without overwriting its owner', async () => {
    post.mockReturnValue({
      execute: async () => {
        throw duplicateField;
      },
    });
    get.mockResolvedValue(leaseBody(1, 'current-owner', Date.now() + 60_000));

    await expect(acquireLease(key)).resolves.toBeUndefined();

    expect(post).toHaveBeenCalledExactlyOnceWith({
      body: { container, key, version: 0, value: { owner: expect.any(String), expiresAt: expect.any(Number) } },
    });
    expect(withContainerAndKey).toHaveBeenCalledExactlyOnceWith({ container, key });
  });

  test('an expired lease is taken over with its version instead of an unconditional write', async () => {
    const now = Date.now();
    post
      .mockReturnValueOnce({
        execute: async () => {
          throw concurrentModification;
        },
      })
      .mockReturnValueOnce({ execute: async () => ({}) });
    get.mockResolvedValue(leaseBody(4, 'expired-owner', now - 1));

    const lease = await acquireLease(key);

    expect(lease?.owner).toEqual(expect.any(String));
    expect(lease?.owner).not.toBe('expired-owner');
    const takeover = post.mock.calls[1][0].body;
    expect(takeover).toEqual({
      container,
      key,
      version: 4,
      value: { owner: lease?.owner, expiresAt: expect.any(Number) },
    });
    expect(takeover.value.expiresAt).toBeGreaterThanOrEqual(now + 120_000);
  });

  test('two simultaneous acquires of an absent lease return one owner', async () => {
    let current: ReturnType<typeof leaseBody> | undefined;
    post.mockImplementation(({ body }: { body: CustomObjectDraft }) => ({
      execute: async () => {
        if (current && body.version !== undefined && body.version !== current.body.version)
          throw concurrentModification;
        current = leaseBody((current?.body.version ?? 0) + 1, body.value.owner, body.value.expiresAt);
        return current;
      },
    }));
    get.mockImplementation(async () => current);

    const leases = await Promise.all([acquireLease(key), acquireLease(key)]);

    expect(leases).toEqual([{ key, ...current?.body.value }, undefined]);
    expect(post.mock.calls.map(([{ body }]) => body.version)).toEqual([0, 0]);
  });

  test('a stale release cannot expire the new owner after takeover changes the version', async () => {
    const oldLease = { key, owner: 'old-owner', expiresAt: Date.now() - 1 };
    const newLease = leaseBody(3, 'new-owner', Date.now() + 60_000);
    get.mockResolvedValueOnce(leaseBody(2, oldLease.owner, oldLease.expiresAt)).mockResolvedValueOnce(newLease);
    post.mockReturnValueOnce({
      execute: async () => {
        throw concurrentModification;
      },
    });

    await releaseLease(oldLease);
    await releaseLease(oldLease);

    expect(post).toHaveBeenCalledExactlyOnceWith({
      body: { container, key, version: 2, value: { owner: oldLease.owner, expiresAt: 0 } },
    });
    expect(get).toHaveBeenCalledTimes(2);
  });
});
