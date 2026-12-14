import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

const config = loadConfig({
  CTP_PROJECT_KEY: 'test-project',
  CTP_CLIENT_ID: 'test-client',
  CTP_CLIENT_SECRET: 'test-secret',
  CTP_AUTH_URL: 'https://auth.example.com',
  CTP_API_URL: 'https://api.example.com',
  MONEI_ACCOUNT_ID: '11111111-1111-4111-8111-111111111111',
  MONEI_API_KEY: 'pk_test_example',
  STORED_PAYMENT_METHODS_PAYMENT_INTERFACE: 'monei-test',
  LOGGER_LEVEL: 'silent',
});
const customerId = '22222222-2222-4222-8222-222222222222';
const account = `${config.accountId}:test`;
const ct = `${config.apiUrl}/${config.projectKey}`;
const ctCustomer = `${ct}/customers/${customerId}`;
const ctMapping = `${ct}/custom-objects/monei-customers/${customerId}`;
const moneiCustomers = 'https://api.monei.com/v1/customers';
const remoteDelete = vi.fn<(id: string) => Response>();
let mapping: Record<string, string>;

const server = setupServer(
  http.post(`${config.authUrl}/oauth/token`, () =>
    HttpResponse.json({ access_token: 'oauth-test-token', expires_in: 600, token_type: 'Bearer' }),
  ),
  http.get(ctCustomer, () => HttpResponse.json({}, { status: 404 })),
  http.get(ctMapping, () => HttpResponse.json({ version: 1, value: mapping })),
  http.post(`${ct}/custom-objects`, async ({ request }) => {
    const { value } = (await request.json()) as { value: Record<string, string> };
    mapping = value;
    return HttpResponse.json({ version: 2, value: mapping });
  }),
  http.delete(`${moneiCustomers}/:id`, ({ params }) => remoteDelete(String(params.id))),
  http.get(`${ct}/payment-methods`, () => HttpResponse.json({ results: [] })),
  http.delete(
    `${ct}/custom-objects/monei-sequences/:id`,
    () => new HttpResponse(null, { status: 404 }),
  ),
);

let app: ReturnType<typeof buildApp>;
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
beforeEach(() => {
  mapping = { [account]: 'monei-customer' };
  remoteDelete.mockReset().mockImplementation(() => new HttpResponse(null, { status: 204 }));
  app = buildApp(config);
});
afterEach(async () => {
  await app.close();
  server.resetHandlers();
});
afterAll(() => server.close());

function push(data: string) {
  return app.inject({ method: 'POST', url: '/events', payload: { message: { data } } });
}

function event(type = 'CustomerDeleted') {
  return Buffer.from(
    JSON.stringify({ type, resource: { typeId: 'customer', id: customerId } }),
  ).toString('base64');
}

it('acks without erasing a customer who still exists in commercetools', async () => {
  server.use(http.get(ctCustomer, () => HttpResponse.json({ id: customerId })));

  expect((await push(event())).statusCode).toBe(204);
  expect(remoteDelete).not.toHaveBeenCalled();
  expect(mapping).toEqual({ [account]: 'monei-customer' });
});

it.each([503, 401])('retries a MONEI HTTP %i with the mapping intact', async (status) => {
  remoteDelete.mockReturnValue(HttpResponse.json({ message: 'Sandbox API error' }, { status }));

  expect((await push(event())).statusCode).toBe(500);
  expect(remoteDelete).toHaveBeenCalledWith('monei-customer');
  expect(mapping).toEqual({ [account]: 'monei-customer' });
});

it('acks a MONEI 409 and keeps the mapping', async () => {
  remoteDelete.mockReturnValue(
    HttpResponse.json({ message: 'Customer cannot be deleted' }, { status: 409 }),
  );

  expect((await push(event())).statusCode).toBe(204);
  expect(mapping).toEqual({ [account]: 'monei-customer' });
});

it('erases only the mapping for the current account and mode', async () => {
  const foreign = {
    [`${config.accountId}:live`]: 'live-customer',
    'other-account:test': 'other-customer',
  };
  mapping = { ...mapping, ...foreign };

  expect((await push(event())).statusCode).toBe(204);
  expect(remoteDelete.mock.calls).toEqual([['monei-customer']]);
  expect(mapping).toEqual(foreign);
});

it('clears a mapping after MONEI 404 and makes no delete call on replay', async () => {
  remoteDelete.mockReturnValue(
    HttpResponse.json({ message: 'Customer not found' }, { status: 404 }),
  );

  expect((await push(event())).statusCode).toBe(204);
  expect(mapping).toEqual({});
  expect((await push(event())).statusCode).toBe(204);
  expect(remoteDelete.mock.calls).toEqual([['monei-customer']]);
});

it('deletes only the customer’s PaymentMethods for this payment interface and account', async () => {
  const methods = [
    {
      id: 'ours',
      version: 1,
      customer: { id: customerId },
      paymentInterface: config.paymentInterface,
      interfaceAccount: account,
    },
    {
      id: 'another-interface',
      version: 1,
      customer: { id: customerId },
      paymentInterface: 'other',
      interfaceAccount: account,
    },
    {
      id: 'another-mode',
      version: 1,
      customer: { id: customerId },
      paymentInterface: config.paymentInterface,
      interfaceAccount: `${config.accountId}:live`,
    },
    {
      id: 'another-customer',
      version: 1,
      customer: { id: 'someone-else' },
      paymentInterface: config.paymentInterface,
      interfaceAccount: account,
    },
  ];
  const sequences = new Set(methods.map(({ id }) => id));
  server.use(
    http.delete(`${ct}/custom-objects/monei-sequences/:id`, ({ params }) => {
      const key = String(params.id);
      if (!sequences.delete(key)) return HttpResponse.json({}, { status: 404 });
      return HttpResponse.json({
        container: 'monei-sequences',
        key,
        value: { sequenceId: 'sequence' },
      });
    }),
    http.get(`${ct}/payment-methods`, () => HttpResponse.json({ results: methods })),
    http.delete(`${ct}/payment-methods/:id`, ({ params }) => {
      const index = methods.findIndex((method) => method.id === params.id);
      if (index === -1) return HttpResponse.json({}, { status: 404 });
      const [removed] = methods.splice(index, 1);
      return HttpResponse.json(removed);
    }),
  );

  expect((await push(event())).statusCode).toBe(204);
  expect(methods.map(({ id }) => id)).toEqual([
    'another-interface',
    'another-mode',
    'another-customer',
  ]);
  expect([...sequences]).toEqual(['another-interface', 'another-mode', 'another-customer']);
});

const savedCard = {
  id: 'saved-card',
  version: 1,
  customer: { id: customerId },
  paymentInterface: config.paymentInterface,
  interfaceAccount: account,
};

// Bug: the processor forgets a stale mapping but keeps the cards; an early return left them behind.
it.each([200, 404])(
  'deletes saved cards when the mapping response is %i with no link',
  async (status) => {
    mapping = {};
    const deleted: string[] = [];
    server.use(
      http.get(ctMapping, () => HttpResponse.json({ version: 1, value: mapping }, { status })),
      http.get(`${ct}/payment-methods`, () =>
        HttpResponse.json({ results: deleted.length ? [] : [savedCard] }),
      ),
      http.delete(`${ct}/payment-methods/:id`, ({ params }) => {
        deleted.push(String(params.id));
        return HttpResponse.json(savedCard);
      }),
    );

    expect((await push(event())).statusCode).toBe(204);
    expect(deleted).toEqual(['saved-card']);
    expect(remoteDelete).not.toHaveBeenCalled();
  },
);

// Bug: a commercetools 409 shared the MONEI 409 ack, so Pub/Sub dropped the event with the card left.
it('retries when saved-card deletes keep hitting version conflicts', async () => {
  server.use(
    http.get(`${ct}/payment-methods`, () => HttpResponse.json({ results: [savedCard] })),
    http.get(`${ct}/payment-methods/:id`, () => HttpResponse.json(savedCard)),
    http.delete(`${ct}/payment-methods/:id`, () =>
      HttpResponse.json({ message: 'ConcurrentModification' }, { status: 409 }),
    ),
  );

  expect((await push(event())).statusCode).toBe(500);
  expect(mapping).toEqual({ [account]: 'monei-customer' });
});

it.each([
  ['invalid base64', `${event()}!`],
  ['invalid JSON', Buffer.from('{').toString('base64')],
  ['an unrelated Message type', event('CustomerCreated')],
])('acks %s without attempting a delete', async (_label, data) => {
  expect((await push(data)).statusCode).toBe(204);
  expect(remoteDelete).not.toHaveBeenCalled();
});
