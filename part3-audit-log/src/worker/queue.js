import { retryDelay } from '../lib/backoff.js';

/**
 * DB-backed work queue over webhook_deliveries (MVP stand-in for SQS/PubSub).
 *
 *   queued ──claim──▶ processing ──ok──▶ processed | duplicate
 *                         │
 *                         ├─ transient error ─▶ retry (next_attempt_at = now + backoff) ─▶ …
 *                         └─ permanent error or attempts ≥ max ─▶ dead  (dead-letter; replayable)
 *
 * Claiming is a single UPDATE … RETURNING, so two workers can never take the
 * same row. Rows stuck in "processing" after a crash are re-queued on start.
 */
export function createQueue({ db, processDelivery, logger, maxAttempts = 5, baseBackoffMs = 2000, batchSize = 10 }) {
  const claim = db.prepare(`
    UPDATE webhook_deliveries
       SET processing_status = 'processing', attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM webhook_deliveries
        WHERE processing_status IN ('queued', 'retry')
          AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        ORDER BY id
        LIMIT ?)
    RETURNING *`);
  const fail = db.prepare(`UPDATE webhook_deliveries SET processing_status = ?, next_attempt_at = ?, last_error = ? WHERE id = ?`);
  const recover = db.prepare(`UPDATE webhook_deliveries SET processing_status = 'retry', next_attempt_at = NULL WHERE processing_status = 'processing'`);

  let timer = null;
  let running = false;

  async function tick() {
    if (running) return 0;
    running = true;
    let handled = 0;
    try {
      const rows = claim.all(new Date().toISOString(), batchSize).sort((a, b) => a.id - b.id);
      for (const row of rows) {
        handled++;
        try {
          await processDelivery(row);
        } catch (err) {
          const permanent = Boolean(err.permanent);
          const exhausted = row.attempts >= maxAttempts;
          const status = permanent || exhausted ? 'dead' : 'retry';
          const next = status === 'retry' ? new Date(Date.now() + retryDelay(row.attempts, baseBackoffMs)).toISOString() : null;
          const summary = `${permanent ? '[permanent] ' : ''}${String(err.message).slice(0, 300)}`;
          fail.run(status, next, summary, row.id);
          logger[status === 'dead' ? 'error' : 'warn']('queue.delivery_failed', {
            deliveryId: row.id,
            topic: row.topic,
            attempts: row.attempts,
            status,
            nextAttemptAt: next,
            error: summary,
          });
        }
      }
    } finally {
      running = false;
    }
    return handled;
  }

  return {
    tick,
    start(pollMs = 500) {
      const n = recover.run().changes;
      if (n) logger.warn('queue.recovered_stuck_deliveries', { count: n });
      timer = setInterval(() => tick().catch((err) => logger.error('queue.tick_failed', { error: err })), pollMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
    },
    /** Drain everything currently due (tests / simulator). */
    async drain() {
      let total = 0;
      for (let i = 0; i < 100; i++) {
        const n = await tick();
        total += n;
        if (n === 0) break;
      }
      return total;
    },
  };
}
