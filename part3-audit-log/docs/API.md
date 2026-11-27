# Audit log API

Auth: `Authorization: Bearer <api key>` (or `x-api-key`) on everything under `/api` **except** `/api/webhooks/*`, which are authenticated by HMAC. All timestamps are stored and returned in UTC (`*_utc`), with IST renderings (`*_ist`) alongside.

| Method & path | Role | Purpose |
|---|---|---|
| `POST /api/webhooks/shopify` | HMAC | Receive any subscribed Shopify topic. Responds 200 `{received, duplicate}`, or 401 (unknown store, disconnected store or bad HMAC), or 400. |
| `POST /api/webhooks/ci` | HMAC (`X-Hub-Signature-256`) | Receive a CI deployment event. Responds 200, 401, or 422 (store not connected). |
| `POST /api/stores/connect` | admin | Register or reconnect a store (see body below). Returns 201/200 `{data, report}`, or 422 if the credentials fail verification. |
| `GET /api/stores` | any | Stores visible to the caller (never secrets), plus `required_scopes` and `topics`. |
| `DELETE /api/stores/:id` | admin | Disconnect: delete our webhook subscriptions, wipe credentials, keep history. |
| `GET /api/activities` | any | List activities with filters (below), keyset pagination via `cursor`, and `limit` ≤ 100. |
| `GET /api/activities/:id` | any | Detail: changed fields, before/after values with labels, diff note, metadata, delivery info. 404 if the activity belongs to a store you can't see. |
| `GET /api/activities/summary` | any | Counts (total, last 24 h, unknown actor, out-of-order, by category/actor/store), average ingestion delay, dead-letter count (admin only). |
| `GET /api/activities/export` | any | CSV of the filtered rows (≤ 50k), with IST and UTC columns. The export is logged. |
| `GET /api/deliveries?status=dead` | admin | Queue and DLQ view with counts. |
| `POST /api/deliveries/:id/replay` | admin | Re-queue a dead-lettered delivery (still deduplicated). |
| `GET /api/stream` | any | Server-Sent Events: `event: activity` for new activities in the caller's stores. |
| `GET /api/meta` | any | Current user, categories (implemented and proposed), actions, actor types, topics, scopes, API version. |

### Activity filters
| Param | Example | Notes |
|---|---|---|
| `store_id` | `2` | 403 if not permitted |
| `from`, `to` | `2026-11-27T09:00` or ISO with offset | A bare date or datetime is interpreted as **IST** |
| `category` | `products,discounts` | `products`, `collections`, `discounts`, `themes_code` |
| `action` | `updated` | `created`, `updated`, `deleted`, `published`, `deployed`, `deploy_failed` |
| `actor_type` | `unknown` | `staff`, `app`, `api_integration`, `deployment_pipeline`, `unknown` |
| `q` | `DIWALI` | Matches resource name, resource ID, or description |
| `out_of_order` | `true` | Only late arrivals |
| `cursor`, `limit` | | From `page.next_cursor` |

### Connect body
```jsonc
{
  "shop_domain": "your-dev-store.myshopify.com",
  "store_name": "Dev store",                       // optional; defaults to shop.name
  "auth": { "mode": "client_credentials", "client_id": "…", "client_secret": "…" },
  //   or { "mode": "access_token", "access_token": "…" }
  //   or { "mode": "demo" }  (simulator only; requires webhook_secret)
  "webhook_secret": "…",                           // optional; defaults to client_secret / SHOPIFY_APP_CLIENT_SECRET
  "register_webhooks": true                        // requires PUBLIC_BASE_URL (https)
}
```

### Activity list item (abridged)
```json
{
  "id": 2,
  "store": { "id": 1, "name": "Demo Apparel (IN)", "domain": "demo-apparel-in.myshopify.com" },
  "category": "products", "category_label": "Products", "action": "updated",
  "resource": { "type": "product", "id": "gid://shopify/Product/8801", "name": "Classic Cotton Tee" },
  "description": "Product “Classic Cotton Tee” updated – Variant “S” price: 499.00 → 449.00 …",
  "actor": { "id": null, "name": "Unknown / not supplied by event source", "type": "unknown", "attribution_missing": true,
             "source": "none – Shopify resource webhooks do not identify the user or app" },
  "source": "shopify_webhook", "surface": "Not supplied by event source",
  "event_timestamp_utc": "2026-11-27T10:37:45.000Z", "event_timestamp_ist": "27 Nov 2026, 16:07:45 IST",
  "event_time_source": "payload.updated_at",
  "received_at_utc": "…", "received_at_ist": "…", "ingestion_delay_seconds": 14400,
  "is_out_of_order": false, "diff_status": "computed", "changed_fields_count": 4
}
```
