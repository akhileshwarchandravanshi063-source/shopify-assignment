# Part 2 – Shopify Product & Inventory API (Node.js + GraphQL)

Express service exposing product/inventory endpoints backed by the **Shopify Admin GraphQL API, version `2026-10`**, plus a verified, idempotent `products/update` webhook receiver.

- Endpoint reference: [`docs/API.md`](docs/API.md)
- Architecture, retries, version notes: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- Postman collection: [`postman/shopify-product-api.postman_collection.json`](postman/shopify-product-api.postman_collection.json)
- Every GraphQL document: [`src/shopify/queries.js`](src/shopify/queries.js)

## Requirements
- Node.js **22.13+** (uses the built-in `node:sqlite`; no native modules to compile)
- A Shopify **development store** and an app created in the **Dev Dashboard** in the same organization

## 1. Create the app (Dev Dashboard)
1. dev.shopify.com → Apps → **Create app** → name it (e.g. "Product API").
2. Create a version with Admin API scopes:
   `read_products, write_products, read_inventory, write_inventory, read_locations`
3. Release the version, then **Install** it on your dev store.
4. Settings → copy **Client ID** and **Client secret**.

## 2. Configure
```bash
cp .env.example .env
# SHOPIFY_SHOP_DOMAIN=<store>.myshopify.com
# SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET  (client credentials grant – token fetched & refreshed automatically)
# SHOPIFY_WEBHOOK_SECRET = the same client secret (Shopify signs app webhooks with it)
# optional: SHOPIFY_DEFAULT_LOCATION_ID, API_KEY
npm install
```
If you already have an offline Admin API token, set `SHOPIFY_ADMIN_ACCESS_TOKEN` instead of client id/secret.

**Stores with more than one location:** when `SHOPIFY_DEFAULT_LOCATION_ID` is unset, the API uses the first active location that Shopify returns. Shopify stocks new variants only at the store's default location, which may be a different one. A store generated with test data, for example, has both "Shop location" and "My Custom Location". In that case the first inventory set targets a location where the item is not stocked, and the following compare-and-swap update fails with `CHANGE_FROM_QUANTITY_STALE`. Set `SHOPIFY_DEFAULT_LOCATION_ID` to the location's GID (`gid://shopify/Location/…`) to avoid this.

## 3. Run
```bash
npm start            # http://localhost:3000  (GET /health)
npm test             # 32 unit + HTTP tests, no Shopify needed
npm run smoke        # live end-to-end against your dev store (server must be running)
```

## 4. Webhooks
```bash
# expose the local server (any tunnel), e.g.
cloudflared tunnel --url http://localhost:3000
npm run webhook:register -- --url https://<tunnel-host>/api/webhooks/products-update
# then edit any product in Admin and watch the log / GET /api/webhooks/events
```
Without a tunnel: `npm run webhook:send-test` (signed, new delivery), `-- --repeat` (duplicate), `-- --bad-hmac` (401).

## 5. Test steps
1. `npm test` – covers HMAC (incl. raw-byte and rotation cases), redaction, backoff, THROTTLED/429/5xx/401 handling, no-retry for unsafe mutations, token refresh, validation, every endpoint's call sequence, idempotent replays, ownership checks, webhook dedupe (webhook id, event id) and out-of-order handling.
2. Import the Postman collection, set `baseUrl`, `webhookSecret`, `shopDomain` (and `apiKey` if used), run top-to-bottom: create → list → next page → update (set + adjust) → CAS failure (422) → validation errors → webhook ×2 (second is a duplicate) → bad HMAC (401).
3. `npm run smoke` against the dev store; verify the product, prices and per-location quantities in Admin → Products and Admin → Inventory.
4. Edit the smoke product in Admin → confirm a `webhook.recorded` log line and the row in `GET /api/webhooks/events`; use Shopify's "send test notification"/re-delivery to see `duplicate: true`.

## Assumptions
- One store per deployment (multi-store is Part 3). Webhook deliveries for any other shop are rejected with 403.
- "Description" accepts HTML and maps to `descriptionHtml`; responses include both `description` (plain) and `descriptionHtml`.
- New products default to `DRAFT` so test runs don't publish anything.
- Inventory writes target the **available** quantity with reason `correction`.
- The service's own REST endpoints are protected by an optional static API key – enough for an internal tool; a real deployment would sit behind SSO/OAuth.

## Known limitations
- Shopify mutations are not transactional across product → variants → inventory. Partial failures are reported (`completedSteps`, `productId`) rather than rolled back.
- `GET` returns the first 100 variants per product (`variantsTruncated` flags more).
- In-memory token cache: multiple instances each fetch their own token (fine for client credentials; a shared cache would be needed at scale).
- Webhook processing is synchronous (a single SQLite insert, well under Shopify's 5 s limit). Part 3 shows the queue/DLQ pattern.
- The GraphQL documents follow the 2026-10 reference; unit tests use a fake Shopify endpoint, so `npm run smoke` is the step that proves them against the live schema.
- No bulk import / caching (see ARCHITECTURE.md "Bonus items").
