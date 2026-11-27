import { tx } from '../db.js';
import { normalize } from './normalize.js';
import { computeChange, describe, DIFF_NOTES } from './diff.js';
import { actorFromEvent, enrichActor } from './actor.js';

/**
 * Turns one queued delivery into (at most) one activity.
 * Idempotency: activities.dedupe_key is UNIQUE, so reprocessing a delivery, or
 * the same merchant action arriving via a second subscription (same
 * X-Shopify-Event-Id), never creates a second activity.
 */
export function createProcessor({ db, adminClient, logger, enableEnrichment, bus }) {
  const q = {
    store: db.prepare('SELECT * FROM stores WHERE id = ?'),
    snap: db.prepare('SELECT * FROM resource_snapshots WHERE store_id = ? AND resource_type = ? AND resource_id = ?'),
    upsertSnap: db.prepare(`
      INSERT INTO resource_snapshots (store_id, resource_type, resource_id, resource_name, snapshot_json, source_updated_at, observed_at, deleted)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT (store_id, resource_type, resource_id) DO UPDATE SET
        resource_name = excluded.resource_name, snapshot_json = excluded.snapshot_json,
        source_updated_at = excluded.source_updated_at, observed_at = excluded.observed_at, deleted = 0
      WHERE excluded.source_updated_at >= resource_snapshots.source_updated_at`),
    markDeleted: db.prepare(`
      INSERT INTO resource_snapshots (store_id, resource_type, resource_id, resource_name, snapshot_json, source_updated_at, observed_at, deleted)
      VALUES (?, ?, ?, NULL, '{"fields":{},"labels":{}}', ?, ?, 1)
      ON CONFLICT (store_id, resource_type, resource_id) DO UPDATE SET
        deleted = 1, observed_at = excluded.observed_at,
        source_updated_at = MAX(resource_snapshots.source_updated_at, excluded.source_updated_at)`),
    insertActivity: db.prepare(`
      INSERT INTO activities (store_id, delivery_id, source_event_id, dedupe_key, category, resource_type, resource_id, resource_name, action,
        description, actor_id, actor_name, actor_type, actor_source, source, surface, changed_fields, previous_values, updated_values,
        diff_status, diff_note, is_out_of_order, event_time_source, event_timestamp_utc, received_at_utc, processed_at_utc, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (dedupe_key) DO NOTHING`),
    existingByKey: db.prepare('SELECT id FROM activities WHERE dedupe_key = ?'),
    upsertActor: db.prepare(`
      INSERT INTO users_actors (store_id, external_actor_id, display_name, actor_type, metadata, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (store_id, actor_type, external_actor_id) DO UPDATE SET display_name = excluded.display_name, last_seen_at = excluded.last_seen_at`),
    touchStore: db.prepare('UPDATE stores SET last_event_at = MAX(COALESCE(last_event_at, ?), ?) WHERE id = ?'),
    done: db.prepare(`UPDATE webhook_deliveries SET processing_status = ?, activity_id = ?, last_error = NULL WHERE id = ?`),
  };

  return async function processDelivery(delivery) {
    const store = q.store.get(delivery.store_id);
    if (!store) throw Object.assign(new Error(`store ${delivery.store_id} missing`), { permanent: true });
    if (delivery.payload_json == null) throw Object.assign(new Error('raw payload purged by retention'), { permanent: true });

    const payload = JSON.parse(delivery.payload_json);
    const event = normalize(delivery, payload); // may throw PermanentError

    // Network work happens OUTSIDE the DB transaction.
    let actor = actorFromEvent(event);
    let enrichment = null;
    if (enableEnrichment && event.source === 'shopify_webhook' && store.auth_mode !== 'demo') {
      enrichment = await enrichActor({ adminClient, store, event, logger });
      if (enrichment.applied) actor = enrichment.actor;
    }

    const dedupeKey = `${store.id}:${delivery.source}:${delivery.topic}:${delivery.event_id ?? delivery.delivery_id}`;
    const now = new Date().toISOString();

    const result = tx(db, () => {
      const existing = q.existingByKey.get(dedupeKey);
      if (existing) {
        q.done.run('duplicate', existing.id, delivery.id);
        return { duplicate: true, activityId: existing.id };
      }

      const snap = event.resourceId ? q.snap.get(store.id, event.resourceType, event.resourceId) : undefined;
      const change = computeChange(event, snap);
      const resourceName = event.resourceName ?? change.resourceName ?? null;
      const metadata = { ...event.metadata, ...(actor.extra ? { actor_extra: actor.extra } : {}), ...(enrichment && !enrichment.applied ? { actor_enrichment: enrichment.reason } : {}) };

      const res = q.insertActivity.run(
        store.id,
        delivery.id,
        delivery.event_id ?? delivery.delivery_id,
        dedupeKey,
        event.category,
        event.resourceType,
        event.resourceId,
        resourceName,
        event.action,
        describe({ ...event, resourceName }, change),
        actor.actor_id,
        actor.actor_name,
        actor.actor_type,
        actor.actor_source,
        event.source,
        actor.surface,
        JSON.stringify(change.changed ?? []),
        change.previous ? JSON.stringify(labelled(change.previous, change.labels)) : null,
        change.updated ? JSON.stringify(labelled(change.updated, change.labels)) : null,
        change.status,
        DIFF_NOTES[change.status] ?? null,
        change.outOfOrder ? 1 : 0,
        event.time.source,
        event.time.at,
        delivery.received_at,
        now,
        JSON.stringify(metadata),
      );
      const activityId = Number(res.lastInsertRowid);

      if (change.writeSnapshot === true) {
        q.upsertSnap.run(store.id, event.resourceType, event.resourceId, event.resourceName, JSON.stringify(event.snapshot), event.time.at, now);
      } else if (change.writeSnapshot === 'delete') {
        q.markDeleted.run(store.id, event.resourceType, event.resourceId, event.time.at, now);
      }
      if (actor.actor_id) {
        q.upsertActor.run(store.id, actor.actor_id, actor.actor_name, actor.actor_type, JSON.stringify(actor.extra ?? {}), now, now);
      }
      q.touchStore.run(event.time.at, event.time.at, store.id);
      q.done.run('processed', activityId, delivery.id);
      return { duplicate: false, activityId };
    });

    if (!result.duplicate) bus?.emit('activity', { id: result.activityId, store_id: store.id });
    return result;
  };
}

/** Store values keyed by field with their human label, so the UI needs no schema knowledge. */
function labelled(values, labels) {
  const out = {};
  for (const [k, v] of Object.entries(values)) out[k] = { label: labels?.[k] ?? k, value: v };
  return out;
}
