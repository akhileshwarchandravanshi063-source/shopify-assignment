import { createHash } from 'node:crypto';
import { HttpError } from '../lib/errors.js';

/**
 * Client-side idempotency for non-idempotent endpoints (POST /api/products).
 * A client that times out can safely resend with the same Idempotency-Key:
 *   - same key + same body, finished   -> stored response is replayed
 *   - same key + same body, in progress -> 409 (retry later)
 *   - same key + different body        -> 422 (key reuse is a client bug)
 * Keys expire after 24h.
 */
export function createIdempotencyStore(db, { ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  const get = db.prepare('SELECT * FROM api_idempotency WHERE key = ?');
  const claim = db.prepare(`INSERT INTO api_idempotency (key, fingerprint, state, created_at) VALUES (?, ?, 'in_progress', ?) ON CONFLICT DO NOTHING`);
  const finish = db.prepare(`UPDATE api_idempotency SET state = 'done', status_code = ?, response = ? WHERE key = ?`);
  const release = db.prepare('DELETE FROM api_idempotency WHERE key = ?');
  const purge = db.prepare('DELETE FROM api_idempotency WHERE created_at < ?');

  const fingerprintOf = (body) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

  return {
    /** @returns {{ replay?: {status, body}, commit: (status, body) => void, abort: () => void }} */
    begin(key, body) {
      purge.run(new Date(Date.now() - ttlMs).toISOString());
      const fingerprint = fingerprintOf(body);
      const inserted = claim.run(key, fingerprint, new Date().toISOString()).changes === 1;
      if (!inserted) {
        const row = get.get(key);
        if (row.fingerprint !== fingerprint) {
          throw new HttpError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request body');
        }
        if (row.state === 'in_progress') {
          throw new HttpError(409, 'IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed');
        }
        return { replay: { status: row.status_code, body: JSON.parse(row.response) }, commit() {}, abort() {} };
      }
      return {
        commit: (status, responseBody) => finish.run(status, JSON.stringify(responseBody), key),
        // Failed before any side effect was confirmed -> let the client retry with the same key.
        abort: () => release.run(key),
      };
    },
  };
}
