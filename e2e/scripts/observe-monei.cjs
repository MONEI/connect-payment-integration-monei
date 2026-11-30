const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const { subscribe } = require('node:diagnostics_channel');
const { Server } = require('node:http');

// Test-only observation of the initiating HTTP route and a hash of the MONEI payment ID.
const context = new AsyncLocalStorage();
const emit = Server.prototype.emit;
Server.prototype.emit = function (event, ...args) {
  if (event !== 'request') return emit.call(this, event, ...args);
  const path = args[0].url.split('?')[0];
  const source = /^\/operations\/payment-intents\/[^/]+$/.test(path)
    ? 'intent'
    : path === '/webhooks/monei'
      ? 'callback'
      : 'other';
  return context.run(source, () => emit.call(this, event, ...args));
};

subscribe('http.client.request.start', ({ request }) => {
  if (request.host !== 'api.monei.com') return;
  const paymentId = /^\/v1\/payments\/([^/?]+)/.exec(request.path)?.[1];
  if (!paymentId) return;

  const hash = createHash('sha256').update(paymentId).digest('hex');
  process.stdout.write(`e2e-monei-request ${context.getStore() ?? 'other'} ${hash}\n`);
});
