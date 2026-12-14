'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startDb, makeDeps, clock, rpcEvent, newUser, key, parse } = require('../support/harness');
const { userHandler } = require('../../../functions/_shared/backend/http');
const catalog = require('../../../functions/_shared/backend/services/catalog');
const categories = require('../../../functions/_shared/backend/services/categories');
const sales = require('../../../functions/_shared/backend/services/sales');

let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });

function api(user = newUser()) {
  const deps = makeDeps(env.pool, { now: clock() });
  const call = (fn, input = {}, who = user) => userHandler('category-test', fn, { getDeps: () => deps })(rpcEvent(who, input)).then(parse);
  return { user, deps, call };
}
const product = (name, extra = {}) => ({ name, priceCents: 100, icon: 'bag', quickAccess: true, ...extra });
async function category(a, name = 'Bebidas') {
  const r = await a.call(categories.upsertCategory, { name, icon: 'coffee' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.category;
}
async function seedSale(user, total = 100, tip = 0) {
  const m = (await env.pool.query(`INSERT INTO merchants(user_id, full_name, business_name, email)
    VALUES ($1,'Ana','Tienda','ana@example.com') ON CONFLICT(user_id) DO UPDATE SET business_name = EXCLUDED.business_name RETURNING id`, [user])).rows[0];
  const bank = (await env.pool.query(`INSERT INTO bank_accounts(user_id,merchant_id,holder_name,entity,clabe,alias,status,idempotency_key,request_hash,pey_bank_account_id,is_demo,ownership_confirmed_at)
    VALUES ($1,$2,'Ana','PERSON','012180001234567890','Banco','ACTIVE',gen_random_uuid(),'h','DEMO_CATEGORY',TRUE,NOW()) RETURNING id`, [user,m.id])).rows[0];
  return (await env.pool.query(`INSERT INTO sales(user_id,merchant_id,kind,total_cents,subtotal_cents,tip_cents,tip_mode,concept,idempotency_key,request_hash,bank_account_id,pey_bank_account_id,is_demo)
    VALUES ($1,$2,'itemized',$3,$4,$5,$6,'Category',gen_random_uuid(),'h',$7,'DEMO_CATEGORY',TRUE) RETURNING *`,
  [user,m.id,total,total-tip,tip,tip ? 'amount' : 'none',bank.id])).rows[0];
}

test('category persistence, validation, ownership, old client omission and explicit clear', async () => {
  const a = api(); const b = api();
  const cat = await category(a, '  Bebidas   frías  ');
  assert.equal(cat.name, 'Bebidas frías');
  assert.equal(cat.productCount, 0);
  assert.equal((await a.call(categories.upsertCategory, { name: 'BEBIDAS FRÍAS' })).status, 400);
  assert.equal((await a.call(categories.upsertCategory, { name: '  ' })).status, 400);
  assert.equal((await a.call(categories.upsertCategory, { name: 'a'.repeat(81) })).status, 400);
  assert.equal((await a.call(categories.upsertCategory, { name: 'Other', icon: '../bad' })).status, 400);
  assert.equal((await a.call(categories.upsertCategory, { name: 'Bebidas frias' })).status, 200, 'accent-sensitive uniqueness');
  assert.equal((await b.call(categories.listCategories)).body.categories.length, 0);
  assert.equal((await b.call(categories.upsertCategory, { id: cat.id, name: 'Stolen' })).status, 404);
  assert.equal((await b.call(categories.archiveCategory, { id: cat.id })).status, 404);
  assert.equal((await b.call(catalog.upsertProduct, product('Foreign', { categoryId: cat.id }))).status, 400);
  let r = await a.call(catalog.upsertProduct, product('Agua', { categoryId: cat.id }));
  const id = r.body.product.id;
  assert.equal(r.body.product.categoryId, cat.id);
  r = await a.call(catalog.upsertProduct, product('Agua', { id, quickAccess: false }));
  assert.equal(r.body.product.categoryId, cat.id, 'legacy client omission preserves');
  assert.equal(r.body.product.quickAccess, false);
  r = await a.call(categories.listCategories, { query: 'FRÍAS' });
  assert.equal(r.body.categories[0].productCount, 1);
  assert.equal((await a.call(categories.archiveCategory, { id: cat.id })).body.error.code, 'CATEGORY_IN_USE');
  r = await a.call(catalog.upsertProduct, product('Agua', { id, categoryId: null }));
  assert.equal(r.body.product.categoryId, null);
  assert.equal((await a.call(categories.listCategories)).body.uncategorizedCount, 1);
  assert.equal((await a.call(categories.archiveCategory, { id: cat.id })).body.category.archived, true);
  assert.equal((await a.call(catalog.upsertProduct, product('Agua', { id, categoryId: cat.id }))).status, 400);
  assert.equal((await a.call(categories.listCategories, { includeArchived: true })).body.categories.length, 2);
  assert.equal((await a.call(categories.archiveCategory, { id: cat.id, archived: false })).status, 200);
  await assert.rejects(env.pool.query('INSERT INTO products(user_id,name,price_cents,category_id) VALUES ($1,\'Foreign\',1,$2)', [b.user,cat.id]), /COBO_CATEGORY_UNAVAILABLE/);
  const noAuth = await userHandler('categories-list', categories.listCategories, { getDeps: () => a.deps })({});
  assert.equal(noAuth.statusCode, 401);
});

test('archive is safe for archived products and restore requires active category or explicit clear', async () => {
  const a = api(); const cat = await category(a);
  const p = (await a.call(catalog.upsertProduct, product('Agua', { categoryId: cat.id }))).body.product;
  await a.call(catalog.archiveProduct, { id: p.id });
  assert.equal((await a.call(categories.archiveCategory, { id: cat.id })).status, 200);
  assert.equal((await a.call(catalog.archiveProduct, { id: p.id, archived: false })).status, 400);
  await a.call(catalog.upsertProduct, product('Agua', { id: p.id, categoryId: null }));
  assert.equal((await a.call(catalog.archiveProduct, { id: p.id, archived: false })).status, 200);
});

test('catalog beyond 500 has explicit pagination, global/scoped search and ID hydration independent of pages', async () => {
  const a = api(); const cat = await category(a);
  await env.pool.query(`INSERT INTO products(user_id,name,price_cents,category_id)
    SELECT $1, 'Item ' || lpad(g::text,4,'0'), 100, CASE WHEN g % 2 = 0 THEN $2::uuid ELSE NULL END FROM generate_series(1,607) g`, [a.user,cat.id]);
  const legacyPage = (await a.call(catalog.listProducts)).body;
  assert.equal(legacyPage.products.length,500); assert.equal(legacyPage.nextOffset,500);
  const seen = []; let offset = 0;
  do {
    const r = await a.call(catalog.listProducts, { limit: 100, offset });
    assert.equal(r.body.categoryPagingVersion, 1);
    assert.equal(r.body.hasMore, r.body.nextOffset != null);
    seen.push(...r.body.products.map((p) => p.id)); offset = r.body.nextOffset;
  } while (offset != null);
  assert.equal(seen.length, 607); assert.equal(new Set(seen).size, 607);
  const found = (await a.call(catalog.listProducts, { query: '0606' })).body.products;
  assert.equal(found.length, 1); assert.equal(found[0].categoryId, cat.id);
  assert.equal((await a.call(catalog.listProducts, { query: '0606', uncategorized: true })).body.products.length, 0);
  assert.equal((await a.call(catalog.listProducts, { query: '0606', categoryId: cat.id })).body.products.length, 1);
  assert.equal((await a.call(catalog.listProducts, { ids: [seen[0],seen[606]] })).body.products.length, 2);
  assert.equal((await a.call(catalog.listProducts, { ids: ['bad'] })).status, 400);
  assert.equal((await a.call(catalog.listProducts, { offset: -1 })).status, 400);
  assert.equal((await a.call(catalog.listProducts, { limit: 501 })).status, 400);
  assert.equal((await a.call(catalog.listProducts, { query: '%' })).body.products.length, 0, 'literal wildcard');
  const counts = (await a.call(categories.listCategories)).body;
  assert.equal(counts.categories[0].productCount, 303); assert.equal(counts.uncategorizedCount, 304);
  assert.equal((await a.call(catalog.listProducts, { quickAccess: true })).body.products.length, 0);
});

test('category paging and RLS counts expose only owned rows', async () => {
  const a = api(); const b = api();
  const first = await category(a, 'A'); await category(a, 'B'); const other = await category(b, 'Other');
  await a.call(catalog.upsertProduct, product('A product', { categoryId: first.id }));
  await b.call(catalog.upsertProduct, product('B product', { categoryId: other.id }));
  const one = (await a.call(categories.listCategories, { limit: 1 })).body;
  assert.equal(one.nextOffset, 1); assert.equal(one.hasMore, true);
  assert.equal((await a.call(categories.listCategories, { limit: 1, offset: 1 })).body.hasMore, false);
  const client = await env.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('GRANT SELECT ON categories, products, product_category_counts TO app_user');
    await client.query('GRANT INSERT, UPDATE, DELETE ON categories TO app_user');
    await client.query('SET LOCAL ROLE app_user');
    await client.query("SELECT set_config('request.jwt_sub',$1,true)", [a.user]);
    assert.equal((await client.query('SELECT * FROM categories')).rows.length, 2);
    assert.deepEqual((await client.query('SELECT category_id,product_count FROM product_category_counts')).rows, [{category_id:first.id,product_count:1}]);
    assert.equal((await client.query("UPDATE categories SET name='No direct mutation' RETURNING id")).rows.length,0);
    await assert.rejects(client.query("INSERT INTO categories(name) VALUES ('No direct mutation')"), /row-level security/);
  } finally { await client.query('ROLLBACK'); client.release(); }
});

test('sale snapshots survive rename, reassignment and archive; mixed subtotal excludes tips; legacy stays unknown', async () => {
  const a = api(); const cat = await category(a); const food = await category(a, 'Comida');
  const p = (await a.call(catalog.upsertProduct, product('Agua', { categoryId: cat.id }))).body.product;
  const q = (await a.call(catalog.upsertProduct, product('Taco', { categoryId: food.id }))).body.product;
  const s = await seedSale(a.user, 34500, 4500);
  const insert = async (id, line, amount) => env.pool.query(`INSERT INTO sale_items(sale_id,user_id,line_no,product_id,name_snapshot,icon_snapshot,unit_price_cents,quantity,line_total_cents)
    VALUES ($1,$2,$3,$4,'Snapshot','bag',$5,1,$5) RETURNING *`, [s.id,a.user,line,id,amount]);
  await insert(p.id,1,10000); await insert(q.id,2,20000);
  let bundle = await sales.loadSaleBundle(a.deps.db,a.user,s.id);
  assert.equal(bundle.items[0].category_snapshot_version, 1);
  await a.call(categories.upsertCategory, { id: cat.id, name: 'Nuevo nombre', icon: 'bag' });
  await a.call(catalog.upsertProduct, product('Agua', { id: p.id, categoryId: null }));
  await a.call(categories.archiveCategory, { id: cat.id });
  bundle = await sales.loadSaleBundle(a.deps.db,a.user,s.id);
  const beverage = bundle.items.find((i) => i.category_id_snapshot === cat.id);
  assert.equal(beverage.category_name_snapshot, 'Bebidas'); assert.equal(beverage.category_icon_snapshot, 'coffee');
  assert.equal(beverage.line_total_cents, 10000); assert.equal(bundle.sale.tip_cents, 4500);
  assert.equal(bundle.items.reduce((n,i) => n + i.line_total_cents,0), 30000);
  await assert.rejects(env.pool.query('UPDATE sale_items SET category_id_snapshot = NULL WHERE sale_id = $1',[s.id]), /immutable/);
  await assert.rejects(env.pool.query('DELETE FROM categories WHERE id = $1',[cat.id]), /foreign key/);
  // Emulate rows written before migration 119; all activity is disposable DB-only.
  await env.pool.query('ALTER TABLE sale_items DISABLE TRIGGER sale_items_category_snapshot');
  try { await insert(p.id,3,100); } finally { await env.pool.query('ALTER TABLE sale_items ENABLE TRIGGER sale_items_category_snapshot'); }
  // Reapply ALL additive migrations, proving reruns never classify history.
  const dir = path.join(__dirname,'../../../migrations');
  for (const file of fs.readdirSync(dir).filter((f) => /^1[2-3][0-9]_/.test(f) || f.startsWith('119_')).sort()) await env.pool.query(fs.readFileSync(path.join(dir,file),'utf8'));
  const old = (await env.pool.query('SELECT * FROM sale_items WHERE sale_id=$1 AND line_no=3',[s.id])).rows[0];
  assert.equal(old.category_snapshot_version,null); assert.equal(old.category_id_snapshot,null);
  const known = (await insert(p.id,4,100)).rows[0];
  assert.equal(known.category_snapshot_version,1); assert.equal(known.category_id_snapshot,null);
});

test('assignment and archive serialize: no active product can retain an archived category', async () => {
  const a = api(); const cat = await category(a);
  const writer = await env.pool.connect();
  const contender = await env.pool.connect();
  const pid = (await contender.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  async function waitForLock() {
    for (let i=0;i<100;i+=1) {
      const r = await env.pool.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1",[pid]);
      if(r.rows[0]?.wait_event_type === 'Lock') return;
      await new Promise((resolve)=>setTimeout(resolve,10));
    }
    assert.fail('contending operation never waited on the category row lock');
  }
  try {
    await writer.query('BEGIN');
    await writer.query("INSERT INTO products(user_id,name,price_cents,category_id) VALUES($1,'Race',100,$2)",[a.user,cat.id]);
    const archive = contender.query('UPDATE categories SET archived_at=NOW() WHERE id=$1',[cat.id]).then(()=>null,(e)=>e);
    await waitForLock();
    await writer.query('COMMIT');
    assert.match((await archive).message,/COBO_CATEGORY_IN_USE/);
  } finally { await writer.query('ROLLBACK'); writer.release(); }
  const empty = await category(a,'Empty');
  const archiver = await env.pool.connect();
  try {
    await archiver.query('BEGIN'); await archiver.query('UPDATE categories SET archived_at=NOW() WHERE id=$1',[empty.id]);
    const assignment = contender.query("INSERT INTO products(user_id,name,price_cents,category_id) VALUES($1,'Race two',100,$2)",[a.user,empty.id]).then(()=>null,(e)=>e);
    await waitForLock();
    await archiver.query('COMMIT');
    assert.match((await assignment).message,/COBO_CATEGORY_UNAVAILABLE/);
  } finally { await archiver.query('ROLLBACK'); archiver.release(); contender.release(); }
});

test('category reporting uses immutable matching line subtotals and distinct sales, with honest legacy/quick buckets', async () => {
  const a = api(); const drink = await category(a,'Bebidas'); const food = await category(a,'Comida');
  const makeProduct = async (name,categoryId) => (await a.call(catalog.upsertProduct,product(name,{categoryId}))).body.product;
  const p = await makeProduct('Agua',drink.id); const p2 = await makeProduct('Café',drink.id);
  const q = await makeProduct('Taco',food.id); const loose = await makeProduct('Otro',null);
  const base = await seedSale(a.user,34500,4500);
  const create = async (subtotal,tip=0,kind='itemized',concept='Category') => (await env.pool.query(`INSERT INTO sales(user_id,merchant_id,kind,total_cents,subtotal_cents,tip_cents,tip_mode,concept,idempotency_key,request_hash,bank_account_id,pey_bank_account_id,is_demo)
    SELECT user_id,merchant_id,$2,$3,$4,$5,$6,$7,gen_random_uuid(),'h',bank_account_id,pey_bank_account_id,is_demo FROM sales WHERE id=$1 RETURNING *`,
    [base.id,kind,subtotal+tip,subtotal,tip,tip?'amount':'none',concept])).rows[0];
  const line = (s,n,pid,amount) => env.pool.query(`INSERT INTO sale_items(sale_id,user_id,line_no,product_id,name_snapshot,icon_snapshot,unit_price_cents,quantity,line_total_cents)
    VALUES($1,$2,$3,$4,'Line','bag',$5,1,$5)`,[s.id,a.user,n,pid,amount]);
  const finish = async (s,status='paid') => {
    await env.pool.query("UPDATE sales SET created_at='2026-11-20T18:00:00Z',status='awaiting_payment' WHERE id=$1",[s.id]);
    if(status!=='awaiting_payment') await env.pool.query('UPDATE sales SET status=$2 WHERE id=$1',[s.id,status]);
  };
  await line(base,1,p.id,5000); await line(base,2,p2.id,5000); await line(base,3,q.id,20000); await finish(base);
  const uncat = await create(1000); await line(uncat,1,loose.id,1000); await finish(uncat);
  const legacy = await create(1000);
  await env.pool.query('ALTER TABLE sale_items DISABLE TRIGGER sale_items_category_snapshot');
  try { await line(legacy,1,p.id,1000); } finally { await env.pool.query('ALTER TABLE sale_items ENABLE TRIGGER sale_items_category_snapshot'); }
  await finish(legacy);
  const quick = await create(700,100,'quick'); await finish(quick);
  const pending = await create(500); await line(pending,1,p.id,500); await finish(pending,'awaiting_payment');
  const expired = await create(600); await line(expired,1,q.id,600); await finish(expired,'expired');
  const period = {kind:'day',date:'2026-11-20',timeZone:'America/Mexico_City'};
  const request = {period,includeCategorySummary:true,limit:1};
  const report = (input) => a.call(sales.reportSales,{...request,...input});
  let r = await report({}); assert.equal(r.status,200,JSON.stringify(r.body));
  assert.equal(r.body.sales.length,1); assert.equal(r.body.categorySummary.complete,true);
  const byKey = new Map(r.body.categorySummary.buckets.map((b)=>[b.key,b]));
  assert.deepEqual(byKey.get(drink.id).paid,{count:1,subtotalCents:10000},'two drink lines count as one sale');
  assert.deepEqual(byKey.get(food.id).paid,{count:1,subtotalCents:20000});
  assert.deepEqual(byKey.get('uncategorized').paid,{count:1,subtotalCents:1000});
  assert.deepEqual(byKey.get('historical_unknown').paid,{count:1,subtotalCents:1000});
  assert.deepEqual(byKey.get('quick').paid,{count:1,subtotalCents:700});
  assert.equal(byKey.get(drink.id).pending.subtotalCents,500);
  assert.equal(byKey.get(food.id).notPaid.subtotalCents,600);
  assert.equal(r.body.categorySummary.buckets.reduce((n,b)=>n+b.paid.subtotalCents,0),r.body.summary.paid.subtotalCents);
  assert.equal(r.body.summary.paid.count,4); assert.equal(r.body.summary.paid.tipCents,4600);
  assert.equal(Object.hasOwn(byKey.get(drink.id).paid,'tipCents'),false);
  const reader = await env.pool.connect();
  try {
    await reader.query('BEGIN');
    await reader.query('GRANT SELECT ON sales, sale_items, sale_category_totals TO app_user');
    await reader.query('SET LOCAL ROLE app_user');
    await reader.query("SELECT set_config('request.jwt_sub',$1,true)",[a.user]);
    const rows = (await reader.query('SELECT * FROM sale_category_totals')).rows;
    assert.ok(rows.length>0); assert.ok(rows.every((row)=>row.user_id===a.user),'aggregate view enforces underlying RLS');
  } finally { await reader.query('ROLLBACK'); reader.release(); }
  r = await report({categoryKey:drink.id,status:'paid'});
  assert.equal(r.body.summary,null); assert.equal(r.body.sales.length,1); assert.equal(r.body.sales[0].id,base.id);
  assert.equal(r.body.sales[0].categorySubtotalCents,10000); assert.equal(r.body.sales[0].totalCents,34500); assert.equal(r.body.sales[0].tipCents,4500);
  assert.equal(r.body.sales[0].categoryAttributionComplete,true);
  assert.deepEqual(r.body.categorySummary.buckets.find((b)=>b.key===drink.id).pending,{count:1,subtotalCents:500});
  // Category row pagination has no duplicate sale, even for repeated matching lines.
  r = await report({categoryKey:drink.id}); const cursor=r.body.nextCursor;
  assert.equal(r.body.sales[0].id,pending.id);
  r = await report({categoryKey:drink.id,cursor}); assert.equal(r.body.sales[0].id,base.id);
  assert.equal((await report({categoryKey:drink.id,tip:'without_tip'})).body.sales[0].id,pending.id);
  assert.equal((await report({categoryKey:'historical_unknown'})).body.sales[0].id,legacy.id);
  assert.equal((await report({categoryKey:'quick'})).body.sales[0].categorySubtotalCents,700);
  assert.equal((await report({categoryKey:'uncategorized'})).body.sales[0].id,uncat.id);
  assert.equal((await report({categoryKey:'not-a-category'})).status,400);
  assert.equal((await api().call(sales.reportSales,{...request,categoryKey:drink.id})).status,404);
  assert.equal((await api().call(sales.reportSales,request)).body.categorySummary.buckets.length,0);
  const live = await sales.reportSales({deps:{...a.deps,config:{...a.deps.config,ledgerMode:'live'}},auth:{userId:a.user},input:request});
  assert.deepEqual(live.categorySummary.buckets,[]);
  // Current classification/labels no longer participate in this historical view.
  await a.call(catalog.upsertProduct,{...p,categoryId:null}); await a.call(catalog.upsertProduct,{...p2,categoryId:null});
  await a.call(categories.upsertCategory,{id:drink.id,name:'Renamed'}); await a.call(categories.archiveCategory,{id:drink.id});
  r = await report({categoryKey:drink.id,status:'paid'});
  assert.equal(r.body.sales[0].categorySubtotalCents,10000);
  assert.equal(r.body.categorySummary.buckets.find((b)=>b.key===drink.id).name,'Bebidas');
  // Missing/inconsistent lines are not fabricated category revenue.
  const incomplete = await create(123,0,'itemized','Incomplete'); await finish(incomplete,'awaiting_payment');
  r = await report({concept:'Incomplete',categoryKey:'historical_unknown'});
  assert.equal(r.body.categorySummary.complete,false); assert.equal(r.body.sales[0].categoryAttributionComplete,false);
  assert.equal(r.body.sales[0].categorySubtotalCents,123);
});

test('category report keyset keeps sale buckets across page boundaries and discloses bounded summaries', async () => {
  const a=api(); const c1=await category(a,'A'); const c2=await category(a,'B');
  const p1=(await a.call(catalog.upsertProduct,product('A',{categoryId:c1.id}))).body.product;
  const p2=(await a.call(catalog.upsertProduct,product('B',{categoryId:c2.id}))).body.product;
  const seed=await seedSale(a.user,100);
  await env.pool.query(`INSERT INTO sales(user_id,merchant_id,kind,total_cents,concept,idempotency_key,request_hash,bank_account_id,pey_bank_account_id,is_demo,created_at)
    SELECT s.user_id,s.merchant_id,'itemized',100,'Many',gen_random_uuid(),'h',s.bank_account_id,s.pey_bank_account_id,TRUE,'2026-11-20T18:00:00Z'
    FROM sales s CROSS JOIN generate_series(1,10001) g WHERE s.id=$1`,[seed.id]);
  await env.pool.query(`INSERT INTO sale_items(sale_id,user_id,line_no,product_id,name_snapshot,icon_snapshot,unit_price_cents,quantity,line_total_cents)
    SELECT id,user_id,1,$2::uuid,'A','bag',60,1,60 FROM sales WHERE user_id=$1 AND concept='Many'
    UNION ALL SELECT id,user_id,2,$3::uuid,'B','bag',40,1,40 FROM sales WHERE user_id=$1 AND concept='Many'`,[a.user,p1.id,p2.id]);
  await env.pool.query("UPDATE sales SET status='awaiting_payment' WHERE user_id=$1 AND concept='Many'",[a.user]);
  await env.pool.query("UPDATE sales SET status='paid' WHERE user_id=$1 AND concept='Many'",[a.user]);
  const input={period:{kind:'day',date:'2026-11-20',timeZone:'UTC'},concept:'Many',includeCategorySummary:true,includeSummary:false,limit:1};
  const r=await a.call(sales.reportSales,input); assert.equal(r.status,200,JSON.stringify(r.body));
  assert.equal(r.body.categorySummary.complete,false);
  assert.deepEqual(r.body.categorySummary.buckets.map((b)=>b.paid.count),[10000,10000]);
  await env.pool.query("UPDATE sales SET concept='Complete' WHERE id IN (SELECT id FROM sales WHERE user_id=$1 AND concept='Many' ORDER BY number LIMIT 1204)",[a.user]);
  // One newest quick row shifts the 1,000-row boundary into a two-bucket sale.
  // Number-only summary pagination would now lose one category from that sale.
  const newest=(await env.pool.query(`INSERT INTO sales(user_id,merchant_id,kind,total_cents,concept,idempotency_key,request_hash,bank_account_id,pey_bank_account_id,is_demo,created_at)
    SELECT user_id,merchant_id,'quick',100,'Complete',gen_random_uuid(),'h',bank_account_id,pey_bank_account_id,TRUE,'2026-11-20T18:00:00Z'
    FROM sales WHERE id=$1 RETURNING id`,[seed.id])).rows[0];
  await env.pool.query("UPDATE sales SET status='awaiting_payment' WHERE id=$1",[newest.id]);
  await env.pool.query("UPDATE sales SET status='paid' WHERE id=$1",[newest.id]);
  const complete=(await a.call(sales.reportSales,{...input,concept:'Complete'})).body.categorySummary;
  assert.equal(complete.complete,true);
  const buckets=new Map(complete.buckets.map((b)=>[b.key,b]));
  assert.deepEqual(buckets.get(c1.id).paid,{count:1204,subtotalCents:72240});
  assert.deepEqual(buckets.get(c2.id).paid,{count:1204,subtotalCents:48160});
  assert.deepEqual(buckets.get('quick').paid,{count:1,subtotalCents:100});
});

test('category reorder: full owned list only, atomic, persisted order, new categories last', async () => {
  const a = api(); const b = api();
  const [x, y, z] = [await category(a, 'Zapatos'), await category(a, 'Bebidas'), await category(a, 'Comida')];
  const names = async (who = a) => (await who.call(categories.listCategories)).body.categories.map((c) => c.name);
  assert.deepEqual(await names(), ['Zapatos', 'Bebidas', 'Comida'], 'creation order (new ones go last)');
  let r = await a.call(categories.reorderCategories, { ids: [z.id, x.id, y.id] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.categories.map((c) => c.sortOrder), [0, 1, 2]);
  assert.deepEqual(await names(), ['Comida', 'Zapatos', 'Bebidas']);
  // Partial, duplicated, foreign or stale lists change nothing.
  const other = await category(b, 'Ajena');
  for (const ids of [[z.id, x.id], [z.id, x.id, x.id], [z.id, x.id, other.id], [z.id, x.id, y.id, other.id]]) {
    r = await a.call(categories.reorderCategories, { ids });
    assert.ok([400, 409].includes(r.status), `${JSON.stringify(ids)} -> ${r.status}`);
  }
  assert.equal((await b.call(categories.reorderCategories, { ids: [x.id, y.id, z.id] })).status, 409, 'never reorders foreign rows');
  assert.deepEqual(await names(), ['Comida', 'Zapatos', 'Bebidas']);
  assert.deepEqual(await names(b), ['Ajena']);
  // A row the list does not name (created concurrently) aborts the whole statement inside the trigger.
  const late = await env.pool.query(`INSERT INTO categories(user_id, name, sort_order) VALUES ($1, 'Tardía', 3) RETURNING id`, [a.user]);
  await assert.rejects(env.pool.query(`UPDATE categories SET reorder_ids = $2 WHERE user_id = $1 AND archived_at IS NULL`,
    [a.user, [y.id, x.id, z.id]]), /COBO_CATEGORY_ORDER_STALE/);
  assert.deepEqual((await names()).slice(0, 3), ['Comida', 'Zapatos', 'Bebidas'], 'no partial reorder');
  assert.ok(late.rows[0].id);
});

test('hidden products: kept in inventory, filtered for Caja, omission preserves, distinct from archive, owner only', async () => {
  const a = api(); const b = api();
  const r = await a.call(catalog.upsertProduct, product('Oculto'));
  const id = r.body.product.id;
  assert.equal(r.body.product.hidden, false);
  const hide = await a.call(catalog.upsertProduct, product('Oculto', { id, hidden: true }));
  assert.equal(hide.status, 200, JSON.stringify(hide.body));
  assert.equal(hide.body.product.hidden, true);
  assert.equal(hide.body.product.archived, false, 'hide is not delete');
  assert.equal((await a.call(catalog.upsertProduct, product('Oculto renombrado', { id }))).body.product.hidden, true, 'omission preserves');
  const ids = async (input) => (await a.call(catalog.listProducts, input)).body.products.map((p) => p.id);
  assert.deepEqual(await ids({ hidden: false }), [], 'Caja does not see it');
  assert.deepEqual(await ids({ hidden: true }), [id]);
  assert.deepEqual(await ids({}), [id], 'inventory still lists it');
  assert.equal((await b.call(catalog.upsertProduct, product('Robado', { id, hidden: false }))).status, 404, 'owner only');
  assert.equal((await a.call(catalog.upsertProduct, product('Oculto renombrado', { id, hidden: false }))).body.product.hidden, false, 'restore');
  assert.deepEqual(await ids({ hidden: false }), [id]);
});
