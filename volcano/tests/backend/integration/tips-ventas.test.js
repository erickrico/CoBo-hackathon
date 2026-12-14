'use strict';

/**
 * v0.6 propinas + Ventas reporting (contract §3.2, §5.1, §5.2) against a
 * throwaway Postgres with every migration and the demo Pey client. No cloud,
 * no live Pey, no money.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { startDb, makeDeps, sharedDemoPey, clock, rpcEvent, newUser, key, parse } = require('../support/harness');
const { userHandler } = require('../../../functions/_shared/backend/http');
const merchant = require('../../../functions/_shared/backend/services/merchant');
const catalog = require('../../../functions/_shared/backend/services/catalog');
const sales = require('../../../functions/_shared/backend/services/sales');
const jobs = require('../../../functions/_shared/backend/services/jobs');
const categories = require('../../../functions/_shared/backend/services/categories');

let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });

function api(deps) {
  const wrap = (name, fn) => {
    const h = userHandler(name, fn, { getDeps: () => deps });
    return async (userId, payload) => parse(await h(rpcEvent(userId, payload)));
  };
  return {
    me: wrap('merchant-me', merchant.getMe),
    profile: wrap('merchant-profile-upsert', merchant.upsertProfile),
    settings: wrap('merchant-settings-update', merchant.updateSettings),
    bank: wrap('bank-account-submit', merchant.submitBankAccount),
    pupsert: wrap('products-upsert', catalog.upsertProduct),
    create: wrap('sales-create', sales.createSale),
    get: wrap('sales-get', sales.getSale),
    list: wrap('sales-list', sales.listSales),
    report: wrap('sales-report', sales.reportSales),
  };
}

const PROFILE = { fullName: 'Ana López', businessName: 'Tacos Ana', email: 'ana@example.com' };
let clabeSeq = 0;
function freshClabe() {
  const body = `0121801${String(process.pid % 1000).padStart(3, '0')}${String((clabeSeq += 1)).padStart(7, '0')}`;
  const w = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += (Number(body[i]) * w[i % 3]) % 10;
  return body + ((10 - (sum % 10)) % 10);
}

async function activeMerchant() {
  const now = clock();
  const pey = sharedDemoPey();
  const deps = makeDeps(env.pool, { pey, now });
  const a = api(deps);
  const user = newUser();
  assert.equal((await a.profile(user, PROFILE)).status, 200);
  assert.equal((await a.bank(user, { holderName: 'Ana López', clabe: freshClabe(), entity: 'PERSON', ownershipConfirmed: true, idempotencyKey: key() })).status, 200);
  const peyId = (await env.pool.query('SELECT pey_bank_account_id FROM bank_accounts WHERE user_id = $1', [user])).rows[0].pey_bank_account_id;
  pey.demoControls.activateAccount(peyId);
  now.advance(31000);
  assert.equal((await a.me(user, {})).body.activation.state, 'active');
  return { user, a, deps, pey, now };
}

const qrIdOf = async (saleId) => (await env.pool.query('SELECT pey_qr_id FROM charges WHERE sale_id = $1', [saleId])).rows[0].pey_qr_id;

test('category snapshot checkout retry retains original categories, money and stock after catalog edits', async () => {
  const ctx = await activeMerchant(); const {user,a,deps} = ctx;
  await a.settings(user, {tipsEnabled:true});
  const cat = (await categories.upsertCategory({deps,auth:{userId:user},input:{name:'Bebidas',icon:'coffee'}})).category;
  const food = (await categories.upsertCategory({deps,auth:{userId:user},input:{name:'Comida',icon:'taco'}})).category;
  const p = (await a.pupsert(user,{name:'Agua',priceCents:10000,icon:'coffee',categoryId:cat.id,trackStock:true,stockQuantity:10})).body.product;
  const q = (await a.pupsert(user,{name:'Comida',priceCents:20000,icon:'taco',categoryId:food.id})).body.product;
  const input = {idempotencyKey:key(),kind:'itemized',items:[{productId:p.id,quantity:1},{productId:q.id,quantity:1}],tip:amt(4500)};
  const r = await a.create(user,input); assert.equal(r.status,200);
  const sale = r.body.sale;
  assert.deepEqual(sale.items.map((i)=>[i.categoryId,i.categoryName,i.categorySnapshotVersion,i.lineTotalCents]),[[cat.id,'Bebidas',1,10000],[food.id,'Comida',1,20000]]);
  assert.deepEqual(money(sale),[30000,4500,34500]);
  await a.pupsert(user,{...p,categoryId:null,priceCents:12000});
  await categories.upsertCategory({deps,auth:{userId:user},input:{id:cat.id,name:'Renamed'}});
  await categories.archiveCategory({deps,auth:{userId:user},input:{id:cat.id}});
  const retry = (await a.create(user,input)).body.sale;
  assert.equal(retry.id,sale.id); assert.deepEqual(retry.items,sale.items); assert.deepEqual(money(retry),money(sale));
  await pay(ctx,sale.id); await jobs.runReconciliation(deps);
  assert.equal((await env.pool.query('SELECT stock_quantity FROM products WHERE id=$1',[p.id])).rows[0].stock_quantity,9);
});

test('D06 mean uses complete paid tipped cohort, includes fixed tips, final-only rounding and no page bias', async () => {
  const ctx = await activeMerchant(); const {user,a} = ctx;
  await a.settings(user,{tipsEnabled:true});
  const mk = async (subtotal,tip,paid=true,concept='D06') => {
    const sale = (await a.create(user,{idempotencyKey:key(),kind:'quick',amountCents:subtotal,tip,concept})).body.sale;
    if(paid) await pay(ctx,sale.id);
    await setCreated(sale.id,'2026-11-20T18:00:00Z'); return sale;
  };
  await mk(10000,amt(2500)); await mk(20000,pct(15)); await mk(10000,undefined);
  await mk(10000,amt(9000),false);
  const period = {kind:'day',date:'2026-11-20',timeZone:'America/Mexico_City'};
  const r = await a.report(user,{period,limit:1});
  assert.equal(r.body.sales.length,1); assert.equal(r.body.summary.paid.count,3);
  assert.deepEqual(r.body.summary.tips,{paidSalesWithTip:2,tipCents:5500,averageTipBasisPoints:2000,averageTipSampleCount:2});
  assert.equal((await a.report(user,{period,tip:'without_tip'})).body.summary.tips.averageTipBasisPoints,null);
  await mk(20000,amt(2001),true,'Half'); // 1000.5 basis points, rounds up only at final mean
  assert.equal((await a.report(user,{period,concept:'Half'})).body.summary.tips.averageTipBasisPoints,1001);
  await mk(30000,amt(3001),true,'Final'); // 1000.3333
  await mk(30000,amt(3002),true,'Final'); // 1000.6667; mean = 1000.5 => 1001, not 1000
  assert.equal((await a.report(user,{period,concept:'Final'})).body.summary.tips.averageTipBasisPoints,1001);
});

test('D06 mean is null at report scan cap and is complete across multiple summary pages', async () => {
  const {user,a} = await activeMerchant();
  const seed = (await a.create(user,{idempotencyKey:key(),kind:'quick',amountCents:100})).body.sale;
  const row = (await env.pool.query('SELECT merchant_id,bank_account_id,pey_bank_account_id FROM sales WHERE id=$1',[seed.id])).rows[0];
  await env.pool.query(`INSERT INTO sales(user_id,merchant_id,kind,total_cents,subtotal_cents,tip_cents,tip_mode,concept,idempotency_key,request_hash,bank_account_id,pey_bank_account_id,is_demo,created_at)
    SELECT $1,$2,'quick',110,100,10,'amount','Cap',gen_random_uuid(),'h',$3,$4,TRUE,'2026-11-20T18:00:00Z' FROM generate_series(1,20001)`,[user,row.merchant_id,row.bank_account_id,row.pey_bank_account_id]);
  await env.pool.query("UPDATE sales SET status='awaiting_payment' WHERE user_id=$1 AND concept='Cap'",[user]);
  await env.pool.query("UPDATE sales SET status='paid' WHERE user_id=$1 AND concept='Cap'",[user]);
  const period={kind:'day',date:'2026-11-20',timeZone:'America/Mexico_City'};
  const partial = (await a.report(user,{period,concept:'Cap',limit:1})).body.summary;
  assert.equal(partial.complete,false); assert.equal(partial.tips.averageTipBasisPoints,null); assert.equal(partial.tips.averageTipSampleCount,20000);
  // Changing a nonfinancial search label creates a complete 1,204-row cohort.
  await env.pool.query("UPDATE sales SET concept='Complete' WHERE id IN (SELECT id FROM sales WHERE user_id=$1 AND concept='Cap' ORDER BY number LIMIT 1204)",[user]);
  const complete = (await a.report(user,{period,concept:'Complete',limit:1})).body.summary;
  assert.equal(complete.complete,true); assert.equal(complete.tips.averageTipBasisPoints,1000); assert.equal(complete.tips.averageTipSampleCount,1204);
});
const chargeAmount = async (saleId) => (await env.pool.query('SELECT amount_cents FROM charges WHERE sale_id = $1', [saleId])).rows[0].amount_cents;
const setCreated = (saleId, at) => env.pool.query('UPDATE sales SET created_at = $2 WHERE id = $1', [saleId, at]);

async function pay(ctx, saleId) {
  ctx.pey.demoControls.simulatePayment(await qrIdOf(saleId));
  ctx.now.advance(3000);
  const r = await ctx.a.get(ctx.user, { saleId });
  assert.equal(r.body.sale.status, 'paid');
  return r.body.sale;
}

// ---------------------------------------------------------------- settings

test('settings: tips are off by default, toggled explicitly, survive profile edits', async () => {
  const now = clock();
  const a = api(makeDeps(env.pool, { pey: sharedDemoPey(), now }));
  const user = newUser();
  let r = await a.settings(user, { tipsEnabled: true });
  assert.equal(r.body.error.code, 'PROFILE_REQUIRED');
  await a.profile(user, PROFILE);
  r = await a.me(user, {});
  assert.deepEqual(r.body.merchant.settings, { tipsEnabled: false, tipPercents: [10, 15, 20] });
  r = await a.settings(user, {});
  assert.equal(r.body.error.details.fields.tipsEnabled, 'required');
  r = await a.settings(user, { tipsEnabled: 'yes' });
  assert.equal(r.status, 400);
  r = await a.settings(user, { tipsEnabled: true });
  assert.equal(r.body.merchant.settings.tipsEnabled, true);
  await a.profile(user, { ...PROFILE, businessName: 'Tacos Ana 2' });
  assert.equal((await a.me(user, {})).body.merchant.settings.tipsEnabled, true, 'profile upsert never resets settings');
  r = await a.settings(user, { tipsEnabled: false });
  assert.equal(r.body.merchant.settings.tipsEnabled, false);
});

// ---------------------------------------------------------------- create with tip

const pct = (p) => ({ mode: 'percent', basisPoints: p * 100 });
const amt = (c) => ({ mode: 'amount', amountCents: c });
const money = (s) => [s.subtotalCents, s.tipCents, s.totalCents];

test('quick charge with preset tip: server math, QR amount = total, idempotent, paid with breakdown', async () => {
  const ctx = await activeMerchant();
  const { user, a } = ctx;
  let r = await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 15000, tip: pct(15) });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'TIPS_DISABLED');
  r = await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 15000, tip: amt(500) });
  assert.equal(r.body.error.code, 'TIPS_DISABLED', 'custom tips are gated too');
  assert.equal((await env.pool.query('SELECT count(*)::int n FROM sales WHERE user_id = $1', [user])).rows[0].n, 0, 'refused before persisting');

  await a.settings(user, { tipsEnabled: true });
  const k = key();
  const body = { idempotencyKey: k, kind: 'quick', amountCents: 15000, concept: 'Mesa 4', tip: pct(15) };
  r = await a.create(user, body);
  assert.equal(r.status, 200);
  const sale = r.body.sale;
  assert.deepEqual(money(sale), [15000, 2250, 17250]);
  assert.deepEqual(sale.tip, { mode: 'percent', basisPoints: 1500 });
  assert.equal(await chargeAmount(sale.id), 17250, 'the QR is issued for subtotal + tip');
  assert.equal(sale.items.length, 0, 'tip is not an item line');

  // Safe retries: same key + body → same sale; any tip change → conflict.
  r = await a.create(user, { ...body, tip: { basisPoints: 1500, mode: 'percent' } });
  assert.equal(r.body.sale.id, sale.id, 'key order inside tip does not matter');
  for (const tip of [pct(10), amt(2250), { mode: 'none' }, undefined]) {
    r = await a.create(user, { ...body, tip });
    assert.equal(r.body.error.code, 'IDEMPOTENCY_CONFLICT', JSON.stringify(tip));
  }
  // Disabling tips later does not break a retry of an already-created sale.
  await a.settings(user, { tipsEnabled: false });
  r = await a.create(user, body);
  assert.equal(r.body.sale.id, sale.id);
  await a.settings(user, { tipsEnabled: true });

  const paid = await pay(ctx, sale.id);
  assert.deepEqual(money(paid), [15000, 2250, 17250]);
  const p = await env.pool.query('SELECT base_amount_cents, disposition FROM payments WHERE sale_id = $1', [sale.id]);
  assert.deepEqual(p.rows, [{ base_amount_cents: 17250, disposition: 'applied' }]);
});

test('custom tips: amount and percent, on the subtotal only, with strict validation', async () => {
  const { user, a } = await activeMerchant();
  await a.settings(user, { tipsEnabled: true });
  const mk = (amountCents, tip) => a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents, tip });

  let r = await mk(18500, amt(2550));
  assert.deepEqual(money(r.body.sale), [18500, 2550, 21050]);
  assert.deepEqual(r.body.sale.tip, { mode: 'amount', basisPoints: null });
  r = await mk(18500, { mode: 'percent', basisPoints: 1250 }); // 12.5 %
  assert.deepEqual(money(r.body.sale), [18500, 2313, 20813], '2312.5 → 2313, computed on the subtotal');
  r = await mk(999, { mode: 'percent', basisPoints: 1 }); // 0.01 % rounds to 0
  assert.deepEqual(money(r.body.sale), [999, 0, 999]);
  assert.deepEqual(r.body.sale.tip, { mode: 'percent', basisPoints: 1 });
  r = await mk(1000, { mode: 'none' });
  assert.deepEqual(money(r.body.sale), [1000, 0, 1000]);

  const bad = [
    [{ mode: 'percent', basisPoints: 12.5 }, 'tip.basisPoints'],
    [{ mode: 'percent', basisPoints: '1250' }, 'tip.basisPoints'],
    [{ mode: 'percent', basisPoints: 0 }, 'tip.basisPoints'],
    [{ mode: 'percent', basisPoints: -1000 }, 'tip.basisPoints'],
    [{ mode: 'percent' }, 'tip.basisPoints'],
    [{ mode: 'percent', basisPoints: 2 ** 31 }, 'tip.basisPoints'],
    [{ mode: 'amount', amountCents: 25.5 }, 'tip.amountCents'],
    [{ mode: 'amount', amountCents: '2550' }, 'tip.amountCents'],
    [{ mode: 'amount', amountCents: 0 }, 'tip.amountCents'],
    [{ mode: 'amount', amountCents: -1 }, 'tip.amountCents'],
    [{ mode: 'amount', amountCents: 10000000 }, 'tip.amountCents'],
    // Mixed or ambiguous input is refused, never silently reinterpreted.
    [{ mode: 'amount', amountCents: 500, basisPoints: 1500 }, 'tip.basisPoints'],
    [{ mode: 'percent', basisPoints: 1500, amountCents: 500 }, 'tip.amountCents'],
    [{ mode: 'none', amountCents: 500 }, 'tip.amountCents'],
    [{ mode: 'tip', amountCents: 500 }, 'tip.mode'],
    [{ basisPoints: 1500 }, 'tip.mode'],
    [15, 'tip'],
    [[pct(10)], 'tip'],
  ];
  for (const [tip, field] of bad) {
    r = await mk(1000, tip);
    assert.equal(r.status, 400, JSON.stringify(tip));
    assert.ok(r.body.error.details.fields[field], `${JSON.stringify(tip)} → ${JSON.stringify(r.body.error.details.fields)}`);
  }
  // JSON cannot carry NaN/Infinity; they arrive as null, which is a missing value.
  r = await a.create(user, JSON.parse(JSON.stringify({ idempotencyKey: key(), kind: 'quick', amountCents: 1000, tip: { mode: 'amount', amountCents: Infinity } })));
  assert.equal(r.status, 400);
  assert.equal((await env.pool.query("SELECT count(*)::int n FROM sales WHERE user_id = $1", [user])).rows[0].n, 4, 'no rejected request persisted');
});

test('explicit "Sin propina" is identical to a pre-v0.6 request (hash and amounts)', async () => {
  const { user, a } = await activeMerchant();
  await a.settings(user, { tipsEnabled: true });
  const k = key();
  const legacy = await a.create(user, { idempotencyKey: k, kind: 'quick', amountCents: 999 });
  for (const tip of [{ mode: 'none' }, null]) {
    const again = await a.create(user, { idempotencyKey: k, kind: 'quick', amountCents: 999, tip });
    assert.equal(again.body.sale.id, legacy.body.sale.id);
  }
  assert.deepEqual(money(legacy.body.sale), [999, 0, 999]);
  assert.deepEqual(legacy.body.sale.tip, { mode: 'none', basisPoints: null });
  // No tip is allowed even when tips are disabled.
  await a.settings(user, { tipsEnabled: false });
  assert.equal((await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 10, tip: { mode: 'none' } })).status, 200);
});

test('rounding edge cases and the total cap (existing 9 999 999 centavos limit)', async () => {
  const { user, a } = await activeMerchant();
  await a.settings(user, { tipsEnabled: true });
  const mk = (amountCents, tip) => a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents, tip });
  const s = async (am, tip) => money((await mk(am, tip)).body.sale);
  assert.deepEqual(await s(333, pct(15)), [333, 50, 383]);
  assert.deepEqual(await s(1, pct(10)), [1, 0, 1]);
  assert.deepEqual(await s(5, pct(10)), [5, 1, 6]);
  assert.deepEqual(await s(9090908, pct(10)), [9090908, 909091, 9999999]);
  assert.deepEqual(await s(9999998, amt(1)), [9999998, 1, 9999999]);
  for (const [am, tip] of [[9090909, pct(10)], [9999999, amt(1)], [1000000, { mode: 'percent', basisPoints: 100000 }]]) {
    const over = await mk(am, tip);
    assert.equal(over.status, 400);
    assert.ok(over.body.error.details.fields.tip, JSON.stringify(over.body.error.details.fields));
  }
});

test('itemized with tip: stock only counts items; tip is never inventory; subtotal is server-priced', async () => {
  const ctx = await activeMerchant();
  const { user, a } = ctx;
  await a.settings(user, { tipsEnabled: true });
  const taco = (await a.pupsert(user, { name: 'Taco', priceCents: 2500, icon: 'taco', trackStock: true, stockQuantity: 10 })).body.product;
  let r = await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: taco.id, quantity: 3 }], tip: pct(20) });
  const sale = r.body.sale;
  assert.deepEqual(money(sale), [7500, 1500, 9000]);
  assert.deepEqual(sale.items.map((i) => [i.name, i.quantity, i.lineTotalCents]), [['Taco', 3, 7500]]);
  // A price change before the next charge changes the subtotal and therefore the percent tip.
  await a.pupsert(user, { id: taco.id, name: 'Taco', priceCents: 3000, icon: 'taco', trackStock: true, stockQuantity: 10 });
  r = await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: taco.id, quantity: 3 }], tip: pct(20) });
  assert.deepEqual(money(r.body.sale), [9000, 1800, 10800]);
  r = await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: taco.id, quantity: 3 }], tip: amt(1000) });
  assert.deepEqual(money(r.body.sale), [9000, 1000, 10000], 'a fixed amount does not follow the subtotal');
  await pay(ctx, sale.id);
  await jobs.runReconciliation(ctx.deps);
  assert.equal((await env.pool.query('SELECT stock_quantity FROM products WHERE id = $1', [taco.id])).rows[0].stock_quantity, 7);
});

// ---------------------------------------------------------------- persistence guarantees

test('database: tip snapshot is immutable, math is enforced, old writers default to zero tip', async () => {
  const { user, a } = await activeMerchant();
  await a.settings(user, { tipsEnabled: true });
  const sale = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 1000, tip: pct(10) })).body.sale;
  for (const set of ['tip_cents = 0', "tip_mode = 'amount'", 'tip_basis_points = 1500', 'subtotal_cents = 1100', 'total_cents = 1000']) {
    await assert.rejects(env.pool.query(`UPDATE sales SET ${set} WHERE id = $1`, [sale.id]), /immutable/, set);
  }
  // A pre-v0.6 writer (no tip columns) still inserts; the row reads as no tip.
  const row = (await env.pool.query('SELECT merchant_id, bank_account_id, pey_bank_account_id FROM sales WHERE id = $1', [sale.id])).rows[0];
  const ins = (cols, vals) => env.pool.query(
    `INSERT INTO sales (user_id, merchant_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id, is_demo${cols})
     VALUES ($1, $2, 'quick', 4200, 'legacy', gen_random_uuid(), 'h', $3, $4, TRUE${vals}) RETURNING id, subtotal_cents, tip_cents, tip_mode, tip_basis_points`,
    [user, row.merchant_id, row.bank_account_id, row.pey_bank_account_id]);
  const legacy = (await ins('', '')).rows[0];
  assert.deepEqual([legacy.subtotal_cents, legacy.tip_cents, legacy.tip_mode, legacy.tip_basis_points], [4200, 0, 'none', null]);
  const viewed = (await a.get(user, { saleId: legacy.id })).body.sale;
  assert.deepEqual(money(viewed), [4200, 0, 4200]);
  assert.deepEqual(viewed.tip, { mode: 'none', basisPoints: null });
  // Consistent custom rows are accepted; inconsistent snapshots are refused by sales_tip_math_chk.
  assert.ok((await ins(', subtotal_cents, tip_cents, tip_mode', ", 4000, 200, 'amount'")).rows[0]);
  assert.ok((await ins(', tip_cents, tip_mode, tip_basis_points', ", 382, 'percent', 1000")).rows[0]); // subtotal 3818 × 10 % = 381.8 → 382
  for (const [cols, vals] of [
    [', subtotal_cents, tip_cents, tip_mode', ", 4000, 300, 'amount'"], // sum ≠ total
    [', tip_cents, tip_mode, tip_basis_points', ", 400, 'percent', 1000"], // 3800 * 10 % = 380 ≠ 400
    [', tip_cents, tip_mode', ", 200, 'none'"], // none must be 0
    [', tip_cents, tip_mode', ", 200, 'percent'"], // percent needs basis points
    [', tip_cents, tip_mode, tip_basis_points', ", 200, 'amount', 1000"], // amount has no basis points
  ]) {
    await assert.rejects(ins(cols, vals), /sales_tip_math_chk/, vals);
  }
  await assert.rejects(ins(', tip_mode', ", 'gift'"), /check/);
});

// ---------------------------------------------------------------- Ventas report

test('Ventas report: day/week/range in the merchant time zone, status groups, tips, filters, pagination, isolation', async () => {
  const ctx = await activeMerchant();
  const { user, a } = ctx;
  await a.settings(user, { tipsEnabled: true });
  const tz = 'America/Mexico_City'; // UTC-6, no DST
  const mk = async (amountCents, concept, tipPercent, createdAt, { paid = false } = {}) => {
    const tip = tipPercent ? { mode: 'percent', basisPoints: tipPercent * 100 } : undefined;
    const s = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents, concept, tip })).body.sale;
    if (paid) await pay(ctx, s.id);
    await setCreated(s.id, createdAt);
    return s;
  };
  // Thu 2026-11-19 23:30 local = 2026-11-20T05:30Z (must stay on the 19th).
  const late19 = await mk(10000, 'Cena mesa 2', 10, '2026-11-20T05:30:00Z', { paid: true });
  // Fri 2026-11-20 local.
  const a1 = await mk(20000, 'Mesa 4', 15, '2026-11-20T06:00:00Z', { paid: true }); // 00:00 local, inclusive
  const a2 = await mk(5000, 'Para llevar', 0, '2026-11-20T18:00:00Z', { paid: true });
  const a3 = await mk(8000, 'mesa 7', 20, '2026-11-20T20:00:00Z'); // pending
  const a4 = await mk(3000, 'Refresco', 0, '2026-11-21T05:59:59Z'); // 23:59:59 local, still the 20th
  await env.pool.query("UPDATE sales SET status = 'expired' WHERE id = $1", [a4.id]);
  // Sat 2026-11-21 00:00 local (excluded from the 20th).
  const next = await mk(7000, 'Mesa 1', 10, '2026-11-21T06:00:00Z', { paid: true });

  // --- day
  let r = await a.report(user, { period: { kind: 'day', date: '2026-11-20', timeZone: tz } });
  assert.equal(r.status, 200);
  assert.equal(r.body.period.from, '2026-11-20T06:00:00.000Z');
  assert.equal(r.body.period.to, '2026-11-21T06:00:00.000Z');
  assert.deepEqual(r.body.sales.map((s) => s.id), [a4.id, a3.id, a2.id, a1.id], 'stable newest-number-first order');
  const sum = r.body.summary;
  assert.deepEqual(sum.paid, { count: 2, subtotalCents: 25000, tipCents: 3000, totalCents: 28000 });
  assert.deepEqual(sum.pending, { count: 1, subtotalCents: 8000, tipCents: 1600, totalCents: 9600 });
  assert.deepEqual(sum.notPaid, { count: 1, subtotalCents: 3000, tipCents: 0, totalCents: 3000 });
  assert.deepEqual(sum.review, { count: 0, subtotalCents: 0, tipCents: 0, totalCents: 0 });
  assert.deepEqual(sum.tips, { paidSalesWithTip: 1, tipCents: 3000, averageTipBasisPoints: 1500, averageTipSampleCount: 1 }, 'pending tips are not counted as received');
  assert.equal(sum.complete, true);

  // --- previous day keeps the 23:30 sale
  r = await a.report(user, { period: { kind: 'day', date: '2026-11-19', timeZone: tz } });
  assert.deepEqual(r.body.sales.map((s) => s.id), [late19.id]);

  // --- week (Mon 16 .. Mon 23) contains all six
  r = await a.report(user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz } });
  assert.equal(r.body.sales.length, 6);
  assert.deepEqual(r.body.summary.paid, { count: 4, subtotalCents: 42000, tipCents: 4700, totalCents: 46700 });

  // --- custom date-time range: Fri 12:00–14:30 local
  r = await a.report(user, { period: { kind: 'range', from: '2026-11-20T11:00:00-06:00', to: '2026-11-20T14:30:00-06:00', timeZone: tz } });
  assert.deepEqual(r.body.sales.map((s) => s.id), [a3.id, a2.id], '17:00Z–20:30Z holds 18:00Z and 20:00Z');

  // --- status filter narrows the list, never the summary
  r = await a.report(user, { period: { kind: 'day', date: '2026-11-20', timeZone: tz }, status: 'paid' });
  assert.deepEqual(r.body.sales.map((s) => s.id), [a2.id, a1.id]);
  assert.equal(r.body.summary.pending.count, 1);

  // --- concept search (case-insensitive substring) and the Propina filter
  r = await a.report(user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz }, concept: 'MESA' });
  assert.deepEqual(new Set(r.body.sales.map((s) => s.id)), new Set([late19.id, a1.id, a3.id, next.id]));
  r = await a.report(user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz }, tip: 'with_tip' });
  assert.deepEqual(new Set(r.body.sales.map((s) => s.id)), new Set([late19.id, a1.id, a3.id, next.id]));
  assert.deepEqual(r.body.summary.tips, { paidSalesWithTip: 3, tipCents: 4700, averageTipBasisPoints: 1167, averageTipSampleCount: 3 });
  r = await a.report(user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz }, tip: 'without_tip' });
  assert.deepEqual(new Set(r.body.sales.map((s) => s.id)), new Set([a2.id, a4.id]));
  r = await a.report(user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz }, concept: '%' });
  assert.equal(r.body.sales.length, 6, 'a bare wildcard is not a filter');

  // --- pagination walks persisted records, not the loaded page
  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    r = await a.report(user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz }, limit: 2, cursor, includeSummary: pages === 0 });
    if (pages === 0) assert.equal(r.body.summary.paid.count, 4, 'summary covers all pages');
    else assert.equal(r.body.summary, null);
    seen.push(...r.body.sales.map((s) => s.number));
    cursor = r.body.nextCursor;
    pages += 1;
  } while (cursor);
  assert.equal(seen.length, 6);
  assert.equal(new Set(seen).size, 6, 'no duplicates across pages');
  assert.deepEqual(seen, [...seen].sort((x, y) => y - x), 'strictly descending');
  // A sale created between page loads never shifts older pages.
  r = await a.report(user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz }, limit: 3 });
  const c1 = r.body.nextCursor;
  await mk(100, 'Nueva', 0, '2026-11-20T21:00:00Z');
  r = await a.report(user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz }, limit: 3, cursor: c1 });
  assert.deepEqual(r.body.sales.map((s) => s.number), seen.slice(3));

  // --- validation
  r = await a.report(user, {});
  assert.equal(r.body.error.details.fields.period, 'required');
  r = await a.report(user, { period: { kind: 'day', date: '2026-11-20', timeZone: tz }, cursor: '2026-11-20T00:00:00Z' });
  assert.equal(r.body.error.details.fields.cursor, 'invalid cursor');
  r = await a.report(user, { period: { kind: 'day', date: '2026-11-20', timeZone: tz }, status: 'cancelled' });
  assert.equal(r.status, 400, 'there is no cancelled status');

  // --- ownership isolation: another merchant (same window) sees none of it
  const other = await activeMerchant();
  r = await other.a.report(other.user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz } });
  assert.equal(r.body.sales.length, 0);
  assert.equal(r.body.summary.paid.count, 0);
  // A forged user id in the payload is ignored.
  r = await other.a.report(other.user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz }, user_id: user, userId: user });
  assert.equal(r.body.sales.length, 0);

  // --- ledger mode isolation: a live-mode backend never reports demo sales
  const liveA = api(makeDeps(env.pool, { pey: ctx.pey, now: ctx.now, config: { ledgerMode: 'live' } }));
  r = await liveA.report(user, { period: { kind: 'week', date: '2026-11-20', timeZone: tz } });
  assert.equal(r.body.sales.length, 0);
});

test('Ventas report: summary is complete over more rows than one summary page', async () => {
  const { user, a } = await activeMerchant();
  const sale = (await a.create(user, { idempotencyKey: key(), kind: 'quick', amountCents: 100 })).body.sale;
  const row = (await env.pool.query('SELECT merchant_id, bank_account_id, pey_bank_account_id FROM sales WHERE id = $1', [sale.id])).rows[0];
  // 1,204 historical paid rows (pre-v0.6 shape) inserted directly, then marked paid.
  await env.pool.query(
    `INSERT INTO sales (user_id, merchant_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id, is_demo, created_at)
     SELECT $1, $2, 'quick', 250, 'hist', gen_random_uuid(), 'h', $3, $4, TRUE, '2026-11-18T18:00:00Z'::timestamptz + (g || ' seconds')::interval
       FROM generate_series(1, 1204) g`,
    [user, row.merchant_id, row.bank_account_id, row.pey_bank_account_id]);
  await env.pool.query("UPDATE sales SET status = 'awaiting_payment' WHERE user_id = $1 AND concept = 'hist'", [user]);
  await env.pool.query("UPDATE sales SET status = 'paid' WHERE user_id = $1 AND concept = 'hist'", [user]);
  const r = await a.report(user, { period: { kind: 'day', date: '2026-11-18', timeZone: 'America/Mexico_City' }, limit: 5 });
  assert.equal(r.body.summary.complete, true);
  assert.deepEqual(r.body.summary.paid, { count: 1204, subtotalCents: 301000, tipCents: 0, totalCents: 301000 });
  assert.equal(r.body.sales.length, 5);
  assert.ok(r.body.nextCursor);
});

// ---------------------------------------------------------------- F2 stock summary

test('Ventas report stock summary: live threshold <= 2, negative oversell, exclusions, unconfigured mode, RLS and sales-list compatibility', async () => {
  const ctx = await activeMerchant();
  const { user, a, deps } = ctx;
  const archive = userHandlerWrap('products-archive', catalog.archiveProduct, deps);

  function userHandlerWrap(name, fn, d) {
    const h = userHandler(name, fn, { getDeps: () => d });
    return async (uid, payload) => parse(await h(rpcEvent(uid, payload)));
  }

  // Healthy stock (3), low stock (2, 1), out of stock (0, negative via oversell), untracked, archived.
  await a.pupsert(user, { name: 'Healthy', priceCents: 1000, trackStock: true, stockQuantity: 3 });
  await a.pupsert(user, { name: 'Low2', priceCents: 1000, trackStock: true, stockQuantity: 2 });
  await a.pupsert(user, { name: 'Low1', priceCents: 1000, trackStock: true, stockQuantity: 1 });
  await a.pupsert(user, { name: 'Zero0', priceCents: 1000, trackStock: true, stockQuantity: 0 });
  const oversell = (await a.pupsert(user, { name: 'Oversell', priceCents: 1000, trackStock: true, stockQuantity: 1 })).body.product;
  await a.pupsert(user, { name: 'Untracked', priceCents: 1000, trackStock: false });
  const arch = (await a.pupsert(user, { name: 'ArchivedLow', priceCents: 1000, trackStock: true, stockQuantity: 1 })).body.product;
  assert.equal((await archive(user, { id: arch.id, archived: true })).status, 200);

  // Drive Oversell negative via a confirmed paid sale of 3 units (1 - 3 = -2).
  const sale = (await a.create(user, { idempotencyKey: key(), kind: 'itemized', items: [{ productId: oversell.id, quantity: 3 }] })).body.sale;
  await pay(ctx, sale.id);
  await setCreated(sale.id, '2026-11-20T18:00:00Z');
  assert.equal((await env.pool.query('SELECT stock_quantity FROM products WHERE id = $1', [oversell.id])).rows[0].stock_quantity, -2);

  // Another merchant's low/out-of-stock products must never leak into caller counts.
  const other = await activeMerchant();
  await other.a.pupsert(other.user, { name: 'OtherZero', priceCents: 500, trackStock: true, stockQuantity: 0 });
  await other.a.pupsert(other.user, { name: 'OtherLow', priceCents: 500, trackStock: true, stockQuantity: 2 });

  // Empty-sales period still reports live catalog stock alerts (Low2, Low1 = 2; Zero0, Oversell = 2).
  const emptyPeriod = { kind: 'day', date: '2026-10-01', timeZone: 'America/Mexico_City' };
  let r = await a.report(user, { period: emptyPeriod, status: 'paid', concept: 'NoMatch', userId: other.user, user_id: other.user });
  assert.equal(r.status, 200);
  assert.equal(r.body.sales.length, 0);
  assert.equal(r.body.summary.lowStockCount, 2);
  assert.equal(r.body.summary.outOfStockCount, 2);

  // Unarchiving brings ArchivedLow (stock 1) back into lowStockCount.
  assert.equal((await archive(user, { id: arch.id, archived: false })).status, 200);
  r = await a.report(user, { period: { kind: 'day', date: '2026-11-20', timeZone: 'America/Mexico_City' } });
  assert.equal(r.body.summary.lowStockCount, 3);
  assert.equal(r.body.summary.outOfStockCount, 2);

  // Unconfigured ledgerMode still returns stock counts when includeSummary is true.
  const unconf = userHandlerWrap('sales-report', sales.reportSales, makeDeps(env.pool, { pey: ctx.pey, now: ctx.now, config: { ledgerMode: 'unconfigured' } }));
  const rUnconf = await unconf(user, { period: emptyPeriod });
  assert.equal(rUnconf.status, 200);
  assert.equal(rUnconf.body.summary.lowStockCount, 3);
  assert.equal(rUnconf.body.summary.outOfStockCount, 2);
  assert.equal(rUnconf.body.summary.paid.count, 0);

  // includeSummary: false and categoryKey selection keep summary null.
  assert.equal((await a.report(user, { period: emptyPeriod, includeSummary: false })).body.summary, null);
  assert.equal((await a.report(user, { period: emptyPeriod, categoryKey: 'quick' })).body.summary, null);

  // RLS on product_stock_counts under app_user: caller sees only own row, anon sees nothing.
  const reader = await env.pool.connect();
  try {
    await reader.query('BEGIN');
    await reader.query('GRANT SELECT ON products, product_stock_counts TO app_user');
    await reader.query('SET LOCAL ROLE app_user');
    await reader.query("SELECT set_config('request.jwt_sub', $1, true)", [user]);
    const rows = (await reader.query('SELECT * FROM product_stock_counts')).rows;
    assert.deepEqual(rows, [{ user_id: user, low_stock_count: 3, out_of_stock_count: 2 }]);
    await reader.query("SELECT set_config('request.jwt_sub', '', true)");
    assert.equal((await reader.query('SELECT * FROM product_stock_counts')).rows.length, 0);
  } finally {
    await reader.query('ROLLBACK');
    reader.release();
  }

  // sales-list remains strictly backward-compatible ({ sales, nextCursor }).
  const listRes = await a.list(user, { limit: 10 });
  assert.equal(listRes.status, 200);
  assert.deepEqual(Object.keys(listRes.body).sort(), ['nextCursor', 'sales']);
});
