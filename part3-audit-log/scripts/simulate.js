/**
 * End-to-end demo WITHOUT a live store: connects two demo stores and sends
 * correctly signed webhook deliveries (and one CI deployment) to the running
 * server, exercising every path: create/update/delete, diff, no-baseline,
 * duplicate delivery, same event via a second subscription, out-of-order,
 * deleted-without-snapshot, a poison message (→ dead letter) and tenant isolation.
 *
 *   npm start                      # terminal 1
 *   npm run simulate               # terminal 2 (uses BOOTSTRAP_ADMIN_API_KEY + CI_WEBHOOK_SECRET from .env)
 *
 * Demo stores use auth mode "demo" (no Admin API credentials). Their webhook
 * secrets are random per run and only live in this process + encrypted in the DB.
 */
import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { signBase64, signHex } from '../src/lib/crypto.js';

const BASE = process.env.LOCAL_BASE_URL || `http://localhost:${process.env.PORT || 4000}`;
const ADMIN = process.env.BOOTSTRAP_ADMIN_API_KEY;
const CI_SECRET = process.env.CI_WEBHOOK_SECRET;
const WRITE_SAMPLES = process.argv.includes('--write-samples');
if (!ADMIN || !CI_SECRET) {
  console.error('Set BOOTSTRAP_ADMIN_API_KEY and CI_WEBHOOK_SECRET in .env');
  process.exit(1);
}

const api = async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
};

const stores = {
  apparel: { shop_domain: 'demo-apparel-in.myshopify.com', store_name: 'Demo Apparel (IN)', secret: randomBytes(24).toString('hex'), tz: '+05:30' },
  home: { shop_domain: 'demo-home-goods.myshopify.com', store_name: 'Demo Home Goods (US)', secret: randomBytes(24).toString('hex'), tz: '-05:00' },
};

/** Local time string in the store's timezone, like Shopify sends. */
function shopTime(store, minutesAgo) {
  const d = new Date(Date.now() - minutesAgo * 60_000);
  const [sign, hh, mm] = [store.tz[0], Number(store.tz.slice(1, 3)), Number(store.tz.slice(4))];
  const offsetMin = (sign === '-' ? -1 : 1) * (hh * 60 + mm);
  const local = new Date(d.getTime() + offsetMin * 60_000).toISOString().slice(0, 19);
  return `${local}${store.tz}`;
}

const samples = {};
let n = 0;
async function send(store, topic, payload, { webhookId = randomUUID(), eventId = randomUUID(), minutesAgo = 0, label } = {}) {
  const body = JSON.stringify(payload);
  const res = await fetch(`${BASE}/api/webhooks/shopify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-shopify-topic': topic,
      'x-shopify-shop-domain': store.shop_domain,
      'x-shopify-webhook-id': webhookId,
      'x-shopify-event-id': eventId,
      'x-shopify-api-version': '2026-10',
      'x-shopify-triggered-at': new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      'x-shopify-hmac-sha256': signBase64(body, store.secret),
    },
    body,
  });
  const out = await res.json();
  console.log(`${String(++n).padStart(2)}. ${store.store_name.padEnd(22)} ${topic.padEnd(20)} ${label ?? ''} -> ${res.status} ${out.duplicate ? '(duplicate)' : ''}`);
  if (!samples[topic]) samples[topic] = { headers: { 'X-Shopify-Topic': topic, 'X-Shopify-Shop-Domain': store.shop_domain, 'X-Shopify-Hmac-Sha256': '<redacted>', 'X-Shopify-Webhook-Id': '<uuid>', 'X-Shopify-Event-Id': '<uuid>', 'X-Shopify-API-Version': '2026-10' }, body: payload };
  return { webhookId, eventId };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const product = (store, id, title, minutesAgo, variants, extra = {}) => ({
  id,
  admin_graphql_api_id: `gid://shopify/Product/${id}`,
  title,
  body_html: '<p>Soft, breathable everyday wear.</p>',
  vendor: 'Demo Apparel',
  product_type: 'Shirts',
  handle: title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
  status: 'active',
  tags: 'cotton, summer',
  published_at: shopTime(store, 600),
  created_at: shopTime(store, 300),
  updated_at: shopTime(store, minutesAgo),
  variants: variants.map(([vid, vtitle, price, cap, sku, qty]) => ({ id: vid, product_id: id, title: vtitle, price, compare_at_price: cap, sku, inventory_quantity: qty })),
  ...extra,
});

console.log(`Simulating against ${BASE}\n`);

// 1) Connect demo stores
for (const s of Object.values(stores)) {
  const r = await api('POST', '/api/stores/connect', { shop_domain: s.shop_domain, store_name: s.store_name, auth: { mode: 'demo' }, webhook_secret: s.secret });
  s.id = r.data.id;
  console.log(`connected store #${s.id} ${s.shop_domain}`);
}
console.log('');
const A = stores.apparel;
const H = stores.home;

// 2) Products – Apparel store
await send(A, 'products/create', product(A, 8801, 'Classic Cotton Tee', 300, [[4401, 'S', '499.00', null, 'TEE-S', 20], [4402, 'M', '499.00', null, 'TEE-M', 15]]), { minutesAgo: 300, label: 'new product' });
const upd = await send(A, 'products/update', product(A, 8801, 'Classic Cotton Tee', 240, [[4401, 'S', '449.00', '499.00', 'TEE-S', 20], [4402, 'M', '499.00', null, 'TEE-M', 12]], { tags: 'cotton, summer, sale' }), { minutesAgo: 240, label: 'price + tag change' });
await send(A, 'products/update', product(A, 8801, 'Classic Cotton Tee', 240, [[4401, 'S', '449.00', '499.00', 'TEE-S', 20], [4402, 'M', '499.00', null, 'TEE-M', 12]], { tags: 'cotton, summer, sale' }), { ...upd, minutesAgo: 240, label: 'SAME delivery re-sent' });
await send(A, 'products/update', product(A, 8801, 'Classic Cotton Tee', 240, [[4401, 'S', '449.00', '499.00', 'TEE-S', 20], [4402, 'M', '499.00', null, 'TEE-M', 12]], { tags: 'cotton, summer, sale' }), { eventId: upd.eventId, minutesAgo: 240, label: 'same event, 2nd subscription' });
await send(A, 'products/update', product(A, 8802, 'Linen Shirt', 200, [[4410, 'Default Title', '1299.00', null, 'LIN-1', 7]], { product_type: 'Shirts' }), { minutesAgo: 200, label: 'existed before connect (no baseline)' });
await wait(300);
// Late, out-of-order: an OLDER version (updated 270 min ago) arrives after the 240-min one.
await send(A, 'products/update', product(A, 8801, 'Classic Cotton Tee', 270, [[4401, 'S', '479.00', null, 'TEE-S', 20], [4402, 'M', '499.00', null, 'TEE-M', 15]]), { minutesAgo: 270, label: 'LATE older version (out of order)' });
await send(A, 'products/update', product(A, 8801, 'Classic Cotton Tee', 90, [[4401, 'S', '449.00', '499.00', 'TEE-S', 20], [4402, 'M', '499.00', null, 'TEE-M', 12]], { tags: 'cotton, summer, sale', status: 'archived' }), { minutesAgo: 90, label: 'status → archived' });

// 3) Collections
await send(A, 'collections/create', { id: 5501, admin_graphql_api_id: 'gid://shopify/Collection/5501', handle: 'summer-2026', title: 'Summer 2026', updated_at: shopTime(A, 180), body_html: '<p>Light layers.</p>', published_at: shopTime(A, 180), sort_order: 'best-selling', template_suffix: null, published_scope: 'web' }, { minutesAgo: 180, label: 'new collection' });
await send(A, 'collections/update', { id: 5501, admin_graphql_api_id: 'gid://shopify/Collection/5501', handle: 'summer-2026', title: 'Summer Edit 2026', updated_at: shopTime(A, 150), body_html: '<p>Light layers for warm days.</p>', published_at: shopTime(A, 180), sort_order: 'created-desc', template_suffix: null, published_scope: 'web' }, { minutesAgo: 150, label: 'title + sort order' });

// 4) Discounts
await send(A, 'discounts/create', { admin_graphql_api_id: 'gid://shopify/DiscountCodeNode/9901', title: 'DIWALI20', status: 'ACTIVE', created_at: shopTime(A, 120), updated_at: shopTime(A, 120) }, { minutesAgo: 120, label: 'new code' });
await send(A, 'discounts/update', { admin_graphql_api_id: 'gid://shopify/DiscountCodeNode/9901', title: 'DIWALI20', status: 'EXPIRED', created_at: shopTime(A, 120), updated_at: shopTime(A, 60) }, { minutesAgo: 60, label: 'ACTIVE → EXPIRED' });
await send(A, 'discounts/update', { title: 'BROKEN', status: 'ACTIVE', updated_at: shopTime(A, 55) }, { minutesAgo: 55, label: 'POISON: missing admin_graphql_api_id' });

// 5) Theme publish (Shopify) + CI deployment (Git)
await send(A, 'themes/publish', { id: 140001, admin_graphql_api_id: 'gid://shopify/OnlineStoreTheme/140001', name: 'Dawn – Festive', role: 'main', previewable: true, processing: false, created_at: shopTime(A, 900), updated_at: shopTime(A, 40) }, { minutesAgo: 40, label: 'theme published' });
const ci = {
  deployment_id: `gha-${Date.now()}`,
  store_domain: A.shop_domain,
  theme_id: 140001,
  theme_name: 'Dawn – Festive',
  theme_role: 'main',
  environment: 'production',
  status: 'success',
  repository: 'acme/storefront-theme',
  branch: 'main',
  commit: { sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', message: 'feat(listing): add multipurpose listing section', author_name: 'Priya Sharma', author_login: 'priya-dev', url: 'https://github.com/acme/storefront-theme/commit/a1b2c3d' },
  triggered_by: { login: 'priya-dev', name: 'Priya Sharma' },
  pipeline: { provider: 'GitHub Actions', run_id: '987654321', run_url: 'https://github.com/acme/storefront-theme/actions/runs/987654321' },
  files_changed: ['sections/multipurpose-listing.liquid', 'snippets/ml-card-product.liquid', 'assets/section-multipurpose-listing.css', 'assets/section-multipurpose-listing.js'],
  deployed_at: new Date(Date.now() - 30 * 60_000).toISOString(),
};
const ciBody = JSON.stringify(ci);
const ciRes = await fetch(`${BASE}/api/webhooks/ci`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signHex(ciBody, CI_SECRET), 'x-delivery-id': ci.deployment_id }, body: ciBody });
console.log(`${String(++n).padStart(2)}. ${A.store_name.padEnd(22)} ${'ci/theme_deploy'.padEnd(20)} GitHub Actions deploy -> ${ciRes.status}`);
samples['ci/theme_deploy'] = { headers: { 'X-Hub-Signature-256': 'sha256=<redacted>', 'X-Delivery-Id': '<id>' }, body: { ...ci, commit: { ...ci.commit, author_name: '<author>', author_login: '<login>' }, triggered_by: { login: '<login>', name: '<name>' } } };

// 6) Deletes
await send(A, 'products/delete', { id: 8801 }, { minutesAgo: 10, label: 'delete (snapshot exists)' });
await send(A, 'products/delete', { id: 8899 }, { minutesAgo: 8, label: 'delete (never seen)' });

// 7) Second store
await send(H, 'products/update', { ...product(H, 7701, 'Ceramic Mug', 100, [[3301, 'Default Title', '18.00', null, 'MUG-1', 40]]), vendor: 'Demo Home', product_type: 'Kitchen' }, { minutesAgo: 100, label: 'no baseline' });
await send(H, 'products/update', { ...product(H, 7701, 'Ceramic Mug – Speckled', 45, [[3301, 'Default Title', '16.00', '18.00', 'MUG-1', 38]]), vendor: 'Demo Home', product_type: 'Kitchen' }, { minutesAgo: 45, label: 'rename + price' });
await send(H, 'collections/create', { id: 6601, admin_graphql_api_id: 'gid://shopify/Collection/6601', handle: 'kitchen', title: 'Kitchen', updated_at: shopTime(H, 35), body_html: '', published_at: shopTime(H, 35), sort_order: 'manual', template_suffix: null, published_scope: 'web' }, { minutesAgo: 35 });
await send(H, 'discounts/delete', { admin_graphql_api_id: 'gid://shopify/DiscountAutomaticNode/7788', deleted_at: shopTime(H, 20) }, { minutesAgo: 20, label: 'delete (never seen)' });
await send(H, 'themes/update', { id: 150002, admin_graphql_api_id: 'gid://shopify/OnlineStoreTheme/150002', name: 'Horizon – staging', role: 'unpublished', previewable: true, processing: false, created_at: shopTime(H, 2000), updated_at: shopTime(H, 5) }, { minutesAgo: 5 });

// Bad signature (should be 401 and never stored)
const bad = await fetch(`${BASE}/api/webhooks/shopify`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shopify-topic': 'products/update', 'x-shopify-shop-domain': A.shop_domain, 'x-shopify-webhook-id': randomUUID(), 'x-shopify-hmac-sha256': signBase64('{}', 'wrong-secret') }, body: '{}' });
console.log(`${String(++n).padStart(2)}. forged webhook (wrong secret) -> ${bad.status}`);

// 8) Let the worker drain (poison message retries are immediate-dead: permanent error)
await wait(2500);

// 9) Viewer limited to the Home Goods store (tenant isolation demo)
const viewer = await fetch(`${BASE}/api/activities?limit=1`, { headers: { authorization: `Bearer ${ADMIN}` } }).then((r) => r.json());
const summary = await api('GET', '/api/activities/summary');
const dlq = await api('GET', '/api/deliveries?status=dead');
console.log('\nSummary:', JSON.stringify(summary.data, null, 0));
console.log(`Dead-letter deliveries: ${dlq.data.length}${dlq.data[0] ? ` (e.g. #${dlq.data[0].id}: ${dlq.data[0].last_error})` : ''}`);
console.log(`Latest activity: ${viewer.data?.[0]?.event_timestamp_ist} – ${viewer.data?.[0]?.description}`);
console.log(`\nOpen ${BASE}/ and sign in with your admin key.`);
console.log(`To see tenant isolation: npm run create-user -- --name "Home viewer" --role viewer --stores ${H.id}`);

if (WRITE_SAMPLES) {
  mkdirSync('samples', { recursive: true });
  for (const [topic, s] of Object.entries(samples)) writeFileSync(`samples/${topic.replace('/', '__')}.json`, JSON.stringify(s, null, 2) + '\n');
  console.log(`Wrote ${Object.keys(samples).length} redacted sample payloads to samples/`);
}
