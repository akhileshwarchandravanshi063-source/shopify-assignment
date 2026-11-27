import { Router } from 'express';
import { formatIst } from '../lib/time.js';

/** Admin-only view of the ingestion queue and dead-letter deliveries. */
export function deliveriesRouter({ db, auth, queue, logger }) {
  const router = Router();
  router.use(auth.requireAdmin);

  router.get('/', (req, res) => {
    const status = req.query.status;
    const allowed = ['queued', 'processing', 'retry', 'processed', 'duplicate', 'dead'];
    if (status && !allowed.includes(status)) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: `status must be one of ${allowed.join(', ')}` } });
    const rows = db
      .prepare(
        `SELECT d.id, d.store_id, s.shop_domain, d.source, d.topic, d.delivery_id, d.event_id, d.received_at, d.processing_status,
                d.attempts, d.next_attempt_at, d.last_error, d.activity_id
           FROM webhook_deliveries d JOIN stores s ON s.id = d.store_id
          ${status ? 'WHERE d.processing_status = ?' : ''}
          ORDER BY d.id DESC LIMIT 200`,
      )
      .all(...(status ? [status] : []));
    const counts = Object.fromEntries(db.prepare('SELECT processing_status AS k, COUNT(*) AS n FROM webhook_deliveries GROUP BY processing_status').all().map((r) => [r.k, r.n]));
    res.json({ data: rows.map((r) => ({ ...r, received_at_ist: formatIst(r.received_at) })), counts });
  });

  /** Re-queue a dead-lettered delivery after the cause is fixed. Idempotent: activity dedupe still applies. */
  router.post('/:id/replay', (req, res) => {
    const r = db
      .prepare(`UPDATE webhook_deliveries SET processing_status = 'queued', attempts = 0, next_attempt_at = NULL, last_error = NULL WHERE id = ? AND processing_status = 'dead'`)
      .run(Number(req.params.id));
    if (!r.changes) return res.status(409).json({ error: { code: 'NOT_DEAD', message: 'Only dead-lettered deliveries can be replayed' } });
    logger.info('queue.replayed', { deliveryId: Number(req.params.id), by: req.user.id });
    setImmediate(() => queue.tick().catch(() => {}));
    res.json({ replayed: true });
  });

  return router;
}
