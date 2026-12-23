# MONEI Payment Connector for commercetools

[![CI](https://github.com/MONEI/connect-payment-integration-monei/actions/workflows/ci.yml/badge.svg)](https://github.com/MONEI/connect-payment-integration-monei/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

The MONEI Connector accepts card, Bizum, PayPal, Apple Pay, Google Pay, MB WAY and Multibanco payments in a commercetools project. It supports capture, cancellation and refunds through commercetools. The processor uses signed callbacks to update payments.

Deploy this version from GitHub with the Connect CLI. Marketplace listing is pending.

## Applications

- The enabler shows MONEI.js payment components in the storefront. Connect deploys it as an assets application.
- The processor creates payments and updates commercetools transactions. Connect deploys it as a service application.
- The events app handles `CustomerDeleted` messages. Connect deploys it as an event application in Google Cloud regions.

The enabler and processor use the commercetools payment integration template. [Payment integration template](https://docs.commercetools.com/connect/templates/payment-integration)

## Supported payment methods

| Method      | Entries in `MONEI_METHODS`               | Transaction types |
| ----------- | ---------------------------------------- | ----------------- |
| Card        | `card:onsite` or `card:hosted`            | `SALE`, `AUTH`    |
| Bizum       | `bizum:onsite` or `bizum:hosted`          | `SALE`            |
| PayPal      | `paypal:onsite` or `paypal:hosted`        | `SALE`, `AUTH`    |
| Apple Pay   | `applePay:onsite` or `applePay:hosted`    | `SALE`, `AUTH`    |
| Google Pay  | `googlePay:onsite` or `googlePay:hosted`  | `SALE`, `AUTH`    |
| MB WAY      | `mbway:hosted`                           | `SALE`            |
| Multibanco  | `multibanco:hosted`                      | `SALE`            |

In `onsite` mode, MONEI.js confirms the payment in the storefront. In `hosted` mode, the enabler redirects the shopper to MONEI. Provide a return URL in the commercetools session or set `MERCHANT_RETURN_URL`. The return page initializes the enabler with the same commercetools session so it can sync the payment.

`SALE` charges the shopper at once for immediate payment methods. `AUTH` reserves the amount for later capture. Bizum, MB WAY, Multibanco and recurring renewals always use `SALE`. A pending MB WAY or Multibanco payment lets checkout proceed with a Pending Charge that the MONEI callback can complete later.

Use commercetools to capture or cancel an open authorization. You can capture an authorization once. PayPal requires capture of the full amount. You can refund part or all of a captured payment through commercetools.

If a refund times out, its transaction can remain in `Initial` and block further refunds on that payment. The connector checks the cumulative refunded amount at MONEI on the next request. If the refund stays unresolved, contact MONEI support to verify the result before attempting another refund.

To use Apple Pay, register your storefront domain in the MONEI Dashboard. Wallet buttons appear when MONEI.js reports that the device supports the wallet.

## commercetools API client

Create an API client with these project-wide scopes for the processor. [Create API clients](https://docs.commercetools.com/merchant-center/developer-settings#api-clients)

| Scope                     | Purpose                                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `manage_orders`           | Read and update carts. This scope also lets the processor use Custom Objects to prevent concurrent payment operations ([commercetools scopes](https://docs.commercetools.com/api/scopes), Orders section). |
| `manage_payments`         | Create payments and update transactions.                                                                               |
| `manage_payment_methods`  | Save, list, and delete shoppers' saved cards.                                                                          |
| `manage_recurring_payment_jobs` | Read and create Checkout recurring payment jobs when saved cards are enabled. |
| `manage_types`            | Set up the card-details custom type during post-deploy.                                                                |
| `view_customers`          | Read customers to link logged-in payments to their MONEI customer.                                                     |
| `view_sessions`           | Read Checkout sessions.                                                                                                |
| `introspect_oauth_tokens` | Validate the OAuth tokens of callers.                                                                                  |

The processor checks the caller's `manage_checkout_payment_intents` scope for payment intents and `manage_checkout_transactions` for recurring charges. Both routes also accept `manage_project`.

Create a separate project-wide API client for the events app with `view_customers`, `manage_orders` for Custom Objects, `manage_payment_methods`, and `manage_subscriptions`.

## Deployment configuration

Set these values for the processor. The enabler has no deployment settings. Find the MONEI API key and account ID in **Settings → API Access** in the MONEI Dashboard. [API Access](https://dashboard.monei.com/settings/api) · [Connect manifest](./connect.yaml)

| Key                                        | Requirement                      | Purpose                                                                                                                    |
| ------------------------------------------ | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `CTP_PROJECT_KEY`                          | Required                         | commercetools project key.                                                                                                 |
| `CTP_CLIENT_ID`                            | Required                         | API client ID for the processor.                                                                                           |
| `CTP_CLIENT_SECRET`                        | Required, secured                | API client secret for the processor.                                                                                       |
| `CTP_AUTH_URL`                             | Required, regional default       | commercetools Auth API URL.                                                                                                |
| `CTP_API_URL`                              | Required, regional default       | commercetools Platform API URL.                                                                                            |
| `CTP_SESSION_URL`                          | Required, regional default       | commercetools Session API URL.                                                                                             |
| `CTP_CHECKOUT_URL`                         | Required, regional default       | commercetools Checkout API URL.                                                                                            |
| `CTP_JWKS_URL`                             | Required, regional default       | URL of the public keys for Merchant Center token validation.                                                               |
| `CTP_JWT_ISSUER`                           | Required, regional default       | Expected issuer of Merchant Center tokens.                                                                                 |
| `MONEI_ACCOUNT_ID`                         | Required                         | MONEI account ID in UUID format. MONEI.js uses it in the storefront.                                                       |
| `MONEI_API_KEY`                            | Required, secured                | MONEI API key. Use a `pk_test_`, `mk_test_`, `pk_live_` or `mk_live_` key. The prefix sets the test or live mode.          |
| `MONEI_SIGNING_SECRET`                     | Required for `mk_` keys, secured | One or more `mksec_` secrets for callback verification.                                                                    |
| `MONEI_METHODS`                            | Optional                         | Comma-separated list of `method:mode` pairs. The default enables the five onsite entries in the payment methods table.     |
| `MONEI_TRANSACTION_TYPE`                   | Optional                         | `SALE` (default) or `AUTH`. Bizum, MB WAY, Multibanco and recurring renewals always use `SALE`.                                                |
| `MERCHANT_RETURN_URL`                      | Optional                         | Absolute HTTP or HTTPS fallback URL for shopper returns. The return URL from the commercetools session takes priority.     |
| `STORED_PAYMENT_METHODS_ENABLED`           | Optional                         | Set to `true` to enable saved cards and recurring payments for signed-in shoppers. Defaults to `false`.                                         |
| `STORED_PAYMENT_METHODS_PAYMENT_INTERFACE` | Optional                         | Payment interface used for saved cards. The default is `monei`.                                                           |

The URL defaults in the manifest use `europe-west1.gcp`. Set the URLs for your project region if it differs.

For the events app, use its own `CTP_CLIENT_ID` and `CTP_CLIENT_SECRET`. Set the project key, Auth and Platform URLs, MONEI account and key mode, and saved-card payment interface to match the processor. The events app's MONEI key needs permission to delete customers. The deployment hooks register and remove the `CustomerDeleted` Subscription using the Google Cloud Pub/Sub topic provisioned by Connect. [Connect automation scripts](https://docs.commercetools.com/connect/automation-scripts)

## Saved cards

With saved cards enabled, signed-in shoppers can choose to save a card during payment. After a successful charge or authorization, the signed callback saves the card in commercetools. Checkout displays the brand, last four digits, and expiry. The processor sends the saved token directly to MONEI when the shopper reuses the card. If MONEI asks the shopper to complete an action, Checkout redirects them to the MONEI-provided URL.

Cards are scoped to the shopper, the MONEI account, and the key mode. Deleting a saved card removes it from commercetools first, then from MONEI. Checkout refuses buyer deletion while the card has a MONEI sequence mapping. To help a shopper remove such a card, cancel all recurring orders that use it, remove its `monei-sequences` Custom Object keyed by the commercetools PaymentMethod ID, then let the shopper delete the card in Checkout. Canceling an order leaves the mapping in place because several orders can share a card.

When a shopper is deleted in commercetools, the events app deletes the linked MONEI customer and cleans up the shopper's saved cards and sequence mappings for the deployment's MONEI account and mode.

## Recurring payments

Enable commercetools Checkout and set `STORED_PAYMENT_METHODS_ENABLED=true`. A signed-in shopper pays for a recurring cart with a card. The connector charges the first payment as a `SALE` even when the deployment uses `AUTH` for ordinary card payments. It saves the card even when the shopper leaves the save option unchecked.

Checkout identifies a renewal by its cart and saved card. Each card has one `monei-sequences` Custom Object that maps ISO currency codes to MONEI sequence IDs and their minimum intervals in days. Renewals use the sequence for the renewal cart's currency. The connector reuses that currency's sequence if its minimum fits the new cart's recurrence policy. If the currency has no sequence or the cart renews sooner, the connector sends the saved token with a new sequence and updates only that currency's entry after the payment succeeds. For calendar months, it uses 28 days per month so shorter months can renew on schedule. If an existing entry has no recorded interval, the next recurring checkout in that currency adopts a one-day minimum that also fits its existing orders.

After the first payment succeeds through commercetools Checkout, the signed callback creates a Checkout recurring payment job keyed by the origin payment ID. Checkout schedules renewals and sends them to `POST /operations/transactions`. The processor charges the saved card as a `SALE` and records the outcome against the Checkout transaction item ID. On retry it replays a final result or checks MONEI for the current status of a pending payment with a known MONEI payment ID.

## Signed callbacks

The processor sets the callback URL on each payment. Connect provides the processor base URL through `CONNECT_SERVICE_URL`. MONEI sends the callback to `POST /webhooks/monei`. This flow works without a webhook registration in the MONEI Dashboard.

The processor checks the `MONEI-Signature` header against the original request body. It uses the API key for a `v1` signature with a `pk_` key. It uses `MONEI_SIGNING_SECRET` for a `v2` signature with an `mk_` key. After verification, the processor reads the payment from the MONEI API and updates commercetools.

During rotation, set `MONEI_SIGNING_SECRET` to a comma-separated list with the new and previous secrets. Keep both while MONEI can retry callbacks signed with the previous secret.

## Known limits

- The connector does not automatically sync captures or refunds from the MONEI Dashboard. Capture and refund connector payments only through commercetools.
- MONEI sends no callback for `EXPIRED`. An expired authorization or pending payment can keep its previous state in commercetools until the processor checks the payment again.
- MONEI finds the buyer's country from the IP address. It shows Bizum only to buyers in Spain.
- Use currencies with two decimal places. The processor sends the cart amount in minor units.
- If the result of a payment creation request is unknown and commercetools has no transaction, the connector blocks retries for two hours. After that, a retry logs the missing transaction and continues. Check the payment in MONEI before you take payment again.
- The customer-deletion event app relies on Connect’s broker delivery and confirms the customer is gone in commercetools before erasing data. Internet reachability and application-level sender verification are unspecified in Connect’s event ingress documentation. [Connect Event application behavior](https://docs.commercetools.com/connect/deployment-behavior-and-environments#event)
- Look for the processor warning `Paid cart has no order`. Check the payment and the cart before you complete the order.

## Upgrading from 0.x

Remove these settings from your deployment.

| Removed key                                | What to use                                                                             |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| `MONEI_ENVIRONMENT`                        | Use a test or live `MONEI_API_KEY` for the mode you need.                               |
| `MONEI_PAYMENT_METHODS_ENABLED`            | Use `MONEI_METHODS` with `method:mode` pairs.                                           |
| `MONEI_WEBHOOK_TOLERANCE_SECONDS`          | The processor uses MONEI signature verification without a configurable timestamp limit. |
| `STORED_PAYMENT_METHODS_INTERFACE_ACCOUNT` | The processor derives the interface account from the account ID and key mode.           |

Set `MONEI_SIGNING_SECRET` if you use an `mk_` API key.

## Deploy from GitHub with the Connect CLI

Install the CLI and sign in to your commercetools project. Use an API client with `manage_connectors` and `manage_connectors_deployments` for the CLI. Set the shell variables for the CLI client, project and region before you run the command. [CLI authentication](https://docs.commercetools.com/dev-tooling/cli/overview#authentication) · [Connect authorization](https://docs.commercetools.com/connect/hosts-and-authorization)

```sh
npm install -g @commercetools/cli
commercetools auth login --client-credentials \
  --client-id "$CONNECT_CLI_CLIENT_ID" \
  --client-secret "$CONNECT_CLI_CLIENT_SECRET" \
  --project-key "$CTP_PROJECT_KEY" \
  --region "$CTP_REGION"
```

Set `RELEASE_TAG` to a tag from this repository. Set `CONNECTOR_CREATOR_EMAIL` to your contact email. Register the tag as a staged connector.

```sh
commercetools connect connectorstaged create \
  --key monei \
  --name "MONEI" \
  --repository-url https://github.com/MONEI/connect-payment-integration-monei \
  --repository-tag "$RELEASE_TAG" \
  --creator-email "$CONNECTOR_CREATOR_EMAIL"
```

Run `commercetools connect connectorstaged preview` with `--key monei`, a `--deployment-key` and your project `--region`. Supply settings with `--configuration` using `processor.KEY=value` and `events.KEY=value` entries. Start with a MONEI test key. [Preview command](https://docs.commercetools.com/connect/cli#connect-connectorstaged-preview)

## Tests

Use the Node.js version in [`.nvmrc`](./.nvmrc). Run `npm ci` in `processor/`, `enabler/` and `events/`. Run `make test`, `make lint` and `make build` from the repository root.

The end-to-end suite runs a local storefront against a commercetools test project and the MONEI sandbox. The hosted profile covers card 3DS and retrying after leaving the hosted page. The e2e MONEI account does not offer MB WAY or Multibanco, so both specs skip. The `v2` callback spec requires a scoped test key and its signing secret. The suite checks wallet rendering only. GitHub Actions runs the same suite only on release pull requests: a branch of this repository with a name that starts with `release`, for example `release-1.0.0`. Prepare every release on such a branch, and create the tag after the merge. The pull request of the **Bump Version and Create PR** workflow does not run the suite. To run it on another branch, start the **E2E** workflow by hand. Verification of this version in GitHub Actions and with a Connect deployment is pending.

Follow the setup and cleanup instructions to run `make e2e-start`, `make e2e` and `make e2e-stop`. [End-to-end tests](./e2e/README.md)

## Documentation

- [Processor](./processor/README.md)
- [Enabler](./enabler/README.md)
- [MONEI Payments API](https://docs.monei.com/api)
- [MONEI.js](https://docs.monei.com/docs/monei-js/overview)
- [commercetools Checkout](https://docs.commercetools.com/checkout)

## Creator

**MONEI Digital Payments, S.L.**

- Passeig de Gràcia, 19, 08007 Barcelona, Spain
- Banco de España registration 6911
- [Website](https://monei.com)
- [API documentation](https://docs.monei.com)
- [Support](https://support.monei.com)
- [LinkedIn](https://www.linkedin.com/company/monei-digital-payments/)

## License

[MIT](./LICENSE)
