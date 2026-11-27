// Master Activity Log dashboard – vanilla JS, no build step.
// All values from the API are rendered with textContent (never innerHTML) to avoid XSS
// from merchant-controlled strings such as product titles.

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
};

const storage = {
  get: () => { try { return sessionStorage.getItem('mal_key'); } catch { return null; } },
  set: (v) => { try { sessionStorage.setItem('mal_key', v); } catch { /* storage unavailable */ } },
  clear: () => { try { sessionStorage.removeItem('mal_key'); } catch { /* ignore */ } },
};
let apiKey = storage.get();
let meta = null;
let storesById = new Map();
let cursorStack = [];
let currentCursor = null;

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { authorization: `Bearer ${apiKey}`, ...(opts.headers || {}) } });
  if (res.status === 401) {
    showLogin('Your key was rejected.');
    throw new Error('unauthorized');
  }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error?.message || res.statusText);
  return res;
}
const getJson = (p) => api(p).then((r) => r.json());

// ---------- login ----------
function showLogin(msg = '') {
  $('#login').hidden = false;
  $('#login-error').textContent = msg;
  $('#api-key').focus();
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  apiKey = $('#api-key').value.trim();
  try {
    await boot();
    storage.set(apiKey);
    $('#login').hidden = true;
  } catch {
    /* showLogin already called */
  }
});
$('#logout').addEventListener('click', () => {
  storage.clear();
  apiKey = null;
  location.reload();
});

// ---------- tabs ----------
document.querySelectorAll('[data-tab]').forEach((btn) =>
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
    document.querySelectorAll('.tab').forEach((t) => (t.hidden = t.id !== `tab-${btn.dataset.tab}`));
    if (btn.dataset.tab === 'stores') loadStores();
    if (btn.dataset.tab === 'deliveries') loadDeliveries();
  }),
);

// ---------- boot ----------
async function boot() {
  meta = await getJson('/api/meta');
  $('#whoami').textContent = `${meta.user.name} · ${meta.user.role}`;
  document.querySelectorAll('[data-admin]').forEach((n) => (n.hidden = meta.user.role !== 'admin'));
  const f = $('#filters');
  const fill = (name, entries) => {
    const sel = f.elements[name];
    sel.length = 1;
    for (const [value, label] of entries) sel.append(el('option', { value }, label));
  };
  fill('category', Object.entries(meta.categories).filter(([k]) => meta.implemented_categories.includes(k)));
  fill('action', meta.actions.map((a) => [a, a]));
  fill('actor_type', Object.entries(meta.actor_types));
  const stores = await getJson('/api/stores');
  storesById = new Map(stores.data.map((s) => [s.id, s]));
  fill('store_id', stores.data.map((s) => [s.id, `${s.store_name} (${s.shop_domain})`]));
  readFiltersFromUrl();
  await refresh();
  connectStream();
}

// ---------- filters ----------
function filterParams() {
  const p = new URLSearchParams();
  for (const [k, v] of new FormData($('#filters'))) if (v) p.set(k, v);
  return p;
}
function readFiltersFromUrl() {
  const p = new URLSearchParams(location.search);
  for (const [k, v] of p) if ($('#filters').elements[k]) $('#filters').elements[k].value = v;
}
$('#filters').addEventListener('submit', (e) => {
  e.preventDefault();
  cursorStack = [];
  currentCursor = null;
  history.replaceState(null, '', `?${filterParams()}`);
  refresh();
});
$('#reset').addEventListener('click', () => {
  $('#filters').reset();
  history.replaceState(null, '', location.pathname);
  cursorStack = [];
  currentCursor = null;
  refresh();
});
$('#export').addEventListener('click', async () => {
  const res = await api(`/api/activities/export?${filterParams()}`);
  const blob = await res.blob();
  const a = el('a', { href: URL.createObjectURL(blob), download: `activity-log-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
});
$('#next').addEventListener('click', () => {
  cursorStack.push(currentCursor);
  currentCursor = $('#next').dataset.cursor;
  loadActivities();
});
$('#prev').addEventListener('click', () => {
  currentCursor = cursorStack.pop() ?? null;
  loadActivities();
});

async function refresh() {
  await Promise.all([loadSummary(), loadActivities()]);
}

// ---------- summary ----------
async function loadSummary() {
  const { data } = await getJson(`/api/activities/summary?${filterParams()}`);
  const pct = data.total ? Math.round((data.unknown_actor / data.total) * 100) : 0;
  const cards = [
    ['Matching activities', data.total],
    ['Last 24 h', data.last_24h],
    ['Actor not supplied', `${data.unknown_actor} (${pct}%)`, data.unknown_actor ? 'warn' : ''],
    ['Out-of-order arrivals', data.out_of_order, data.out_of_order ? 'warn' : ''],
    ['Avg. ingestion delay', data.avg_ingestion_delay_seconds == null ? '–' : humanDelay(data.avg_ingestion_delay_seconds)],
  ];
  if (data.dead_letter_deliveries != null) cards.push(['Dead-letter deliveries', data.dead_letter_deliveries, data.dead_letter_deliveries ? 'bad' : '']);
  $('#summary').replaceChildren(...cards.map(([label, value, tone]) => el('div', { class: `card ${tone ? `card--${tone}` : ''}` }, el('div', { class: 'card__label' }, label), el('div', { class: 'card__value' }, value))));
}
const humanDelay = (s) => (Math.abs(s) < 120 ? `${s}s` : Math.abs(s) < 7200 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

// ---------- activity table ----------
function actorBadge(actor) {
  return el('span', { class: `badge badge--${actor.type}`, title: `Attribution source: ${actor.source}` }, actor.attribution_missing ? 'Unknown' : actor.name);
}

function row(a, isNew = false) {
  const tr = el(
    'tr',
    { tabindex: '0', class: isNew ? 'new' : null, onclick: () => openDetail(a.id), onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), openDetail(a.id)) },
    el('td', { class: 'nowrap' }, a.event_timestamp_ist.replace(' IST', ''), a.is_out_of_order ? el('div', {}, el('span', { class: 'badge badge--ooo', title: 'Arrived after a newer version' }, 'late')) : null),
    el('td', {}, a.store.name, el('div', { class: 'muted small' }, a.store.domain)),
    el('td', { class: 'nowrap' }, a.category_label),
    el('td', {}, el('span', { class: `badge badge--${a.action}` }, a.action)),
    el('td', {}, a.resource.name ?? el('span', { class: 'muted' }, '(name unknown)'), el('div', { class: 'mono muted' }, a.resource.id?.replace('gid://shopify/', '') ?? '')),
    el('td', { class: 'desc' }, a.description),
    el('td', {}, actorBadge(a.actor), a.actor.attribution_missing ? null : el('div', { class: 'muted small' }, a.actor.type_label)),
    el('td', { class: 'small' }, a.source === 'ci_deployment' ? 'CI/CD' : 'Shopify webhook', el('div', { class: 'muted' }, a.surface)),
  );
  return tr;
}

async function loadActivities() {
  const p = filterParams();
  p.set('limit', '25');
  if (currentCursor) p.set('cursor', currentCursor);
  const { data, page } = await getJson(`/api/activities?${p}`);
  $('#rows').replaceChildren(...(data.length ? data.map((a) => row(a)) : [el('tr', {}, el('td', { colspan: 8, class: 'empty' }, 'No activity matches these filters.'))]));
  const start = cursorStack.length * page.limit;
  $('#result-count').textContent = page.total_matching ? `Showing ${start + 1}–${start + data.length} of ${page.total_matching}` : '';
  $('#next').disabled = !page.next_cursor;
  $('#next').dataset.cursor = page.next_cursor ?? '';
  $('#prev').disabled = cursorStack.length === 0;
}

// ---------- detail drawer ----------
function fmtVal(v) {
  if (v == null || v === '') return el('span', { class: 'muted' }, '∅ (empty)');
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

async function openDetail(id) {
  const { data: a } = await getJson(`/api/activities/${id}`);
  $('#drawer-title').textContent = `Activity #${a.id}`;
  const kv = (pairs) => el('dl', { class: 'kv' }, pairs.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v ?? el('span', { class: 'muted' }, '–'))]));

  const body = [
    el('p', {}, a.description),
    kv([
      ['Store', `${a.store.name} (${a.store.domain})`],
      ['Category / action', `${a.category_label} · ${a.action}`],
      ['Resource', el('span', {}, a.resource.name ?? 'name unknown', ' ', el('span', { class: 'mono muted' }, a.resource.id ?? ''))],
      ['Actor', el('span', {}, actorBadge(a.actor), ' ', a.actor.attribution_missing ? 'Unknown / not supplied by event source' : `${a.actor.name} (${a.actor.type_label})`)],
      ['Actor ID', a.actor.id],
      ['Attribution source', a.actor.source],
      ['Source / surface', `${a.source} · ${a.surface}`],
      ['Event time (IST)', `${a.event_timestamp_ist}  (UTC ${a.event_timestamp_utc}; from ${a.event_time_source})`],
      ['Ingested (IST)', `${a.received_at_ist}  (UTC ${a.received_at_utc}; delay ${humanDelay(a.ingestion_delay_seconds)})`],
      ['Processed (IST)', a.processed_at_ist],
    ]),
  ];
  if (a.actor.attribution_missing) {
    body.push(el('div', { class: 'note' }, 'The event source did not identify who made this change. The system does not assume the store owner or any staff member. See docs: Shopify Events / activity data can supplement attribution where Shopify exposes it.'));
  }
  if (a.is_out_of_order) body.push(el('div', { class: 'note' }, 'Out-of-order delivery: an older version arrived after a newer one was already recorded. Kept for the audit trail; current state was not rolled back.'));

  body.push(el('h3', {}, 'Changes'));
  if (a.diff_note) body.push(el('div', { class: `note ${a.diff_status === 'computed' || a.diff_status === 'created' ? 'note--info' : ''}` }, a.diff_note));

  if (a.diff_status === 'supplied_by_source') {
    body.push(el('ul', {}, a.changed_fields.map((f) => el('li', { class: 'mono' }, f))));
  } else if (a.previous_values || a.updated_values) {
    const keys = [...new Set([...Object.keys(a.previous_values || {}), ...Object.keys(a.updated_values || {})])];
    const focus = a.changed_fields.length && a.diff_status === 'computed' ? keys.filter((k) => a.changed_fields.includes(k)) : keys;
    const labelOf = (k) => a.updated_values?.[k]?.label ?? a.previous_values?.[k]?.label ?? k;
    body.push(
      el(
        'table',
        { class: 'diff' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Field'), el('th', {}, 'Before'), el('th', {}, 'After'))),
        el(
          'tbody',
          {},
          focus.map((k) =>
            el(
              'tr',
              {},
              el('td', {}, labelOf(k)),
              el('td', { class: 'before' }, a.previous_values ? fmtVal(a.previous_values[k]?.value) : el('span', { class: 'muted' }, 'not available')),
              el('td', { class: 'after' }, a.updated_values ? fmtVal(a.updated_values[k]?.value) : el('span', { class: 'muted' }, a.action === 'deleted' ? '(deleted)' : 'not available')),
            ),
          ),
        ),
      ),
    );
  } else {
    body.push(el('p', { class: 'muted' }, 'No field values available for this event.'));
  }

  if (a.metadata && Object.keys(a.metadata).length) {
    body.push(el('h3', {}, 'Metadata'));
    body.push(kv(Object.entries(a.metadata).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)])));
  }
  if (a.delivery) {
    body.push(el('h3', {}, 'Delivery'));
    body.push(
      kv([
        ['Topic', a.delivery.topic],
        ['Webhook / delivery ID', el('span', { class: 'mono' }, a.delivery.delivery_id)],
        ['Event ID', el('span', { class: 'mono' }, a.delivery.event_id ?? '–')],
        ['API version', a.delivery.api_version],
        ['Triggered at (IST)', a.delivery.triggered_at_ist],
        ['Attempts / status', `${a.delivery.attempts} · ${a.delivery.processing_status}`],
        ['Payload SHA-256', el('span', { class: 'mono' }, a.delivery.payload_sha256.slice(0, 16) + '…')],
        ['Raw payload retained', a.delivery.payload_retained ? 'yes' : 'no (purged by retention policy)'],
      ]),
    );
  }
  $('#drawer-body').replaceChildren(...body);
  $('#drawer').hidden = false;
  $('#drawer-close').focus();
}
const closeDrawer = () => ($('#drawer').hidden = true);
$('#drawer-close').addEventListener('click', closeDrawer);
$('#drawer').addEventListener('click', (e) => e.target.id === 'drawer' && closeDrawer());
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeDrawer());

// ---------- stores ----------
async function loadStores() {
  const { data, required_scopes } = await getJson('/api/stores');
  $('#store-rows').replaceChildren(
    ...data.map((s) =>
      el(
        'tr',
        {},
        el('td', {}, s.store_name),
        el('td', { class: 'mono' }, s.shop_domain),
        el('td', {}, el('span', { class: `badge badge--${s.installation_status === 'connected' ? 'processed' : 'dead'}` }, s.installation_status)),
        el('td', {}, s.auth_mode),
        el('td', { class: 'mono small' }, s.has_credentials ? 'encrypted at rest' : s.auth_mode === 'demo' ? 'none (demo)' : 'none'),
        el('td', {}, String(s.webhook_subscriptions)),
        el('td', { class: 'nowrap' }, fmtIst(s.connected_at)),
        el('td', { class: 'nowrap' }, fmtIst(s.last_event_at)),
      ),
    ),
  );
  $('#scope-note').textContent = `Required Admin API scopes: ${required_scopes.join(', ')}. ${meta.user.role === 'admin' ? 'You can see all stores.' : 'You only see stores granted to your key.'}`;
}
const fmtIst = (iso) => (iso ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'medium', hour12: false }).format(new Date(iso)) : '–');

// ---------- deliveries / DLQ ----------
$('#delivery-status').addEventListener('change', loadDeliveries);
async function loadDeliveries() {
  const status = $('#delivery-status').value;
  const { data, counts } = await getJson(`/api/deliveries${status ? `?status=${status}` : ''}`);
  $('#delivery-counts').replaceChildren(
    ...['queued', 'retry', 'processed', 'duplicate', 'dead'].map((k) => el('div', { class: `card ${k === 'dead' && counts[k] ? 'card--bad' : ''}` }, el('div', { class: 'card__label' }, k), el('div', { class: 'card__value' }, counts[k] ?? 0))),
  );
  $('#delivery-rows').replaceChildren(
    ...(data.length
      ? data.map((d) =>
          el(
            'tr',
            {},
            el('td', {}, String(d.id)),
            el('td', { class: 'nowrap' }, d.received_at_ist),
            el('td', { class: 'mono small' }, d.shop_domain),
            el('td', {}, d.topic),
            el('td', {}, el('span', { class: `badge badge--${d.processing_status}` }, d.processing_status)),
            el('td', {}, String(d.attempts)),
            el('td', { class: 'small' }, d.last_error ?? ''),
            el('td', {}, d.processing_status === 'dead' ? el('button', { class: 'secondary', onclick: () => replay(d.id) }, 'Replay') : null),
          ),
        )
      : [el('tr', {}, el('td', { colspan: 8, class: 'empty' }, 'Nothing here.'))]),
  );
}
async function replay(id) {
  await api(`/api/deliveries/${id}/replay`, { method: 'POST' });
  setTimeout(loadDeliveries, 600);
}

// ---------- live updates (SSE over fetch so the API key stays in a header) ----------
async function connectStream() {
  try {
    const res = await api('/api/stream');
    $('#live').classList.add('on');
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      const parts = buf.split('\n\n');
      buf = parts.pop();
      for (const part of parts) if (part.startsWith('event: activity')) onLiveActivity(JSON.parse(part.split('data: ')[1]));
    }
  } catch {
    /* fall through to reconnect */
  }
  $('#live').classList.remove('on');
  setTimeout(connectStream, 3000);
}
async function onLiveActivity(evt) {
  // Only auto-insert on the first page with no filters that could exclude it; otherwise just refresh counts.
  loadSummary();
  if (currentCursor || [...filterParams().keys()].length) return;
  const { data } = await getJson(`/api/activities?limit=1`);
  if (data[0]?.id === evt.id) $('#rows').prepend(row(data[0], true));
}

// ---------- start ----------
if (apiKey) boot().catch(() => showLogin());
else showLogin();
