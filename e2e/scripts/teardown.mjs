import { existsSync } from 'node:fs';
import {
  commercetools,
  generatedDir,
  HttpError,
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

  const customers = (await Promise.all(
    ['', '-other', '-linked', '-deleted', '-recurring'].map((suffix) => get(`/customers/key=${prefix}${suffix}`)),
  )).filter(Boolean);
  const guestProfiles = ['auth', 'hosted'];
  const anonymous = guestProfiles.map((profile) => `anonymousId=${JSON.stringify(`${prefix}-${profile}`)}`);
  async function findFixtures(type, where) {
    const resources = [];
    for (let offset = 0; ; offset += 100) {
      const query = new URLSearchParams({
        where,
        limit: '100',
        offset: String(offset),
        sort: 'id asc',
      });
      const { results } = await ct.platform(`Find E2E ${type}`, `/${type}?${query}`);
      resources.push(...results);
      if (results.length < 100) return resources;
    }
  }
  const customerIds = new Set(customers.map(({ id }) => id));
  if (existsSync(new URL('deleted-customer-id', generatedDir)))
    customerIds.add(readGenerated('deleted-customer-id'));
  const buyerIds = [...customerIds].map((id) => JSON.stringify(id));
  const [allCarts, payments] = await Promise.all([
    findFixtures('carts', [...anonymous, ...buyerIds.map((id) => `customerId=${id}`)].join(' or ')),
    findFixtures('payments', [...anonymous, ...buyerIds.map((id) => `customer(id=${id})`)].join(' or ')),
  ]);
  const carts = allCarts.filter((cart) => cart.key?.startsWith(`${prefix}-`));
  // Match exact run-owned keys. Never delete an entire monei-* container on a shared project.
  const keys = [prefix, ...Object.keys(profiles).map((profile) => `${prefix}-${profile}`)];
  keys.push(...customerIds);
  for (const cart of carts) keys.push(cart.id, `cart-${cart.id}`);
  for (const { id, key } of payments) {
    keys.push(`payment-${id}`, `hook-${id}-save-card`, `${id}-save-card`, `hook-${id}-recurring-job`, `${id}-recurring-job`);
    if (key?.startsWith('monei-rtx-')) {
      const checkoutTransactionItemId = key.slice('monei-rtx-'.length);
      keys.push(checkoutTransactionItemId, `rtx-${checkoutTransactionItemId}`);
    }
  }
  for (const customerId of customerIds) keys.push(`hook-${customerId}-save-card`);
  for (const cart of carts.filter(({ key }) => key === `${prefix}-sale-recurring-origin`)) {
    for (const { id } of cart.paymentInfo?.payments ?? []) {
      const job = await ifPresent(() =>
        ct.checkout('Find E2E recurring payment job', `/recurring-payment-jobs/key=${id}`),
      );
      if (job) await ifPresent(() =>
        ct.checkout('Delete E2E recurring payment job', `/recurring-payment-jobs/${job.id}?version=${job.version}`, 'DELETE'),
      );
    }
  }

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
  const account = existsSync(new URL('runtime.env', generatedDir))
    ? readGenerated('runtime.env').match(/^MONEI_ACCOUNT_ID=(.+)$/m)?.[1]
    : undefined;
  const mappings = objects.filter(
    (object) => object.container === 'monei-customers' && customerIds.has(object.key),
  );
  if (mappings.length && !account) throw new Error('Cannot identify the sandbox account for customer cleanup.');
  for (const mapping of mappings) moneiIds.add(mapping.value[`${account}:test`]);

  if (buyerIds.length && account) {
    const savedCards = await findFixtures(
      'payment-methods',
      `customer(id in (${buyerIds.join(',')})) and paymentInterface="monei" and interfaceAccount="${account}:test"`,
    );
    for (const card of savedCards) {
      const path = `/custom-objects/monei-sequences/${card.id}`;
      const sequence = await get(path);
      if (sequence) await remove('sequence mapping', path, sequence);
      await remove('saved card', `/payment-methods/${card.id}`, card);
    }
  }

  // Close open sandbox payments before deleting their CT references and customers.
  for (const payment of payments) {
    if (!payment.interfaceId || payment.paymentMethodInfo?.paymentInterface !== 'monei') continue;
    const profile = guestProfiles.find((name) => payment.anonymousId === `${prefix}-${name}`) ?? 'sale';
    const path = `/payments/${encodeURIComponent(payment.interfaceId)}`;
    const remote = await ifPresent(() => monei('Read MONEI test payment', path, 'GET', undefined, profile));
    if (!remote || !['AUTHORIZED', 'PENDING', 'PENDING_PROCESSING'].includes(remote.status)) continue;
    try {
      await ifPresent(() =>
        monei('Cancel MONEI test payment', `${path}/cancel`, 'POST', {
          cancellationReason: 'requested_by_customer',
        }, profile),
      );
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 400) throw error;
      console.warn(`MONEI refused to cancel a ${remote.status} test payment (HTTP 400). Skipping cancellation.`);
    }
  }
  for (const id of [...moneiIds].filter(Boolean)) {
    await ifPresent(() =>
      monei('Delete MONEI test customer', `/customers/${encodeURIComponent(id)}`, 'DELETE'),
    );
  }

  for (const object of objects) {
    await remove('Custom Object', `/custom-objects/${object.container}/${object.key}`, object);
  }
  for (const cart of carts) await remove('cart', `/carts/${cart.id}`, cart);
  for (const payment of payments) await remove('payment', `/payments/${payment.id}`, payment);
  for (const customer of customers) await remove('customer', `/customers/${customer.id}`, customer);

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
  const policy = await get(`/recurrence-policies/key=${prefix}-daily`);
  if (policy) await remove('recurrence policy', `/recurrence-policies/${policy.id}`, policy);
  const productType = await get(`/product-types/key=${prefix}`);
  if (productType) await remove('product type', `/product-types/${productType.id}`, productType);
  console.log('Removed this run’s commercetools fixtures and MONEI sandbox customers.');
});
