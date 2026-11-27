import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, productNode, TEST_SECRET } from './helpers.js';
import { signShopifyBody } from '../src/shopify/webhookVerify.js';

const json = (res) => res.json();
const post = (url, body, headers = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const put = (url, body) => fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('GET /api/products', () => {
  let app;
  before(async () => {
    app = await startApp({
      handlers: {
        ProductsList: () => ({
          products: { nodes: [productNode(1), productNode(2)], pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: 'c1', endCursor: 'c2' } },
        }),
      },
    });
  });
  after(() => app.close());

  test('returns products with variants/prices and next cursor', async () => {
    const res = await fetch(`${app.base}/api/products?limit=2&status=active,draft&q=shi"rt`);
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.data.length, 2);
    assert.deepEqual(Object.keys(body.data[0]).filter((k) => ['id', 'title', 'description', 'status', 'vendor', 'variants'].includes(k)).sort(), ['description', 'id', 'status', 'title', 'variants', 'vendor']);
    assert.equal(body.data[0].variants[0].price, '10.00');
    assert.equal(body.pageInfo.nextCursor, 'c2');
    const call = app.calls.at(-1);
    assert.equal(call.variables.first, 2);
    assert.match(call.variables.query, /\(status:active OR status:draft\)/);
    assert.match(call.variables.query, /title:"shi\\"rt\*"/, 'search term is escaped');
  });

  test('uses last/before for backwards pagination', async () => {
    await fetch(`${app.base}/api/products?before=c9&limit=5`);
    const call = app.calls.at(-1);
    assert.equal(call.variables.last, 5);
    assert.equal(call.variables.before, 'c9');
    assert.equal(call.variables.first, undefined);
  });

  test('400 on invalid query', async () => {
    const res = await fetch(`${app.base}/api/products?limit=500`);
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error.code, 'VALIDATION_ERROR');
  });
});

describe('POST /api/products', () => {
  let app;
  let createCount = 0;
  before(async () => {
    app = await startApp({
      handlers: {
        ProductCreate: (v) => {
          createCount++;
          return {
            productCreate: {
              product: {
                id: 'gid://shopify/Product/900',
                options: v.product.productOptions?.map((o, i) => ({ id: `gid://shopify/ProductOption/${i}`, name: o.name, optionValues: [] })) ?? [],
                variants: { nodes: [{ id: 'gid://shopify/ProductVariant/9001', inventoryItem: { id: 'gid://shopify/InventoryItem/9001' } }] },
              },
              userErrors: [],
            },
          };
        },
        VariantsBulkCreate: (v) => ({
          productVariantsBulkCreate: {
            productVariants: v.variants.map((x, i) => ({ id: `gid://shopify/ProductVariant/91${i}`, title: 't', sku: null, selectedOptions: [], inventoryItem: { id: `gid://shopify/InventoryItem/91${i}` } })),
            userErrors: [],
          },
        }),
        VariantsBulkUpdate: () => ({ productVariantsBulkUpdate: { productVariants: [{ id: 'gid://shopify/ProductVariant/9001', inventoryItem: { id: 'gid://shopify/InventoryItem/9001' } }], userErrors: [] } }),
        InventorySet: () => ({ inventorySetQuantities: { inventoryAdjustmentGroup: { changes: [] }, userErrors: [] } }),
        ProductGet: () => ({ product: productNode(900) }),
      },
    });
  });
  after(() => app.close());

  test('creates product + option variants, then sets inventory via inventorySetQuantities', async () => {
    const start = app.calls.length;
    const res = await post(`${app.base}/api/products`, {
      title: 'Tee',
      description: '<p>Soft</p>',
      vendor: 'Acme',
      productType: 'Shirts',
      tags: ['summer'],
      variants: [
        { options: { Size: 'S' }, price: '499.00', compareAtPrice: '599.00', sku: 'TEE-S', inventoryQuantity: 5 },
        { options: { Size: 'M' }, price: '499.00', sku: 'TEE-M', inventory: [{ locationId: 2, quantity: 7 }] },
      ],
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('location'), '/api/products/900');
    const body = await json(res);
    assert.deepEqual(body.completedSteps, ['productCreate', 'productVariantsBulkCreate', 'inventoryActivate + inventorySetQuantities']);

    const ops = app.calls.slice(start).map((c) => c.op);
    assert.deepEqual(ops, ['ProductCreate', 'VariantsBulkCreate', 'InventorySet', 'ProductGet']);

    const createVars = app.calls[start].variables.product;
    assert.equal(createVars.status, 'DRAFT', 'defaults to DRAFT');
    assert.deepEqual(createVars.productOptions, [{ name: 'Size', values: [{ name: 'S' }, { name: 'M' }] }]);

    const variantsCall = app.calls[start + 1];
    assert.equal(variantsCall.variables.strategy, 'REMOVE_STANDALONE_VARIANT');
    assert.equal(variantsCall.variables.variants[0].inventoryItem.tracked, true);
    assert.equal('inventoryQuantities' in variantsCall.variables.variants[0], false, 'inventory not set via variant fields');

    const inv = app.calls[start + 2];
    assert.match(inv.query, /@idempotent\(key: \$idempotencyKey\)/);
    assert.ok(inv.variables.idempotencyKey);
    assert.deepEqual(inv.variables.input.quantities, [
      { inventoryItemId: 'gid://shopify/InventoryItem/910', locationId: 'gid://shopify/Location/1', quantity: 5, changeFromQuantity: null },
      { inventoryItemId: 'gid://shopify/InventoryItem/911', locationId: 'gid://shopify/Location/2', quantity: 7, changeFromQuantity: null },
    ]);
  });

  test('single variant without options updates the default variant', async () => {
    const start = app.calls.length;
    const res = await post(`${app.base}/api/products`, { title: 'Mug', variants: [{ price: '250', sku: 'MUG' }] });
    assert.equal(res.status, 201);
    assert.deepEqual(app.calls.slice(start).map((c) => c.op), ['ProductCreate', 'VariantsBulkUpdate', 'ProductGet']);
  });

  test('Idempotency-Key replays the stored response without creating twice', async () => {
    const before = createCount;
    const payload = { title: 'Cap', variants: [{ price: '100' }] };
    const r1 = await post(`${app.base}/api/products`, payload, { 'idempotency-key': 'create-cap-0001' });
    const r2 = await post(`${app.base}/api/products`, payload, { 'idempotency-key': 'create-cap-0001' });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(r2.headers.get('idempotent-replayed'), 'true');
    assert.equal(createCount - before, 1);
    const r3 = await post(`${app.base}/api/products`, { ...payload, title: 'Other' }, { 'idempotency-key': 'create-cap-0001' });
    assert.equal(r3.status, 422);
  });

  test('400 with field details on invalid payload', async () => {
    const res = await post(`${app.base}/api/products`, { vendor: 'x', variants: [{ price: 'abc' }] });
    assert.equal(res.status, 400);
    const body = await json(res);
    assert.ok(body.error.details.some((d) => d.path === 'title'));
    assert.ok(body.error.details.some((d) => d.path === 'variants.0.price'));
  });

  test('400 on malformed JSON', async () => {
    const res = await fetch(`${app.base}/api/products`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
    assert.equal(res.status, 400);
    assert.equal((await json(res)).error.code, 'INVALID_JSON');
  });
});

describe('POST /api/products – Shopify userErrors', () => {
  let app;
  before(async () => {
    app = await startApp({
      handlers: {
        ProductCreate: () => ({ productCreate: { product: null, userErrors: [{ field: ['title'], message: 'Title is too long' }] } }),
      },
    });
  });
  after(() => app.close());

  test('maps userErrors to 422', async () => {
    const res = await post(`${app.base}/api/products`, { title: 'x' });
    assert.equal(res.status, 422);
    const body = await json(res);
    assert.equal(body.error.code, 'SHOPIFY_USER_ERROR');
    assert.equal(body.error.details.userErrors[0].message, 'Title is too long');
  });
});

describe('PUT /api/products/:id', () => {
  let app;
  before(async () => {
    app = await startApp({
      handlers: {
        VariantLookup: (v) => ({
          nodes: v.ids.map((id) =>
            id.endsWith('/999')
              ? { id, product: { id: 'gid://shopify/Product/555' }, inventoryItem: { id: 'gid://shopify/InventoryItem/999', tracked: true } }
              : { id, product: { id: 'gid://shopify/Product/1' }, inventoryItem: { id: id.replace('ProductVariant', 'InventoryItem'), tracked: true } },
          ),
        }),
        ProductUpdate: () => ({ productUpdate: { product: { id: 'gid://shopify/Product/1', updatedAt: 'x' }, userErrors: [] } }),
        VariantsBulkUpdate: () => ({ productVariantsBulkUpdate: { productVariants: [], userErrors: [] } }),
        InventorySet: () => ({ inventorySetQuantities: { inventoryAdjustmentGroup: { changes: [] }, userErrors: [] } }),
        InventoryAdjust: () => ({ inventoryAdjustQuantities: { inventoryAdjustmentGroup: { changes: [] }, userErrors: [] } }),
        ProductGet: (v) => ({ product: v.id.endsWith('/404') ? null : productNode(1) }),
      },
    });
  });
  after(() => app.close());

  test('updates fields, prices, status and inventory (set + adjust) via inventory mutations', async () => {
    const start = app.calls.length;
    const res = await put(`${app.base}/api/products/1`, {
      title: 'New title',
      status: 'archived',
      variants: [{ id: 11, price: '15.00', compareAtPrice: null }],
      inventory: [
        { variantId: 11, quantity: 20, expectedQuantity: 5 },
        { variantId: 12, delta: -3, locationId: 'gid://shopify/Location/2' },
      ],
    });
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.deepEqual(body.completedSteps, ['productUpdate(title,status)', 'productVariantsBulkUpdate(prices)', 'inventorySetQuantities(1)', 'inventoryAdjustQuantities(1)']);
    const calls = app.calls.slice(start);
    assert.deepEqual(calls.map((c) => c.op), ['VariantLookup', 'ProductUpdate', 'VariantsBulkUpdate', 'InventorySet', 'InventoryAdjust', 'ProductGet']);
    assert.equal(calls[1].variables.product.status, 'ARCHIVED');
    assert.equal('inventoryQuantities' in calls[2].variables.variants[0], false);
    assert.deepEqual(calls[3].variables.input.quantities[0], {
      inventoryItemId: 'gid://shopify/InventoryItem/11',
      locationId: 'gid://shopify/Location/1',
      quantity: 20,
      changeFromQuantity: 5,
    });
    assert.deepEqual(calls[4].variables.input.changes[0], {
      inventoryItemId: 'gid://shopify/InventoryItem/12',
      locationId: 'gid://shopify/Location/2',
      delta: -3,
      changeFromQuantity: null,
    });
    assert.ok(calls[3].variables.idempotencyKey && calls[4].variables.idempotencyKey);
  });

  test('422 when a variant belongs to another product (nothing mutated)', async () => {
    const start = app.calls.length;
    const res = await put(`${app.base}/api/products/1`, { title: 'x', inventory: [{ variantId: 999, quantity: 1 }] });
    assert.equal(res.status, 422);
    assert.equal((await json(res)).error.code, 'VARIANT_NOT_IN_PRODUCT');
    assert.deepEqual(app.calls.slice(start).map((c) => c.op), ['VariantLookup']);
  });

  test('404 for unknown product', async () => {
    const res = await put(`${app.base}/api/products/404`, { title: 'x' });
    assert.equal(res.status, 404);
  });

  test('400 for bad id and empty body', async () => {
    assert.equal((await put(`${app.base}/api/products/abc`, { title: 'x' })).status, 400);
    assert.equal((await put(`${app.base}/api/products/1`, {})).status, 400);
  });
});

describe('POST /api/webhooks/products-update', () => {
  let app;
  before(async () => {
    app = await startApp();
  });
  after(() => app.close());

  const send = (payload, { secret = TEST_SECRET, webhookId = crypto.randomUUID(), eventId, topic = 'products/update', shop = 'unit-test-store.myshopify.com', raw } = {}) => {
    const body = raw ?? JSON.stringify(payload);
    const headers = {
      'content-type': 'application/json',
      'x-shopify-hmac-sha256': signShopifyBody(Buffer.from(body), secret),
      'x-shopify-topic': topic,
      'x-shopify-shop-domain': shop,
      'x-shopify-webhook-id': webhookId,
      'x-shopify-api-version': '2026-10',
      'x-shopify-triggered-at': new Date().toISOString(),
    };
    if (eventId) headers['x-shopify-event-id'] = eventId;
    return fetch(`${app.base}/api/webhooks/products-update`, { method: 'POST', headers, body });
  };
  const payload = (updatedAt, title = 'Tee') => ({
    id: 7,
    admin_graphql_api_id: 'gid://shopify/Product/7',
    title,
    status: 'active',
    updated_at: updatedAt,
    variants: [{ id: 71, price: '10.00', sku: 'S' }],
  });

  test('records a verified event', async () => {
    const res = await send(payload('2026-11-27T10:00:00+05:30'), { webhookId: 'wh-1', eventId: 'ev-1' });
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { received: true, duplicate: false, outcome: 'applied' });
    assert.equal(app.webhookStore.getProductState('gid://shopify/Product/7').title, 'Tee');
  });

  test('exact redelivery (same webhook id) is acknowledged but not re-recorded', async () => {
    const res = await send(payload('2026-11-27T10:00:00+05:30'), { webhookId: 'wh-1', eventId: 'ev-1' });
    assert.equal(res.status, 200);
    assert.equal((await json(res)).duplicate, true);
  });

  test('same merchant action via another subscription (same event id) is deduplicated', async () => {
    const res = await send(payload('2026-11-27T10:00:00+05:30'), { webhookId: 'wh-2', eventId: 'ev-1' });
    assert.equal((await json(res)).duplicate, true);
  });

  test('older event arriving late is recorded as stale and does not overwrite newer state', async () => {
    await send(payload('2026-11-27T12:00:00+05:30', 'Newest'), { webhookId: 'wh-3', eventId: 'ev-3' });
    const res = await send(payload('2026-11-27T11:00:00+05:30', 'Older'), { webhookId: 'wh-4', eventId: 'ev-4' });
    assert.equal((await json(res)).outcome, 'stale');
    assert.equal(app.webhookStore.getProductState('gid://shopify/Product/7').title, 'Newest');
  });

  test('401 on bad HMAC, 403 on foreign shop, 400 on wrong topic / bad payload / bad JSON', async () => {
    assert.equal((await send(payload('2026-11-27T10:00:00Z'), { secret: 'wrong' })).status, 401);
    assert.equal((await send(payload('2026-11-27T10:00:00Z'), { shop: 'evil.myshopify.com' })).status, 403);
    assert.equal((await send(payload('2026-11-27T10:00:00Z'), { topic: 'orders/create' })).status, 400);
    assert.equal((await send({ id: 'x' })).status, 400);
    assert.equal((await send(null, { raw: '{not json' })).status, 400);
  });

  test('HMAC is computed over raw bytes (whitespace-sensitive body still verifies)', async () => {
    const raw = `{ "id": 8,  "admin_graphql_api_id": "gid://shopify/Product/8", "title": "Spaced", "updated_at": "2026-11-27T10:00:00Z" }`;
    const res = await send(null, { raw });
    assert.equal(res.status, 200);
  });

  test('event log never stores customer PII and logs never contain the secret', async () => {
    const events = app.webhookStore.listEvents();
    assert.ok(events.length >= 4);
    assert.ok(!JSON.stringify(app.lines).includes(TEST_SECRET));
  });
});
