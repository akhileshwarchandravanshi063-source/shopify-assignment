# Part 3: Centralized Multi-Store Activity & Audit Log (MVP)

A working proof of concept: an ingestion backend, a queue with dead-letter handling, a normalizer with before/after snapshots, and a tenant-scoped dashboard. It serves **multiple Shopify stores** and records **4 activity categories end to end**: products, collections, discounts, and themes & code (Shopify theme events plus Git/CI deployments).

| Doc | Contents |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Diagram; ingestion, verification, dedup, idempotency; out-of-order handling; retry and DLQ; snapshots; DB choice; security, tenancy, and PII; retention; scaling; theme vs Git/CI |
| [`docs/EVENT_SOURCES.md`](docs/EVENT_SOURCES.md) | Topics, scopes, coverage matrix, actor-attribution limits, proposed integrations, explicit "no 100% coverage" statement |
| [`docs/WALKTHROUGH.md`](docs/WALKTHROUGH.md) | Answers to the 7 walkthrough questions |
| [`docs/API.md`](docs/API.md) | Endpoints, filters, payloads |
| [`migrations/001_init.sql`](migrations/001_init.sql) | Schema: `stores`, `activities`, `resource_snapshots`, `users_actors`, `webhook_deliveries`, `dashboard_users`, `user_store_access`, `export_log` |
| [`samples/`](samples/) | Redacted sample payloads for every implemented topic and the CI event |
| [`docs/ci-github-actions-example.yml`](docs/ci-github-actions-example.yml) | GitHub Actions step that deploys a theme and posts the signed audit event |
| [`docs/screenshots/`](docs/screenshots/) | Dashboard, before/after detail, delete-from-snapshot, CI deploy, filters, DLQ, stores, viewer isolation, mobile |

## What the prototype does
- **Stores:** connect, verify credentials, register 12 webhook topics, and disconnect. Credentials are encrypted at rest (AES-256-GCM). `app/uninstalled` disconnects the store automatically.
- **Ingestion:** `POST /api/webhooks/shopify` (all stores and topics) and `POST /api/webhooks/ci`. Each request is HMAC-verified on the raw body, inserted idempotently, and acknowledged with 200 within milliseconds.
- **Processing:** a DB-backed queue, retries with backoff, and a dead-letter queue with replay. Each event is normalized. Before/after values come from snapshots, and every event gets an explicit diff status. Late events are flagged as out of order. Dedupe uses webhook ID and event ID.
- **Actors:** only recorded when a source supplies them. Otherwise the actor shows as **"Unknown / not supplied by event source"**. CI deploys are attributed to the pipeline and the user who triggered them. An optional, experimental lookup in Shopify's Admin events feed can attribute changes to an app or staff member.
- **Dashboard:**
  - Filters: store, IST date/time range, category, action, actor type, and search (resource name, ID, or description).
  - Keyset pagination and a detail drawer with the before/after table and gap notes.
  - Summary cards, including an unknown-actor percentage.
  - CSV export (logged), live updates over SSE, a Deliveries & DLQ tab with replay, and a Stores tab.
- **Time:** stored in UTC (event time, ingestion time, and processing time kept separately). Displayed in **Asia/Kolkata (IST)**, with the event-time source shown.
- **Tenancy:** admin and viewer roles. Viewers see only the stores granted to them. Another tenant's row returns 404; filtering by another tenant's store returns 403.

## Setup
Requires Node.js **22.13+**. Persistence is SQLite via the built-in `node:sqlite`; there's nothing else to install.
```bash
cd part3-audit-log
npm install
cp .env.example .env
npm run gen-key            # paste into ENCRYPTION_KEY
# set BOOTSTRAP_ADMIN_API_KEY and CI_WEBHOOK_SECRET to long random values
npm start                  # http://localhost:4000  → sign in with BOOTSTRAP_ADMIN_API_KEY
```

### A. Demo without a store (2 minutes)
```bash
npm run simulate           # second terminal; sends 22 signed deliveries across 2 demo stores
```
The run includes:
- creates, updates, and deletes
- a field-level diff
- a resource with no baseline
- an exact duplicate delivery
- the same event arriving through a second subscription
- a late, out-of-order delivery
- a delete with no prior snapshot
- a poison payload, which goes to the DLQ
- a GitHub Actions deployment
- a forged signature, which gets a 401

To see tenant isolation:
```bash
npm run create-user -- --name "Home viewer" --role viewer --stores 2
```
Then sign in with the printed key.

### B. Connect your dev store (required for the live demo)
1. **Dev Dashboard → create an app.**
   - Scopes: `read_products, read_discounts, read_themes`. Release a version and install it on your dev store.
   - Copy the client ID and client secret.
2. **Expose the server.** For example, `cloudflared tunnel --url http://localhost:4000`, then set `PUBLIC_BASE_URL=https://<tunnel-host>` in `.env` and restart.
3. **Connect the store.** This verifies the credentials, registers the webhooks, and stores the secrets encrypted:
   ```bash
   curl -X POST http://localhost:4000/api/stores/connect \
     -H "authorization: Bearer $BOOTSTRAP_ADMIN_API_KEY" -H 'content-type: application/json' \
     -d '{"shop_domain":"<store>.myshopify.com","auth":{"mode":"client_credentials","client_id":"<id>","client_secret":"<secret>"}}'
   ```
   The response's `report.webhooks` lists each topic it subscribed to.
4. **Generate events in Shopify Admin.**
   - Edit a product price or title, create and rename a collection, create a discount and deactivate it, and publish a theme.
   - Each one appears in the dashboard within seconds, through the live indicator.
   - Record this flow for the required demo: **Shopify Admin change → dashboard row → detail drawer**.
5. Optional: set `ENABLE_SHOPIFY_EVENTS_ENRICHMENT=true` to try app/staff attribution from the Admin events feed (experimental; see EVENT_SOURCES.md).

## Tests
```bash
npm test     # 14 tests
```
The tests cover:
- HMAC rejection, including cross-store secrets
- UTC storage with IST display
- field diffs
- duplicate delivery, and the same event through two subscriptions
- out-of-order handling with no snapshot regression
- deletes with and without a snapshot
- category normalization
- the DLQ and replay
- CI attribution
- tenant isolation (404/403, admin-only endpoints, no secrets in API output)
- the IST date-range filter, search, and keyset pagination with no duplicates
- CSV export and formula-injection neutralisation
- encryption at rest, AAD binding, and secrets absent from logs

## Assumptions
- One Shopify app per store, or one app installed across stores. Per-store webhook secrets override the shared app secret.
- Demo-mode stores exist only so the simulator can run without Shopify; they have no Admin API credentials.
- Products, collections, discounts, and themes were chosen as the representative categories. Their payload limits are documented rather than hidden.
- Dashboard authentication uses API keys, a stand-in for SSO.

## Limitations (also see EVENT_SOURCES.md)
- **Actor:** Shopify resource webhooks never identify the user or app, so most Shopify-side activities are, correctly, "Unknown". Enrichment through the events feed is best-effort and not verified against a live store.
- **Before/after values:** they rely on our own snapshots. There's no baseline for resources that existed before the store was connected (a bulk backfill is proposed). Discount payloads contain only title and status. Collection rules and membership are not included. Deletes contain only an ID.
- **Themes:** `themes/update` doesn't say which files or settings changed. File-level and Git-level detail is available only through the CI source (implemented) or a checksum diff (proposed).
- **Categories not covered:** pages, blogs, navigation, settings, staff, and apps are proposed or partial. Staff and access changes aren't observable to apps. **There is no claim of 100% coverage.**
- **MVP infrastructure:** single process, SQLite, and an in-process worker. ARCHITECTURE.md describes the production setup (Postgres with partitions and RLS, SQS or Pub/Sub, autoscaled workers).

## Production roadmap
1. OAuth install flow and KMS envelope encryption. Webhooks declared in `shopify.app.toml`. EventBridge or Pub/Sub delivery.
2. Postgres with partitions, RLS, and trigram search. A queue with DLQ redrive. Per-store Admin API rate limiter.
3. Snapshot backfill at connect time (bulk operations). Full discount details via `discountNode`. Theme file checksum diffs.
4. Shopify Events subscriptions with field triggers. Pages, articles, and menus via topics or polling. `inventory_levels/update`.
5. Alerts (Slack or email) for high-risk events and for changes outside deployment windows. Correlating CI deploys with `themes/update`.
6. SSO/OIDC, access reviews, legal hold, and archival of expired partitions.
