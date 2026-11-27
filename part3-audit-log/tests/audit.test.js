import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/lib/logger.js';
import { signBase64, signHex, createSecretBox } from '../src/lib/crypto.js';
import { formatIst, parseFilterTime } from '../src/lib/time.js';
import { diffSnapshots } from '../src/processing/diff.js';

const ADMIN = 'test-admin-key-0123456789';
const CI = 'ci-secret-test';
const SECRET_A = 'store-a-secret';
const SECRET_B = 'store-b-secret';

let base, server, app, queue, viewerKey, db, lines;
const auth = (k = ADMIN) => ({ authorization: `Bearer ${k}`, 'content-type': 'application/json' });
const get = (p, k) => fetch(base + p, { headers: auth(k) });

async function hook(shop, secret, topic, payload, { webhookId = randomUUID(), eventId = randomUUID(), sig } = {}) {
  const body = JSON.stringify(payload);
  const res = await fetch(`${base}/api/webhooks/shopify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shopify-topic': topic, 'x-shopify-shop-domain': shop, 'x-shopify-webhook-id': webhookId,
      'x-shopify-event-id': eventId, 'x-shopify-triggered-at': new Date().toISOString(), 'x-shopify-hmac-sha256': sig ?? signBase64(body, secret) },
    body,
  });
  return { status: res.status, body: await res.json(), webhookId, eventId };
}
const product = (title, updated, price, extra = {}) => ({ id: 1, admin_graphql_api_id: 'gid://shopify/Product/1', title, status: 'active', updated_at: updated, created_at: '2026-11-27T09:00:00+05:30', variants: [{ id: 11, title: 'S', price, sku: 'S1' }], ...extra });
const activities = async (q = '', k) => (await (await get(`/api/activities?limit=100${q}`, k)).json());

before(async () => {
  db = openDatabase(':memory:');
  lines = [];
  const logger = createLogger({ level: 'debug', sink: (l) => lines.push(l) });
  const config = { port: 0, apiVersion: '2026-10', appClientSecret: '', publicBaseUrl: '', encryptionKey: randomBytes(32).toString('base64'), bootstrapAdminKey: ADMIN, ciWebhookSecret: CI, enableEventsEnrichment: false, worker: { pollMs: 50, maxAttempts: 3, baseBackoffMs: 1 }, retention: { activityDays: 365, rawPayloadDays: 30 } };
  ({ app, queue } = createApp({ db, config, logger }));
  server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  for (const [d, s] of [['store-a.myshopify.com', SECRET_A], ['store-b.myshopify.com', SECRET_B]]) {
    const r = await fetch(`${base}/api/stores/connect`, { method: 'POST', headers: auth(), body: JSON.stringify({ shop_domain: d, auth: { mode: 'demo' }, webhook_secret: s }) });
    assert.equal(r.status, 201);
  }
});
after(() => { queue.stop(); server.close(); });

describe('ingestion + processing', () => {
  test('rejects bad HMAC, unknown store and cross-store secrets with 401', async () => {
    assert.equal((await hook('store-a.myshopify.com', 'nope', 'products/update', product('x', '2026-11-27T10:00:00Z', '1'))).status, 401);
    assert.equal((await hook('unknown.myshopify.com', SECRET_A, 'products/update', product('x', '2026-11-27T10:00:00Z', '1'))).status, 401);
    assert.equal((await hook('store-a.myshopify.com', SECRET_B, 'products/update', product('x', '2026-11-27T10:00:00Z', '1'))).status, 401, 'store B secret cannot sign for store A');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM webhook_deliveries').get().n, 0);
  });

  test('create → update gives a field-level diff; times stored UTC, shown IST', async () => {
    await hook('store-a.myshopify.com', SECRET_A, 'products/create', product('Tee', '2026-11-27T10:00:00+05:30', '499.00'));
    await hook('store-a.myshopify.com', SECRET_A, 'products/update', product('Tee v2', '2026-11-27T11:00:00+05:30', '449.00'));
    await queue.drain();
    const { data } = await activities('&store_id=1');
    const upd = data.find((a) => a.action === 'updated');
    assert.equal(upd.diff_status, 'computed');
    assert.equal(upd.event_timestamp_utc, '2026-11-27T05:30:00.000Z');
    assert.equal(upd.event_timestamp_ist, '27 Nov 2026, 11:00:00 IST');
    const detail = (await (await get(`/api/activities/${upd.id}`)).json()).data;
    assert.deepEqual(detail.changed_fields.sort(), ['title', 'variant:11.price']);
    assert.equal(detail.previous_values['variant:11.price'].value, '499.00');
    assert.equal(detail.updated_values['variant:11.price'].value, '449.00');
    assert.equal(detail.actor.name, 'Unknown / not supplied by event source');
    assert.equal(detail.actor.type, 'unknown');
  });

  test('duplicate delivery and same event via 2nd subscription create no extra activity', async () => {
    const before = (await activities()).page.total_matching;
    const first = await hook('store-a.myshopify.com', SECRET_A, 'products/update', product('Tee v3', '2026-11-27T12:00:00+05:30', '449.00'));
    const again = await hook('store-a.myshopify.com', SECRET_A, 'products/update', product('Tee v3', '2026-11-27T12:00:00+05:30', '449.00'), { webhookId: first.webhookId, eventId: first.eventId });
    assert.equal(again.body.duplicate, true);
    await hook('store-a.myshopify.com', SECRET_A, 'products/update', product('Tee v3', '2026-11-27T12:00:00+05:30', '449.00'), { eventId: first.eventId });
    await queue.drain();
    assert.equal((await activities()).page.total_matching, before + 1);
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM webhook_deliveries WHERE processing_status='duplicate'`).get().n, 1);
  });

  test('older event arriving late is flagged out-of-order and does not move the snapshot back', async () => {
    await hook('store-a.myshopify.com', SECRET_A, 'products/update', product('Tee OLD', '2026-11-27T10:30:00+05:30', '999.00'));
    await queue.drain();
    const late = (await activities('&out_of_order=true')).data[0];
    assert.equal(late.diff_status, 'out_of_order');
    const snap = db.prepare(`SELECT resource_name FROM resource_snapshots WHERE resource_id='gid://shopify/Product/1'`).get();
    assert.equal(snap.resource_name, 'Tee v3');
  });

  test('delete uses the last snapshot for name/values; unknown resource is labelled', async () => {
    await hook('store-a.myshopify.com', SECRET_A, 'products/delete', { id: 1 });
    await hook('store-a.myshopify.com', SECRET_A, 'products/delete', { id: 999 });
    await queue.drain();
    const { data } = await activities('&action=deleted');
    const known = data.find((a) => a.resource.id.endsWith('/1'));
    const unknown = data.find((a) => a.resource.id.endsWith('/999'));
    assert.equal(known.resource.name, 'Tee v3');
    assert.equal(known.diff_status, 'deleted_with_snapshot');
    assert.equal(unknown.resource.name, null);
    assert.equal(unknown.diff_status, 'deleted_no_snapshot');
  });

  test('discount + collection + theme topics normalize to their categories', async () => {
    await hook('store-b.myshopify.com', SECRET_B, 'discounts/create', { admin_graphql_api_id: 'gid://shopify/DiscountCodeNode/5', title: 'SAVE10', status: 'ACTIVE', created_at: '2026-11-27T10:00:00Z', updated_at: '2026-11-27T10:00:00Z' });
    await hook('store-b.myshopify.com', SECRET_B, 'collections/update', { id: 3, admin_graphql_api_id: 'gid://shopify/Collection/3', title: 'Kitchen', handle: 'kitchen', updated_at: '2026-11-27T10:05:00Z' });
    await hook('store-b.myshopify.com', SECRET_B, 'themes/publish', { id: 7, name: 'Dawn', role: 'main', updated_at: '2026-11-27T10:06:00Z' });
    await queue.drain();
    const cats = (await activities('&store_id=2')).data.map((a) => a.category).sort();
    assert.deepEqual(cats, ['collections', 'discounts', 'themes_code']);
    const coll = (await activities('&store_id=2&category=collections')).data[0];
    assert.equal(coll.diff_status, 'no_baseline');
  });

  test('poison payload goes straight to dead-letter and can be replayed', async () => {
    await hook('store-b.myshopify.com', SECRET_B, 'discounts/update', { title: 'broken' });
    await queue.drain();
    const dead = (await (await get('/api/deliveries?status=dead')).json()).data;
    assert.equal(dead.length, 1);
    assert.match(dead[0].last_error, /permanent/);
    const r = await fetch(`${base}/api/deliveries/${dead[0].id}/replay`, { method: 'POST', headers: auth() });
    assert.equal(r.status, 200);
    await queue.drain();
    assert.equal((await (await get('/api/deliveries?status=dead')).json()).data.length, 1, 'still invalid → back in DLQ');
  });

  test('CI deployment is attributed to the pipeline and lists changed files', async () => {
    const payload = { deployment_id: 'd-1', store_domain: 'store-b.myshopify.com', theme_id: 7, theme_name: 'Dawn', status: 'success', repository: 'acme/theme', branch: 'main',
      commit: { sha: 'abcdef1234567890', message: 'fix', author_name: 'Dev', author_login: 'dev1' }, triggered_by: { login: 'dev1' }, pipeline: { provider: 'GitHub Actions', run_id: '1' }, files_changed: ['sections/a.liquid'], deployed_at: '2026-11-27T10:10:00Z' };
    const body = JSON.stringify(payload);
    assert.equal((await fetch(`${base}/api/webhooks/ci`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' }, body })).status, 401);
    assert.equal((await fetch(`${base}/api/webhooks/ci`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signHex(body, CI) }, body })).status, 200);
    await queue.drain();
    const a = (await activities('&actor_type=deployment_pipeline')).data[0];
    assert.equal(a.action, 'deployed');
    assert.match(a.actor.name, /GitHub Actions \(triggered by dev1\)/);
  });
});

describe('API: tenant isolation, filters, export', () => {
  before(async () => {
    const { createAuth } = await import('../src/api/auth.js');
    viewerKey = createAuth(db).createUser({ name: 'B viewer', role: 'viewer', storeIds: [2] }).apiKey;
  });

  test('viewer only sees granted store; other tenant rows are 404/403', async () => {
    const mine = await activities('', viewerKey);
    assert.ok(mine.data.length > 0);
    assert.ok(mine.data.every((a) => a.store.id === 2));
    const storeAId = (await activities('&store_id=1')).data[0].id;
    assert.equal((await get(`/api/activities/${storeAId}`, viewerKey)).status, 404);
    assert.equal((await get('/api/activities?store_id=1', viewerKey)).status, 403);
    assert.equal((await get('/api/deliveries', viewerKey)).status, 403);
    const stores = (await (await get('/api/stores', viewerKey)).json()).data;
    assert.deepEqual(stores.map((s) => s.id), [2]);
    assert.equal(JSON.stringify(stores).includes('secret'), false);
  });

  test('401 without key; filter validation; IST date range; search', async () => {
    assert.equal((await fetch(`${base}/api/activities`)).status, 401);
    assert.equal((await get('/api/activities?category=bogus')).status, 400);
    const ranged = await activities('&from=2026-11-27T10:59&to=2026-11-27T11:01');
    assert.ok(ranged.data.length >= 1);
    assert.ok(ranged.data.every((a) => a.event_timestamp_utc >= '2026-11-27T05:29:00.000Z' && a.event_timestamp_utc <= '2026-11-27T05:31:00.000Z'));
    assert.ok((await activities('&q=SAVE10')).data.every((a) => a.description.includes('SAVE10')));
  });

  test('cursor pagination walks all rows without duplicates', async () => {
    const total = (await activities()).page.total_matching;
    const seen = new Set();
    let cursor = '';
    for (let i = 0; i < 20; i++) {
      const page = await (await get(`/api/activities?limit=3${cursor ? `&cursor=${cursor}` : ''}`)).json();
      page.data.forEach((a) => { assert.ok(!seen.has(a.id)); seen.add(a.id); });
      if (!page.page.next_cursor) break;
      cursor = page.page.next_cursor;
    }
    assert.equal(seen.size, total);
  });

  test('CSV export has IST + UTC columns and neutralises formula injection', async () => {
    await hook('store-b.myshopify.com', SECRET_B, 'products/create', { ...product('=HYPERLINK("x")', '2026-11-27T10:20:00Z', '1'), id: 50, admin_graphql_api_id: 'gid://shopify/Product/50' });
    await queue.drain();
    const csv = await (await get('/api/activities/export?store_id=2')).text();
    assert.match(csv.split('\r\n')[0], /event_time_ist,event_time_utc/);
    assert.ok(csv.includes(`'=HYPERLINK`));
  });

  test('credentials are encrypted at rest and never logged', () => {
    const row = db.prepare(`SELECT webhook_secret_ciphertext FROM stores WHERE id = 1`).get();
    assert.match(row.webhook_secret_ciphertext, /^v1:/);
    assert.ok(!row.webhook_secret_ciphertext.includes(SECRET_A));
    assert.ok(!lines.join('\n').includes(SECRET_A) && !lines.join('\n').includes(ADMIN));
  });
});

test('unit: secret box binds ciphertext to its AAD; time helpers; diff', () => {
  const box = createSecretBox(randomBytes(32).toString('base64'));
  const ct = box.encrypt('shpat_abc', 'store:a:token');
  assert.equal(box.decrypt(ct, 'store:a:token'), 'shpat_abc');
  assert.throws(() => box.decrypt(ct, 'store:b:token'));
  assert.equal(parseFilterTime('2026-11-27T00:00'), '2026-11-26T18:30:00.000Z');
  assert.equal(formatIst('2026-11-26T18:30:00.000Z'), '27 Nov 2026, 00:00:00 IST');
  assert.deepEqual(diffSnapshots({ a: 1, b: 2 }, { a: 1, b: 3, c: 4 }).changed, ['b', 'c']);
});
