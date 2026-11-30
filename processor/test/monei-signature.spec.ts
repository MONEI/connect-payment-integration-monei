import { describe, expect, test } from 'vitest';
import { createHmac } from 'crypto';
import { parseMoneiSignature, verifyMoneiSignature } from '../src/libs/monei/signature';

const KEY = 'pk_test_1234567890';
const body = JSON.stringify({ id: 'pay_1', status: 'SUCCEEDED', amount: 499 });

const sign = (t: number, payload: string) =>
  `t=${t},v1=${createHmac('sha256', KEY).update(`${t}.${payload}`).digest('hex')}`;

describe('MONEI-Signature parsing', () => {
  test('ignores unknown schemes but keeps v1', () => {
    expect(parseMoneiSignature('t=1,v0=zzz,v1=AB')).toEqual({ timestamp: 1, v1: ['ab'] });
  });
  test('rejects a nonnumeric timestamp', () => {
    expect(parseMoneiSignature('t=abc,v1=ff')).toBeNull();
  });
});

describe('verifyMoneiSignature', () => {
  const t = 1700000000;

  test('accepts a signature when the original body is supplied as a string', () => {
    expect(verifyMoneiSignature({ rawBody: body, header: sign(t, body), apiKey: KEY })).toBe(true);
  });

  test('rejects a tampered timestamp', () => {
    const header = sign(t, body).replace(`t=${t}`, `t=${t + 1}`);
    expect(verifyMoneiSignature({ rawBody: body, header, apiKey: KEY })).toBe(false);
  });

  test('rejects when no API key is configured', () => {
    expect(verifyMoneiSignature({ rawBody: body, header: sign(t, body), apiKey: '' })).toBe(false);
  });

  test('does not enforce timestamp tolerance by default, enforces it when asked', () => {
    const now = () => (t + 3600) * 1000;
    expect(verifyMoneiSignature({ rawBody: body, header: sign(t, body), apiKey: KEY, now })).toBe(true);
    expect(
      verifyMoneiSignature({ rawBody: body, header: sign(t, body), apiKey: KEY, now, toleranceSeconds: 300 }),
    ).toBe(false);
    expect(
      verifyMoneiSignature({ rawBody: body, header: sign(t, body), apiKey: KEY, now, toleranceSeconds: 7200 }),
    ).toBe(true);
  });
});
