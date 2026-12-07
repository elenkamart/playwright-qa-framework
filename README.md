# Playwright QA Framework (TypeScript)

![Playwright Tests](https://github.com/elenkamart/playwright-qa-framework/actions/workflows/tests.yml/badge.svg)

UI and API test automation framework built from scratch with Playwright and TypeScript.

- **UI target:** https://www.saucedemo.com (retail demo shop: login, products, cart, checkout)
- **API target:** https://jsonplaceholder.typicode.com
- **OAuth 2.0 + webhooks target:** a local mock API (`mock-server/`) started inside the test worker, so these tests need no accounts or secrets

## Features
- **TypeScript** with strict type checking (`npm run typecheck`, also runs in CI)
- **Page Object Model** with typed locators (`pages/`)
- **Custom fixtures** that inject page objects into tests (`fixtures/`)
- **Login once, reuse everywhere:** a setup project logs in and saves `storageState`; UI tests start already authenticated
- **Data-driven tests** (one generated test per required checkout field)
- **Network interception** with `page.route` (resilience test with blocked images)
- **API tests:** status codes, headers, response shape validation, query params, POST / PATCH / DELETE, negative cases
- **OAuth 2.0 (client credentials):** token endpoint with Basic and form-body client auth, scopes, RFC 6749 error codes (`invalid_client`, `unsupported_grant_type`, `invalid_scope`), Bearer-protected endpoints with `401` / `403 insufficient_scope`, token expiry tested with a controllable clock (no sleeping)
- **Webhooks:** a local receiver captures deliveries; tests check payload, headers, HMAC-SHA256 signature over the raw body, retries with the same delivery id (idempotency), unsubscribe, and consumer-side rejection of tampered, foreign-secret and replayed messages
- Tags for suites: `@smoke`, `@regression`
- Projects for UI (Chromium, Firefox) and API; parallel execution, retries on CI
- Screenshots, video and traces on failure; HTML report
- **CI with GitHub Actions:** type check + tests on every push and pull request, report uploaded as an artifact

## Setup
```bash
npm install
npx playwright install
```

## Run
```bash
npm test                 # everything
npm run test:smoke       # only @smoke
npm run test:regression  # only @regression
npm run test:ui          # UI, Chromium only
npm run test:api         # API only (incl. OAuth + webhooks)
npm run typecheck        # TypeScript check without running tests
npm run report           # open the last HTML report
```

Run headed or in debug mode:
```bash
npx playwright test --headed
npx playwright test --debug
```

Run against another environment:
```bash
UI_BASE_URL=https://staging.example.com npm test
```

## Structure
```
config/        environment settings and storage-state path
fixtures/      custom fixtures (page objects, logged-in inventory; api.ts: mock API, authed client, webhook receiver)
mock-server/   in-memory API with OAuth 2.0 token endpoint, protected orders and signed webhooks
pages/         Page Object classes
test-data/     users and input data
tests/setup/   one-time login that saves the session
tests/ui/      UI tests
tests/api/     API tests and response types (oauth.spec.ts, webhooks.spec.ts, helpers/)
```

## Design decisions
- **`data-test` locators** (`testIdAttribute` in the config): stable and independent of layout and text.
- **No hard waits:** only Playwright auto-waiting and web-first assertions (`toHaveText`, `toHaveCount`).
- **Independent tests:** each test gets a fresh browser context with the saved session, so tests can run in any order and in parallel.
- **Assertions live in tests, not in page objects**, so page objects stay reusable.
- **Async events are awaited with `expect.poll`**, never with a fixed timeout, so webhook tests are fast and not flaky.
- **Webhook signatures are verified over the raw body** with a constant-time comparison and a replay window, the same way a production consumer should do it.
- **One mock API per worker on a random port**, so OAuth and webhook tests run in parallel without sharing state.
