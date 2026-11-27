import { toUtcIso } from '../lib/time.js';

export class PermanentError extends Error {
  constructor(message) {
    super(message);
    this.permanent = true;
  }
}

const strip = (html) =>
  (html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const excerpt = (html, n = 160) => {
  const t = strip(html);
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

function requireField(payload, field, topic) {
  if (payload[field] === undefined || payload[field] === null) throw new PermanentError(`${topic} payload missing "${field}"`);
  return payload[field];
}

function gidFrom(payload, type) {
  if (typeof payload.admin_graphql_api_id === 'string') return payload.admin_graphql_api_id;
  if (payload.id != null) return `gid://shopify/${type}/${payload.id}`;
  return null;
}

/**
 * Pick the most trustworthy event time and record where it came from, so the
 * UI can show it (and delays between event and ingestion are visible).
 */
function eventTime(candidates, fallback) {
  for (const [source, value] of candidates) {
    const iso = toUtcIso(value);
    if (iso) return { at: iso, source };
  }
  return { at: fallback.at, source: fallback.source };
}

// ---- Tracked-field snapshots: flat { key: value } + human labels -----------------

function productSnapshot(p) {
  const fields = {
    title: p.title ?? null,
    status: p.status ?? null,
    vendor: p.vendor ?? null,
    product_type: p.product_type ?? null,
    handle: p.handle ?? null,
    tags: p.tags ?? null,
    published_at: p.published_at ?? null,
    description: p.body_html != null ? excerpt(p.body_html) : null,
  };
  const labels = { title: 'Title', status: 'Status', vendor: 'Vendor', product_type: 'Product type', handle: 'Handle', tags: 'Tags', published_at: 'Published at', description: 'Description (excerpt)' };
  for (const v of p.variants || []) {
    const name = v.title && v.title !== 'Default Title' ? v.title : 'default';
    for (const [k, label] of [
      ['price', 'price'],
      ['compare_at_price', 'compare-at price'],
      ['sku', 'SKU'],
      ['inventory_quantity', 'inventory qty'],
    ]) {
      if (v[k] === undefined) continue;
      const key = `variant:${v.id}.${k}`;
      fields[key] = v[k];
      labels[key] = `Variant “${name}” ${label}`;
    }
  }
  return { fields, labels };
}

function collectionSnapshot(c) {
  return {
    fields: {
      title: c.title ?? null,
      handle: c.handle ?? null,
      sort_order: c.sort_order ?? null,
      published_at: c.published_at ?? null,
      published_scope: c.published_scope ?? null,
      template_suffix: c.template_suffix ?? null,
      description: c.body_html != null ? excerpt(c.body_html) : null,
    },
    labels: { title: 'Title', handle: 'Handle', sort_order: 'Sort order', published_at: 'Published at', published_scope: 'Published scope', template_suffix: 'Template suffix', description: 'Description (excerpt)' },
  };
}

function discountSnapshot(d) {
  return { fields: { title: d.title ?? null, status: d.status ?? null }, labels: { title: 'Title', status: 'Status' } };
}

function themeSnapshot(t) {
  return { fields: { name: t.name ?? null, role: t.role ?? null }, labels: { name: 'Name', role: 'Role' } };
}

/**
 * Turns a raw delivery into a source-agnostic event.
 * Throws PermanentError for payloads that can never be processed (-> DLQ, no retries).
 */
export function normalize(delivery, payload) {
  const { topic, source } = delivery;
  const fallback = delivery.triggered_at
    ? { at: toUtcIso(delivery.triggered_at), source: 'X-Shopify-Triggered-At' }
    : { at: delivery.received_at, source: 'received_at (no event time supplied)' };
  const base = { source, topic };

  if (source === 'ci_deployment') return normalizeDeployment(payload, delivery);

  const [resource, verb] = topic.split('/');
  switch (resource) {
    case 'products': {
      const id = requireField(payload, 'id', topic);
      const resourceId = gidFrom(payload, 'Product') ?? `gid://shopify/Product/${id}`;
      if (verb === 'delete') {
        return { ...base, category: 'products', resourceType: 'product', resourceId, resourceName: null, action: 'deleted', isDelete: true, snapshot: null, time: fallback, metadata: {} };
      }
      requireField(payload, 'title', topic);
      return {
        ...base,
        category: 'products',
        resourceType: 'product',
        resourceId,
        resourceName: payload.title,
        action: verb === 'create' ? 'created' : 'updated',
        snapshot: productSnapshot(payload),
        time: eventTime(verb === 'create' ? [['payload.created_at', payload.created_at], ['payload.updated_at', payload.updated_at]] : [['payload.updated_at', payload.updated_at]], fallback),
        metadata: { variant_count: (payload.variants || []).length },
      };
    }
    case 'collections': {
      const id = requireField(payload, 'id', topic);
      const resourceId = gidFrom(payload, 'Collection') ?? `gid://shopify/Collection/${id}`;
      if (verb === 'delete') {
        return { ...base, category: 'collections', resourceType: 'collection', resourceId, resourceName: null, action: 'deleted', isDelete: true, snapshot: null, time: fallback, metadata: {} };
      }
      requireField(payload, 'title', topic);
      return {
        ...base,
        category: 'collections',
        resourceType: 'collection',
        resourceId,
        resourceName: payload.title,
        action: verb === 'create' ? 'created' : 'updated',
        snapshot: collectionSnapshot(payload),
        time: eventTime([['payload.updated_at', payload.updated_at], ['payload.published_at', verb === 'create' ? payload.published_at : null]], fallback),
        metadata: { note: 'Collection webhooks do not include smart-collection rules or product membership changes.' },
      };
    }
    case 'discounts': {
      const resourceId = requireField(payload, 'admin_graphql_api_id', topic);
      if (verb === 'delete') {
        return {
          ...base,
          category: 'discounts',
          resourceType: 'discount',
          resourceId,
          resourceName: null,
          action: 'deleted',
          isDelete: true,
          snapshot: null,
          time: eventTime([['payload.deleted_at', payload.deleted_at]], fallback),
          metadata: {},
        };
      }
      requireField(payload, 'title', topic);
      const action = verb === 'create' ? 'created' : 'updated';
      return {
        ...base,
        category: 'discounts',
        resourceType: 'discount',
        resourceId,
        resourceName: payload.title,
        action,
        snapshot: discountSnapshot(payload),
        time: eventTime(verb === 'create' ? [['payload.created_at', payload.created_at]] : [['payload.updated_at', payload.updated_at]], fallback),
        metadata: { discount_kind: resourceId.split('/')[3] },
      };
    }
    case 'themes': {
      const id = requireField(payload, 'id', topic);
      const resourceId = gidFrom(payload, 'OnlineStoreTheme') ?? `gid://shopify/OnlineStoreTheme/${id}`;
      return {
        ...base,
        category: 'themes_code',
        resourceType: 'theme',
        resourceId,
        resourceName: payload.name ?? null,
        action: verb === 'publish' ? 'published' : 'updated',
        snapshot: themeSnapshot(payload),
        time: eventTime([['payload.updated_at', payload.updated_at]], fallback),
        metadata: {
          role: payload.role,
          note: 'themes/update fires for theme-level changes; individual file edits and source diffs are not included.',
        },
      };
    }
    default:
      throw new PermanentError(`Unsupported topic ${topic}`);
  }
}

/**
 * CI/CD deployment event (e.g. GitHub Actions step that runs `shopify theme push`
 * and then POSTs this payload). Attribution comes from the pipeline, which DOES
 * know the commit author and the user who triggered the run.
 */
function normalizeDeployment(p, delivery) {
  for (const f of ['deployment_id', 'store_domain', 'theme_id', 'commit', 'status']) requireField(p, f, 'ci/theme_deploy');
  const sha = String(p.commit.sha || '').slice(0, 12);
  const files = Array.isArray(p.files_changed) ? p.files_changed.slice(0, 200) : [];
  return {
    source: 'ci_deployment',
    topic: delivery.topic,
    category: 'themes_code',
    resourceType: 'theme',
    resourceId: `gid://shopify/OnlineStoreTheme/${p.theme_id}`,
    resourceName: p.theme_name ?? `Theme ${p.theme_id}`,
    action: p.status === 'success' ? 'deployed' : 'deploy_failed',
    snapshot: null,
    filesChanged: files,
    time: eventTime([['payload.deployed_at', p.deployed_at]], { at: delivery.received_at, source: 'received_at' }),
    deployment: {
      provider: p.pipeline?.provider ?? 'ci',
      runId: p.pipeline?.run_id,
      runUrl: p.pipeline?.run_url,
      triggeredBy: p.triggered_by ?? null,
      commitAuthor: p.commit.author_name ?? null,
      commitAuthorLogin: p.commit.author_login ?? null,
    },
    metadata: {
      repository: p.repository,
      branch: p.branch,
      commit_sha: sha,
      commit_message: String(p.commit.message || '').split('\n')[0].slice(0, 200),
      commit_url: p.commit.url,
      environment: p.environment,
      theme_role: p.theme_role,
      run_url: p.pipeline?.run_url,
      files_changed_count: Array.isArray(p.files_changed) ? p.files_changed.length : null,
    },
  };
}
