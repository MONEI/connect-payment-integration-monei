# Local end-to-end payment tests

The suite runs the processor, events app and Vite storefront in Docker against a real commercetools test project and the MONEI sandbox. It needs Node.js from [`.nvmrc`](../.nvmrc), Docker Compose 2.24.0 or later (for `env_file.required`), and Chromium's system dependencies. `make e2e` installs the pinned Playwright package and its Chromium browser.

Copy [`.env.example`](.env.example) to `.env` in this directory. Set the commercetools regional hosts and project key, an Admin API client for the test project, and the MONEI sandbox partner key. The suite uses the same Admin client for the processor, events app and fixture scripts. Enable Checkout for the recurring payment spec. Enable Messages Query in the test project so the suite can replay `CustomerDeleted` to the local events app. [Enable querying Messages](https://docs.commercetools.com/api/projects/messages#enable-querying-messages-via-the-api)

Run from the repository root.

```sh
make e2e-start && make e2e && make e2e-stop
```

If a spec fails, wait for Playwright to exit before running `make e2e-stop` to clean up. With the stack still up, `npm --prefix e2e test -- --project auth` runs just the AUTH project.

| Playwright project | Processor | Shopper | Processor settings |
| --- | --- | --- | --- |
| `sale` | `http://127.0.0.1:18380` | Registered | SALE, stored-methods flag on, card, Bizum, PayPal and wallets |
| `auth` | `http://127.0.0.1:18381` | Guest | AUTH, stored-methods flag off, card and PayPal |
| `hosted` | `http://127.0.0.1:18382` | Guest | SALE, stored-methods flag off, hosted card, MB WAY and Multibanco |

All profiles use the sandbox partner key by default. Set both `MONEI_TEST_MK_KEY` and `MONEI_TEST_SIGNING_SECRET` for the same sandbox account to run the v2 callback spec on SALE. AUTH and hosted use the partner key. The storefront listens on `127.0.0.1:18300`, and the JWT mock listens on `127.0.0.1:18302`.

Startup rejects live keys and checks for card, Bizum and PayPal. It records MB WAY and Multibanco availability in `.generated/payment-methods.json` and derives the account ID from a sandbox payment that it immediately cancels. Then it opens a Cloudflare quick tunnel, waits for registration and sets each processor's `CONNECT_SERVICE_URL` to the tunnel base with its profile path. The processor's Connect post-deploy command runs with the test-project configuration before the stack boots. The proxy forwards only the three callback routes, `/sale/webhooks/monei`, `/auth/webhooks/monei` and `/hosted/webhooks/monei`.

The seed creates a €1 product, registered shoppers, and carts and commercetools Sessions for each profile. Each payment test creates its own cart and Session. The specs exercise onsite payment methods, hosted card 3DS and checkout retry, callbacks with browser reconciliation blocked, and capture, cancel and refund through the processor's OAuth-protected operations API. They check the exact commercetools transactions and the payment reported by MONEI. The recurring spec checks the Checkout job and posts an OAuth-authenticated renewal to the processor. The customer tests cover reused and stale MONEI links, then replay a commercetools `CustomerDeleted` message to the events app on `127.0.0.1:18383`. The wallet smoke test checks rendering and confirms that the cart stays empty of payments. The MB WAY and Multibanco specs skip when the preflight reports that the e2e account does not offer them.

Each run has its own fixture prefix. Teardown closes the tunnel, attempts to cancel open sandbox payments, and removes the run's Checkout job, recurrence policy, carts, commercetools payments, customers, saved cards, product, product type, Custom Objects, and MONEI sandbox customers. When MONEI refuses cancellation with HTTP 400, teardown logs the refusal and continues. Generated files stay under `.generated/` until cleanup succeeds. Keep `.env` and `.generated/` local.
