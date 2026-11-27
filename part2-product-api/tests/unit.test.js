import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyShopifyHmac, signShopifyBody } from '../src/shopify/webhookVerify.js';
import { redact } from '../src/lib/logger.js';
import { backoffDelay } from '../src/lib/retry.js';
import { createShopifyClient } from '../src/shopify/client.js';
import { createTokenProvider } from '../src/shopify/auth.js';
import { parse, createProductSchema, updateProductSchema, listQuerySchema } from '../src/validation/schemas.js';
import { jsonResponse, silentLogger } from './helpers.js';

test('HMAC: valid signature, tampered body, wrong secret, rotation', () => {
  const body = Buffer.from('{"id":1,"title":"Shirt"}');
  const sig = signShopifyBody(body, 'secret-a');
  assert.equal(verifyShopifyHmac(body, sig, ['secret-a']), true);
  assert.equal(verifyShopifyHmac(Buffer.from('{"id":1,"title":"Shirt "}'), sig, ['secret-a']), false);
  assert.equal(verifyShopifyHmac(body, sig, ['secret-b']), false);
  assert.equal(verifyShopifyHmac(body, sig, ['secret-b', 'secret-a']), true, 'old secret accepted during rotation');
  assert.equal(verifyShopifyHmac(body, 'not-base64-of-32-bytes', ['secret-a']), false);
  assert.equal(verifyShopifyHmac(body, undefined, ['secret-a']), false);
});

test('logger redacts secrets, tokens and PII', () => {
  const out = redact({
    accessToken: 'abc',
    headers: { authorization: 'Bearer x', 'x-shopify-hmac-sha256': 'y' },
    customer: { email: 'a@b.c' },
    note: 'token shpat_1234567890abcdef leaked',
    nested: [{ phone: '123' }],
    title: 'safe',
  });
  assert.equal(out.accessToken, '[REDACTED]');
  assert.equal(out.headers.authorization, '[REDACTED]');
  assert.equal(out.headers['x-shopify-hmac-sha256'], '[REDACTED]');
  assert.equal(out.customer, '[PII]');
  assert.equal(out.note, 'token [REDACTED] leaked');
  assert.equal(out.nested[0].phone, '[PII]');
  assert.equal(out.title, 'safe');
});

test('backoff grows exponentially, is capped, honours server minimum', () => {
  const max = (a) => backoffDelay(a, { baseMs: 100, capMs: 1000, random: () => 1 });
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(max), [100, 200, 400, 800, 1000, 1000]);
  assert.equal(backoffDelay(0, { baseMs: 100, minMs: 3000, random: () => 0 }), 3000);
});

function clientWith(responses, opts = {}) {
  const { logger } = silentLogger();
  let i = 0;
  const sleeps = [];
  const tokenProvider = { getToken: async () => 'shpat_x', invalidate: () => { tokenProvider.invalidated = true; } };
  const client = createShopifyClient({
    shopDomain: 's.myshopify.com',
    apiVersion: '2026-10',
    tokenProvider,
    logger,
    fetchImpl: async () => {
      const r = responses[i++];
      if (r instanceof Error) throw r;
      return r();
    },
    sleepImpl: async (ms) => sleeps.push(ms),
    ...opts,
  });
  return { client, sleeps, calls: () => i, tokenProvider };
}

test('client retries THROTTLED using the cost restore rate', async () => {
  const { client, sleeps, calls } = clientWith([
    () => jsonResponse({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: { cost: { requestedQueryCost: 200, throttleStatus: { currentlyAvailable: 50, restoreRate: 100 } } } }),
    () => jsonResponse({ data: { ok: true } }),
  ]);
  assert.deepEqual(await client.request('query Q { shop { id } }'), { ok: true });
  assert.equal(calls(), 2);
  assert.ok(sleeps[0] >= 1500, `waited ${sleeps[0]}ms for 150 points at 100/s`);
});

test('client retries 429 honouring Retry-After and 5xx for safe operations', async () => {
  const { client, sleeps } = clientWith([
    () => jsonResponse({}, { status: 429, headers: { 'retry-after': '2' } }),
    () => jsonResponse({}, { status: 503 }),
    () => jsonResponse({ data: { ok: 1 } }),
  ]);
  assert.deepEqual(await client.request('query Q { a }'), { ok: 1 });
  assert.ok(sleeps[0] >= 2000);
});

test('client does NOT retry an unsafe mutation after a network error (outcome unknown)', async () => {
  const { client, calls } = clientWith([new TypeError('fetch failed'), () => jsonResponse({ data: {} })]);
  await assert.rejects(client.request('mutation M { x }', {}, { idempotent: false }), (err) => {
    assert.equal(err.status, 502);
    assert.match(err.details.outcome, /unknown/);
    return true;
  });
  assert.equal(calls(), 1);
});

test('client gives up after maxRetries with 503 + Retry-After', async () => {
  const throttled = () => jsonResponse({}, { status: 429, headers: { 'retry-after': '1' } });
  const { client, calls } = clientWith([throttled, throttled, throttled], { maxRetries: 2 });
  await assert.rejects(client.request('query Q { a }'), (err) => err.status === 503 && err.retryAfterSeconds >= 1);
  assert.equal(calls(), 3);
});

test('client refreshes the token once on 401', async () => {
  const { client, tokenProvider } = clientWith([() => jsonResponse({}, { status: 401 }), () => jsonResponse({ data: { ok: 1 } })]);
  assert.deepEqual(await client.request('query Q { a }'), { ok: 1 });
  assert.equal(tokenProvider.invalidated, true);
});

test('client maps ACCESS_DENIED to a scope error without retrying', async () => {
  const { client, calls } = clientWith([() => jsonResponse({ errors: [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' } }] })]);
  await assert.rejects(client.request('query Q { a }', {}, { operation: 'locations' }), /Missing Shopify access scope for locations/);
  assert.equal(calls(), 1);
});

test('client-credentials token provider caches and refreshes before expiry', async () => {
  let now = 0;
  let requests = 0;
  const provider = createTokenProvider({
    shopDomain: 's.myshopify.com',
    clientId: 'id',
    clientSecret: 'secret',
    now: () => now,
    fetchImpl: async (url, init) => {
      requests++;
      assert.match(url, /\/admin\/oauth\/access_token$/);
      assert.match(String(init.body), /grant_type=client_credentials/);
      return jsonResponse({ access_token: `tok-${requests}`, scope: 'read_products', expires_in: 3600 });
    },
  });
  const [a, b] = await Promise.all([provider.getToken(), provider.getToken()]);
  assert.equal(a, 'tok-1');
  assert.equal(b, 'tok-1');
  assert.equal(requests, 1, 'concurrent callers share one refresh');
  now = 3600_000 - 60_000; // within 5-minute early-refresh window
  assert.equal(await provider.getToken(), 'tok-2');
});

test('validation: create schema rejects bad money, mixed options, duplicate combos', () => {
  assert.throws(() => parse(createProductSchema, { title: '' }), /invalid/);
  assert.throws(() => parse(createProductSchema, { title: 'x', variants: [{ price: '-1' }] }));
  assert.throws(() => parse(createProductSchema, { title: 'x', variants: [{ price: '1', options: { Size: 'S' } }, { price: '1', options: { Color: 'Red' } }] }));
  assert.throws(() => parse(createProductSchema, { title: 'x', variants: [{ price: '1', options: { Size: 'S' } }, { price: '1', options: { Size: 'S' } }] }));
  assert.throws(() => parse(createProductSchema, { title: 'x', unknownField: 1 }), 'strict: unknown keys rejected');
  const ok = parse(createProductSchema, { title: ' T ', tags: 'a, b', status: 'active', variants: [{ price: 19.9 }] });
  assert.deepEqual(ok.tags, ['a', 'b']);
  assert.equal(ok.status, 'ACTIVE');
  assert.equal(ok.variants[0].price, '19.9');
});

test('validation: update schema requires a field, exactly one of quantity/delta, normalises ids', () => {
  assert.throws(() => parse(updateProductSchema, {}));
  assert.throws(() => parse(updateProductSchema, { inventory: [{ variantId: 1, quantity: 1, delta: 1 }] }));
  const ok = parse(updateProductSchema, { inventory: [{ variantId: 42, delta: -2 }] });
  assert.equal(ok.inventory[0].variantId, 'gid://shopify/ProductVariant/42');
  assert.throws(() => parse(listQuerySchema, { after: 'a', before: 'b' }));
  assert.throws(() => parse(listQuerySchema, { status: 'deleted' }));
  assert.equal(parse(listQuerySchema, {}).limit, 20);
});
