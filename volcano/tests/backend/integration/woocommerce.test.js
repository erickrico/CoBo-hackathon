'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {startDb,makeDeps,newUser,key,sharedDemoPey,clock}=require('../support/harness');
const merchant=require('../../../functions/_shared/backend/services/merchant');
const catalog=require('../../../functions/_shared/backend/services/catalog');
const sales=require('../../../functions/_shared/backend/services/sales');
const woocommerce=require('../../../functions/_shared/backend/services/woocommerce');
const {signature}=require('../../../functions/_shared/backend/woocommerce-transport');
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
 const storeUrl=`https://s-${user}.example.com/shop`;
 const connection={storeUrl,storeName:'Test',state:'connected',currency:'MXN',connectionVersion:1,connectionRevision:1,importedCount:null};
 const variant={productId:'1',variationId:null,type:'simple',stockOwnership:'self',published:true,backorders:false,productTitle:'Taco',variantTitle:'Rojo',options:[{name:'Color',value:'Rojo'}],photoUrl:'https://cdn.woocommerce.com/test.png',priceCents:1000,stockQuantity:5,available:true,tracked:true,taxable:false};
 let revision=1;const calls=[];
 deps.woocommerce={request:async(path,payload)=>{calls.push({path,payload});if(path==='/v1/auth/start'){connection.attemptId=payload.attemptId;return {authorizeUrl:'https://woocommerce.example/oauth',callbackUrl:'https://cobo.example/woocommerce/callback'};}
  if(path==='/v1/validate')return {valid:true,checkedAt:now().toISOString()};
  if(path==='/v1/import')return {connection,variants:[variant],complete:true,catalogRevision:revision++};
  if(path==='/v1/disconnect')return connection;
  return {saleId:payload.saleId,state:'synced',orderId:'gid://woocommerce/Order/1',errorCode:null,saleRevision:1,catalogRevision:revision-1};}};
 const connect=()=>call(woocommerce.connect,{storeUrl});
 const imported=async()=>{await connect();await call(woocommerce.refresh);return (await call(catalog.listProducts)).products.find(p=>p.external);};
 const create=(id)=>call(sales.createSale,{idempotencyKey:key(),kind:'itemized',items:[{productId:id,quantity:2}]});
 const pay=async(sale)=>{const qr=(await env.pool.query('SELECT pey_qr_id FROM charges WHERE sale_id=$1',[sale.id])).rows[0].pey_qr_id;pey.demoControls.simulatePayment(qr);now.advance(4000);return call(sales.getSale,{saleId:sale.id});};
 return {user,auth,deps,call,connection,variant,calls,imported,create,pay};
}
test('Woo-only routing, immutable late-paid intent and reconciled retries never enter Shopify',async()=>{
 const f=await fixture(); f.deps.shopify={request:()=>{throw new Error('Woo reached Shopify');}};
 assert.equal((await f.call(woocommerce.status)).woocommerce.importedCount,null);
 const p=await f.imported(); assert.equal(p.external.locationId,undefined);assert.equal(p.external.inventoryItemId,undefined);
 assert.equal((await f.call(woocommerce.status)).woocommerce.importedCount,1);
 const sale=(await f.create(p.id)).sale;
 assert.ok(f.calls.some(c=>c.path==='/v1/validate'));
 await f.call(sales.cancelSale,{saleId:sale.id});
 assert.equal((await env.pool.query('SELECT * FROM woocommerce_outbox WHERE sale_id=$1',[sale.id])).rowCount,0);
 await f.pay(sale);await f.pay(sale);
 assert.equal((await env.pool.query('SELECT * FROM woocommerce_outbox WHERE sale_id=$1',[sale.id])).rowCount,1);
 assert.equal((await env.pool.query('SELECT * FROM shopify_outbox WHERE sale_id=$1',[sale.id])).rowCount,0);
 let body;f.deps.woocommerce.request=async(path,payload)=>{body=payload;throw Error('timeout after submit');};
 await woocommerce.dispatch(f.deps,f.user);
 let view=(await f.call(sales.getSale,{saleId:sale.id})).sale;
 assert.equal(view.status,'paid');assert.equal(view.woocommerceSync.state,'unknown');assert.equal(view.shopifySync,null);
 assert.equal(body.tipMinor,0);assert.equal(body.taxMinor,0);assert.equal(body.paidTotalMinor,2000);assert.equal(body.lines[0].variationId,null);assert.equal(body.locationId,undefined);
 f.deps.woocommerce.request=async(path,payload)=>{assert.equal(path,'/v1/sales/retry');assert.deepEqual(payload,body);return {saleId:sale.id,state:'synced',saleRevision:1,catalogRevision:3,orderId:'42'};};
 await woocommerce.dispatch(f.deps,f.user);await woocommerce.dispatch(f.deps,f.user);
 assert.equal((await f.call(sales.getSale,{saleId:sale.id})).sale.woocommerceSync.state,'synced');
 await assert.rejects(env.pool.query("UPDATE woocommerce_outbox SET payload='{}' WHERE sale_id=$1",[sale.id]));
 assert.equal((await f.call(catalog.listProducts)).products[0].stockQuantity,5);
});
test('unverified reservations are replaceable; verified binding rejects store/provider switching',async()=>{
 const user=newUser();
 const results=await Promise.allSettled([
 env.pool.query("INSERT INTO shopify_connections(user_id,shop_domain,state) VALUES($1,$2,'connecting')",[user,`${user}.myshopify.com`]),
 env.pool.query("INSERT INTO woocommerce_connections(user_id,store_url,state) VALUES($1,$2,'connecting')",[user,`https://${user}.example.com`])]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,2);
 assert.equal((await env.pool.query('SELECT * FROM commerce_bindings WHERE user_id=$1',[user])).rowCount,0);
 const f=await fixture();await f.imported();await f.call(woocommerce.disconnect);
 await assert.rejects(f.call(woocommerce.connect,{storeUrl:'https://other.example.com'}),e=>e.code==='WOOCOMMERCE_STORE_ALREADY_BOUND');
 f.deps.shopify={request:()=>{throw Error('should not call');}};
 await assert.rejects(require('../../../functions/_shared/backend/services/shopify').connect({deps:f.deps,auth:f.auth,input:{shopDomain:'other.myshopify.com'}}),e=>e.code==='COMMERCE_PROVIDER_ALREADY_BOUND');
 await assert.rejects(env.pool.query('DELETE FROM woocommerce_connections WHERE user_id=$1',[f.user]));
});
test('wrong store and superseded/expired callbacks cannot bind; concurrent provider finalization has one winner',async()=>{
 const f=await fixture();
 await f.call(woocommerce.connect,{storeUrl:'https://wrong.example.com'});
 let st=(await f.call(woocommerce.status)).woocommerce;
 assert.equal(st.storeUrl,null);assert.equal(st.pendingStoreUrl,'https://wrong.example.com');
 const oldToken=f.connection.attemptId;
 await f.call(woocommerce.connect,{storeUrl:f.connection.storeUrl});
 const currentToken=f.connection.attemptId;
 const base={eventId:key(),type:'connection',merchantId:f.user,storeUrl:f.connection.storeUrl,connectionVersion:1,connection:f.connection};
 await assert.rejects(woocommerce.applyEvent(f.deps,{...base,attemptId:oldToken}),/stale_setup_attempt/);
 await env.pool.query("UPDATE commerce_setup_attempts SET expires_at=now()-interval '1 second' WHERE user_id=$1",[f.user]);
 await assert.rejects(woocommerce.applyEvent(f.deps,{...base,attemptId:currentToken}),/stale_setup_attempt/);
 await f.call(woocommerce.connect,{storeUrl:f.connection.storeUrl});
 const wooToken=f.connection.attemptId;
 const commerce=require('../../../functions/_shared/backend/services/commerce');
 const shop='race-'+f.user+'.myshopify.com';
 const shopAttempt=await commerce.beginSetup(f.deps,f.user,'shopify',shop);
 const shopEvent={eventId:key(),type:'connection',merchantId:f.user,shopDomain:shop,connectionVersion:1,attemptId:shopAttempt.attemptId,
 connection:{shopDomain:shop,state:'connected',currency:'MXN',connectionVersion:1,connectionRevision:1,defaultLocation:{id:'L1',name:'Default',eligible:true}}};
 const race=await Promise.allSettled([
 woocommerce.applyEvent(f.deps,{...base,eventId:key(),attemptId:wooToken}),
 require('../../../functions/_shared/backend/services/shopify').applyEvent(f.deps,shopEvent)]);
 assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
 const binding=(await env.pool.query('SELECT * FROM commerce_bindings WHERE user_id=$1',[f.user])).rows[0];assert.equal(binding.provider,'shopify');
 st=(await f.call(woocommerce.status)).woocommerce;assert.equal(st.storeUrl,null);assert.equal(st.pendingStoreUrl,null);
 f.deps.secrets.woocommerceCallback='secret';f.deps.secrets.woocommerceCallbackPath='/functions/woocommerce-bridge';
 const event={...base,eventId:key(),attemptId:wooToken},raw=JSON.stringify(event),ts=String(Math.floor(f.deps.now().getTime()/1000));
 assert.deepEqual(await woocommerce.callback(f.deps,raw,{'x-cobo-timestamp':ts,'x-cobo-request-id':event.eventId,'x-cobo-signature':signature('secret',ts,event.eventId,'POST','/functions/woocommerce-bridge',raw)}),{accepted:false});
});
test('pre-QR proof rejects tips, mixed carts, unknown providers and ineligible stock',async()=>{
 const f=await fixture(),p=await f.imported();
 await env.pool.query('UPDATE merchants SET tips_enabled=true WHERE user_id=$1',[f.user]);
 const local=(await f.call(catalog.upsertProduct,{name:'Local',priceCents:100})).product;
 const create=extra=>f.call(sales.createSale,{idempotencyKey:key(),kind:'itemized',items:[{productId:p.id,quantity:1}],...extra});
 await assert.rejects(create({tip:{mode:'amount',amountCents:10}}),e=>e.code==='WOOCOMMERCE_CART_UNSUPPORTED');
 await assert.rejects(create({items:[{productId:p.id,quantity:1},{productId:local.id,quantity:1}]}),e=>e.code==='WOOCOMMERCE_CART_UNSUPPORTED');
 for(const patch of [{taxable:true},{tracked:false},{backorders:true},{stockOwnership:'parent'},{stockQuantity:null},{published:false}]) {
  const original={...f.variant};Object.assign(f.variant,patch);await assert.rejects(create({}),e=>e.code==='PRODUCT_UNAVAILABLE');Object.assign(f.variant,original);
 }
 assert.equal((await env.pool.query('SELECT * FROM charges WHERE user_id=$1',[f.user])).rowCount,0);
 await f.call(woocommerce.disconnect);await assert.rejects(create({}),e=>e.code==='PRODUCT_UNAVAILABLE');
 assert.equal((await f.call(sales.createSale,{idempotencyKey:key(),kind:'quick',amountCents:100})).sale.status,'awaiting_payment');
 assert.equal((await f.call(sales.createSale,{idempotencyKey:key(),kind:'itemized',items:[{productId:local.id,quantity:1}]})).sale.status,'awaiting_payment');
});
test('complete publication, revision ordering, delayed snapshots, tenant isolation and signed replay',async()=>{
 const f=await fixture(),p=await f.imported();f.variant.stockQuantity=2;
 const sale=(await f.create(p.id)).sale;await f.pay(sale);
 const base={merchantId:f.user,storeUrl:f.connection.storeUrl,connectionVersion:1};
 const result={...base,eventId:key(),type:'sale_result',saleId:sale.id,state:'synced',saleRevision:2,catalogRevision:3,orderId:'42'};
 await woocommerce.applyEvent(f.deps,result);
 await woocommerce.applyEvent(f.deps,{...result,eventId:key(),state:'unknown',saleRevision:1});
 const event={...base,eventId:key(),type:'catalog',connection:f.connection,variants:[f.variant],complete:true,catalogRevision:3};
 await woocommerce.applyEvent(f.deps,event);
 const products=async()=>(await f.call(catalog.listProducts)).products.map(x=>({id:x.id,external:x.external,stock_quantity:x.stockQuantity}));
 await assert.rejects(woocommerce.validateItems(f.deps,f.user,[{productId:p.id,quantity:1}],await products()),e=>e.code==='PRODUCT_UNAVAILABLE');
 await woocommerce.applyEvent(f.deps,{...event,eventId:key(),catalogRevision:4,variants:[{...f.variant,stockQuantity:1}]});
 await woocommerce.validateItems(f.deps,f.user,[{productId:p.id,quantity:1}],await products());
 await woocommerce.applyEvent(f.deps,{...event,eventId:key(),catalogRevision:5,complete:false,variants:[]});
 assert.equal((await products())[0].id,p.id);
 const other=await fixture();await assert.rejects(woocommerce.applyEvent(other.deps,{...event,eventId:key(),merchantId:other.user}));
 f.deps.secrets.woocommerceCallback='secret';f.deps.secrets.woocommerceCallbackPath='/functions/woocommerce-bridge';
 const e={...base,eventId:key(),type:'connection',connection:f.connection},raw=JSON.stringify(e),ts=String(Math.floor(f.deps.now().getTime()/1000));
 const headers={'x-cobo-timestamp':ts,'x-cobo-request-id':e.eventId,'x-cobo-signature':signature('secret',ts,e.eventId,'POST','/functions/woocommerce-bridge',raw)};
 await assert.rejects(woocommerce.callback(f.deps,raw,{...headers,'x-cobo-signature':'0'.repeat(64)}));
 await woocommerce.callback(f.deps,raw,headers);await woocommerce.callback(f.deps,raw,headers);
 const changed=JSON.stringify({...e,connection:{...f.connection,state:'disconnected'}});
 await assert.rejects(woocommerce.callback(f.deps,changed,{...headers,'x-cobo-signature':signature('secret',ts,e.eventId,'POST','/functions/woocommerce-bridge',changed)}),e=>e.code==='WOOCOMMERCE_REPLAY_MISMATCH');
 const client=await env.pool.connect();try {await client.query('BEGIN');await client.query('GRANT SELECT ON woocommerce_connections,woocommerce_events,woocommerce_outbox,commerce_bindings TO app_user');await client.query('SET LOCAL ROLE app_user');for(const t of ['woocommerce_connections','woocommerce_events','woocommerce_outbox','commerce_bindings'])assert.equal((await client.query(`SELECT * FROM ${t}`)).rowCount,0);}finally{await client.query('ROLLBACK');client.release();}
});
test('concurrent dispatch claims serialize and HTTP results retain delayed-catalog floor',async()=>{
 const f=await fixture(),p=await f.imported(),sale=(await f.create(p.id)).sale;await f.pay(sale);
 let calls=0;f.deps.woocommerce.request=async()=>{calls++;await new Promise(r=>setTimeout(r,15));return {saleId:sale.id,state:'synced',saleRevision:2,catalogRevision:8,orderId:'42'};};
 await Promise.all([woocommerce.dispatch(f.deps,f.user),woocommerce.dispatch(f.deps,f.user)]);
 assert.equal(calls,1);
 assert.equal(Number((await env.pool.query('SELECT projection_revision FROM woocommerce_outbox WHERE sale_id=$1',[sale.id])).rows[0].projection_revision),8);
 await env.pool.query('UPDATE woocommerce_outbox SET projection_revision=1 WHERE sale_id=$1',[sale.id]);
 assert.equal(Number((await env.pool.query('SELECT projection_revision FROM woocommerce_outbox WHERE sale_id=$1',[sale.id])).rows[0].projection_revision),8);
});
test('new migrations reapply over existing Shopify and Woo bindings and paid history',async()=>{
 const fs=require('node:fs'),path=require('node:path');
 const dir=path.join(__dirname,'../../../migrations');
 const before=(await env.pool.query('SELECT count(*)::int n FROM woocommerce_outbox')).rows[0].n;
 for(const file of fs.readdirSync(dir).filter(f=>/^2\d\d_.*\.sql$/.test(f) && Number(f.slice(0,3))>204).sort()) await env.pool.query(fs.readFileSync(path.join(dir,file),'utf8'));
 assert.equal((await env.pool.query('SELECT count(*)::int n FROM woocommerce_outbox')).rows[0].n,before);
});
test('lost accepted acknowledgement retries after expiry; expired fresh reconnect cannot finalize',async()=>{
 const f=await fixture();await f.call(woocommerce.connect,{storeUrl:f.connection.storeUrl});
 const e={eventId:key(),type:'connection',merchantId:f.user,storeUrl:f.connection.storeUrl,connectionVersion:1,attemptId:f.connection.attemptId,connection:{...f.connection,pendingFinalization:true}};
 await woocommerce.applyEvent(f.deps,e);
 await env.pool.query("UPDATE commerce_setup_attempts SET expires_at=now()-interval '1 second' WHERE user_id=$1",[f.user]);
 await woocommerce.applyEvent(f.deps,e);
 await f.call(woocommerce.connect,{storeUrl:f.connection.storeUrl});
 await env.pool.query("UPDATE commerce_setup_attempts SET expires_at=now()-interval '1 second' WHERE user_id=$1",[f.user]);
 await assert.rejects(woocommerce.applyEvent(f.deps,{...e,eventId:key(),attemptId:f.connection.attemptId,connection:{...f.connection,pendingFinalization:true}}),/stale_setup_attempt/);
 assert.equal((await f.call(woocommerce.status)).woocommerce.storeUrl,f.connection.storeUrl);
});
