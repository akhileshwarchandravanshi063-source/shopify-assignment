import { createLogger } from '../src/lib/logger.js';
import { createShopifyClient } from '../src/shopify/client.js';
import { createProductService } from '../src/services/productService.js';
import { openDatabase } from '../src/store/db.js';
import { createWebhookStore } from '../src/store/webhookStore.js';
import { createIdempotencyStore } from '../src/store/idempotencyStore.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

export const TEST_SECRET = 'test-webhook-secret-not-real';

export function testConfig(overrides = {}) {
  return loadConfig({
    SHOPIFY_SHOP_DOMAIN: 'unit-test-store.myshopify.com',
    SHOPIFY_API_VERSION: '2026-10',
    SHOPIFY_ADMIN_ACCESS_TOKEN: 'shpat_faketokenforunittests',
    SHOPIFY_WEBHOOK_SECRET: TEST_SECRET,
    DATABASE_PATH: ':memory:',
    ...overrides,
  });
}

export function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/**
 * Fake Shopify GraphQL endpoint. `handlers` maps operation name -> fn(variables, call) -> data | Response.
 * Records every call for assertions.
 */
export function fakeShopify(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
    calls.push({ op, variables, query, headers: init.headers });
    const handler = handlers[op];
    if (!handler) throw new Error(`No fake handler for ${op}`);
    const out = await handler(variables, calls);
    if (out instanceof Response) return out;
    return jsonResponse({ data: out, extensions: { cost: { actualQueryCost: 10, throttleStatus: { currentlyAvailable: 990, restoreRate: 50 } } } });
  };
  return { fetchImpl, calls };
}

export function silentLogger() {
  const lines = [];
  return { logger: createLogger({ level: 'debug', sink: (l) => lines.push(JSON.parse(l)) }), lines };
}

export async function startApp({ handlers = {}, configOverrides = {} } = {}) {
  const config = testConfig(configOverrides);
  const { logger, lines } = silentLogger();
  const { fetchImpl, calls } = fakeShopify(handlers);
  const shopify = createShopifyClient({
    ...config,
    tokenProvider: { getToken: async () => 'shpat_faketokenforunittests', invalidate() {} },
    logger,
    fetchImpl,
    sleepImpl: async () => {},
  });
  const db = openDatabase(':memory:');
  const webhookStore = createWebhookStore(db);
  const app = createApp({
    config,
    logger,
    products: createProductService({ shopify, logger, defaultLocationId: 'gid://shopify/Location/1' }),
    webhookStore,
    idempotency: createIdempotencyStore(db),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, calls, lines, webhookStore, close: () => new Promise((r) => server.close(r)) };
}

export function productNode(id = 1, overrides = {}) {
  return {
    id: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    handle: `product-${id}`,
    description: 'Plain text',
    descriptionHtml: '<p>Plain text</p>',
    status: 'ACTIVE',
    vendor: 'Acme',
    productType: 'Shirts',
    tags: ['cotton'],
    createdAt: '2026-11-01T10:00:00Z',
    updatedAt: '2026-11-02T10:00:00Z',
    priceRangeV2: { minVariantPrice: { amount: '10.0', currencyCode: 'INR' }, maxVariantPrice: { amount: '12.0', currencyCode: 'INR' } },
    variants: {
      nodes: [
        {
          id: `gid://shopify/ProductVariant/${id}1`,
          title: 'Default Title',
          sku: 'SKU-1',
          price: '10.00',
          compareAtPrice: null,
          inventoryQuantity: 5,
          selectedOptions: [{ name: 'Title', value: 'Default Title' }],
          inventoryItem: { id: `gid://shopify/InventoryItem/${id}1`, tracked: true },
        },
      ],
      pageInfo: { hasNextPage: false },
    },
    ...overrides,
  };
}
