import { existsSync } from 'node:fs';
import {
  commercetools,
  generatedDir,
  ifPresent,
  monei,
  profiles,
  readGenerated,
  run,
  runId,
  validateEnvironment,
} from './api.mjs';

await run(async () => {
  validateEnvironment();
  const prefix = runId();
  const ct = await commercetools();
  const get = (path) => ifPresent(() => ct.platform('Find test fixture', path));
  const remove = (label, path, resource) =>
    ifPresent(() =>
      ct.platform(`Delete test ${label}`, `${path}?version=${resource.version}`, 'DELETE'),
    );

  const carts = await Promise.all(
    Object.keys(profiles).map((profile) => get(`/carts/key=${prefix}-${profile}`)),
  );
  const customer = await get(`/customers/key=${prefix}`);
  // Match exact run-owned keys. Never delete an entire monei-* container on a shared project.
  const keys = [prefix, ...Object.keys(profiles).map((profile) => `${prefix}-${profile}`)];
  if (customer) keys.push(customer.id);
  for (const cart of carts.filter(Boolean)) keys.push(cart.id, `cart-${cart.id}`);

  const objects = [];
  const where = `key in (${keys.map((key) => JSON.stringify(key)).join(',')})`;
  for (let offset = 0; ; offset += 100) {
    const query = new URLSearchParams({
      where,
      limit: '100',
      offset: String(offset),
      sort: 'id asc',
    });
    const { results } = await ct.platform('Find E2E Custom Objects', `/custom-objects?${query}`);
    objects.push(...results.filter((object) => object.container.startsWith('monei-')));
    if (results.length < 100) break;
  }

  const marker = objects.find(
    (object) => object.container === 'monei-e2e' && object.key === prefix,
  );
  const moneiIds = new Set([marker?.value.moneiCustomerId]);
  if (existsSync(new URL('monei-customer-id', generatedDir)))
    moneiIds.add(readGenerated('monei-customer-id'));
  // Also handle customers linked by the connector, scoped to this account and test mode.
  const mapping = objects.find(
    (object) => object.container === 'monei-customers' && object.key === customer?.id,
  );
  if (mapping) {
    const account = readGenerated('runtime.env').match(/^MONEI_ACCOUNT_ID=(.+)$/m)?.[1];
    if (!account) throw new Error('Cannot identify the sandbox account for customer cleanup.');
    moneiIds.add(mapping.value[`${account}:test`]);
  }
  for (const id of [...moneiIds].filter(Boolean)) {
    await ifPresent(() =>
      monei('Delete MONEI test customer', `/customers/${encodeURIComponent(id)}`, 'DELETE'),
    );
  }

  for (const object of objects) {
    await remove('Custom Object', `/custom-objects/${object.container}/${object.key}`, object);
  }
  for (const cart of carts.filter(Boolean)) await remove('cart', `/carts/${cart.id}`, cart);
  if (customer) await remove('customer', `/customers/${customer.id}`, customer);

  let product = await get(`/products/key=${prefix}`);
  if (product) {
    const path = `/products/${product.id}`;
    if (product.masterData.published) {
      product = await ct.platform('Unpublish test product', path, 'POST', {
        version: product.version,
        actions: [{ action: 'unpublish' }],
      });
    }
    await remove('product', path, product);
  }
  const productType = await get(`/product-types/key=${prefix}`);
  if (productType) await remove('product type', `/product-types/${productType.id}`, productType);
  console.log('Removed this run’s commercetools fixtures and MONEI sandbox customer.');
});
