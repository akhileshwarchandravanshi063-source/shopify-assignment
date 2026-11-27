/**
 * Persists product webhooks idempotently.
 *
 * Three layers of duplicate / ordering protection:
 *  1. X-Shopify-Webhook-Id UNIQUE  -> exact redelivery of the same delivery is a no-op.
 *  2. (X-Shopify-Event-Id, topic) UNIQUE -> the same merchant action delivered via
 *     a second subscription is recorded once.
 *  3. product_sync_state only advances when payload.updated_at is newer than what
 *     we already have -> late / out-of-order deliveries never overwrite newer state.
 * All three happen in one transaction.
 */
export function createWebhookStore(db) {
  const insertEvent = db.prepare(`
    INSERT INTO webhook_events
      (webhook_id, event_id, topic, shop_domain, api_version, resource_gid, resource_updated_at, triggered_at, received_at, outcome, summary_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `);
  const findByEvent = db.prepare(`SELECT webhook_id FROM webhook_events WHERE event_id = ? AND topic = ?`);
  const getState = db.prepare(`SELECT last_updated_at FROM product_sync_state WHERE product_gid = ?`);
  const upsertState = db.prepare(`
    INSERT INTO product_sync_state (product_gid, title, status, variant_count, last_updated_at, last_webhook_id, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(product_gid) DO UPDATE SET
      title = excluded.title, status = excluded.status, variant_count = excluded.variant_count,
      last_updated_at = excluded.last_updated_at, last_webhook_id = excluded.last_webhook_id, synced_at = excluded.synced_at
    WHERE excluded.last_updated_at > product_sync_state.last_updated_at
  `);

  return {
    /**
     * @returns {{ duplicate: boolean, outcome?: string, reason?: string }}
     */
    recordProductUpdate({ webhookId, eventId, topic, shopDomain, apiVersion, triggeredAt, payload, receivedAt = new Date() }) {
      const resourceGid = payload.admin_graphql_api_id;
      const updatedAt = new Date(payload.updated_at).toISOString();
      const summary = {
        title: payload.title,
        status: payload.status,
        variants: (payload.variants || []).slice(0, 100).map((v) => ({ id: v.id, price: v.price, sku: v.sku })),
      };

      db.exec('BEGIN IMMEDIATE');
      try {
        if (eventId) {
          const sibling = findByEvent.get(eventId, topic);
          if (sibling) {
            db.exec('COMMIT');
            return { duplicate: true, reason: 'event_id already recorded', originalWebhookId: sibling.webhook_id };
          }
        }

        const current = getState.get(resourceGid);
        const isNewer = !current || updatedAt > current.last_updated_at;
        const outcome = isNewer ? 'applied' : 'stale';

        const res = insertEvent.run(
          webhookId,
          eventId ?? null,
          topic,
          shopDomain,
          apiVersion ?? null,
          resourceGid,
          updatedAt,
          triggeredAt ?? null,
          receivedAt.toISOString(),
          outcome,
          JSON.stringify(summary),
        );
        if (res.changes === 0) {
          db.exec('COMMIT');
          return { duplicate: true, reason: 'webhook_id already recorded' };
        }

        if (isNewer) {
          upsertState.run(resourceGid, payload.title, payload.status ?? null, summary.variants.length, updatedAt, webhookId, receivedAt.toISOString());
        }
        db.exec('COMMIT');
        return { duplicate: false, outcome };
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    listEvents(limit = 50) {
      return db
        .prepare(`SELECT webhook_id, event_id, topic, resource_gid, resource_updated_at, triggered_at, received_at, outcome, summary_json FROM webhook_events ORDER BY id DESC LIMIT ?`)
        .all(limit)
        .map((r) => ({ ...r, summary: JSON.parse(r.summary_json), summary_json: undefined }));
    },

    getProductState(gid) {
      return db.prepare(`SELECT * FROM product_sync_state WHERE product_gid = ?`).get(gid) ?? null;
    },
  };
}
