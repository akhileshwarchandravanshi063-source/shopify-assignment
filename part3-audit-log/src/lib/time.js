/** UTC storage, IST presentation. */
const IST = 'Asia/Kolkata';

const fmt = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST,
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function toUtcIso(value) {
  if (value == null || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** "27 Nov 2026, 19:43:05 IST" */
export function formatIst(utcIso) {
  if (!utcIso) return null;
  return `${fmt.format(new Date(utcIso))} IST`;
}

/**
 * Parse a filter bound. Accepts full ISO with offset/Z, or a naive
 * "YYYY-MM-DDTHH:mm" (from <input type=datetime-local>) interpreted as IST.
 */
export function parseFilterTime(value) {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return toUtcIso(`${value}${value.length === 16 ? ':00' : ''}+05:30`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return toUtcIso(`${value}T00:00:00+05:30`);
  return toUtcIso(value);
}
