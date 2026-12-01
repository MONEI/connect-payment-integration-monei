import { ApiException } from '@monei-js/node-sdk';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { getMoneiClient } from '../src/libs/monei';

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

test.each([
  [401, { message: 'Unauthorized' }],
  [503, { message: 'Service unavailable' }],
  [429, null],
])('Node SDK: customer API HTTP %i keeps its classification without a body statusCode', async (status, body) => {
  server.use(
    http.delete('https://api.monei.com/v1/customers/customer-id', ({ request }) => {
      expect(request.headers.has('MONEI-Account-ID')).toBe(false);
      return body ? HttpResponse.json(body, { status }) : new HttpResponse(null, { status });
    }),
  );

  await expect(getMoneiClient().customers.delete('customer-id')).rejects.toEqual(
    expect.objectContaining({
      constructor: ApiException,
      statusCode: status,
    }),
  );
});
