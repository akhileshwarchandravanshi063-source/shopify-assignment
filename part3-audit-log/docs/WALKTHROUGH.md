# Architecture walkthrough: answers to the 7 questions

### 1. How would you onboard, authenticate and disconnect multiple Shopify stores securely?

**Onboard.**
- Stores in our own organization (dev stores): a Dev Dashboard app, with tokens from the **client credentials grant** (24 h tokens, refreshed automatically).
- Merchant stores: the same app with custom or public distribution, installed through the **authorization code grant** (OAuth: `state` nonce, HMAC-verified callback, shop-domain validation), which yields an offline token.
- The MVP exposes `POST /api/stores/connect` with `client_credentials`, `access_token` or `demo` modes. Production would add the OAuth install flow in front of the same function.

**Verify.** Before saving, the service calls `shop { myshopifyDomain }` and rejects credentials that belong to another store. It then registers the required webhook topics and stores the subscription IDs.

**Secure storage.**
- Tokens and secrets are encrypted with AES-256-GCM. The AAD binds each ciphertext to its shop and field, and keys are versioned (production: KMS envelope keys, per tenant).
- Credentials are decrypted only in memory, immediately before a call. They never appear in API responses (only a `token_reference`) or in logs.

**Disconnect.**
- `DELETE /api/stores/:id` deletes our webhook subscriptions, wipes the credentials, and marks the store `disconnected`. History is kept until retention removes it.
- `app/uninstalled` does the same automatically, because Shopify revokes the token on uninstall.
- Deliveries for disconnected stores are rejected with 401.

### 2. How do you verify, deduplicate and process webhook deliveries?

**Verify.** HMAC-SHA256 over the **raw body** with the app's client secret (or the per-store secret), compared in constant time. The route uses `express.raw` and is mounted before any JSON parser. Unknown store, disconnected store, and bad signature all return the same `401`.

**Deduplicate, at two levels:**
1. `UNIQUE(source, X-Shopify-Webhook-Id)` at ingestion. An exact redelivery is acknowledged and never re-enqueued.
2. `UNIQUE(dedupe_key)` on activities, where `dedupe_key` includes `X-Shopify-Event-Id`. The same merchant action delivered through two subscriptions creates one activity.

**Process.**
- Ingestion only persists the delivery and returns 200 within milliseconds.
- A worker claims queued rows atomically, then:
  1. normalizes the payload into a common event
  2. diffs it against the snapshot
  3. resolves the actor
  4. writes the activity, the snapshot and the actor in one transaction
- Permanent errors go straight to the dead-letter queue. Transient errors retry with exponential backoff and are dead-lettered after 5 attempts. Dead letters are replayable from the dashboard, and replays are still idempotent.

### 3. How will the system handle events that arrive late or out of order?
- It never trusts arrival order. Each event carries a **source timestamp**: `updated_at`, `created_at`, `deleted_at`, `X-Shopify-Triggered-At`, or `deployed_at`. Which field was used is stored in `event_time_source`.
- Snapshots only move forward (`WHERE excluded.source_updated_at >= current`).
- An older event that arrives late is still recorded, flagged `is_out_of_order`, and shown with a "late" badge. Its diff is skipped so it can't claim a false before/after, and current state is not rolled back. A late update after a delete is caught the same way.
- Event time, ingestion time and processing time are stored separately, so delays are visible per row and in the summary.
- After downtime, Shopify's own retries cover a few hours. A reconciliation job (proposed) queries resources by `updated_at > last_seen` and feeds the results through the same idempotent pipeline.

### 4. How will you identify the actor when a webhook does not include a user identity?
- **It is not inferred.** Resource webhooks carry no user or app identity, so the activity is recorded as **"Unknown / not supplied by event source"**, with `actor_type = unknown` and `actor_source` explaining why. The system never falls back to the store owner, the installer, or the last active staff member. The dashboard counts and highlights these events (94% in the demo, which is realistic).
- **Supplements, in order of reliability:**
  1. **Own instrumentation.** Changes made through our own tools (for example, Part 2's API) are logged at the source with the authenticated user.
  2. **CI/CD.** Deployments are attributed to the pipeline and the user who triggered it, with the commit author kept in metadata.
  3. **Shopify Admin events feed** (optional, experimental). `BasicEvent.attributeToApp` with `appTitle` identifies an app. `attributeToUser` with `author` indicates a staff action and gives the author string exactly as Shopify reports it. A match is applied only for the same subject and verb within ±2 minutes; otherwise the actor stays unknown.
- **Limits.**
  - Staff IDs and collaborator identities are not exposed to apps, so `actor_id` stays empty for Shopify-side humans.
  - Collaborators cannot be reliably distinguished from staff.
  - Many actions (bulk editor, other apps, the Shopify system itself) may have no attribution at all.

### 5. How will you capture theme code changes made through Git/CI versus Shopify Admin?
These are separate sources with different fidelity, and the dashboard labels them as such.

**Git/CI (implemented).**
- After `shopify theme push`, or a GitHub-integration deploy, the pipeline POSTs a signed event (`docs/ci-github-actions-example.yml`).
- The event includes repository, branch, commit SHA and message, commit author, the user who triggered the run, run URL, target store and theme, environment, and the changed-file list.
- It produces a "deployed" activity with actor type `deployment_pipeline`.

**Shopify Admin.**
- `themes/publish` and `themes/update` webhooks (implemented) say *which theme* changed and when. They don't say which files, settings, or who.
- Proposed: on `themes/update`, fetch file checksums through the Admin API and diff them to list changed files. Optionally store file contents to produce source diffs, at a storage cost.
- Customizer (theme editor) setting changes are visible only as theme updates.

**No equivalence is claimed.** A CI deploy shows up in Shopify only as an anonymous theme update, and an Admin edit never appears in Git. Correlating the two (for example, a `themes/update` within N seconds of a deploy to the same theme) can mark the Shopify event "likely caused by deployment X". It's labelled as a correlation, not an attribution.

### 6. How would you scale ingestion and querying as the number of stores and events grows?

**Ingestion.**
- A stateless HTTP tier doing one insert per delivery. At larger scale, switch Shopify delivery to **Amazon EventBridge** or **Google Pub/Sub**, which Shopify supports natively and which doesn't need HMAC.
- A queue (SQS or Pub/Sub) partitioned by shop, or by shop + resource for ordering, with workers autoscaled on queue depth and age.
- A per-store token bucket for Admin API calls (enrichment, backfill), because Shopify rate-limits per store and one busy store shouldn't starve the others.
- Coalesce bursts (bulk edits) per resource.

**Storage and querying.**
- PostgreSQL with monthly partitions on `event_timestamp_utc`, `(store_id, event_ts DESC, id DESC)` indexes, and keyset pagination (already used in the MVP), so page cost stays constant.
- Trigram indexes for search, then OpenSearch at very high volume.
- Pre-aggregated rollups for summary cards.
- Read replicas for the dashboard, and asynchronous jobs for large CSV exports.
- Old partitions archived to object storage (Parquet) and queryable via Athena or BigQuery.

**Tenancy at scale.**
- Row-level security keyed on store IDs, on top of the app-level scoping.
- Very large tenants can get dedicated partitions or schemas.

### 7. What data should be retained, for how long, and who should be allowed to access it?

**Retention (defaults, configurable):**
- Normalized activities and delivery metadata: **365 days**.
- Raw webhook payloads: **30 days**. They're only needed for replay and debugging, and keeping them short minimises stored data.
- Dead letters: until replayed or expired.
- Snapshots: latest state only.
- Export log: same as activities.
- Production additions: per-tenant overrides, legal hold, and archival of expired partitions instead of deletion where compliance requires it.

**Personal data.**
- Catalogue, discount, and theme topics only. No customer or order scopes, so no customer PII ever enters the system.
- Actor names are stored only when a source supplies them (CI author, Shopify Events author).
- Logs redact secrets and PII.

**Access.**
- **Admins** (platform or security team): all stores, store management, delivery and DLQ management, replay.
- **Viewers** (merchant or store ops): only the stores granted to them, read-only. Exports are allowed and **logged** (who, which filters, how many rows).
- Other tenants' data returns 404. Credentials are never readable by anyone through the API.
- Production: SSO/OIDC with groups mapped to stores, short-lived sessions, and periodic access reviews.
