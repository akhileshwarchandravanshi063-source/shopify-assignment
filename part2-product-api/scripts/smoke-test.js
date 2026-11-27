/**
 * End-to-end smoke test against YOUR DEV STORE through the running service.
 * Creates a DRAFT product, updates it (price, status, inventory), lists it, and
 * prints each step. Run `npm start` in another terminal first.
 *   npm run smoke
 * Clean up afterwards by deleting the "[smoke] …" product in Shopify Admin.
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';

const base = process.env.LOCAL_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const headers = { 'content-type': 'application/json', ...(process.env.API_KEY ? { 'x-api-key': process.env.API_KEY } : {}) };
const call = async (method, path, body, extra = {}) => {
  const res = await fetch(base + path, { method, headers: { ...headers, ...extra }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  console.log(`${method} ${path} -> ${res.status}`);
  if (!res.ok) {
    console.dir(json, { depth: 6 });
    process.exit(1);
  }
  return json;
};

const created = await call('POST', '/api/products', {
  title: `[smoke] Tee ${new Date().toISOString().slice(0, 16)}`,
  description: '<p>Created by the smoke test</p>',
  vendor: 'Smoke Co',
  productType: 'Shirts',
  tags: ['smoke-test'],
  status: 'DRAFT',
  variants: [
    { options: { Size: 'S' }, price: '499.00', compareAtPrice: '599.00', sku: `SMK-S-${Date.now()}`, inventoryQuantity: 5 },
    { options: { Size: 'M' }, price: '499.00', sku: `SMK-M-${Date.now()}`, inventoryQuantity: 3 },
  ],
}, { 'idempotency-key': randomUUID() });
console.log('  steps:', created.completedSteps.join(' -> '));
const p = created.data;
console.log('  variants:', p.variants.map((v) => `${v.options.Size}: ${v.price} qty=${v.inventoryQuantity}`).join(', '));

const [s, m] = p.variants;
const updated = await call('PUT', `/api/products/${p.legacyId}`, {
  title: p.title + ' (updated)',
  status: 'ACTIVE',
  variants: [{ id: s.id, price: '449.00' }],
  inventory: [
    { variantId: s.id, quantity: 12, expectedQuantity: s.inventoryQuantity },
    { variantId: m.id, delta: -1 },
  ],
});
console.log('  steps:', updated.completedSteps.join(' -> '));
console.log('  variants:', updated.data.variants.map((v) => `${v.options.Size}: ${v.price} qty=${v.inventoryQuantity}`).join(', '));

const list = await call('GET', '/api/products?limit=5&status=active');
console.log('  first page ids:', list.data.map((x) => x.legacyId).join(', '), '| nextCursor:', list.pageInfo.nextCursor ? 'yes' : 'none');
if (list.pageInfo.nextCursor) await call('GET', `/api/products?limit=5&status=active&after=${encodeURIComponent(list.pageInfo.nextCursor)}`);
console.log('Smoke test passed. Product:', p.id);
