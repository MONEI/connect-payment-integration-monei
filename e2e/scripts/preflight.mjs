import {
  hasV2Credentials,
  mask,
  monei,
  run,
  runId,
  validateEnvironment,
  writeGenerated,
} from './api.mjs';

await run(async () => {
  validateEnvironment();
  const { livemode, paymentMethods } = await monei(
    'List MONEI payment methods',
    '/allowed-payment-methods',
  );
  if (livemode !== false) throw new Error('MONEI did not confirm that the key is in test mode.');
  if (!Array.isArray(paymentMethods))
    throw new Error('MONEI did not return a payment method list.');
  const missing = ['card', 'bizum', 'paypal'].filter((method) => !paymentMethods.includes(method));
  if (missing.length > 0)
    throw new Error(`The MONEI test account does not offer ${missing.join(', ')}.`);

  const payment = await monei('Create MONEI account probe payment', '/payments', 'POST', {
    orderId: `${runId()}-account`,
    amount: 100,
    currency: 'EUR',
    description: 'commercetools E2E account probe',
  });
  if (!payment.id) throw new Error('MONEI account probe returned no payment ID.');
  await monei(
    'Cancel MONEI account probe payment',
    `/payments/${encodeURIComponent(payment.id)}/cancel`,
    'POST',
    {
      cancellationReason: 'requested_by_customer',
    },
  );
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payment.accountId ?? '')
  )
    throw new Error('MONEI account probe did not return a UUID for MONEI_ACCOUNT_ID.');
  mask(payment.accountId);
  const runtime = [`MONEI_ACCOUNT_ID=${payment.accountId}`];
  if (hasV2Credentials()) {
    runtime.push(
      `E2E_SALE_API_KEY=${process.env.MONEI_TEST_MK_KEY}`,
      `E2E_SALE_SIGNING_SECRET=${process.env.MONEI_TEST_SIGNING_SECRET}`,
    );
  }
  writeGenerated('runtime.env', runtime.join('\n') + '\n');

  const optional = {
    mbway: paymentMethods.includes('mbway'),
    multibanco: paymentMethods.includes('multibanco'),
  };
  writeGenerated('payment-methods.json', JSON.stringify({ paymentMethods, ...optional }, null, 2));
  console.log(
    `MONEI sandbox offers card, Bizum and PayPal. MB WAY: ${optional.mbway ? 'yes' : 'no'}. Multibanco: ${optional.multibanco ? 'yes' : 'no'}.`,
  );
});
