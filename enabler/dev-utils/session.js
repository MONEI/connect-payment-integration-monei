// Both the manual storefront and the E2E seed use the same Session API draft.
export async function createSession(
  postSession,
  { cartId, processorUrl, allowedPaymentMethods, merchantReturnUrl },
) {
  const session = await postSession({
    cart: { cartRef: { id: cartId } },
    metadata: { processorUrl, allowedPaymentMethods, merchantReturnUrl },
  });
  if (!session.id) throw new Error('commercetools did not return a session ID');
  return session.id;
}

export async function getSessionId(cartId) {
  const tokenResponse = await fetch(`${__VITE_CTP_AUTH_URL__}/oauth/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${__VITE_CTP_CLIENT_ID__}:${__VITE_CTP_CLIENT_SECRET__}`)}`,
    },
    body: new URLSearchParams({ grant_type: 'client_credentials' }),
  });
  if (!tokenResponse.ok)
    throw new Error(`commercetools token request failed (${tokenResponse.status})`);
  const { access_token: token } = await tokenResponse.json();
  // The manual checkout helpers use this token to update the cart.
  window.oAuthToken = token;
  const merchantReturnUrl = new URL(window.location.pathname, window.location.origin);
  merchantReturnUrl.searchParams.set('cartId', cartId);

  return createSession(
    async (draft) => {
      const response = await fetch(`${__VITE_CTP_SESSION_URL__}/${projectKey}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(draft),
      });
      if (!response.ok)
        throw new Error(`commercetools session creation failed (${response.status})`);
      return response.json();
    },
    {
      cartId,
      processorUrl: __VITE_PROCESSOR_URL__,
      allowedPaymentMethods: ['card', 'invoice', 'purchaseorder'],
      merchantReturnUrl: merchantReturnUrl.href,
    },
  );
}
