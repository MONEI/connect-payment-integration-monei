import { createSession } from '../../enabler/dev-utils/session.js';
import { profiles, runId } from './api.mjs';

const storefrontUrl = 'http://127.0.0.1:18300';

export async function createCheckout(ct, { productId, customerId, address }, profile, name) {
  const { processorUrl, methods } = profiles[profile];
  const identity = `${runId()}-${profile}`;
  const shopperAddress = profile === 'hosted'
    ? { ...address, streetName: 'Rua Augusta', postalCode: '1100-051', city: 'Lisboa', country: 'PT' }
    : address;
  const cart = await ct.platform('Create test cart', '/carts', 'POST', {
    key: name ? `${identity}-${name}` : identity,
    currency: 'EUR',
    taxMode: 'Disabled',
    customerEmail: address.email,
    ...(profile === 'sale' ? { customerId } : { anonymousId: identity }),
    shippingAddress: shopperAddress,
    billingAddress: shopperAddress,
    lineItems: [{ productId, variantId: 1, quantity: profile === 'hosted' ? 2 : 1 }],
  });
  const merchantReturnUrl = new URL(storefrontUrl);
  if (profile === 'hosted') merchantReturnUrl.searchParams.set('cartId', cart.id);
  const sessionId = await createSession(ct.session, {
    cartId: cart.id,
    processorUrl,
    allowedPaymentMethods: methods,
    merchantReturnUrl: merchantReturnUrl.href,
  });
  return { cartId: cart.id, sessionId, processorUrl };
}
