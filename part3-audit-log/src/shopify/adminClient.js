import { backoff } from '../lib/backoff.js';

/**
 * Per-store Admin GraphQL access. Credentials are decrypted only in memory,
 * right before use; tokens are cached per store id and never logged.
 */
export function createAdminClient({ apiVersion, secretBox, logger, fetchImpl = fetch }) {
  const tokenCache = new Map(); // storeId -> { token, expiresAt }

  async function getToken(store) {
    if (store.auth_mode === 'access_token') {
      return secretBox.decrypt(store.token_ciphertext, `store:${store.shop_domain}:token`);
    }
    if (store.auth_mode === 'client_credentials') {
      const cached = tokenCache.get(store.id);
      if (cached && cached.expiresAt > Date.now() + 5 * 60_000) return cached.token;
      const secret = secretBox.decrypt(store.client_secret_ciphertext, `store:${store.shop_domain}:client_secret`);
      const res = await fetchImpl(`https://${store.shop_domain}/admin/oauth/access_token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: store.client_id, client_secret: secret }),
      });
      if (!res.ok) throw new Error(`token request failed: HTTP ${res.status}`);
      const body = await res.json();
      tokenCache.set(store.id, { token: body.access_token, expiresAt: Date.now() + Number(body.expires_in || 86_399) * 1000, scope: body.scope });
      return body.access_token;
    }
    throw new Error(`store ${store.shop_domain} has no Admin API credentials (mode ${store.auth_mode})`);
  }

  async function graphql(store, query, variables = {}, { retries = 3 } = {}) {
    for (let attempt = 0; ; attempt++) {
      const token = await getToken(store);
      const res = await fetchImpl(`https://${store.shop_domain}/admin/api/${apiVersion}/graphql.json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': token },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(15_000),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await new Promise((r) => setTimeout(r, backoff(attempt)));
        continue;
      }
      if (res.status === 401) tokenCache.delete(store.id);
      if (!res.ok) throw new Error(`Shopify HTTP ${res.status}`);
      const body = await res.json();
      if (body.errors?.some((e) => e.extensions?.code === 'THROTTLED') && attempt < retries) {
        await new Promise((r) => setTimeout(r, backoff(attempt, 1000)));
        continue;
      }
      if (body.errors?.length) {
        logger.warn('shopify.graphql_errors', { shop: store.shop_domain, errors: body.errors.map((e) => e.message) });
        throw new Error(`Shopify GraphQL error: ${body.errors[0].message}`);
      }
      return body.data;
    }
  }

  return { graphql, scopesFor: (id) => tokenCache.get(id)?.scope };
}
