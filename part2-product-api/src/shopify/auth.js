/**
 * Access-token provider.
 *
 *  - Static token (SHOPIFY_ADMIN_ACCESS_TOKEN): returned as-is.
 *  - Client credentials grant (Dev Dashboard app + store in the same org):
 *      POST https://{shop}/admin/oauth/access_token
 *      grant_type=client_credentials&client_id=…&client_secret=…
 *    Tokens live ~24h (expires_in ≈ 86399). We cache in memory, refresh 5 min
 *    early, de-duplicate concurrent refreshes, and allow a forced refresh after
 *    a 401. Tokens are never written to disk or logs.
 */
export function createTokenProvider({ shopDomain, clientId, clientSecret, accessToken, fetchImpl = fetch, now = Date.now }) {
  if (accessToken) {
    return { getToken: async () => accessToken, invalidate: () => {}, mode: 'static' };
  }

  let cached = null; // { token, expiresAt }
  let inflight = null;
  const REFRESH_EARLY_MS = 5 * 60 * 1000;

  async function requestToken() {
    const res = await fetchImpl(`https://${shopDomain}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
    });
    if (!res.ok) {
      // Body may echo request details; only surface the status.
      const err = new Error(`Token request failed with HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const body = await res.json();
    if (!body.access_token) throw new Error('Token response missing access_token');
    const ttlMs = Number(body.expires_in || 86_399) * 1000;
    cached = { token: body.access_token, expiresAt: now() + ttlMs, scope: body.scope };
    return cached.token;
  }

  return {
    mode: 'client_credentials',
    async getToken() {
      if (cached && cached.expiresAt - REFRESH_EARLY_MS > now()) return cached.token;
      inflight ??= requestToken().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    invalidate() {
      cached = null;
    },
    get grantedScopes() {
      return cached?.scope;
    },
  };
}
