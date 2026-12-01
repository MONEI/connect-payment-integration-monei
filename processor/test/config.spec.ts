import { expect, test } from 'vitest';
import { loadConfig } from '../src/config/config';

const env = {
  MONEI_API_KEY: 'pk_test_example',
  MONEI_ACCOUNT_ID: '12345678-1234-4123-8123-123456789012',
};

test('contract 12: startup rejects a missing account ID before mappings can be stored under an empty account', () => {
  expect(() => loadConfig({ MONEI_API_KEY: env.MONEI_API_KEY })).toThrow('MONEI_ACCOUNT_ID must be a UUID.');
});

test('rejects an mk_ key that would start without a callback signing secret', () => {
  expect(() => loadConfig({ ...env, MONEI_API_KEY: 'mk_test_example' })).toThrow('MONEI_SIGNING_SECRET');
});

test('rejects mbway:onsite because MB WAY needs the hosted flow', () => {
  expect(() => loadConfig({ ...env, MONEI_METHODS: 'card:onsite,mbway:onsite' })).toThrow('MONEI_METHODS');
});

test('derives test and live modes from their key prefixes so the account mode follows the key', () => {
  expect(loadConfig(env).moneiMode).toBe('test');
  expect(
    loadConfig({ ...env, MONEI_API_KEY: 'mk_live_example', MONEI_SIGNING_SECRET: 'mksec_example' }).moneiMode,
  ).toBe('live');
});

test('rejects an unknown API key prefix without exposing the supplied value', () => {
  const value = 'unrecognized_private_value';
  const parse = () => loadConfig({ ...env, MONEI_API_KEY: value });
  expect(parse).toThrow('MONEI_API_KEY');
  expect(parse).not.toThrow(value);
});
