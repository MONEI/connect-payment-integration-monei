const { createHash } = require('node:crypto');
const { subscribe } = require('node:diagnostics_channel');

// Test-only observation of the processor's transport. Record only a payment ID hash.
subscribe('http.client.request.start', ({ request }) => {
  if (request.host !== 'api.monei.com') return;
  const paymentId = /^\/v1\/payments\/([^/?]+)/.exec(request.path)?.[1];
  if (!paymentId) return;

  const hash = createHash('sha256').update(paymentId).digest('hex');
  process.stdout.write(`e2e-monei-request ${hash}\n`);
});
