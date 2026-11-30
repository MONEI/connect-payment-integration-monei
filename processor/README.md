# MONEI payment connector processor

The processor is a Fastify service. It creates payments for a commercetools session cart. It uses the MONEI API to check the payment status and perform operations.

## Routes

| Route                                  | Authentication           | Purpose                                                                                                               |
| -------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `GET /operations/config`               | Session (`X-Session-Id`) | Return the public MONEI account ID, MONEI.js session ID, amount, currency and payment method settings.                |
| `GET /payment-amount`                  | Session                  | Return the amount left to pay on the cart.                                                                            |
| `POST /payments`                       | Session                  | Create a commercetools payment and a MONEI payment. Return both references and either the onsite expiration time or the hosted redirect URL. |
| `POST /payments/:ref/sync`             | Session                  | Read the status from MONEI and update the payment on the session cart.                                                |
| `POST /webhooks/monei`                 | `MONEI-Signature`        | Verify the callback and read the payment from MONEI before updating commercetools.                                    |
| `GET /operations/status`               | Merchant Center JWT      | Check commercetools scopes and MONEI credentials.                                                                     |
| `GET /operations/payment-components`   | Merchant Center JWT      | List the configured payment components and the embedded drop-in.                                                      |
| `POST /operations/payment-intents/:id` | OAuth2                   | Capture, cancel, refund or reverse a payment.                                                                         |

## Payment flow

1. The enabler sends the selected method to `POST /payments`.
2. The processor gets the amount from the session cart. It adds a commercetools payment to the cart. It uses the commercetools payment ID as the MONEI `orderId`.
3. The processor sets the callback URL on the MONEI payment. It records an initial Authorization for `AUTH` or an initial Charge for `SALE`. Bizum, MB WAY and Multibanco always use `SALE`.
4. The enabler confirms onsite payments with MONEI.js and checks the result via the sync route. For hosted payments, it redirects the shopper to MONEI and checks the result via the same route when the shopper returns.
5. The processor also accepts signed callbacks. It uses the MONEI payment ID to read the current state from MONEI. It finds the commercetools payment by its interface ID or by `metadata.ctPaymentId`.

The processor uses `CONNECT_SERVICE_URL` for the callback URL in Connect. For a `pk_` key, it verifies the `v1` signature with the API key. For an `mk_` key, it verifies the `v2` signature with a secret from `MONEI_SIGNING_SECRET`. During rotation, include the new and previous secrets in a comma-separated list.

Use commercetools for capture, cancellation and refunds. PayPal requires full capture. Captures and refunds from the MONEI Dashboard do not sync automatically. MONEI sends no callback for `EXPIRED`.

## Configuration and development

Use the configuration and the core API client scopes in the [connector README](../README.md#deployment-configuration).

```sh
npm ci
npm test
npm run lint
npm run build
```

Set the processor environment before you run `npm run dev`. For the full local stack, follow the [end-to-end test setup](../e2e/README.md).
