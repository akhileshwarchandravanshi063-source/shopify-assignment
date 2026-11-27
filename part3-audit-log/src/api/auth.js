import { randomBytes } from 'node:crypto';
import { sha256Hex } from '../lib/crypto.js';

/**
 * Dashboard/API authentication + store-level authorization.
 *  - admin  : every store, can connect/disconnect stores, replay DLQ, see deliveries
 *  - viewer : only stores granted in user_store_access; read-only
 * API keys are random 32-byte values shown once; only sha256 is stored.
 */
export function createAuth(db) {
  const byHash = db.prepare('SELECT * FROM dashboard_users WHERE api_key_hash = ?');
  const storesFor = db.prepare('SELECT store_id FROM user_store_access WHERE user_id = ?');
  const insertUser = db.prepare('INSERT INTO dashboard_users (name, role, api_key_hash, created_at) VALUES (?, ?, ?, ?)');
  const grant = db.prepare('INSERT OR IGNORE INTO user_store_access (user_id, store_id) VALUES (?, ?)');
  const count = db.prepare('SELECT COUNT(*) AS n FROM dashboard_users');

  function createUser({ name, role, storeIds = [], apiKey }) {
    if (!['admin', 'viewer'].includes(role)) throw new Error('role must be admin or viewer');
    const key = apiKey || `mal_${randomBytes(24).toString('base64url')}`;
    const { lastInsertRowid } = insertUser.run(name, role, sha256Hex(key), new Date().toISOString());
    for (const id of storeIds) grant.run(Number(lastInsertRowid), id);
    return { id: Number(lastInsertRowid), apiKey: key };
  }

  function authenticate(req, res, next) {
    const header = req.get('authorization') || '';
    const key = header.startsWith('Bearer ') ? header.slice(7) : req.get('x-api-key');
    const user = key ? byHash.get(sha256Hex(key)) : null;
    if (!user) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid API key' } });
    req.user = {
      id: user.id,
      name: user.name,
      role: user.role,
      // null = unrestricted (admin)
      storeIds: user.role === 'admin' ? null : storesFor.all(user.id).map((r) => r.store_id),
    };
    next();
  }

  function requireAdmin(req, res, next) {
    if (req.user?.role !== 'admin') return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Admin role required' } });
    next();
  }

  return { createUser, authenticate, requireAdmin, hasUsers: () => count.get().n > 0, grant: (u, s) => grant.run(u, s) };
}

/**
 * Builds the SQL fragment that restricts a query to the caller's stores.
 * Every activities/stores query goes through this – there is no unscoped path.
 */
export function storeScope(user, column = 'store_id') {
  if (user.storeIds === null) return { sql: '1=1', params: [] };
  if (user.storeIds.length === 0) return { sql: '1=0', params: [] };
  return { sql: `${column} IN (${user.storeIds.map(() => '?').join(',')})`, params: user.storeIds };
}

export const canSeeStore = (user, storeId) => user.storeIds === null || user.storeIds.includes(Number(storeId));
