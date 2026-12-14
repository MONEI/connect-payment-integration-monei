import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export const generatedDir = new URL('../.generated/', import.meta.url);
export const eventsUrl = 'http://127.0.0.1:18383/events';
const processorTimeoutMs = 60_000;

export const profiles = {
  sale: {
    processorUrl: 'http://127.0.0.1:18380',
    methods: ['card', 'bizum', 'paypal', 'applePay', 'googlePay'],
  },
  auth: { processorUrl: 'http://127.0.0.1:18381', methods: ['card', 'paypal'] },
  hosted: { processorUrl: 'http://127.0.0.1:18382', methods: ['card', 'mbway', 'multibanco'] },
};

const credentials = [
  'CTP_PROJECT_KEY',
  'CTP_REGION',
  'CTP_AUTH_URL',
  'CTP_API_URL',
  'CTP_CLIENT_ID',
  'CTP_CLIENT_SECRET',
  'MONEI_TEST_PK_KEY',
];

export function validateEnvironment() {
  for (const name of credentials) {
    if (!process.env[name]) throw new Error(`${name} is required.`);
    mask(process.env[name]);
  }
  testKey();
  if (hasV2Credentials()) {
    if (!process.env.MONEI_TEST_MK_KEY.startsWith('mk_test_'))
      throw new Error('MONEI_TEST_MK_KEY must be a mk_test_ key.');
    mask(process.env.MONEI_TEST_MK_KEY);
    mask(process.env.MONEI_TEST_SIGNING_SECRET);
  }
}

export function hasV2Credentials() {
  return Boolean(process.env.MONEI_TEST_MK_KEY && process.env.MONEI_TEST_SIGNING_SECRET);
}

function testKey() {
  const key = process.env.MONEI_TEST_PK_KEY;
  if (/^(pk|mk)_live_/.test(key ?? ''))
    throw new Error('MONEI_TEST_PK_KEY is a live key. Use a sandbox key.');
  if (!key?.startsWith('pk_test_')) throw new Error('MONEI_TEST_PK_KEY must be a pk_test_ key.');
  return key;
}

export function mask(value) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    process.stdout.write(
      `::add-mask::${value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}\n`,
    );
  }
}

export function readGenerated(name) {
  return readFileSync(new URL(name, generatedDir), 'utf8');
}

export function writeGenerated(name, value) {
  const temporary = new URL(`${name}.tmp`, generatedDir);
  writeFileSync(temporary, value, { mode: 0o600 });
  renameSync(temporary, new URL(name, generatedDir));
}

export function runId() {
  const value = readGenerated('run-id').trim();
  if (!/^monei-e2e-[a-f0-9]{16}$/.test(value)) throw new Error('Invalid generated run prefix.');
  return value;
}

export class HttpError extends Error {
  constructor(operation, status) {
    super(`${operation} returned HTTP ${status}.`);
    this.status = status;
  }
}

async function jsonRequest(operation, url, { method = 'GET', headers = {}, body, timeoutMs = 20_000 } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error(`${operation} could not reach the API.`);
  }
  // Remote response bodies and fetch errors may contain credentials.
  if (!response.ok) throw new HttpError(operation, response.status);
  if (response.status === 204) return;
  try {
    return await response.json();
  } catch {
    throw new Error(`${operation} returned invalid JSON.`);
  }
}

function request(operation, url, { authorization, method = 'GET', body, timeoutMs }) {
  const headers = { Authorization: authorization, 'User-Agent': 'commercetools-monei-e2e' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return jsonRequest(operation, url, { method, headers, body: JSON.stringify(body), timeoutMs });
}

export function monei(operation, path, method = 'GET', body, profile = 'auth') {
  return request(operation, `https://api.monei.com/v1${path}`, {
    authorization:
      profile === 'sale' && hasV2Credentials() ? process.env.MONEI_TEST_MK_KEY : testKey(),
    method,
    body,
  });
}

export async function commercetools() {
  const {
    CTP_AUTH_URL,
    CTP_API_URL,
    CTP_CLIENT_ID,
    CTP_CLIENT_SECRET,
    CTP_PROJECT_KEY,
    CTP_REGION,
  } = process.env;
  const { access_token: token } = await jsonRequest(
    'commercetools OAuth token',
    new URL('/oauth/token', CTP_AUTH_URL),
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${CTP_CLIENT_ID}:${CTP_CLIENT_SECRET}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'client_credentials' }),
    },
  );
  if (!token) throw new Error('commercetools OAuth did not return an access token.');
  const authorization = `Bearer ${token}`;
  const projectPath = `/${CTP_PROJECT_KEY}`;
  return {
    platform: (operation, path, method = 'GET', body) =>
      request(operation, new URL(projectPath + path, CTP_API_URL), { authorization, method, body }),
    checkout: (operation, path, method = 'GET') =>
      request(operation, `https://checkout.${CTP_REGION}.commercetools.com${projectPath}${path}`, { authorization, method }),
    createTransaction: (processorUrl, draft) =>
      request('Create test Checkout transaction', `${processorUrl}/operations/transactions`, {
        authorization,
        method: 'POST',
        body: draft,
        timeoutMs: processorTimeoutMs,
      }),
    paymentIntent: (processorUrl, paymentId, action) =>
      request(
        'Modify test payment intent',
        `${processorUrl}/operations/payment-intents/${paymentId}`,
        {
          authorization,
          method: 'POST',
          body: { actions: [action] },
          timeoutMs: processorTimeoutMs,
        },
      ),
    session: (draft) =>
      request(
        'Create commercetools Session',
        `https://session.${CTP_REGION}.commercetools.com${projectPath}/sessions`,
        { authorization, method: 'POST', body: draft },
      ),
  };
}

export async function ifPresent(operation) {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
}

export async function run(main) {
  try {
    await main();
  } catch (error) {
    // The HTTP helper and explicit checks supply safe diagnostics.
    process.stderr.write(
      `e2e: ${error instanceof HttpError || error?.constructor === Error ? error.message : 'Unexpected script error.'}\n`,
    );
    process.exitCode = 1;
  }
}
