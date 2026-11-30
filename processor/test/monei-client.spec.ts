import { ApiException } from '@monei-js/node-sdk';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { getMoneiClient } from '../src/libs/monei';

const server = setupServer(
  http.get('https://api.monei.com/v1/allowed-payment-methods', () =>
    HttpResponse.json({ message: 'Service unavailable' }, { status: 503 }),
  ),
);

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterAll(() => server.close());

test('preserves HTTP 503 when the MONEI error body omits statusCode', async () => {
  await expect(getMoneiClient().paymentMethods.getAllowed()).rejects.toEqual(
    expect.objectContaining({
      constructor: ApiException,
      statusCode: 503,
    }),
  );
});
