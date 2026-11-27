import { Router } from 'express';
import { storeScope, canSeeStore } from './auth.js';
import { formatIst, parseFilterTime } from '../lib/time.js';

export const CATEGORIES = {
  products: 'Products',
  collections: 'Collections',
  discounts: 'Discounts',
  themes_code: 'Themes & code',
  pages: 'Pages (proposed)',
  blogs_articles: 'Blogs & articles (proposed)',
  navigation: 'Navigation (proposed)',
  store_settings: 'Store settings (proposed)',
  staff_access: 'Staff & access (proposed)',
  apps: 'Apps (proposed)',
};
export const ACTIONS = ['created', 'updated', 'deleted', 'published', 'deployed', 'deploy_failed'];
export const ACTOR_TYPES = { staff: 'Staff', app: 'App', api_integration: 'API integration', deployment_pipeline: 'Deployment pipeline', unknown: 'Unknown' };

const parseJson = (s) => (s ? JSON.parse(s) : null);

function present(row) {
  return {
    id: row.id,
    store: { id: row.store_id, name: row.store_name, domain: row.shop_domain },
    category: row.category,
    category_label: CATEGORIES[row.category] ?? row.category,
    action: row.action,
    resource: { type: row.resource_type, id: row.resource_id, name: row.resource_name },
    description: row.description,
    actor: {
      id: row.actor_id,
      name: row.actor_name,
      type: row.actor_type,
      type_label: ACTOR_TYPES[row.actor_type] ?? row.actor_type,
      source: row.actor_source,
      attribution_missing: row.actor_type === 'unknown',
    },
    source: row.source,
    surface: row.surface,
    event_timestamp_utc: row.event_timestamp_utc,
    event_timestamp_ist: formatIst(row.event_timestamp_utc),
    event_time_source: row.event_time_source,
    received_at_utc: row.received_at_utc,
    received_at_ist: formatIst(row.received_at_utc),
    ingestion_delay_seconds: Math.round((Date.parse(row.received_at_utc) - Date.parse(row.event_timestamp_utc)) / 1000),
    is_out_of_order: Boolean(row.is_out_of_order),
    diff_status: row.diff_status,
    changed_fields_count: (parseJson(row.changed_fields) || []).length,
  };
}

/** Shared filter parsing → SQL. Every query is store-scoped first. */
function buildFilters(req) {
  const f = req.query;
  const where = [];
  const params = [];
  const scope = storeScope(req.user, 'a.store_id');
  where.push(scope.sql);
  params.push(...scope.params);

  if (f.store_id) {
    if (!canSeeStore(req.user, f.store_id)) return { forbidden: true };
    where.push('a.store_id = ?');
    params.push(Number(f.store_id));
  }
  const from = parseFilterTime(f.from);
  const to = parseFilterTime(f.to);
  if (f.from && !from) return { error: 'from is not a valid date/time' };
  if (f.to && !to) return { error: 'to is not a valid date/time' };
  if (from) where.push('a.event_timestamp_utc >= ?') && params.push(from);
  if (to) where.push('a.event_timestamp_utc <= ?') && params.push(to);
  for (const [key, col, allowed] of [
    ['category', 'a.category', Object.keys(CATEGORIES)],
    ['action', 'a.action', ACTIONS],
    ['actor_type', 'a.actor_type', Object.keys(ACTOR_TYPES)],
  ]) {
    if (!f[key]) continue;
    const vals = String(f[key]).split(',').filter(Boolean);
    if (vals.some((v) => !allowed.includes(v))) return { error: `${key} must be one of ${allowed.join(', ')}` };
    where.push(`${col} IN (${vals.map(() => '?').join(',')})`);
    params.push(...vals);
  }
  if (f.q) {
    const like = `%${String(f.q).slice(0, 100).replace(/[%_\\]/g, '\\$&')}%`;
    where.push(`(a.resource_name LIKE ? ESCAPE '\\' OR a.resource_id LIKE ? ESCAPE '\\' OR a.description LIKE ? ESCAPE '\\')`);
    params.push(like, like, like);
  }
  if (f.out_of_order === 'true') where.push('a.is_out_of_order = 1');
  return { sql: where.join(' AND '), params };
}

const encodeCursor = (row) => Buffer.from(`${row.event_timestamp_utc}|${row.id}`).toString('base64url');
function decodeCursor(c) {
  try {
    const [ts, id] = Buffer.from(c, 'base64url').toString().split('|');
    if (!ts || !Number(id)) return null;
    return { ts, id: Number(id) };
  } catch {
    return null;
  }
}

const SELECT = `SELECT a.*, s.store_name, s.shop_domain FROM activities a JOIN stores s ON s.id = a.store_id`;

export function activitiesRouter({ db }) {
  const router = Router();

  router.get('/', (req, res) => {
    const filt = buildFilters(req);
    if (filt.forbidden) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'No access to that store' } });
    if (filt.error) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: filt.error } });
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
    let sql = filt.sql;
    const params = [...filt.params];
    if (req.query.cursor) {
      const c = decodeCursor(req.query.cursor);
      if (!c) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'invalid cursor' } });
      // Keyset pagination: stable under concurrent inserts, O(log n) with the index.
      sql += ' AND (a.event_timestamp_utc < ? OR (a.event_timestamp_utc = ? AND a.id < ?))';
      params.push(c.ts, c.ts, c.id);
    }
    const rows = db.prepare(`${SELECT} WHERE ${sql} ORDER BY a.event_timestamp_utc DESC, a.id DESC LIMIT ?`).all(...params, limit + 1);
    const page = rows.slice(0, limit);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM activities a WHERE ${filt.sql}`).get(...filt.params).n;
    res.json({
      data: page.map(present),
      page: { limit, total_matching: total, next_cursor: rows.length > limit ? encodeCursor(page.at(-1)) : null },
      display_time_zone: 'Asia/Kolkata (IST, UTC+05:30)',
    });
  });

  router.get('/summary', (req, res) => {
    const filt = buildFilters(req);
    if (filt.forbidden) return res.status(403).json({ error: { code: 'FORBIDDEN' } });
    if (filt.error) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: filt.error } });
    const one = (extra, ...p) => db.prepare(`SELECT COUNT(*) AS n FROM activities a WHERE ${filt.sql} ${extra}`).get(...filt.params, ...p).n;
    const group = (col) =>
      Object.fromEntries(db.prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM activities a WHERE ${filt.sql} GROUP BY ${col}`).all(...filt.params).map((r) => [r.k, r.n]));
    const delay = db.prepare(`SELECT AVG((julianday(received_at_utc) - julianday(event_timestamp_utc)) * 86400) AS d FROM activities a WHERE ${filt.sql}`).get(...filt.params).d;
    const dScope = storeScope(req.user, 'store_id');
    const dead = req.user.role === 'admin' ? db.prepare(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE processing_status = 'dead' AND ${dScope.sql}`).get(...dScope.params).n : null;
    res.json({
      data: {
        total: one(''),
        last_24h: one('AND a.event_timestamp_utc >= ?', new Date(Date.now() - 86_400_000).toISOString()),
        unknown_actor: one(`AND a.actor_type = 'unknown'`),
        out_of_order: one('AND a.is_out_of_order = 1'),
        by_category: group('a.category'),
        by_actor_type: group('a.actor_type'),
        by_store: group('a.store_id'),
        avg_ingestion_delay_seconds: delay == null ? null : Math.round(delay),
        dead_letter_deliveries: dead,
      },
    });
  });

  router.get('/export', (req, res) => {
    const filt = buildFilters(req);
    if (filt.forbidden) return res.status(403).json({ error: { code: 'FORBIDDEN' } });
    if (filt.error) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: filt.error } });
    const MAX = 50_000;
    const rows = db.prepare(`${SELECT} WHERE ${filt.sql} ORDER BY a.event_timestamp_utc DESC, a.id DESC LIMIT ?`).all(...filt.params, MAX);
    const cols = ['id', 'event_time_ist', 'event_time_utc', 'received_at_utc', 'store', 'shop_domain', 'category', 'action', 'resource_type', 'resource_id', 'resource_name', 'description', 'actor_type', 'actor_name', 'actor_id', 'source', 'surface', 'changed_fields', 'diff_status'];
    // Prefix cells that start with = + - @ to block CSV/formula injection in spreadsheets.
    const cell = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [cols.join(',')];
    for (const r of rows) {
      lines.push(
        [r.id, formatIst(r.event_timestamp_utc), r.event_timestamp_utc, r.received_at_utc, r.store_name, r.shop_domain, r.category, r.action, r.resource_type, r.resource_id, r.resource_name, r.description, r.actor_type, r.actor_name, r.actor_id, r.source, r.surface, (parseJson(r.changed_fields) || []).join(' | '), r.diff_status]
          .map(cell)
          .join(','),
      );
    }
    db.prepare('INSERT INTO export_log (user_id, filters, row_count, created_at) VALUES (?, ?, ?, ?)').run(req.user.id, JSON.stringify(req.query), rows.length, new Date().toISOString());
    res.set('content-type', 'text/csv; charset=utf-8');
    res.set('content-disposition', `attachment; filename="activity-log-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send('﻿' + lines.join('\r\n'));
  });

  router.get('/:id', (req, res) => {
    const row = db.prepare(`${SELECT} WHERE a.id = ?`).get(Number(req.params.id));
    // 404 (not 403) for other tenants' rows: don't reveal they exist.
    if (!row || !canSeeStore(req.user, row.store_id)) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    const delivery = row.delivery_id
      ? db.prepare('SELECT id, source, topic, delivery_id, event_id, api_version, triggered_at, received_at, processing_status, attempts, payload_sha256, payload_json IS NOT NULL AS payload_retained FROM webhook_deliveries WHERE id = ?').get(row.delivery_id)
      : null;
    res.json({
      data: {
        ...present(row),
        changed_fields: parseJson(row.changed_fields) || [],
        previous_values: parseJson(row.previous_values),
        updated_values: parseJson(row.updated_values),
        diff_note: row.diff_note,
        processed_at_utc: row.processed_at_utc,
        processed_at_ist: formatIst(row.processed_at_utc),
        metadata: parseJson(row.metadata),
        delivery: delivery && { ...delivery, triggered_at_ist: formatIst(delivery.triggered_at), payload_retained: Boolean(delivery.payload_retained) },
      },
    });
  });

  return router;
}
