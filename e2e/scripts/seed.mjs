import { randomUUID } from 'node:crypto';
import { createCheckout } from './fixtures.mjs';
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

  const setup = { productId: product.id, customerId: customer.id, address };
  const otherAddress = { ...address, email: `${prefix}-other@example.com` };
  const { customer: otherCustomer } = await ct.platform('Create second test customer', '/customers', 'POST', {
    key: `${prefix}-other`,
    email: otherAddress.email,
    firstName: otherAddress.firstName,
    lastName: otherAddress.lastName,
    password: randomUUID(),
  });
  const fixtures = {
    setup,
    otherShopper: { ...setup, customerId: otherCustomer.id, address: otherAddress },
  };
  for (const profile of Object.keys(profiles)) {
    fixtures[profile] = await createCheckout(ct, setup, profile);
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
    'Seeded SALE (registered), AUTH (guest) and hosted (guest) carts and Sessions, and a sandbox customer.',
  );
});
