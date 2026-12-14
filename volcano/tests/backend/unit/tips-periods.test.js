'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { percentTipCents, breakdown, PRESET_PERCENTS } = require('../../../functions/_shared/backend/tips');
const { resolvePeriod, localMidnight, parseDate } = require('../../../functions/_shared/backend/periods');
const { conceptPattern } = require('../../../functions/_shared/backend/services/sales');
const { saleView, merchantView } = require('../../../functions/_shared/backend/views');

const fail = (f, r) => { throw new Error(`${f}: ${r}`); };
const iso = (ms) => new Date(ms).toISOString();

test('tips: presets and input guards', () => {
  assert.deepEqual(PRESET_PERCENTS, [10, 15, 20]);
  assert.throws(() => percentTipCents(100, 0), RangeError);
  assert.throws(() => percentTipCents(100, 12.5), RangeError);
  assert.throws(() => percentTipCents(1.5, 1000), RangeError);
  assert.throws(() => percentTipCents(-1, 1000), RangeError);
  assert.throws(() => breakdown(100, { mode: 'amount', amountCents: 0 }), RangeError);
  assert.throws(() => breakdown(100, { mode: 'amount', amountCents: 2.5 }), RangeError);
  assert.throws(() => breakdown(100, { mode: 'gift' }), RangeError);
});

test('tips: percent of SUBTOTAL in basis points, integer centavos, round half up (mirrors sales_tip_math_chk)', () => {
  const cases = [
    // subtotal, basis points, tip
    [15000, 1500, 2250],
    [333, 1500, 50], // 49.95 → 50
    [1, 1000, 0], // 0.1 → 0
    [5, 1000, 1], // 0.5 → 1 (half up)
    [4, 1000, 0],
    [10, 1500, 2], // 1.5 → 2
    [12345, 2000, 2469],
    [10000, 1250, 1250], // custom 12.5 %
    [999, 1275, 127], // 127.3725 → 127
    [200, 1, 0], // 0.01 % → 0.02 → 0
    [5000, 1, 1], // 0.5 → 1
    [9999999, 2000, 2000000],
    [9999999, 2147483647, 2147483432252], // no overflow (BigInt)
  ];
  for (const [sub, bp, tip] of cases) assert.equal(percentTipCents(sub, bp), tip, `${sub} @ ${bp}bp`);
  // Exhaustive agreement with exact integer half-up rounding.
  for (let sub = 1; sub <= 1500; sub += 1) {
    for (const bp of [1000, 1500, 2000, 1250, 333, 1]) {
      const num = sub * bp;
      const expected = Math.floor(num / 10000) + (num % 10000 >= 5000 ? 1 : 0);
      assert.equal(percentTipCents(sub, bp), expected, `${sub} @ ${bp}`);
    }
  }
});

test('tips: breakdown never compounds (percent applies to subtotal only)', () => {
  assert.deepEqual(breakdown(18500, { mode: 'percent', basisPoints: 1000 }), { subtotalCents: 18500, mode: 'percent', basisPoints: 1000, tipCents: 1850, totalCents: 20350 });
  assert.deepEqual(breakdown(18500, { mode: 'amount', amountCents: 2500 }), { subtotalCents: 18500, mode: 'amount', basisPoints: null, tipCents: 2500, totalCents: 21000 });
  assert.deepEqual(breakdown(18500, { mode: 'none' }), { subtotalCents: 18500, mode: 'none', basisPoints: null, tipCents: 0, totalCents: 18500 });
  assert.deepEqual(breakdown(18500, null).tipCents, 0);
});

test('periods: Mexico City day bounds are local midnights', () => {
  const r = resolvePeriod({ kind: 'day', date: '2026-11-20', timeZone: 'America/Mexico_City' }, fail);
  assert.equal(iso(r.fromMs), '2026-11-20T06:00:00.000Z');
  assert.equal(iso(r.toMs), '2026-11-21T06:00:00.000Z');
  assert.equal(r.date, '2026-11-20');
});

test('periods: week defaults to Monday start; Sunday optional', () => {
  // 2026-11-20 is a Friday.
  const mon = resolvePeriod({ kind: 'week', date: '2026-11-20', timeZone: 'America/Mexico_City' }, fail);
  assert.equal(mon.date, '2026-11-16');
  assert.equal(iso(mon.fromMs), '2026-11-16T06:00:00.000Z');
  assert.equal(iso(mon.toMs), '2026-11-23T06:00:00.000Z');
  const sun = resolvePeriod({ kind: 'week', date: '2026-11-20', timeZone: 'America/Mexico_City', weekStart: 'sunday' }, fail);
  assert.equal(sun.date, '2026-11-15');
  // A Monday itself starts its own week.
  assert.equal(resolvePeriod({ kind: 'week', date: '2026-11-16', timeZone: 'UTC' }, fail).date, '2026-11-16');
  // Sunday with Monday start belongs to the previous Monday.
  assert.equal(resolvePeriod({ kind: 'week', date: '2026-11-22', timeZone: 'UTC' }, fail).date, '2026-11-16');
});

test('periods: DST zones produce 23/25 hour days at the transitions', () => {
  const spring = resolvePeriod({ kind: 'day', date: '2026-03-08', timeZone: 'America/New_York' }, fail);
  assert.equal(iso(spring.fromMs), '2026-03-08T05:00:00.000Z');
  assert.equal((spring.toMs - spring.fromMs) / 3600000, 23);
  const fall = resolvePeriod({ kind: 'day', date: '2026-11-01', timeZone: 'America/New_York' }, fail);
  assert.equal((fall.toMs - fall.fromMs) / 3600000, 25);
  // Tijuana (border zone, still observes DST) vs Mexico City (no DST since 2022).
  assert.equal(iso(localMidnight(parseDate('2026-07-01'), 'America/Tijuana')), '2026-07-01T07:00:00.000Z');
  assert.equal(iso(localMidnight(parseDate('2026-07-01'), 'America/Mexico_City')), '2026-07-01T06:00:00.000Z');
});

test('periods: midnight DST transitions (spring-forward at 00:00 and fall-back)', () => {
  // America/Havana springs forward 00:00 -> 01:00 on 2026-03-08 (2026-03-07 stays 24h; 2026-03-08 starts 01:00 local, 23h)
  const havBefore = resolvePeriod({ kind: 'day', date: '2026-03-07', timeZone: 'America/Havana' }, fail);
  assert.equal(iso(havBefore.fromMs), '2026-03-07T05:00:00.000Z');
  assert.equal(iso(havBefore.toMs), '2026-03-08T05:00:00.000Z');
  assert.equal((havBefore.toMs - havBefore.fromMs) / 3600000, 24);

  const havSpring = resolvePeriod({ kind: 'day', date: '2026-03-08', timeZone: 'America/Havana' }, fail);
  assert.equal(iso(havSpring.fromMs), '2026-03-08T05:00:00.000Z');
  assert.equal(iso(havSpring.toMs), '2026-03-09T04:00:00.000Z');
  assert.equal((havSpring.toMs - havSpring.fromMs) / 3600000, 23);

  const havFall = resolvePeriod({ kind: 'day', date: '2026-11-01', timeZone: 'America/Havana' }, fail);
  assert.equal(iso(havFall.fromMs), '2026-11-01T04:00:00.000Z');
  assert.equal(iso(havFall.toMs), '2026-11-02T05:00:00.000Z');
  assert.equal((havFall.toMs - havFall.fromMs) / 3600000, 25);

  // America/Santiago falls back 24:00 -> 23:00 on 2026-04-04 (25h) and springs forward 00:00 -> 01:00 on 2026-09-06 (23h)
  const sclFall = resolvePeriod({ kind: 'day', date: '2026-04-04', timeZone: 'America/Santiago' }, fail);
  assert.equal(iso(sclFall.fromMs), '2026-04-04T03:00:00.000Z');
  assert.equal(iso(sclFall.toMs), '2026-04-05T04:00:00.000Z');
  assert.equal((sclFall.toMs - sclFall.fromMs) / 3600000, 25);

  const sclBefore = resolvePeriod({ kind: 'day', date: '2026-09-05', timeZone: 'America/Santiago' }, fail);
  assert.equal(iso(sclBefore.fromMs), '2026-09-05T04:00:00.000Z');
  assert.equal(iso(sclBefore.toMs), '2026-09-06T04:00:00.000Z');
  assert.equal((sclBefore.toMs - sclBefore.fromMs) / 3600000, 24);

  const sclSpring = resolvePeriod({ kind: 'day', date: '2026-09-06', timeZone: 'America/Santiago' }, fail);
  assert.equal(iso(sclSpring.fromMs), '2026-09-06T04:00:00.000Z');
  assert.equal(iso(sclSpring.toMs), '2026-09-07T03:00:00.000Z');
  assert.equal((sclSpring.toMs - sclSpring.fromMs) / 3600000, 23);

  // Positive-offset 00:00 spring-forward and post-midnight fall-back
  const beiSpring = resolvePeriod({ kind: 'day', date: '2026-03-29', timeZone: 'Asia/Beirut' }, fail);
  assert.equal(iso(beiSpring.fromMs), '2026-03-28T22:00:00.000Z');
  assert.equal((beiSpring.toMs - beiSpring.fromMs) / 3600000, 23);

  const casFall = resolvePeriod({ kind: 'day', date: '2023-03-09', timeZone: 'Antarctica/Casey' }, fail);
  assert.equal(iso(casFall.fromMs), '2023-03-08T13:00:00.000Z');
  assert.equal((casFall.toMs - casFall.fromMs) / 3600000, 27);

  // Weeks ending or starting on a 00:00 spring-forward boundary
  const havWeekEnd = resolvePeriod({ kind: 'week', date: '2026-03-07', timeZone: 'America/Havana', weekStart: 'sunday' }, fail);
  assert.equal(iso(havWeekEnd.toMs), '2026-03-08T05:00:00.000Z');
  assert.equal((havWeekEnd.toMs - havWeekEnd.fromMs) / 3600000, 168);

  const havWeekStart = resolvePeriod({ kind: 'week', date: '2026-03-08', timeZone: 'America/Havana', weekStart: 'sunday' }, fail);
  assert.equal(iso(havWeekStart.fromMs), '2026-03-08T05:00:00.000Z');
  assert.equal((havWeekStart.toMs - havWeekStart.fromMs) / 3600000, 167);
});

test('periods: explicit range validation', () => {
  const r = resolvePeriod({ kind: 'range', from: '2026-11-20T14:30:00-06:00', to: '2026-11-20T18:00:00-06:00' }, fail);
  assert.equal(iso(r.fromMs), '2026-11-20T20:30:00.000Z');
  assert.equal(iso(r.toMs), '2026-11-21T00:00:00.000Z');
  const errs = [];
  const collect = (f, why) => { errs.push(`${f}:${why}`); return null; };
  resolvePeriod({ kind: 'range', from: '2026-11-20T10:00:00Z', to: '2026-11-20T10:00:00Z' }, collect);
  resolvePeriod({ kind: 'range', from: '2026-01-01T00:00:00Z', to: '2026-06-01T00:00:00Z' }, collect);
  resolvePeriod({ kind: 'range', from: 'yesterday', to: '2026-06-01T00:00:00Z' }, collect);
  resolvePeriod({ kind: 'day', date: '2026-02-30', timeZone: 'America/Mexico_City' }, collect);
  resolvePeriod({ kind: 'day', date: '2026-02-03', timeZone: 'Mars/Olympus' }, collect);
  resolvePeriod({ kind: 'month', date: '2026-02-03', timeZone: 'UTC' }, collect);
  assert.deepEqual(errs, [
    'period.to:must be after period.from',
    'period:max span 93 days',
    'period.from:must be an ISO timestamp',
    'period.date:must be YYYY-MM-DD',
    'period.timeZone:must be an IANA time zone',
    'period.kind:one of day, week, range',
  ]);
});

test('concept search strips LIKE metacharacters', () => {
  assert.equal(conceptPattern('  Mesa   4 '), '%Mesa 4%');
  assert.equal(conceptPattern('100%_off\\'), '%100 off%');
  assert.equal(conceptPattern('%%'), null);
  assert.equal(conceptPattern(null), null);
});

test('views: historical sales read as tip 0, subtotal = total; settings default off', () => {
  const base = { id: 's', number: 1, kind: 'quick', status: 'paid', total_cents: 5000, concept: 'x', is_demo: true, payment_issues: [] };
  const legacy = saleView(base, [], null);
  assert.equal(legacy.subtotalCents, 5000);
  assert.equal(legacy.tipCents, 0);
  assert.deepEqual(legacy.tip, { mode: 'none', basisPoints: null });
  const tipped = saleView({ ...base, total_cents: 5750, subtotal_cents: 5000, tip_cents: 750, tip_mode: 'percent', tip_basis_points: 1500 }, [], null);
  assert.deepEqual([tipped.subtotalCents, tipped.tipCents, tipped.totalCents], [5000, 750, 5750]);
  assert.deepEqual(tipped.tip, { mode: 'percent', basisPoints: 1500 });
  assert.deepEqual(merchantView({ id: 'm', full_name: 'A', business_name: 'B', email: 'e' }).settings, { tipsEnabled: false, tipPercents: [10, 15, 20] });
});
