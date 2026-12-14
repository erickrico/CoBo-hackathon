'use strict';

/**
 * Time windows for Ventas (contract §5.2). Boundaries are computed in the
 * merchant's IANA time zone and returned as half-open UTC instants [from, to).
 */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86400000;
const MAX_SPAN_MS = 93 * DAY_MS;

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || tz.length < 1 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Parses YYYY-MM-DD into {y, m, d} (m 1-based), or null if not a real date. */
function parseDate(s) {
  const m = typeof s === 'string' ? DATE_RE.exec(s) : null;
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

/** Offset (ms) of `tz` local time from UTC at instant `ms`. */
function offsetAt(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const v = Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  const asUtc = Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute, v.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

const cmpDate = (a, b) => (a.y - b.y) || (a.m - b.m) || (a.d - b.d);

/** UTC instant (ms) of local midnight (or first instant of the day if 00:00 is skipped) in `tz`. */
function localMidnight({ y, m, d }, tz) {
  const target = { y, m, d };
  const wall = Date.UTC(y, m - 1, d);
  let t = wall - offsetAt(wall, tz);
  t = wall - offsetAt(t, tz); // second pass settles standard & non-midnight DST
  if (cmpDate(localDate(t, tz), target) >= 0 && cmpDate(localDate(t - 1, tz), target) < 0) {
    return t;
  }
  let lo = Math.floor((t - DAY_MS) / 1000);
  let hi = Math.floor((t + DAY_MS) / 1000);
  while (cmpDate(localDate(lo * 1000, tz), target) >= 0) lo -= 86400;
  while (cmpDate(localDate(hi * 1000, tz), target) < 0) hi += 86400;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (cmpDate(localDate(mid * 1000, tz), target) >= 0) hi = mid;
    else lo = mid + 1;
  }
  return lo * 1000;
}

function addDays({ y, m, d }, n) {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** Calendar date (in tz) of instant `ms`. */
function localDate(ms, tz) {
  const off = offsetAt(ms, tz);
  const t = new Date(ms + off);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const fmt = ({ y, m, d }) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/**
 * Resolve a period to [fromMs, toMs).
 * kinds: 'day' (date), 'week' (week containing date; weekStart monday|sunday),
 * 'range' (explicit ISO instants from/to).
 * @returns {{ fromMs: number, toMs: number, kind: string, date?: string, timeZone: string|null }}
 */
function resolvePeriod(p, fail) {
  const kind = p && p.kind;
  if (kind === 'range') {
    const from = Date.parse(p.from);
    const to = Date.parse(p.to);
    if (typeof p.from !== 'string' || Number.isNaN(from)) return fail('period.from', 'must be an ISO timestamp');
    if (typeof p.to !== 'string' || Number.isNaN(to)) return fail('period.to', 'must be an ISO timestamp');
    if (to <= from) return fail('period.to', 'must be after period.from');
    if (to - from > MAX_SPAN_MS) return fail('period', 'max span 93 days');
    const tz = p.timeZone == null ? null : p.timeZone;
    if (tz !== null && !isValidTimeZone(tz)) return fail('period.timeZone', 'must be an IANA time zone');
    return { kind, fromMs: from, toMs: to, timeZone: tz };
  }
  if (kind !== 'day' && kind !== 'week') return fail('period.kind', 'one of day, week, range');
  if (!isValidTimeZone(p.timeZone)) return fail('period.timeZone', 'must be an IANA time zone');
  const date = parseDate(p.date);
  if (!date) return fail('period.date', 'must be YYYY-MM-DD');
  if (kind === 'day') {
    return { kind, date: fmt(date), timeZone: p.timeZone, fromMs: localMidnight(date, p.timeZone), toMs: localMidnight(addDays(date, 1), p.timeZone) };
  }
  const weekStart = p.weekStart == null ? 'monday' : p.weekStart;
  if (weekStart !== 'monday' && weekStart !== 'sunday') return fail('period.weekStart', 'one of monday, sunday');
  const dow = new Date(Date.UTC(date.y, date.m - 1, date.d)).getUTCDay(); // 0 = Sunday
  const back = weekStart === 'monday' ? (dow + 6) % 7 : dow;
  const start = addDays(date, -back);
  return { kind, date: fmt(start), weekStart, timeZone: p.timeZone, fromMs: localMidnight(start, p.timeZone), toMs: localMidnight(addDays(start, 7), p.timeZone) };
}

module.exports = { resolvePeriod, isValidTimeZone, localMidnight, localDate, parseDate, offsetAt, MAX_SPAN_MS };
