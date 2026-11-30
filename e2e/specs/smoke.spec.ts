import { expect, test } from '@playwright/test';
import { commercetools, readGenerated } from '../scripts/api.mjs';

const issuer = 'https://issuer.com';

test('the processor accepts a Merchant Center JWT and reports both services UP', async ({
  request,
}, testInfo) => {
  const jwt = await request.post('http://127.0.0.1:18302/jwt/token', {
    data: {
      iss: issuer,
      sub: 'e2e',
      [`${issuer}/claims/project_key`]: process.env.CTP_PROJECT_KEY,
    },
  });
  expect(jwt.status(), 'The JWT mock signs a test token').toBe(200);
  const { token } = await jwt.json();
  const status = await request.get(`${testInfo.project.metadata.processorUrl}/operations/status`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(status.status(), 'The processor accepts the signed project JWT').toBe(200);
  const body = await status.json();
  expect(body.status).toBe('OK');
  expect(
    body.checks.map(({ name, status }: { name: string; status: string }) => ({ name, status })),
  ).toEqual([
    { name: 'commercetools permissions', status: 'UP' },
    { name: 'MONEI API', status: 'UP' },
  ]);
});

test('a seeded commercetools Session loads the real MONEI card input', async ({
  page,
}, testInfo) => {
  const fixture = JSON.parse(readGenerated('fixtures.json'))[testInfo.project.name];
  const processorUrl = testInfo.project.metadata.processorUrl;
  const query = new URLSearchParams({ sessionId: fixture.sessionId, processorUrl });
  const [configResponse] = await Promise.all([
    page.waitForResponse(`${processorUrl}/operations/config`),
    page.goto(`/?${query}`),
  ]);
  expect(configResponse.status(), 'The processor reads the real commercetools Session').toBe(200);
  const cardFrame = page.locator('#monei-card-input iframe[title="monei_card_input"]');
  await expect(cardFrame.contentFrame().getByTestId('card-number-input')).toBeEditable();

  const ct = await commercetools();
  const cart = await ct.platform('Read smoke cart', `/carts/${fixture.cartId}`);
  expect(
    cart.paymentInfo?.payments ?? [],
    'Mounting the card leaves the cart without payments',
  ).toEqual([]);
});
