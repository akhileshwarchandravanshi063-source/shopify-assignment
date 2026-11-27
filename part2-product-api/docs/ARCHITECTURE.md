# Part 2 – Architecture & API-version notes

```
          ┌──────────── Express app (src/app.js) ─────────────┐
client ──▶│ request-id + access log (no bodies/headers)        │
          │ /api/products  ── x-api-key ── zod validation ─┐   │
          │ /api/webhooks  ── raw body ── HMAC ── zod ─────┼─┐ │
          └────────────────────────────────────────────────┼─┼─┘
                                                           ▼ │
          productService ─ orchestration, step tracking      │
             └─ inventoryService ─ location, @idempotent keys │
                    ▼                                         ▼
          shopify/client.js (GraphQL, retry/backoff)   store/* (node:sqlite)
                    │  token from shopify/auth.js       webhook_events, product_sync_state,
                    ▼                                    api_idempotency
          Shopify Admin GraphQL API 2026-10
```

Folder layout:
```
src/
  config.js                 env loading + validation (+ redacted describe())
  app.js / server.js        Express wiring / process bootstrap
  lib/                      logger (redaction), errors, retry/backoff
  shopify/                  auth (token provider), client (retry), queries (ALL GraphQL), webhookVerify
  services/                 productService, inventoryService
  routes/                   products, webhooks
  store/                    db schema, webhookStore, idempotencyStore
  validation/schemas.js     zod schemas for every input
scripts/                    register webhook, signed test webhook, metafield setup, live smoke test
tests/                      node:test – unit + HTTP tests against a fake Shopify GraphQL endpoint
postman/                    Postman v2.1 collection
```

## API version: 2026-10
Chosen because it is the **latest stable** Admin API version at the time of writing (stable since 1 Oct 2026, supported until at least Oct 2027). Set via `SHOPIFY_API_VERSION`; every request goes to `/admin/api/2026-10/graphql.json`.

Version-specific decisions:

| Change (version introduced) | What this code does |
|---|---|
| `productCreate(product: ProductCreateInput)` / `productUpdate(product: ProductUpdateInput)` (2024-10+; the old `input:` argument is gone) | Uses the `product:` argument. Variants are **not** part of these inputs any more. |
| Variants via `productVariantsBulkCreate` / `productVariantsBulkUpdate` (2024-04+) | Options are declared in `productCreate.productOptions`; variants created with `strategy: REMOVE_STANDALONE_VARIANT` to drop the auto-created default variant. SKU and `tracked` set through `inventoryItem`. |
| Inventory never via product/variant fields | Quantities only through `inventorySetQuantities` / `inventoryAdjustQuantities` (and `inventoryActivate` if an item must be stocked at a new location), each with an InventoryItem + Location. |
| `@idempotent(key:)` **required** on inventory mutations (optional 2026-01, required 2026-04) | Key = SHA-256(request key + operation + change). Generated once per logical operation, so internal retries and client resends with the same `Idempotency-Key` cannot double-apply a delta. |
| `changeFromQuantity` **required** on set/adjust (2026-04; replaced `compareQuantity`/`ignoreCompareQuantity`) | Sends caller's `expectedQuantity` for compare-and-swap, otherwise explicit `null` to opt out. |
| Product `status` includes `UNLISTED` | Accepted by validation and filter. |

## Authentication & scopes
- **Dev Dashboard app + dev store in the same organization → client credentials grant.** `shopify/auth.js` POSTs `grant_type=client_credentials` to `https://{shop}/admin/oauth/access_token`, caches the ~24 h token in memory, refreshes 5 min early, collapses concurrent refreshes, and force-refreshes once on a 401. Tokens never touch disk or logs.
- Alternatively `SHOPIFY_ADMIN_ACCESS_TOKEN` (offline token from the authorization code grant, or a legacy custom-app token).
- Minimal scopes (configure on the app version in the Dev Dashboard):

| Scope | Why |
|---|---|
| `read_products`, `write_products` | list/get, productCreate/Update, variants bulk create/update, products/update webhook, metafield setup script |
| `read_inventory`, `write_inventory` | `inventoryQuantity` on variants; inventorySet/Adjust/Activate |
| `read_locations` | default location lookup (not needed if `SHOPIFY_DEFAULT_LOCATION_ID` is set) |

No customer/order scopes are requested, so the service cannot read customer PII at all.

## Retries, throttling & failure handling
Shopify GraphQL uses a cost-based leaky bucket. `shopify/client.js`:
- `THROTTLED` error → waits `(requestedQueryCost − currentlyAvailable) / restoreRate` seconds (at least the backoff), then retries.
- HTTP 429 → honours `Retry-After`; 5xx / network / 15 s timeout → exponential backoff with full jitter (500 ms base, 10 s cap, 4 retries).
- **Unsafe mutations are not blindly retried.** `productCreate` and `productVariantsBulkCreate` are retried only on 429/THROTTLED (rejected before execution). On a timeout/5xx the outcome is unknown, so the API returns 502 with `details.outcome = "unknown – check Shopify before retrying"` instead of risking a duplicate product. Clients should resend with the same `Idempotency-Key`.
- Naturally idempotent operations (queries, `productUpdate`, price updates with absolute values) and `@idempotent` inventory mutations are retried on all transient errors.
- After retries are exhausted: 503 + `Retry-After` (throttling) or 502 (upstream errors).
- `userErrors` are business validation failures → 422, never retried.
- Multi-step writes are not transactional in Shopify; responses carry `completedSteps` and the product id on partial failure.

## Webhook processing
1. Route uses `express.raw` and is mounted **before** `express.json`, so the HMAC is computed over the exact bytes Shopify signed.
2. `HMAC-SHA256(rawBody, clientSecret)` base64, constant-time compare (`timingSafeEqual`); two secrets accepted during rotation.
3. Topic must be `products/update` and shop must be our store.
4. Payload validated (id, GID, title, `updated_at`).
5. One SQLite transaction:
   - `webhook_events.webhook_id` UNIQUE → exact redeliveries are no-ops (Shopify: dedupe on `X-Shopify-Webhook-Id`).
   - `(event_id, topic)` UNIQUE → the same merchant action delivered through a second subscription is recorded once (`X-Shopify-Event-Id` is shared across those deliveries).
   - `product_sync_state` upsert only if `updated_at` is newer → late/out-of-order deliveries are stored as `stale` and never overwrite newer state.
6. Respond 200 within milliseconds (Shopify times out at 5 s and retries with backoff; repeated failures can remove the subscription). Duplicates also get 200 so Shopify stops retrying.

In production the handler would enqueue (SQS/PubSub) after the dedupe insert and let workers do heavier work (e.g. re-fetch the product via GraphQL). Part 3 implements that queue pattern.

## Logging & data handling
- Structured JSON logs; `lib/logger.js` redacts keys matching token/secret/authorization/hmac/api-key and replaces PII-like keys (email, phone, address, customer…) with `[PII]`; token-shaped strings (`shpat_…`, `shpss_…`, long hex) are masked anywhere.
- Access log records method, path, status, duration and request id only — no bodies, no headers.
- Stored webhook summaries contain title, status, variant id/price/SKU only.
- `.env` is git-ignored; `.env.example` has placeholders only.

## Bonus items
Done: client `Idempotency-Key` for creates, compare-and-swap inventory updates, product search filter (`q`), backwards pagination.
Not done (would add next): Bulk Operations (`bulkOperationRunMutation` with JSONL upload) for large imports with a progress endpoint; read-through cache for `GET /api/products` (short TTL keyed by query, invalidated by the products/update webhook); dead-letter queue (see Part 3's job table for the pattern).
