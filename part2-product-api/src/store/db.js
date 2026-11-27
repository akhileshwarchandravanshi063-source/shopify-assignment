import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * SQLite (built into Node ≥ 22.13 as node:sqlite) – zero-install persistence
 * for webhook events and API idempotency keys. UNIQUE constraints give us
 * atomic "insert if absent", which is the core of duplicate protection.
 */
export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    -- One row per webhook DELIVERY we accepted (X-Shopify-Webhook-Id is unique per delivery).
    CREATE TABLE IF NOT EXISTS webhook_events (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      webhook_id           TEXT NOT NULL UNIQUE,
      event_id             TEXT,               -- X-Shopify-Event-Id: same merchant action across subscriptions
      topic                TEXT NOT NULL,
      shop_domain          TEXT NOT NULL,
      api_version          TEXT,
      resource_gid         TEXT NOT NULL,
      resource_updated_at  TEXT NOT NULL,      -- payload.updated_at (UTC ISO)
      triggered_at         TEXT,               -- X-Shopify-Triggered-At
      received_at          TEXT NOT NULL,      -- our clock (UTC ISO)
      outcome              TEXT NOT NULL,      -- applied | stale | duplicate_event
      summary_json         TEXT NOT NULL       -- non-PII summary (title, status, variant prices)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_webhook_events_event
      ON webhook_events(event_id, topic) WHERE event_id IS NOT NULL;

    -- Business record: latest known state per product. Only moves forward in time.
    CREATE TABLE IF NOT EXISTS product_sync_state (
      product_gid      TEXT PRIMARY KEY,
      title            TEXT,
      status           TEXT,
      variant_count    INTEGER,
      last_updated_at  TEXT NOT NULL,
      last_webhook_id  TEXT NOT NULL,
      synced_at        TEXT NOT NULL
    );

    -- Client-supplied Idempotency-Key for POST /api/products.
    CREATE TABLE IF NOT EXISTS api_idempotency (
      key          TEXT PRIMARY KEY,
      fingerprint  TEXT NOT NULL,
      state        TEXT NOT NULL,              -- in_progress | done
      status_code  INTEGER,
      response     TEXT,
      created_at   TEXT NOT NULL
    );
  `);
  return db;
}
