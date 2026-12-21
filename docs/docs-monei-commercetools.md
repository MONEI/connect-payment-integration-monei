---
sidebar_label: commercetools
title: commercetools
description: Accept card, Bizum, PayPal, Apple Pay and Google Pay payments in commercetools with MONEI.
tags:
  - e-commerce
  - commercetools
  - payment-methods
---

# commercetools

Use the MONEI payment connector to accept card, Bizum, PayPal, Apple Pay and Google Pay payments in your commercetools project. Deploy the connector from GitHub with the Connect CLI.

## Before you begin

1. Get your API key and account ID from **Settings → API Access** in the MONEI Dashboard. Use a test key for your first deployment. [API Access](https://dashboard.monei.com/settings/api) · [Test mode](/testing/)
2. Activate the payment methods you want to use in the MONEI Dashboard. For Apple Pay, register your storefront domain in the MONEI Dashboard. [Payment methods](https://dashboard.monei.com/settings/payment-methods)
3. Create an API client in your commercetools project. Give the client these project-wide scopes. [Create API clients](https://docs.commercetools.com/merchant-center/developer-settings#api-clients)

   - `manage_orders`
   - `manage_payments`
   - `manage_payment_methods`
   - `manage_types`
   - `view_customers`
   - `view_sessions`
   - `introspect_oauth_tokens`

   Add `manage_recurring_payment_jobs` if you enable saved cards.

## Install

1. Install the Connect CLI with `npm install -g @commercetools/cli`.
2. Run `commercetools auth login --client-credentials` with your CLI client's ID and secret, your project key and your region. The CLI client needs `manage_connectors` and `manage_connectors_deployments`. [CLI authentication](https://docs.commercetools.com/dev-tooling/cli/overview#authentication)
3. Choose a Git tag from the connector repository. Run `commercetools connect connectorstaged create` with that tag and the repository URL. [MONEI connector repository](https://github.com/MONEI/connect-payment-integration-monei)
4. Run `commercetools connect connectorstaged preview` to deploy the connector for a test. Use your project region. Pass the processor settings below as `processor.KEY=value` entries with `--configuration`. [Connector deployment instructions](https://github.com/MONEI/connect-payment-integration-monei#deploy-from-github-with-the-connect-cli) · [Connect CLI](https://docs.commercetools.com/connect/cli)

## Configure

Set these values on the processor application. The enabler has no deployment settings.

| Key                                        | Requirement                      | Purpose                                                                                                                      |
| ------------------------------------------ | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `CTP_PROJECT_KEY`                          | Required                         | commercetools project key.                                                                                                   |
| `CTP_CLIENT_ID`                            | Required                         | API client ID for the processor.                                                                                             |
| `CTP_CLIENT_SECRET`                        | Required, secured                | API client secret for the processor.                                                                                         |
| `CTP_AUTH_URL`                             | Required, regional default       | commercetools Auth API URL.                                                                                                  |
| `CTP_API_URL`                              | Required, regional default       | commercetools Platform API URL.                                                                                              |
| `CTP_SESSION_URL`                          | Required, regional default       | commercetools Session API URL.                                                                                               |
| `CTP_CHECKOUT_URL`                         | Required, regional default       | commercetools Checkout API URL.                                                                                              |
| `CTP_JWKS_URL`                             | Required, regional default       | URL of the public keys for Merchant Center token validation.                                                                 |
| `CTP_JWT_ISSUER`                           | Required, regional default       | Expected issuer of Merchant Center tokens.                                                                                   |
| `MONEI_ACCOUNT_ID`                         | Required                         | MONEI account ID in UUID format.                                                                                             |
| `MONEI_API_KEY`                            | Required, secured                | MONEI API key. Use a `pk_test_`, `mk_test_`, `pk_live_` or `mk_live_` key. The prefix sets the test or live mode.            |
| `MONEI_SIGNING_SECRET`                     | Required for `mk_` keys, secured | One or more `mksec_` secrets for callback verification.                                                                      |
| `MONEI_METHODS`                            | Optional                         | Comma-separated list of `method:mode` pairs. The default enables the five onsite entries in the payment methods table below. |
| `MONEI_TRANSACTION_TYPE`                   | Optional                         | `SALE` (default) or `AUTH`. Bizum and recurring renewals always use `SALE`.                                                                        |
| `MERCHANT_RETURN_URL`                      | Optional                         | Absolute HTTP or HTTPS fallback URL for shopper returns. The return URL from the commercetools session takes priority.       |
| `STORED_PAYMENT_METHODS_ENABLED`           | Optional                         | Set to `true` for saved cards and recurring payments for signed-in shoppers. Defaults to `false`.                                   |
| `STORED_PAYMENT_METHODS_PAYMENT_INTERFACE` | Optional                         | Payment interface used for saved cards. The default is `monei`.                                                     |

The URL defaults use `europe-west1.gcp`. Set the URLs for your project region if it differs.

### Configure webhooks

The processor sets the callback URL on each payment. You can receive these signed callbacks without adding a webhook in the MONEI Dashboard.

For a `pk_` key, the processor checks the `v1` signature with the API key. For an `mk_` key, the processor checks the `v2` signature with `MONEI_SIGNING_SECRET`. During rotation, set `MONEI_SIGNING_SECRET` to a comma-separated list with the new and previous secrets. Keep both while MONEI can retry callbacks signed with the previous secret.

## Supported payment methods

| Method     | Entry in `MONEI_METHODS` | Transaction types |
| ---------- | ------------------------ | ----------------- |
| Card       | `card:onsite`            | `SALE`, `AUTH`    |
| Bizum      | `bizum:onsite`           | `SALE`            |
| PayPal     | `paypal:onsite`          | `SALE`, `AUTH`    |
| Apple Pay  | `applePay:onsite`        | `SALE`, `AUTH`    |
| Google Pay | `googlePay:onsite`       | `SALE`, `AUTH`    |

Use `onsite` mode for this version. MONEI.js confirms the payment in the storefront. Wallet buttons appear on supported devices.

`SALE` charges the shopper at once. `AUTH` reserves the amount for later capture. Bizum uses `SALE` even if you set `MONEI_TRANSACTION_TYPE` to `AUTH`.

Use commercetools to capture or cancel an open authorization. PayPal requires capture of the full amount. Use commercetools for partial and full refunds. The connector does not automatically sync captures or refunds from the MONEI Dashboard.

MONEI sends no callback for `EXPIRED`. If a payment remains pending or authorized in commercetools, check its current status in MONEI.

## Using with commercetools Checkout

After deployment, follow the commercetools instructions to add the connector as a payment integration in your Checkout application. The enabler provides individual payment components and an embedded drop-in. Verification with a Connect deployment and a Checkout application is pending. [Checkout connectors and applications](https://docs.commercetools.com/checkout/connectors-and-applications#payment-integrations)

### Recurring payments

Enable recurring orders in Checkout and turn on saved cards in the connector. The first successful Checkout payment for a recurring cart saves the card and creates a Checkout job. Checkout schedules subsequent charges.

A buyer can remove the card after the merchant cancels the recurring orders that use it and removes the `monei-sequences` Custom Object keyed by the commercetools PaymentMethod ID. One card can serve multiple orders.

## Before you go live

1. Complete a test payment with each payment method you plan to use. Check each payment in commercetools and in the MONEI Dashboard. [MONEI payments](https://dashboard.monei.com/payments)
2. Check that the signed callback updates the payment in commercetools. Test capture and cancellation if you use `AUTH`. Test a refund through commercetools.
3. Set `MONEI_API_KEY` to your live key when you are ready for a live deployment. If you use an `mk_live_` key, set `MONEI_SIGNING_SECRET` to its signing secret.
