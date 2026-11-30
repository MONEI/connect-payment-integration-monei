# Local end-to-end smoke tests

The suite runs the processor and the Vite storefront in Docker against a real commercetools test project and the MONEI sandbox. It needs Node.js from [`.nvmrc`](../.nvmrc), Docker Compose 2.24.0 or later (for `env_file.required`), and Chromium's system dependencies. `make e2e` installs the pinned Playwright package and its Chromium browser.

Copy [`.env.example`](.env.example) to `.env` in this directory. Set the commercetools regional hosts and project key, an Admin API client for the test project, and the MONEI sandbox partner key. The suite uses the same Admin client for the processor and fixture scripts.

Run from the repository root.

```sh
make e2e-start && make e2e && make e2e-stop
```

If a spec fails, use `make e2e-stop` to clean up the run. With the stack still up, `npm --prefix e2e test -- --project auth` runs just the AUTH project.

| Playwright project | Processor | Shopper | Processor settings |
| --- | --- | --- | --- |
| `sale` | `http://127.0.0.1:18380` | Registered | SALE, stored-methods flag on, card, Bizum, PayPal and wallets |
| `auth` | `http://127.0.0.1:18381` | Guest | AUTH, stored-methods flag off, card and PayPal |

Both profiles use the same sandbox partner key. The storefront listens on `127.0.0.1:18300`, and the JWT mock listens on `127.0.0.1:18302`.

Startup rejects live keys and checks for card, Bizum and PayPal. It records MB WAY and Multibanco availability in `.generated/payment-methods.json` and derives the account ID from a sandbox payment that it immediately cancels. Then it opens a Cloudflare quick tunnel, waits for registration and sets each processor's `CONNECT_SERVICE_URL` to the tunnel base with its profile path. The processor's Connect post-deploy command runs with the test-project configuration before the stack boots. The proxy forwards only the two callback routes, `/sale/webhooks/monei` and `/auth/webhooks/monei`.

The seed creates a €1 product, a registered customer and a guest identity, two addressed carts, and a commercetools Session for each cart. The smoke tests authenticate `/operations/status` using the JWT mock and mount the MONEI card input on the storefront with the seeded Session. The processor's current MONEI status check verifies its configuration. The startup preflight separately calls the live sandbox API.

Each run has its own fixture prefix. Teardown closes the tunnel and removes the run's carts, commercetools customer, product, product type, Custom Objects, and sandbox MONEI customer. Generated files stay under `.generated/` until cleanup succeeds. Keep `.env` and `.generated/` local.
