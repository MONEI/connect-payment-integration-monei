import { randomUUID } from 'node:crypto';
import { createSession } from '../../enabler/dev-utils/session.js';
import {
  commercetools,
  monei,
  profiles,
  run,
  runId,
  validateEnvironment,
  writeGenerated,
} from './api.mjs';

await run(async () => {
  validateEnvironment();
  const prefix = runId();
  const ct = await commercetools();
  const project = await ct.platform('Read commercetools project', '');
  const locale = project.languages[0];
  const storefrontUrl = 'http://127.0.0.1:18300';
  writeGenerated('seed-started', '');

  const productType = await ct.platform('Create test product type', '/product-types', 'POST', {
    key: prefix,
    name: prefix,
    description: 'MONEI E2E product type',
  });
  const product = await ct.platform('Create test product', '/products', 'POST', {
    key: prefix,
    productType: { typeId: 'product-type', id: productType.id },
    name: { [locale]: 'MONEI E2E product' },
    slug: { [locale]: prefix },
    masterVariant: { sku: prefix, prices: [{ value: { currencyCode: 'EUR', centAmount: 100 } }] },
    publish: true,
  });

  const address = {
    firstName: 'Test',
    lastName: 'Shopper',
    streetName: 'Calle Mayor',
    streetNumber: '1',
    postalCode: '28013',
    city: 'Madrid',
    country: 'ES',
    email: `${prefix}@example.com`,
  };
  const { customer } = await ct.platform('Create test customer', '/customers', 'POST', {
    key: prefix,
    email: address.email,
    firstName: address.firstName,
    lastName: address.lastName,
    password: randomUUID(),
    addresses: [address],
    defaultShippingAddress: 0,
    defaultBillingAddress: 0,
  });

  const fixtures = {};
  for (const [profile, { processorUrl, methods }] of Object.entries(profiles)) {
    const cart = await ct.platform('Create test cart', '/carts', 'POST', {
      key: `${prefix}-${profile}`,
      currency: 'EUR',
      taxMode: 'Disabled',
      customerEmail: address.email,
      ...(profile === 'sale'
        ? { customerId: customer.id }
        : { anonymousId: `${prefix}-${profile}` }),
      shippingAddress: address,
      billingAddress: address,
      lineItems: [{ productId: product.id, variantId: 1, quantity: 1 }],
    });
    const sessionId = await createSession(ct.session, {
      cartId: cart.id,
      processorUrl,
      allowedPaymentMethods: methods,
      merchantReturnUrl: storefrontUrl,
    });
    fixtures[profile] = { cartId: cart.id, sessionId };
  }

  const moneiCustomer = await monei('Create MONEI test customer', '/customers', 'POST', {
    email: address.email,
    name: 'MONEI E2E shopper',
    metadata: { platform: 'commercetools', e2eRunId: prefix },
  });
  if (!moneiCustomer.id) throw new Error('MONEI did not return a customer ID.');
  // Retain the ID locally until the remote fixture marker has been written.
  writeGenerated('monei-customer-id', moneiCustomer.id);
  await ct.platform('Create E2E fixture marker', '/custom-objects', 'POST', {
    container: 'monei-e2e',
    key: prefix,
    value: { moneiCustomerId: moneiCustomer.id },
  });
  writeGenerated('fixtures.json', JSON.stringify(fixtures, null, 2));

  console.log(
    'Seeded SALE (registered) and AUTH (guest) carts, two Sessions and a sandbox customer.',
  );
});
