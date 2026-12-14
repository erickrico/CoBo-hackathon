'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startDb, makeDeps, newUser, key } = require('../support/harness');
const catalog = require('../../../functions/_shared/backend/services/catalog');
const sales = require('../../../functions/_shared/backend/services/sales');
let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });
function fixture() {
 const user = newUser(), deps = makeDeps(env.pool), auth = {userId:user};
 return {user, deps, call:(fn,input={})=>fn({deps,auth,input})};
}
const product = (extra={})=>({name:'Playera',priceCents:100,trackStock:true,stockQuantity:5,...extra});
async function seedSale(user, total = 100, tip = 0) {
  const m = (await env.pool.query(`INSERT INTO merchants(user_id, full_name, business_name, email)
    VALUES ($1,'Ana','Tienda','ana@example.com') ON CONFLICT(user_id) DO UPDATE SET business_name = EXCLUDED.business_name RETURNING id`, [user])).rows[0];
  const bank = (await env.pool.query(`INSERT INTO bank_accounts(user_id,merchant_id,holder_name,entity,clabe,alias,status,idempotency_key,request_hash,pey_bank_account_id,is_demo,ownership_confirmed_at)
    VALUES ($1,$2,'Ana','PERSON','012180001234567890','Banco','ACTIVE',gen_random_uuid(),'h','DEMO_CATEGORY',TRUE,NOW()) RETURNING id`, [user,m.id])).rows[0];
  return (await env.pool.query(`INSERT INTO sales(user_id,merchant_id,kind,total_cents,subtotal_cents,tip_cents,tip_mode,concept,idempotency_key,request_hash,bank_account_id,pey_bank_account_id,is_demo)
    VALUES ($1,$2,'itemized',$3,$4,$5,$6,'Category',gen_random_uuid(),'h',$7,'DEMO_CATEGORY',TRUE) RETURNING *`,
  [user,m.id,total,total-tip,tip,tip ? 'amount' : 'none',bank.id])).rows[0];
}


test('optional labels persist, normalize, preserve omission and clear without changing stock model', async()=>{
 const f=fixture();let p=(await f.call(catalog.upsertProduct,product())).product;
 assert.equal(p.size,null);assert.equal(p.color,null);
 p=(await f.call(catalog.upsertProduct,product({id:p.id,size:'  Extra   grande  ',color:' Azul '}))).product;
 assert.equal(p.size,'Extra grande');assert.equal(p.color,'Azul');assert.equal(p.stockQuantity,5);
 p=(await f.call(catalog.upsertProduct,product({id:p.id,name:'Renamed'}))).product;
 assert.equal(p.size,'Extra grande');assert.equal(p.color,'Azul');
 assert.equal((await f.call(catalog.listProducts)).products[0].size,'Extra grande');
 p=(await f.call(catalog.upsertProduct,product({id:p.id,size:'  ',color:null}))).product;
 assert.equal(p.size,null);assert.equal(p.color,null);
 for(const size of ['x'.repeat(41),42,{},['M'],'M\nL'])await assert.rejects(f.call(catalog.upsertProduct,product({id:p.id,size})),e=>e.code==='VALIDATION_FAILED');
 assert.equal((await f.call(catalog.upsertProduct,product({id:p.id,size:'x'.repeat(40)}))).product.size.length,40);
 const other=fixture();await assert.rejects(other.call(catalog.upsertProduct,product({id:p.id,size:'Stolen'})),e=>e.code==='NOT_FOUND');
 await env.pool.query('UPDATE products SET external=$1 WHERE id=$2',[{source:'shopify'},p.id]);
 await assert.rejects(f.call(catalog.upsertProduct,product({id:p.id,size:'Changed'})),e=>e.code==='SHOPIFY_MANAGED_PRODUCT');
});
test('bulk import persists labels, preserves omissions and rejects invalid values atomically',async()=>{
 const f=fixture();const imp=items=>f.call(catalog.importProducts,{mode:'apply',idempotencyKey:key(),items});
 let r=await imp([product({size:'M',color:'Rojo'})]);const id=r.products[0].id;
 r=await imp([product({id,name:'Updated'})]);assert.equal(r.products[0].size,'M');assert.equal(r.products[0].color,'Rojo');
 r=await imp([product({id,size:'',color:'  '})]);assert.equal(r.products[0].size,null);assert.equal(r.products[0].color,null);
 await assert.rejects(imp([product({id,size:'L'}),product({name:'Invalid',color:'x'.repeat(41)})]),e=>e.code==='VALIDATION_FAILED');
 assert.equal((await f.call(catalog.listProducts)).products[0].size,null);
});
test('sale labels are authoritative immutable snapshots, and still share the product inventory',async()=>{
 const f=fixture();const p=(await f.call(catalog.upsertProduct,product({size:'M',color:'Rojo'}))).product;
 const sale=await seedSale(f.user,200);
 await env.pool.query(`INSERT INTO sale_items(sale_id,user_id,line_no,product_id,name_snapshot,icon_snapshot,unit_price_cents,quantity,line_total_cents,size_snapshot,color_snapshot)
 VALUES($1,$2,1,$3,'Playera','bag',100,2,200,'Forged','Forged')`,[sale.id,f.user,p.id]);
 await f.call(catalog.upsertProduct,product({id:p.id,size:'L',color:'Verde'}));
 const view=(await f.call(sales.getSale,{saleId:sale.id})).sale;
 assert.equal(view.items[0].size,'M');assert.equal(view.items[0].color,'Rojo');
 await assert.rejects(env.pool.query('UPDATE sale_items SET size_snapshot=$1 WHERE sale_id=$2',['L',sale.id]),/immutable/);
 await env.pool.query("UPDATE sales SET status='awaiting_payment' WHERE id=$1",[sale.id]);
 await env.pool.query("UPDATE sales SET status='paid' WHERE id=$1",[sale.id]);
 assert.equal((await f.call(catalog.listProducts)).products[0].stockQuantity,3);
});
