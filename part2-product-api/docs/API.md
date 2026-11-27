# Product API – endpoint reference

Base URL: `http://localhost:3000`. All JSON. If `API_KEY` is set, send `x-api-key: <API_KEY>` on `/api/products*` (webhooks authenticate with HMAC instead).
IDs: accept a numeric legacy id (`8123456789`) or a GID (`gid://shopify/Product/8123456789`); responses return GIDs plus `legacyId`.

Error shape (all endpoints):
```json
{ "error": { "code": "VALIDATION_ERROR", "message": "Request payload is invalid", "details": [{ "path": "variants.0.price", "message": "..." }] }, "requestId": "..." }
```

| Status | When |
|---|---|
| 200 / 201 | Success (201 + `Location` on create) |
| 400 | Invalid JSON, query or body (`VALIDATION_ERROR`, `INVALID_JSON`, `BAD_IDEMPOTENCY_KEY`) |
| 401 | Missing/invalid `x-api-key`; webhook HMAC invalid |
| 403 | Webhook for a shop this service does not manage |
| 404 | Product not found / unknown route |
| 409 | Same `Idempotency-Key` still in progress |
| 413 | Body too large |
| 422 | Shopify `userErrors` (`SHOPIFY_USER_ERROR`), variant not in product, inventory not tracked, idempotency key reused with different body |
| 502 | Shopify returned errors / network failure (`details.outcome` says if the result is unknown) |
| 503 | Shopify still throttling after retries (`Retry-After` header set) |

---

## GET /api/products
Query params:

| Param | Default | Notes |
|---|---|---|
| `limit` | 20 | 1–100 |
| `after` | – | `pageInfo.nextCursor` from the previous page |
| `before` | – | `pageInfo.previousCursor` (backwards). Not combinable with `after` |
| `status` | all | `active`, `draft`, `archived`, `unlisted`; comma-separated for OR |
| `q` | – | Title prefix or exact SKU (escaped before being put in Shopify search syntax) |

Response:
```json
{
  "data": [{
    "id": "gid://shopify/Product/1", "legacyId": "1", "title": "Tee", "handle": "tee",
    "description": "Soft cotton", "descriptionHtml": "<p>Soft cotton</p>",
    "status": "ACTIVE", "vendor": "Acme", "productType": "Shirts", "tags": ["summer"],
    "createdAt": "...", "updatedAt": "...",
    "priceRange": { "min": { "amount": "449.0", "currencyCode": "INR" }, "max": { "amount": "499.0", "currencyCode": "INR" } },
    "variants": [{ "id": "gid://shopify/ProductVariant/11", "title": "S", "sku": "TEE-S", "price": "449.00", "compareAtPrice": "599.00",
                   "inventoryQuantity": 25, "inventoryItemId": "gid://shopify/InventoryItem/21", "tracked": true, "options": { "Size": "S" } }],
    "variantsTruncated": false
  }],
  "pageInfo": { "hasNextPage": true, "hasPreviousPage": false, "nextCursor": "eyJ…", "previousCursor": null },
  "filters": { "status": ["ACTIVE"], "q": null, "limit": 20 }
}
```
Variants: the first 100 per product are returned; `variantsTruncated: true` signals more exist.

## GET /api/products/:id
Single product, same DTO as above, under `data`.

## POST /api/products
Headers: optional `Idempotency-Key: <8–128 chars>` – a retry with the same key and body replays the first response (`Idempotent-Replayed: true`) instead of creating a second product.

```jsonc
{
  "title": "Tee",                       // required
  "description": "<p>Soft cotton</p>", // HTML allowed (descriptionHtml)
  "vendor": "Acme",
  "productType": "Shirts",
  "tags": ["summer", "cotton"],         // or "summer, cotton"
  "status": "DRAFT",                    // ACTIVE | DRAFT | ARCHIVED | UNLISTED; default DRAFT
  "variants": [                          // optional; default = one variant at 0.00
    { "options": { "Size": "S" }, "price": "499.00", "compareAtPrice": "599.00", "sku": "TEE-S", "inventoryQuantity": 10 },
    { "options": { "Size": "M" }, "price": "499.00", "sku": "TEE-M",
      "inventory": [{ "locationId": "gid://shopify/Location/123", "quantity": 4 }] }
  ]
}
```
Rules: >1 variant ⇒ every variant needs `options` with the same names (max 3 options), no duplicate combinations; `compareAtPrice` > `price`; `inventoryQuantity` (default location) **or** `inventory[]` (explicit locations), not both. Unknown fields are rejected.

Response `201`:
```json
{ "data": { …product… }, "completedSteps": ["productCreate", "productVariantsBulkCreate", "inventoryActivate + inventorySetQuantities"] }
```
If a step after `productCreate` fails, the error includes `details.productId` and `details.completedSteps` so the caller can repair instead of duplicating.

## PUT /api/products/:id
Any subset (at least one field):
```json
{
  "title": "Tee v2", "description": "<p>…</p>", "vendor": "Acme", "productType": "Shirts", "tags": ["summer"],
  "status": "ACTIVE",
  "variants": [{ "id": "gid://shopify/ProductVariant/11", "price": "449.00", "compareAtPrice": null }],
  "inventory": [
    { "variantId": "gid://shopify/ProductVariant/11", "quantity": 25, "expectedQuantity": 10 },
    { "variantId": "gid://shopify/ProductVariant/12", "delta": -1, "locationId": "gid://shopify/Location/123" }
  ]
}
```
- `quantity` = set absolute **available** (inventorySetQuantities); `delta` = adjust (inventoryAdjustQuantities). Exactly one per entry.
- `expectedQuantity` (optional) = compare-and-swap guard, sent as `changeFromQuantity`; if the live quantity differs Shopify rejects it → 422 with a hint. Omitted ⇒ `changeFromQuantity: null` (explicit opt-out, required by 2026-04+).
- `locationId` optional ⇒ `SHOPIFY_DEFAULT_LOCATION_ID` or the store's first active location.
- All variant ids are checked to belong to `:id` **before** any mutation (422 `VARIANT_NOT_IN_PRODUCT`).
- Optional `Idempotency-Key` header seeds the `@idempotent` keys of the inventory mutations, so re-sending the same PUT with the same key does not double-apply a delta.

Response `200`: `{ "data": {…product…}, "completedSteps": ["productUpdate(title,status)", "productVariantsBulkUpdate(prices)", "inventorySetQuantities(1)", "inventoryAdjustQuantities(1)"] }`

## POST /api/webhooks/products-update
Called by Shopify. Required headers: `X-Shopify-Hmac-Sha256`, `X-Shopify-Topic: products/update`, `X-Shopify-Shop-Domain`, `X-Shopify-Webhook-Id`; uses `X-Shopify-Event-Id`, `X-Shopify-Triggered-At`, `X-Shopify-API-Version` when present.

| Result | Status | Body |
|---|---|---|
| New event, newer than stored state | 200 | `{"received":true,"duplicate":false,"outcome":"applied"}` |
| New event, older than stored state (out of order) | 200 | `… "outcome":"stale"` (logged, state not overwritten) |
| Same webhook id or same event id again | 200 | `{"received":true,"duplicate":true}` |
| Bad signature | 401 | `INVALID_HMAC` |
| Other shop | 403 | `UNKNOWN_SHOP` |
| Wrong topic / bad JSON / missing fields | 400 | `UNEXPECTED_TOPIC` / `INVALID_JSON` / `INVALID_PAYLOAD` |
| DB failure | 500 | Shopify will retry |

## GET /api/webhooks/events?limit=50
Recorded deliveries (for testing / demo): webhook id, event id, product GID, `updated_at`, triggered/received timestamps, outcome, non-PII summary.
