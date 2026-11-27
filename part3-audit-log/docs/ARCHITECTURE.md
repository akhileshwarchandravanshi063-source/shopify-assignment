# Part 3: Architecture

![Architecture diagram](architecture.png)

```mermaid
flowchart LR
  subgraph Sources
    S1[Shopify store A] -- HTTPS webhooks --> ING
    S2[Shopify store B…N] -- HTTPS webhooks --> ING
    CI[Git provider / CI pipeline] -- signed deploy event --> ING
    EV[(Shopify Admin events feed)] -. optional enrichment .-> PROC
  end
  ING[Ingestion API<br/>verify HMAC · resolve store · insert-if-absent · 200 in ms] --> Q[(Queue<br/>MVP: webhook_deliveries table<br/>Prod: SQS / PubSub + DLQ)]
  Q --> PROC[Processor workers<br/>normalize · snapshot diff · actor · dedupe]
  PROC --> DB[(Central DB<br/>stores · activities · snapshots · actors · deliveries)]
  PROC -- dead letter --> DLQ[(DLQ<br/>status = dead · replayable)]
  DB --> API[Dashboard API<br/>tenant-scoped · filters · keyset pagination · CSV · SSE]
  API --> UI[Dashboard<br/>IST display]
```

## 1. Layers

| Layer | MVP implementation | Production design |
|---|---|---|
| Connected stores | `stores` row per shop. Credentials are AES-256-GCM encrypted with AAD bound to the shop and field. Connect verifies the credentials (`shop { myshopifyDomain }`) and registers 12 webhook topics. Disconnect deletes the subscriptions and wipes the credentials. `app/uninstalled` disconnects automatically. | Same model, with OAuth (authorization code grant) for stores outside your organization. Envelope encryption: a KMS-held key encrypts a per-tenant data key. Shopify app config (`shopify.app.toml`) declares the webhooks, so every install gets the same subscriptions. |
| Ingestion | `POST /api/webhooks/shopify` and `POST /api/webhooks/ci`. Raw body, HMAC verification, store lookup, then `INSERT … ON CONFLICT DO NOTHING` on `(source, delivery_id)`, then **200**. No business logic on the request path. | Stateless pods behind a load balancer, or Amazon EventBridge / Google Pub/Sub delivery (Shopify supports both natively, which removes HMAC and HTTP scaling concerns). |
| Queue | `webhook_deliveries` doubles as a durable queue. Rows are claimed atomically with `UPDATE … RETURNING`. Stuck rows are recovered on boot. | SQS FIFO or Pub/Sub with ordering keys (`shop + resource id`), a visibility timeout, and a redrive policy to a DLQ. |
| Processing | normalize → snapshot diff → actor resolution → dedupe → persist, all in one DB transaction. Network calls (enrichment) happen **outside** the transaction. | Same code in a worker deployment, autoscaled on queue depth. |
| Storage | SQLite (`node:sqlite`), zero setup. | PostgreSQL (see §6). |
| Dashboard / API | Express plus vanilla JS. Tenant-scoped queries, keyset pagination, summary, CSV export, SSE live updates. | Same API behind SSO (OIDC). Read replicas for querying. Exports run as async jobs for large ranges. |

## 2. Ingestion, verification, deduplication, idempotency

1. **Verify.** HMAC-SHA256 over the **raw** bytes with the store's webhook secret (or the shared app client secret), compared with `timingSafeEqual`.
   - A secret for store B cannot sign for store A (tested).
   - Unknown stores, disconnected stores, and bad signatures all return the same `401`, so the response doesn't reveal which stores exist.
   - CI events use GitHub-style `X-Hub-Signature-256: sha256=<hex>` with a separate secret.
2. **Delivery-level dedupe.** The `UNIQUE(source, delivery_id)` constraint uses `X-Shopify-Webhook-Id`, which is unique per delivery and stable across Shopify's retries. A redelivery is acknowledged with 200 and never enqueued twice.
3. **Event-level dedupe.** Each activity has `dedupe_key = store:source:topic:(X-Shopify-Event-Id | delivery id)`, and the key is UNIQUE. Two subscriptions to the same topic produce two deliveries with the same Event-Id, which yield **one** activity. The second delivery is marked `duplicate`.
4. **Idempotent processing.** Reprocessing a delivery (replay, crash mid-way, at-least-once queue) hits the same `dedupe_key`, so no second activity can exist. The snapshot upsert is guarded by `WHERE excluded.source_updated_at >= current`, so replays can't regress state.
5. **Fast acknowledgement.** Shopify expects a 2xx within 5 seconds and retries failures with backoff; repeated failures can remove the subscription. The ingestion path is one indexed insert.

## 3. Late and out-of-order events
- Shopify does not guarantee delivery order. Ordering decisions use the **source timestamp**, never arrival order:
  - `payload.updated_at` for updates
  - `created_at` for creates
  - `deleted_at` / `X-Shopify-Triggered-At` for deletes
  - `deployed_at` for CI
- If an event is **older** than the stored snapshot, it is still recorded (the audit trail stays complete), but it is flagged `is_out_of_order`, its diff is skipped, and the newer snapshot is kept. The UI shows a "late" badge.
- A late update after a delete is also flagged as out-of-order, because the delete raised the snapshot's high-water mark.
- `event_timestamp_utc` and `received_at_utc` are stored separately, and `processed_at_utc` too. Ingestion delay is visible per row and as an average in the summary.

## 4. Retry and DLQ strategy

| Failure | Handling |
|---|---|
| Permanent: malformed payload, unsupported topic, missing required fields, store deleted | `dead` immediately, with the error stored. Retrying cannot help. |
| Transient: DB busy, enrichment API timeout, worker crash | `retry` with exponential backoff and jitter (`2s, 4s, 8s…`, capped at 15 min). After `WORKER_MAX_ATTEMPTS` (5) attempts → `dead`. |
| Crash while `processing` | Re-queued on worker start. Idempotency makes reprocessing safe. |
| Dead letters | Visible in the **Deliveries & DLQ** tab and counted on the dashboard. An admin can **Replay** after a fix. Replays still go through dedupe. |
| Shopify side | Our non-2xx responses make Shopify retry. The production design adds a reconciliation job that, after downtime, queries `products(query: "updated_at:>X")` etc. and runs the results through the same processor as synthetic events. |

## 5. Before and after values (snapshots)
- Shopify resource webhooks contain the **new** state only. The processor keeps the last observed state per resource (`resource_snapshots`) and diffs tracked fields:
  - **Product**: title, status, vendor, type, handle, tags, published_at, description excerpt, and per-variant price, compare-at, SKU, and inventory quantity.
  - **Collection**: title, handle, sort order, published fields, description excerpt.
  - **Discount**: title and status (that is all the payload has).
  - **Theme**: name and role.
- Every activity carries an explicit `diff_status` and a human-readable note:
  - `computed` / `no_changes`
  - `created`: initial values
  - `no_baseline`: the resource existed before the connection, so previous values are unknown
  - `out_of_order`
  - `deleted_with_snapshot`: name and last values come from the snapshot
  - `deleted_no_snapshot`: Shopify delete payloads contain only the ID, so the name is unknown
  - `supplied_by_source`: CI file list
- Gaps and how to close them:

  | Gap | Supplement |
  |---|---|
  | Resources that existed before connect have no baseline | At connect, backfill snapshots with a Bulk Operation (`products`, `collections`, `discountNodes`). |
  | Discount details (value, conditions, dates) are absent from the payload | On a discount event, query `discountNode(id)` and snapshot the full definition. |
  | Smart-collection rules and membership changes are absent | Query `collection { ruleSet }`; membership changes arrive as product updates. |
  | Metafield, media, and inventory changes at other locations show up as `no_changes` | Add `inventory_levels/update` and metafield-specific webhooks, or Shopify Events subscriptions with field-level `triggers` (the newer Events product lets you choose which field changes trigger a delivery and shape the payload with a GraphQL query). |
  | Deleted resources never seen before | Unrecoverable after the fact. Backfill at connect time minimises this. |

## 6. Database choice
- **MVP: SQLite** (built into Node 22, so there's nothing to install). Reviewers run it in seconds, and the constraints that matter (UNIQUE, partial indexes, `RETURNING`, transactions) behave the same as in Postgres.
- **Production: PostgreSQL.**
  - `activities` range-partitioned by month on `event_timestamp_utc`; retention becomes `DROP PARTITION`.
  - `JSONB` for `previous_values` / `updated_values` / `metadata`, with GIN indexes where filtering is needed.
  - `pg_trgm` index for resource-name and description search.
  - **Row-Level Security**: `USING (store_id = ANY(current_setting('app.store_ids')::int[]))` as a second line of defence behind the app-level `storeScope()`.
  - Composite index `(store_id, event_timestamp_utc DESC, id DESC)` for keyset pagination.
- MongoDB would fit the document shape, but tenant RLS, partition-drop retention, and SQL reporting favour Postgres for an audit system.

The data model follows the brief:
- `stores`: id, store_name, shop_domain, installation_status, `token_ciphertext` (the API exposes only a `token_reference`), connected_at.
- `activities`: all suggested fields, plus `dedupe_key`, `diff_status`, `diff_note`, `is_out_of_order`, `event_time_source`, `actor_source`, `surface`, `processed_at_utc`.
- `users_actors` and `webhook_deliveries` are implemented. See `migrations/001_init.sql`.

## 7. Security, tenancy, and privacy
- **Credentials.**
  - Tokens and secrets use AES-256-GCM with AAD `store:<domain>:<field>`, so a ciphertext copied to another row fails to decrypt (tested). `key_version` supports rotation.
  - Credentials are decrypted only in memory, immediately before an outbound call, and are never returned by the API (`token_reference` only).
  - The logger redacts token, secret, and PII keys and token-shaped strings. Tests assert that secrets never appear in logs.
- **Tenant access control.**
  - Users have `admin` (all stores) or `viewer` (granted `user_store_access` rows) roles.
  - Every activity, summary, export, and stream query is built through `storeScope(user)`; there is no unscoped query path.
  - Another tenant's activity returns **404** (its existence is not revealed). Filtering by a store you can't access returns 403. Store management, deliveries, and replay are admin-only.
  - API keys are stored as SHA-256 hashes. Production uses SSO/OIDC with the same scoping.
- **Exports** are logged (`export_log`: who, which filters, row count). CSV cells are neutralised against formula injection.
- **XSS.** The dashboard renders merchant-controlled strings with `textContent` only.
- **PII.** The subscribed topics are catalogue, discount, and theme resources, so customer and order data is never requested (no `read_customers` / `read_orders` scopes). Actor names are stored only when a source supplies them (CI author, or Shopify Events `author`). Raw payloads are purged after 30 days.

## 8. Retention (defaults, configurable)

| Data | Retention | Why |
|---|---|---|
| Normalized activities and delivery metadata | 365 days (`RETENTION_ACTIVITY_DAYS`) | Audit and incident investigation across a full year of seasonal changes |
| Raw webhook payloads | 30 days (`RETENTION_RAW_PAYLOAD_DAYS`) | Needed only for replay and debugging; minimises stored data |
| Dead-letter deliveries | Until replayed, or the activity window ends | Must not silently vanish |
| Snapshots | Latest state only (overwritten) | Needed for diffs |
| Export log | Same as activities | Access audit |

Access by role: admins (platform team) see all stores; store-scoped viewers (merchant ops) see only their stores; exports are logged. A production deployment would add legal-hold flags and per-tenant overrides.

## 9. Scaling
- **Ingestion** is stateless and does a single insert. Scale horizontally, or move to EventBridge / Pub/Sub delivery so Shopify pushes into managed infrastructure.
- **Processing.** Partition the queue by `shop_domain` (or `shop + resource_id` for ordering), and autoscale workers on queue depth and age. The Shopify Admin API (enrichment and backfill) is rate-limited **per store**, so a per-shop token bucket keeps one noisy store from starving the others.
- **Query side.** Monthly partitions and keyset pagination keep queries O(page). The summary moves to pre-aggregated rollups (per store, hour, category). Search uses trigram indexes, or OpenSearch once volume demands it. Very old partitions go to cold storage (Parquet in S3) and are queryable via Athena.
- **Hot spots.** Bulk imports produce bursts of `products/update`. Coalescing several events for the same resource within a short window (keeping the first "before" and last "after") is a planned optimisation.

## 10. Theme and code changes: three different paths

| Path | What is observable | How this system captures it |
|---|---|---|
| Theme editor (customizer) changes in Admin | `themes/update` fires for theme-level changes; it doesn't contain which settings or files changed. `themes/publish` fires when a theme goes live. | Implemented: theme updated or published activity, actor unknown. |
| Theme file edits via Admin code editor or Asset/Theme APIs | No per-file before/after source in resource webhooks. File contents can be read through the Admin API (`theme.files`), but there's no push event per file. | Proposed: on `themes/update`, fetch file checksums (`theme { files { filename checksumMd5 } }`), diff against the last stored checksums, and record which files changed. The full content diff is optional and storage-heavy. |
| Git / CI deployments (`shopify theme push`, GitHub integration) | Commit SHA, message, author, branch, run URL, the user who triggered the run, and changed files are all known to the pipeline. | Implemented: `POST /api/webhooks/ci` (signed). Example GitHub Actions step: [`ci-github-actions-example.yml`](ci-github-actions-example.yml). |

Shopify Admin activity and Git activity are **not equivalent**. A merchant editing in the customizer never appears in Git, and a CI deploy appears in Shopify only as an anonymous `themes/update`. The dashboard shows both, labelled by source.
