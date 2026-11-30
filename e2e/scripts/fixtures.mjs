import { createSession } from '../../enabler/dev-utils/session.js';
import { profiles, runId } from './api.mjs';

const storefrontUrl = 'http://127.0.0.1:18300';

export async function createCheckout(ct, { productId, customerId, address }, profile, name) {
  const { processorUrl, methods } = profiles[profile];
  const identity = `${runId()}-${profile}`;
  const cart = await ct.platform('Create test cart', '/carts', 'POST', {
    key: name ? `${identity}-${name}` : identity,
    currency: 'EUR',
    taxMode: 'Disabled',
    customerEmail: address.email,
    ...(profile === 'sale' ? { customerId } : { anonymousId: identity }),
    shippingAddress: address,
    billingAddress: address,
    lineItems: [{ productId, variantId: 1, quantity: 1 }],
  });
  const sessionId = await createSession(ct.session, {
    cartId: cart.id,
    processorUrl,
    allowedPaymentMethods: methods,
    merchantReturnUrl: storefrontUrl,
  });
  return { cartId: cart.id, sessionId, processorUrl };
}
