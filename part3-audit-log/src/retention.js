/**
 * Retention policy (defaults; see docs/ARCHITECTURE.md §Retention):
 *  - raw webhook payloads: RETENTION_RAW_PAYLOAD_DAYS (30) – needed only for replay/debug
 *  - normalized activities + delivery metadata: RETENTION_ACTIVITY_DAYS (365)
 *  - dead-letter rows are kept until replayed or the activity window expires
 */
export function runRetention(db, { activityDays, rawPayloadDays }, logger) {
  const now = Date.now();
  const rawCutoff = new Date(now - rawPayloadDays * 86_400_000).toISOString();
  const actCutoff = new Date(now - activityDays * 86_400_000).toISOString();
  const purgedPayloads = db.prepare(`UPDATE webhook_deliveries SET payload_json = NULL WHERE payload_json IS NOT NULL AND received_at < ? AND processing_status IN ('processed','duplicate')`).run(rawCutoff).changes;
  const deletedActivities = db.prepare('DELETE FROM activities WHERE event_timestamp_utc < ?').run(actCutoff).changes;
  const deletedDeliveries = db.prepare(`DELETE FROM webhook_deliveries WHERE received_at < ? AND id NOT IN (SELECT delivery_id FROM activities WHERE delivery_id IS NOT NULL)`).run(actCutoff).changes;
  logger.info('retention.run', { purgedPayloads, deletedActivities, deletedDeliveries });
  return { purgedPayloads, deletedActivities, deletedDeliveries };
}
