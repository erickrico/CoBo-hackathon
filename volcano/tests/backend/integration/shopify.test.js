'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {startDb,makeDeps,newUser,key,sharedDemoPey,clock}=require('../support/harness');
const merchant=require('../../../functions/_shared/backend/services/merchant');
const catalog=require('../../../functions/_shared/backend/services/catalog');
const sales=require('../../../functions/_shared/backend/services/sales');
const shopify=require('../../../functions/_shared/backend/services/shopify');
const {signature}=require('../../../functions/_shared/backend/shopify-transport');
let env,seq=0;
test.before(async()=>{env=await startDb();});
test.after(async()=>{if(env)await env.stop();});
async function fixture(){
 const user=newUser(),now=clock(),pey=sharedDemoPey(),deps=makeDeps(env.pool,{now,pey});
 const auth={userId:user,email:`${user}@example.com`};
 const call=(fn,input={})=>fn({deps,auth,input});
 await call(merchant.upsertProfile,{fullName:'Ana López',businessName:'Tacos Ana',email:auth.email});
 let body=`0121801${String(process.pid%1000).padStart(3,'0')}${String(++seq).padStart(7,'0')}`;
 const sum=[...body].reduce((s,d,i)=>s+(Number(d)*[3,7,1][i%3])%10,0);const clabe=body+((10-sum%10)%10);
 await call(merchant.submitBankAccount,{holderName:'Ana López',clabe,entity:'PERSON',ownershipConfirmed:true,idempotencyKey:key()});
 const bank=(await env.pool.query('SELECT pey_bank_account_id FROM bank_accounts WHERE user_id=$1',[user])).rows[0];
 pey.demoControls.activateAccount(bank.pey_bank_account_id);now.advance(31000);await call(merchant.getMe);
 const shopDomain=`s-${user}.myshopify.com`;
 const connection={shopDomain,shopName:'Test',state:'connected',currency:'MXN',connectionVersion:1,defaultLocation:{id:'gid://shopify/Location/1',name:'Default',eligible:true}};
 const variant={productId:'gid://shopify/Product/1',variantId:'gid://shopify/ProductVariant/1',inventoryItemId:'gid://shopify/InventoryItem/1',productTitle:'Taco',variantTitle:'Rojo',options:[{name:'Color',value:'Rojo'}],photoUrl:'https://cdn.shopify.com/test.png',priceCents:1000,stockQuantity:5,available:true,tracked:true,taxable:false};
 let revision=1;const calls=[];
 deps.shopify={request:async(path,payload)=>{calls.push({path,payload});if(path==='/v1/oauth/start'){connection.attemptId=payload.attemptId;return {authorizeUrl:'https://shopify.example/oauth',callbackUrl:'https://cobo.example/shopify/callback'};}
  if(path==='/v1/import')return {connection,variants:[variant],complete:true,catalogRevision:revision++};
  if(path==='/v1/disconnect')return connection;
  return {saleId:payload.saleId,state:'synced',orderId:'gid://shopify/Order/1',errorCode:null};}};
 const connect=()=>call(shopify.connect,{shopDomain});
 const imported=async()=>{await connect();await call(shopify.refresh);return (await call(catalog.listProducts)).products.find(p=>p.external);};
 const create=(id)=>call(sales.createSale,{idempotencyKey:key(),kind:'itemized',items:[{productId:id,quantity:2}]});
 const pay=async(sale)=>{const qr=(await env.pool.query('SELECT pey_qr_id FROM charges WHERE sale_id=$1',[sale.id])).rows[0].pey_qr_id;pey.demoControls.simulatePayment(qr);now.advance(4000);return call(sales.getSale,{saleId:sale.id});};
 return {user,auth,deps,call,connection,variant,calls,imported,create,pay};
}
test('standalone and quick charges remain usable without connector',async()=>{
 const f=await fixture();f.deps.shopify=null;
 const p=(await f.call(catalog.upsertProduct,{name:'Local',priceCents:1000,trackStock:true,stockQuantity:5})).product;
 const sale=(await f.create(p.id)).sale;assert.equal((await f.pay(sale)).sale.status,'paid');
 assert.equal((await f.call(catalog.listProducts)).products[0].stockQuantity,3);
 assert.equal((await f.call(shopify.status)).shopify.state,'unconfigured');
 assert.equal((await f.call(sales.createSale,{idempotencyKey:key(),kind:'quick',amountCents:100})).sale.status,'awaiting_payment');
 assert.equal((await env.pool.query('SELECT * FROM shopify_outbox WHERE user_id=$1',[f.user])).rowCount,0);
});
test('stable variants preserve local products, enforce read-only, default location and revision ordering',async()=>{
 const f=await fixture();const local=(await f.call(catalog.upsertProduct,{name:'Taco · Rojo',priceCents:300})).product;
 const p=await f.imported();await f.call(shopify.refresh);
 const list=(await f.call(catalog.listProducts)).products;assert.equal(list.length,2);assert.equal(list.find(x=>x.external).id,p.id);assert.ok(list.find(x=>x.id===local.id));
 await assert.rejects(f.call(catalog.upsertProduct,{id:p.id,name:'Overwrite',priceCents:10}),e=>e.code==='SHOPIFY_MANAGED_PRODUCT');
 const stale={eventId:key(),type:'catalog',merchantId:f.user,shopDomain:f.connection.shopDomain,connectionVersion:1,connection:f.connection,variants:[],complete:true,catalogRevision:1};
 await shopify.applyEvent(f.deps,stale);assert.equal((await f.call(catalog.listProducts)).products.length,2);
 f.connection.defaultLocation.id='gid://shopify/Location/2';await f.call(shopify.refresh);
 assert.equal((await f.call(shopify.status)).shopify.errorCode,'default_location_changed');
 await assert.rejects(f.create(p.id));
});
test('verified late-paid creates one intent, retains paid while unknown, retry has identical immutable money/location',async()=>{
 const f=await fixture(),p=await f.imported();
 await env.pool.query('UPDATE merchants SET tips_enabled=true WHERE user_id=$1',[f.user]);
 const sale=(await f.call(sales.createSale,{idempotencyKey:key(),kind:'itemized',items:[{productId:p.id,quantity:2}],tip:{mode:'amount',amountCents:300}})).sale;
 await f.call(sales.cancelSale,{saleId:sale.id});
 assert.equal((await env.pool.query('SELECT * FROM shopify_outbox WHERE sale_id=$1',[sale.id])).rowCount,0);
 const paid=(await f.pay(sale)).sale;assert.equal(paid.status,'paid');assert.equal(paid.shopifySync.state,'queued');
 await f.pay(sale);assert.equal((await env.pool.query('SELECT * FROM shopify_outbox WHERE sale_id=$1',[sale.id])).rowCount,1);
 assert.equal((await f.call(catalog.listProducts)).products[0].stockQuantity,5);
 let payload;f.deps.shopify.request=async(path,p)=>{payload=p;throw new Error('timeout after submit');};
 await shopify.dispatch(f.deps,f.user);assert.equal((await f.call(sales.getSale,{saleId:sale.id})).sale.shopifySync.state,'unknown');
 assert.equal(payload.tipMinor,300);assert.equal(payload.paidTotalMinor,2300);assert.equal(payload.taxMinor,0);assert.equal(payload.locationId,'gid://shopify/Location/1');
 f.deps.shopify.request=async(path,p)=>{assert.equal(path,'/v1/sales/retry');assert.deepEqual(p,payload);return {saleId:sale.id,state:'synced',orderId:'order-1'};};
 await shopify.dispatch(f.deps,f.user);assert.equal((await f.call(sales.getSale,{saleId:sale.id})).sale.status,'paid');
 assert.equal((await f.call(sales.getSale,{saleId:sale.id})).sale.shopifySync.state,'synced');
});
test('disconnect and zero stock block new Shopify sales; tenant cannot read or bind foreign shop',async()=>{
 const f=await fixture(),p=await f.imported();f.variant.stockQuantity=0;
 await assert.rejects(f.create(p.id),e=>e.code==='PRODUCT_UNAVAILABLE');
 f.variant.stockQuantity=5;await f.call(shopify.disconnect);
 await assert.rejects(f.create(p.id),e=>e.code==='PRODUCT_UNAVAILABLE');
 const other=await fixture();assert.equal((await other.call(catalog.listProducts)).products.length,0);
 await assert.rejects(other.call(shopify.connect,{shopDomain:f.connection.shopDomain}),e=>e.code==='SHOPIFY_SHOP_ALREADY_BOUND');
 await assert.rejects(shopify.applyEvent(other.deps,{eventId:key(),type:'connection',merchantId:other.user,shopDomain:f.connection.shopDomain,connectionVersion:1,connection:f.connection}));
});
test('signed callbacks reject forgery, dedupe exact body and reject mismatching replay',async()=>{
 const f=await fixture();await f.imported();
 f.deps.secrets.shopifyCallback='fixture-key';f.deps.secrets.shopifyCallbackPath='/functions/shopify-bridge';
 const event={eventId:key(),type:'connection',merchantId:f.user,shopDomain:f.connection.shopDomain,connectionVersion:1,connection:f.connection};
 const raw=JSON.stringify(event),ts=String(Math.floor(f.deps.now().getTime()/1000));
 const headers={'x-cobo-timestamp':ts,'x-cobo-request-id':event.eventId,'x-cobo-signature':signature('fixture-key',ts,event.eventId,'POST','/functions/shopify-bridge',raw)};
 await assert.rejects(shopify.callback(f.deps,raw,{...headers,'x-cobo-signature':'0'.repeat(64)}));
 await shopify.callback(f.deps,raw,headers);await shopify.callback(f.deps,raw,headers);
 const changed=JSON.stringify({...event,connection:{...event.connection,state:'disconnected'}});
 await assert.rejects(shopify.callback(f.deps,changed,{...headers,'x-cobo-signature':signature('fixture-key',ts,event.eventId,'POST','/functions/shopify-bridge',changed)}),e=>e.code==='SHOPIFY_REPLAY_MISMATCH');
});
test('pending effects block another sale until a newer catalog, stale results cannot regress, client paid flags do nothing',async()=>{
 const f=await fixture(),p=await f.imported();f.variant.stockQuantity=2;
 const sale=(await f.create(p.id)).sale;await f.pay(sale);
 await assert.rejects(f.create(p.id),e=>e.code==='PRODUCT_UNAVAILABLE');
 const countBefore=(await env.pool.query('SELECT count(*)::int n FROM sales WHERE user_id=$1',[f.user])).rows[0].n;
 assert.equal(countBefore,1,'preflight rejects before persisting another QR');
 const result={eventId:key(),type:'sale_result',merchantId:f.user,shopDomain:f.connection.shopDomain,connectionVersion:1,saleId:sale.id,state:'order_recorded',saleRevision:3,orderId:'order-1'};
 await shopify.applyEvent(f.deps,result);
 await shopify.applyEvent(f.deps,{...result,eventId:key(),saleRevision:2,state:'unknown'});
 assert.equal((await f.call(sales.getSale,{saleId:sale.id})).sale.shopifySync.state,'order_recorded');
 await shopify.applyEvent(f.deps,{...result,eventId:key(),saleRevision:4,state:'synced'});
 const fresh=(await f.call(sales.createSale,{idempotencyKey:key(),kind:'quick',amountCents:100,paid:true,status:'paid'})).sale;
 assert.equal(fresh.status,'awaiting_payment');assert.equal(fresh.shopifySync,null);
 await assert.rejects(env.pool.query("UPDATE shopify_outbox SET payload='{}' WHERE sale_id=$1",[sale.id]));
 const client=await env.pool.connect();
 try {
  await client.query('BEGIN');await client.query('GRANT SELECT ON shopify_connections, shopify_outbox, shopify_events TO app_user');await client.query('SET LOCAL ROLE app_user');
  await client.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[f.user]);
  for(const table of ['shopify_connections','shopify_outbox','shopify_events'])assert.equal((await client.query(`SELECT * FROM ${table}`)).rowCount,0);
 } finally {await client.query('ROLLBACK');client.release();}
});
test('connection revisions and incomplete imports cannot revive or erase a catalog; dispatch claims serialize',async()=>{
 const f=await fixture(),p=await f.imported();
 const sale=(await f.create(p.id)).sale;await f.pay(sale);
 let count=0;f.deps.shopify.request=async(path,payload)=>{count++;await new Promise(resolve=>setTimeout(resolve,15));return {saleId:payload.saleId,state:'order_recorded',saleRevision:1,orderId:'order-1'};};
 await Promise.all([shopify.dispatch(f.deps,f.user),shopify.dispatch(f.deps,f.user)]);assert.equal(count,1);
 const e={eventId:key(),type:'connection',merchantId:f.user,shopDomain:f.connection.shopDomain,connectionVersion:1,connection:{...f.connection,connectionRevision:3,state:'disconnected'}};
 await shopify.applyEvent(f.deps,e);
 await shopify.applyEvent(f.deps,{...e,eventId:key(),connection:{...f.connection,connectionRevision:2}});
 assert.equal((await f.call(shopify.status)).shopify.state,'disconnected');
 await shopify.applyEvent(f.deps,{...e,eventId:key(),type:'catalog',connection:{...f.connection,connectionRevision:4},complete:false,variants:[]});
 assert.equal((await f.call(catalog.listProducts)).products[0].id,p.id);
});
test('synced revision floor retains stock protection across delayed pre-adjustment catalogs, then releases on fresh revision',async()=>{
 for (const viaHttp of [false,true]) {
  const f=await fixture(),p=await f.imported();f.variant.stockQuantity=2;
  const sale=(await f.create(p.id)).sale;await f.pay(sale);
  // A snapshot revision 3 has already been generated remotely but its callback
  // is delayed; CoBo currently knows revision 2. The result carries that floor.
  const result={saleId:sale.id,state:'synced',saleRevision:1,catalogRevision:3,orderId:'order-1'};
  if(viaHttp) {f.deps.shopify.request=async()=>result;await shopify.dispatch(f.deps,f.user);}
  else await shopify.applyEvent(f.deps,{eventId:key(),type:'sale_result',merchantId:f.user,shopDomain:f.connection.shopDomain,connectionVersion:1,...result});
  const event={eventId:key(),type:'catalog',merchantId:f.user,shopDomain:f.connection.shopDomain,connectionVersion:1,connection:f.connection,variants:[f.variant],complete:true,catalogRevision:3};
  await shopify.applyEvent(f.deps,event);
  const getProducts=async()=> (await f.call(catalog.listProducts)).products.map(x=>({id:x.id,external:x.external,stock_quantity:x.stockQuantity}));
  await assert.rejects(shopify.validateItems(f.deps,f.user,[{productId:p.id,quantity:1}],await getProducts()),e=>e.code==='PRODUCT_UNAVAILABLE');
  // A genuinely newer snapshot observes replenished stock after the adjustment.
  await shopify.applyEvent(f.deps,{...event,eventId:key(),catalogRevision:4,variants:[{...f.variant,stockQuantity:1}]});
  await shopify.validateItems(f.deps,f.user,[{productId:p.id,quantity:1}],await getProducts());
  assert.equal((await f.call(sales.getSale,{saleId:sale.id})).sale.status,'paid');
 }
});
