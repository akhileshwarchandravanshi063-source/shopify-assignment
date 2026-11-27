-- Master audit log – schema v1 (SQLite for the MVP; see docs/ARCHITECTURE.md
-- for the PostgreSQL production mapping: JSONB, monthly partitions, RLS).
-- All timestamps are ISO-8601 UTC strings ("...Z"); conversion to IST happens
-- only at presentation time.

CREATE TABLE IF NOT EXISTS stores (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  store_name                TEXT NOT NULL,
  shop_domain               TEXT NOT NULL UNIQUE,          -- <store>.myshopify.com
  installation_status       TEXT NOT NULL DEFAULT 'connected',  -- connected | disconnected | error
  auth_mode                 TEXT NOT NULL,                 -- access_token | client_credentials | demo
  token_ciphertext          TEXT,                          -- AES-256-GCM, never returned by the API
  client_id                 TEXT,
  client_secret_ciphertext  TEXT,
  webhook_secret_ciphertext TEXT,                          -- per-store HMAC secret (else app secret from env)
  key_version               INTEGER NOT NULL DEFAULT 1,
  granted_scopes            TEXT,
  webhook_subscription_ids  TEXT,                          -- JSON array of gids we created (for clean disconnect)
  connected_at              TEXT NOT NULL,
  disconnected_at           TEXT,
  last_event_at             TEXT
);

-- Raw inbound deliveries = the durable queue + dead-letter store.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id           INTEGER NOT NULL REFERENCES stores(id),
  source             TEXT NOT NULL,                        -- shopify_webhook | ci_deployment
  topic              TEXT NOT NULL,                        -- products/update, ci/theme_deploy, ...
  delivery_id        TEXT NOT NULL,                        -- X-Shopify-Webhook-Id / CI delivery id
  event_id           TEXT,                                 -- X-Shopify-Event-Id (shared across subscriptions)
  api_version        TEXT,
  triggered_at       TEXT,                                 -- X-Shopify-Triggered-At
  received_at        TEXT NOT NULL,
  payload_json       TEXT,                                 -- NULLed by retention after N days
  payload_sha256     TEXT NOT NULL,
  processing_status  TEXT NOT NULL DEFAULT 'queued',       -- queued | processing | retry | processed | duplicate | dead
  attempts           INTEGER NOT NULL DEFAULT 0,
  next_attempt_at    TEXT,
  last_error         TEXT,
  activity_id        INTEGER,
  UNIQUE (source, delivery_id)
);
CREATE INDEX IF NOT EXISTS ix_deliveries_status ON webhook_deliveries(processing_status, next_attempt_at);
CREATE INDEX IF NOT EXISTS ix_deliveries_store ON webhook_deliveries(store_id, received_at DESC);

CREATE TABLE IF NOT EXISTS activities (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id             INTEGER NOT NULL REFERENCES stores(id),
  delivery_id          INTEGER REFERENCES webhook_deliveries(id),
  source_event_id      TEXT,
  dedupe_key           TEXT NOT NULL UNIQUE,               -- store:topic:(event_id|delivery_id)
  category             TEXT NOT NULL,                      -- products | collections | discounts | themes_code | ...
  resource_type        TEXT NOT NULL,
  resource_id          TEXT,
  resource_name        TEXT,
  action               TEXT NOT NULL,                      -- created | updated | deleted | published | deployed
  description          TEXT NOT NULL,
  actor_id             TEXT,
  actor_name           TEXT NOT NULL,
  actor_type           TEXT NOT NULL,                      -- staff | app | api_integration | deployment_pipeline | unknown
  actor_source         TEXT NOT NULL,                      -- where the attribution came from
  source               TEXT NOT NULL,                      -- shopify_webhook | ci_deployment
  surface              TEXT NOT NULL,                      -- Shopify Admin | App | API | Deployment pipeline | Not supplied
  changed_fields       TEXT,                               -- JSON array
  previous_values      TEXT,                               -- JSON object
  updated_values       TEXT,                               -- JSON object
  diff_status          TEXT NOT NULL,                      -- computed | no_changes | no_baseline | out_of_order | deleted_with_snapshot | deleted_no_snapshot | not_supported | supplied_by_source
  diff_note            TEXT,
  is_out_of_order      INTEGER NOT NULL DEFAULT 0,
  event_time_source    TEXT NOT NULL,                      -- which field event_timestamp_utc came from
  event_timestamp_utc  TEXT NOT NULL,
  received_at_utc      TEXT NOT NULL,
  processed_at_utc     TEXT NOT NULL,
  metadata             TEXT                                -- JSON, non-PII extras (commit sha, theme role…)
);
CREATE INDEX IF NOT EXISTS ix_act_store_time ON activities(store_id, event_timestamp_utc DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_act_time ON activities(event_timestamp_utc DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_act_category ON activities(category, action);
CREATE INDEX IF NOT EXISTS ix_act_actor_type ON activities(actor_type);
CREATE INDEX IF NOT EXISTS ix_act_resource ON activities(resource_id);

-- Last observed state per resource; the baseline for before/after diffs.
CREATE TABLE IF NOT EXISTS resource_snapshots (
  store_id           INTEGER NOT NULL REFERENCES stores(id),
  resource_type      TEXT NOT NULL,
  resource_id        TEXT NOT NULL,
  resource_name      TEXT,
  snapshot_json      TEXT NOT NULL,
  source_updated_at  TEXT NOT NULL,
  observed_at        TEXT NOT NULL,
  deleted            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, resource_type, resource_id)
);

-- Actors seen per store (only when a source actually identifies one).
CREATE TABLE IF NOT EXISTS users_actors (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id           INTEGER NOT NULL REFERENCES stores(id),
  external_actor_id  TEXT NOT NULL,
  display_name       TEXT,
  actor_type         TEXT NOT NULL,
  metadata           TEXT,
  first_seen_at      TEXT NOT NULL,
  last_seen_at       TEXT NOT NULL,
  UNIQUE (store_id, actor_type, external_actor_id)
);

-- Dashboard users and their store-level access (tenant isolation).
CREATE TABLE IF NOT EXISTS dashboard_users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL,                             -- admin (all stores) | viewer (granted stores)
  api_key_hash  TEXT NOT NULL UNIQUE,                      -- sha256; the key itself is shown once
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_store_access (
  user_id   INTEGER NOT NULL REFERENCES dashboard_users(id),
  store_id  INTEGER NOT NULL REFERENCES stores(id),
  PRIMARY KEY (user_id, store_id)
);

-- Who exported what (exports are a data-egress path worth auditing).
CREATE TABLE IF NOT EXISTS export_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  filters     TEXT NOT NULL,
  row_count   INTEGER NOT NULL,
  created_at  TEXT NOT NULL
);
