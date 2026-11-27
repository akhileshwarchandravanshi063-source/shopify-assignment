import { randomUUID } from 'node:crypto';
import { backoffDelay, sleep } from '../lib/retry.js';
import { UpstreamError } from '../lib/errors.js';

/**
 * Thin Admin GraphQL client with retry/backoff.
 *
 * Retry policy (see docs/ARCHITECTURE.md §Retries):
 *  | Condition                                   | Safe ops (queries, idempotent mutations) | Unsafe mutations (e.g. productCreate) |
 *  |---------------------------------------------|------------------------------------------|---------------------------------------|
 *  | HTTP 429 / GraphQL THROTTLED                | retry (request was rejected, not run)    | retry                                 |
 *  | HTTP 5xx, network error, timeout            | retry                                    | NO retry – outcome unknown            |
 *  | HTTP 401                                    | refresh token once, retry                | refresh token once, retry             |
 *  | userErrors / other 4xx / GraphQL errors     | no retry – surfaced to caller            | no retry                              |
 *
 * "Idempotent" mutations here are either naturally idempotent (absolute
 * values: productUpdate, productVariantsBulkUpdate prices) or carry an
 * @idempotent(key:) directive whose key is generated ONCE per logical
 * operation and reused on every retry – so Shopify applies them at most once.
 */
export function createShopifyClient({
  shopDomain,
  apiVersion,
  tokenProvider,
  logger,
  fetchImpl = fetch,
  maxRetries = 4,
  timeoutMs = 15_000,
  backoff = {},
  sleepImpl = sleep,
}) {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;

  async function request(query, variables = {}, { operation = 'graphql', idempotent = true } = {}) {
    let authRetried = false;
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      let res;
      try {
        const token = await tokenProvider.getToken();
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            'x-shopify-access-token': token,
          },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        // Network failure / timeout. For unsafe mutations the request may have
        // reached Shopify, so retrying could duplicate the side effect.
        const retryable = idempotent && attempt < maxRetries;
        logger.warn('shopify.network_error', { operation, attempt, retryable, error: err });
        if (!retryable) {
          throw new UpstreamError(`Network error calling Shopify (${operation})`, {
            status: 502,
            details: { outcome: idempotent ? 'failed' : 'unknown – check Shopify before retrying' },
          });
        }
        await sleepImpl(backoffDelay(attempt, backoff));
        continue;
      }

      const requestId = res.headers.get('x-request-id') || undefined;

      if (res.status === 401 && !authRetried) {
        authRetried = true;
        tokenProvider.invalidate();
        logger.warn('shopify.unauthorized_refreshing_token', { operation, requestId });
        attempt--; // auth refresh doesn't consume a retry
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const serverWaitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0;
        const retryable = (res.status === 429 || idempotent) && attempt < maxRetries;
        logger.warn('shopify.http_retryable_status', { operation, status: res.status, attempt, retryable, requestId });
        if (!retryable) {
          throw new UpstreamError(`Shopify responded ${res.status} (${operation})`, {
            status: res.status === 429 ? 503 : 502,
            retryAfterSeconds: Math.ceil(serverWaitMs / 1000) || 2,
            details: res.status >= 500 && !idempotent ? { outcome: 'unknown – check Shopify before retrying' } : undefined,
          });
        }
        await sleepImpl(backoffDelay(attempt, { ...backoff, minMs: serverWaitMs }));
        continue;
      }

      if (!res.ok) {
        logger.error('shopify.http_error', { operation, status: res.status, requestId });
        throw new UpstreamError(`Shopify responded ${res.status} (${operation})`, { status: 502 });
      }

      const body = await res.json();
      const cost = body.extensions?.cost;
      const throttled = body.errors?.some((e) => e.extensions?.code === 'THROTTLED');

      if (throttled) {
        // Wait exactly long enough for the leaky bucket to refill.
        const status = cost?.throttleStatus;
        const needed = (cost?.requestedQueryCost ?? 0) - (status?.currentlyAvailable ?? 0);
        const waitMs = status?.restoreRate ? Math.ceil((Math.max(needed, 0) / status.restoreRate) * 1000) : 1000;
        logger.warn('shopify.throttled', { operation, attempt, waitMs, requestId });
        if (attempt >= maxRetries) {
          throw new UpstreamError(`Shopify rate limit exceeded (${operation})`, {
            status: 503,
            retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
          });
        }
        await sleepImpl(Math.max(waitMs, backoffDelay(attempt, backoff)));
        continue;
      }

      if (body.errors?.length) {
        logger.error('shopify.graphql_errors', {
          operation,
          requestId,
          errors: body.errors.map((e) => ({ message: e.message, code: e.extensions?.code, path: e.path })),
        });
        const accessDenied = body.errors.some((e) => e.extensions?.code === 'ACCESS_DENIED');
        throw new UpstreamError(
          accessDenied ? `Missing Shopify access scope for ${operation}` : `Shopify GraphQL error (${operation})`,
          { status: 502, details: { errors: body.errors.map((e) => e.message) } },
        );
      }

      logger.debug('shopify.ok', {
        operation,
        ms: Date.now() - started,
        cost: cost?.actualQueryCost,
        available: cost?.throttleStatus?.currentlyAvailable,
        requestId,
      });
      return body.data;
    }
  }

  return { request, endpoint, newIdempotencyKey: () => randomUUID() };
}
