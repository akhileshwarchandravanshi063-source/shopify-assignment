/**
 * Before/after computation from our own snapshots.
 *
 * Shopify resource webhooks carry the NEW state only. "Before" values exist
 * only if we stored an earlier snapshot of the same resource. Every outcome is
 * labelled explicitly so the UI never implies data we don't have.
 */
export const DIFF_NOTES = {
  computed: 'Compared with the last snapshot this system observed.',
  no_changes: 'No tracked field changed versus the last snapshot (Shopify also sends update webhooks for untracked fields, e.g. metafields, media, inventory at other locations).',
  no_baseline: 'Previous values unavailable: this is the first time the system has seen this resource (it existed before the store was connected, or earlier events were missed). Current values are shown.',
  out_of_order: 'This event is older than a state already recorded (late / out-of-order delivery). Stored for the audit trail; no diff computed and the newer snapshot was kept.',
  deleted_with_snapshot: 'Shopify delete webhooks only contain the ID. Name and last-known values come from the most recent snapshot.',
  deleted_no_snapshot: 'Shopify delete webhooks only contain the ID and this resource was never observed before deletion, so its name and last values are unknown.',
  created: 'New resource – initial values shown.',
  supplied_by_source: 'Changed files are reported by the deployment pipeline (file list only; no per-file content diff).',
  not_supported: 'This event source does not provide field-level values.',
};

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function diffSnapshots(prevFields, nextFields) {
  const keys = [...new Set([...Object.keys(prevFields || {}), ...Object.keys(nextFields || {})])];
  const changed = keys.filter((k) => !same(prevFields?.[k], nextFields?.[k]));
  const previous = {};
  const updated = {};
  for (const k of changed) {
    previous[k] = prevFields?.[k] ?? null;
    updated[k] = nextFields?.[k] ?? null;
  }
  return { changed, previous, updated };
}

/**
 * @param event normalized event
 * @param snap  existing snapshot row or undefined
 */
export function computeChange(event, snap) {
  const prev = snap ? JSON.parse(snap.snapshot_json) : null;

  if (event.source === 'ci_deployment') {
    return {
      status: event.filesChanged?.length ? 'supplied_by_source' : 'not_supported',
      changed: event.filesChanged ?? [],
      previous: null,
      updated: null,
      labels: {},
      outOfOrder: false,
      writeSnapshot: false,
    };
  }

  if (event.isDelete) {
    if (snap && !snap.deleted) {
      return { status: 'deleted_with_snapshot', changed: [], previous: prev.fields, updated: null, labels: prev.labels, outOfOrder: false, writeSnapshot: 'delete', resourceName: snap.resource_name };
    }
    return { status: 'deleted_no_snapshot', changed: [], previous: null, updated: null, labels: {}, outOfOrder: false, writeSnapshot: 'delete' };
  }

  // Late arrival: an older version than what we already hold (or after a delete we already saw).
  if (snap && event.time.at < snap.source_updated_at) {
    return { status: 'out_of_order', changed: [], previous: null, updated: event.snapshot.fields, labels: event.snapshot.labels, outOfOrder: true, writeSnapshot: false };
  }

  if (event.action === 'created' && !snap) {
    return { status: 'created', changed: Object.keys(event.snapshot.fields), previous: null, updated: event.snapshot.fields, labels: event.snapshot.labels, outOfOrder: false, writeSnapshot: true };
  }

  if (!snap || snap.deleted) {
    return { status: 'no_baseline', changed: [], previous: null, updated: event.snapshot.fields, labels: event.snapshot.labels, outOfOrder: false, writeSnapshot: true };
  }

  const d = diffSnapshots(prev.fields, event.snapshot.fields);
  return {
    status: d.changed.length ? 'computed' : 'no_changes',
    changed: d.changed,
    previous: d.previous,
    updated: d.updated,
    labels: { ...prev.labels, ...event.snapshot.labels },
    outOfOrder: false,
    writeSnapshot: true,
  };
}

const short = (v) => {
  if (v == null || v === '') return '∅';
  const s = String(v);
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
};

const NOUN = { product: 'Product', collection: 'Collection', discount: 'Discount', theme: 'Theme' };

export function describe(event, change, actorLabel) {
  const noun = NOUN[event.resourceType] ?? event.resourceType;
  const name = event.resourceName ?? change.resourceName;
  const named = name ? `${noun} “${name}”` : `${noun} ${event.resourceId?.split('/').pop() ?? ''}`.trim();

  if (event.source === 'ci_deployment') {
    const m = event.metadata;
    const ok = event.action === 'deployed';
    return `${named} ${ok ? 'deployed' : 'deployment FAILED'} from ${m.repository ?? 'repo'}@${m.branch ?? '?'} (${m.commit_sha}) via ${event.deployment.provider}${m.files_changed_count != null ? ` – ${m.files_changed_count} file(s)` : ''}`;
  }
  if (event.isDelete) return `${named} deleted${name ? '' : ' (name unknown – not supplied by Shopify on delete)'}`;
  if (change.status === 'created') return `${named} created`;
  if (event.action === 'published') return `${named} published as the live theme`;
  if (change.status === 'computed') {
    const parts = change.changed.slice(0, 3).map((k) => `${change.labels[k] ?? k}: ${short(change.previous[k])} → ${short(change.updated[k])}`);
    const more = change.changed.length > 3 ? ` (+${change.changed.length - 3} more)` : '';
    return `${named} updated – ${parts.join('; ')}${more}`;
  }
  if (change.status === 'no_changes') return `${named} updated (no tracked fields changed)`;
  if (change.status === 'out_of_order') return `${named} updated (late delivery of an older version)`;
  return `${named} ${event.action}${change.status === 'no_baseline' ? ' (previous values unknown)' : ''}`;
}
