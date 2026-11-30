# MONEI payment connector enabler

The enabler implements the commercetools Checkout `Enabler` contract. You can use it in a custom storefront. It loads MONEI.js v3 from MONEI. MONEI.js collects card data in MONEI-hosted iframes.

The build writes `monei-enabler.umd.js` and `monei-enabler.es.js` to `public/`. The UMD bundle exposes `Enabler.Enabler` in the browser.

## Onsite components

| Component               | Display                                                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `card`                  | MONEI.js card input. Use the checkout submit control or set `showPayButton` for a separate button.  |
| `bizum`                 | MONEI.js Bizum button. If the storefront supplies a country code, the button requires `ES` or `AD`. |
| `paypal`                | MONEI.js PayPal button.                                                                             |
| `applePay`, `googlePay` | MONEI.js Payment Request button. The button appears when MONEI.js reports wallet availability.      |
| `embedded`              | Drop-in with the configured card, Bizum, PayPal and wallet components.                              |

For a custom storefront, mount one wallet component when both wallets are in the configuration. MONEI.js selects the wallet for the device. To use Apple Pay, register the storefront domain in the MONEI Dashboard.

The enabler supports onsite checkout in this version. Hosted checkout, stored cards and express checkout are pending.

## Payment flow

1. The enabler gets the public payment settings from `GET /operations/config`. It sends the commercetools session ID in `X-Session-Id` on each request to the processor.
2. MONEI.js gives the enabler a one-time token. The enabler calls `POST /payments` with the selected method.
3. The enabler passes the token to MONEI.js to confirm the payment. MONEI.js handles any payment challenge.
4. The enabler calls `POST /payments/:ref/sync` to check the payment. It polls while the payment is processing, up to its expiration time.
5. The enabler calls `onComplete` with the result and the commercetools payment reference. If the shopper returns with a `ctPaymentReference` in the URL, the enabler also calls the sync route when it starts.

## Mount a card component

Import the enabler bundle from your assets deployment. Pass the processor URL and the commercetools session ID from your storefront. Supply your own handlers for the payment result and errors.

```js
import { Enabler } from './monei-enabler.es.js';

const enabler = new Enabler({ processorUrl, sessionId, onComplete, onError });
const builder = await enabler.createComponentBuilder('card');
const card = builder.build({ showPayButton: true });
await card.mount('#card');
```

## Development

```sh
npm ci
npm run lint
npm test
npm run build
```

Follow the [end-to-end test setup](../e2e/README.md) to run the Vite storefront with a local processor.
