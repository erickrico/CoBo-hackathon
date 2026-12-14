'use strict';
const crypto = require('node:crypto');
const db = require('../db');
const { AppError, err, isUniqueViolation } = require('../errors');
const { UUID_RE } = require('../validate');
const { verifyCallback } = require('../woocommerce-transport');
const CONNECTION_COLS='user_id, store_url, state, connection_version, data, last_synced_at, catalog_revision';
const OUTBOX_COLS='sale_id,user_id,payload,state,order_id,error_code,updated_at,lease_id,lease_until,attempts,result_revision,projection_revision';
const STATES=['queued','submitting','unknown','order_recorded','synced','needs_attention'];
const fail=(code='WOOCOMMERCE_UNAVAILABLE')=>new AppError(409,code,'Revisa la conexión con WooCommerce.');
const connection=(d,u)=>db.selectOne(d,'woocommerce_connections',CONNECTION_COLS,q=>q.eq('user_id',u));
function required(deps) { if (!deps.woocommerce) throw fail('WOOCOMMERCE_UNCONFIGURED'); }
function canonicalStore(value) {
  try {
    if(typeof value!=='string' || value.length>512) throw new Error();
    value=value.trim();
    if(/[\s\x00-\x1f]/.test(value)) throw new Error();
    const raw=value.includes('://')?value:'https://'+value;
    const rawPath=raw.replace(/^[^:]+:\/\//,'').split('/').slice(1).join('/');
    if(rawPath && !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(rawPath)) throw new Error();
    const u=new URL(raw);
    if(u.protocol!=='https:' || u.username || u.password || u.search || u.hash || u.port || !u.hostname.includes('.') || /[\\]/.test(value)) throw new Error();
    return u.origin+u.pathname.replace(/\/+$/,'');
  } catch {throw fail('WOOCOMMERCE_INVALID_URL');}
}
async function status({deps,auth}) {
  const c=await connection(deps.db,auth.userId);
  const binding=await require('./commerce').bindingStatus(deps,auth.userId,'woocommerce');
  const products=(await db.select(deps.db,'products','external,stock_quantity',q=>q.eq('user_id',auth.userId).is('archived_at',null).limit(10000))).filter(p=>p.external?.source==='woocommerce');
  const pending=await db.select(deps.db,'woocommerce_outbox','sale_id',q=>q.eq('user_id',auth.userId).neq('state','synced').limit(10000));
  const ready=products.filter(p=>p.external.available && p.stock_quantity>0).length;
  return {woocommerce:{configured:Boolean(deps.woocommerce),state:!deps.woocommerce?'unconfigured':(binding.store||binding.pendingStore?c?.state:'disconnected')||'disconnected',
    storeUrl:binding.store,pendingStoreUrl:binding.pendingStore,verifiedBinding:Boolean(binding.store),storeName:c?.data?.storeName||null,
    currency:c?.data?.currency==='MXN'?'MXN':null,lastSyncedAt:c?.last_synced_at?new Date(c.last_synced_at).toISOString():null,
    importedCount:c?.data?.importedCount??null,productCount:products.filter(p=>p.external.eligible).length,readyCount:ready,
    unavailableCount:products.length-ready,pendingSalesCount:pending.length,errorCode:c?.data?.errorCode||null}};
}
async function connect({deps,auth,input}) {
  required(deps);
  const store=canonicalStore(input.storeUrl);
  if(!await db.selectOne(deps.db,'merchants','id',q=>q.eq('user_id',auth.userId))) throw err.profileRequired();
  const attempt=await require('./commerce').beginSetup(deps,auth.userId,'woocommerce',store);
  const result=await deps.woocommerce.request('/v1/auth/start',{merchantId:auth.userId,storeUrl:store,...attempt});
  if(![result.authorizeUrl,result.callbackUrl].every(u=>{try{return new URL(u).protocol==='https:';}catch{return false;}}))throw fail();
  return {authorizeUrl:result.authorizeUrl,callbackUrl:result.callbackUrl};
}
function eligible(v) {
 return (!v.unavailableReason || v.unavailableReason==='out_of_stock') && ['simple','variation'].includes(v.type) && (v.type==='simple'?v.variationId===null:typeof v.variationId==='string' && /^[1-9][0-9]*$/.test(v.variationId)) &&
 v.published===true && v.tracked===true && v.taxable===false && v.backorders===false && v.stockOwnership==='self' &&
 Number.isSafeInteger(v.stockQuantity) && v.stockQuantity>=0 && Number.isSafeInteger(v.priceCents) && v.priceCents>0 && v.priceCents<=9999999;
}
function validateEvent(e) {
  if(!e || !UUID_RE.test(e.merchantId||'') || !UUID_RE.test(e.eventId||'') || !['catalog','connection','sale_result'].includes(e.type) ||
    !Number.isSafeInteger(e.connectionVersion) || e.connectionVersion<1 || typeof e.storeUrl!=='string') throw err.validation({event:'invalid'});
  if(e.type==='sale_result') {if(!UUID_RE.test(e.saleId||'') || !STATES.includes(e.state) || !Number.isSafeInteger(e.saleRevision) || e.saleRevision<1 || !Number.isSafeInteger(e.catalogRevision) || e.catalogRevision<0 || (e.state==='synced' && !e.orderId)) throw err.validation({result:'invalid'});return;}
  const c=e.connection;
  if(!c || c.storeUrl!==e.storeUrl || c.connectionVersion!==e.connectionVersion || !['connecting','connected','disconnected','needs_attention'].includes(c.state)) throw err.validation({connection:'invalid'});
  if(!Number.isSafeInteger(c.connectionRevision) || c.connectionRevision<1 || (c.importedCount!=null && (!Number.isSafeInteger(c.importedCount)||c.importedCount<0))) throw err.validation({connection:'invalid revision/count'});
  if(canonicalStore(c.storeUrl)!==c.storeUrl) throw err.validation({storeUrl:'noncanonical'});
  if(c.state==='connected' && c.currency!=='MXN') {c.state='needs_attention';c.errorCode='currency_not_mxn';}
  if(e.type==='catalog' && e.complete===true) {
    if(!Number.isSafeInteger(e.catalogRevision) || e.catalogRevision<1 || !Array.isArray(e.variants) || e.variants.length>10000) throw err.validation({catalog:'invalid'});
    const ids=new Set();
    for(const v of e.variants) {
      const id=v.productId+':'+(v.variationId||'');
      if(typeof v.productId!=='string' || !/^[1-9][0-9]*$/.test(v.productId) || ids.has(id) || typeof v.productTitle!=='string' || !v.productTitle || !Array.isArray(v.options)) throw err.validation({variants:'invalid'});
      ids.add(id);
      // Missing/unsupported eligibility is explicitly unavailable, never guessed.
      v.eligible=eligible(v); v.available=v.eligible && v.available===true && v.stockQuantity>0;
      if(!Number.isSafeInteger(v.priceCents)||v.priceCents<1||v.priceCents>9999999)v.priceCents=1;
      if(!Number.isSafeInteger(v.stockQuantity)||v.stockQuantity<0)v.stockQuantity=0;
      if(v.photoUrl) {try {if(new URL(v.photoUrl).protocol!=='https:')v.photoUrl=null;}catch{v.photoUrl=null;}}
    }
  }
}
async function applyEvent(deps,e,rawDigest) {
  const digest=rawDigest||crypto.createHash('sha256').update(JSON.stringify(e)).digest('hex');
  e=structuredClone(e);
  validateEvent(e);
  const c=await connection(deps.db,e.merchantId);
  if(!c || c.store_url!==e.storeUrl) throw fail('WOOCOMMERCE_BINDING_MISMATCH');
  try {await db.insertOne(deps.db,'woocommerce_events',{id:e.eventId,user_id:e.merchantId,digest,payload:e});}
  catch(error) {if(!isUniqueViolation(error)) throw error;
    const old=await db.selectOne(deps.db,'woocommerce_events','digest,user_id',q=>q.eq('id',e.eventId));
    if(!old) throw fail('COMMERCE_STORE_ALREADY_BOUND');
    if(old?.digest!==digest || old?.user_id!==e.merchantId) throw fail('WOOCOMMERCE_REPLAY_MISMATCH');
  }
}
async function importCatalog(deps,userId) {
  required(deps);
  const c=await connection(deps.db,userId); if(!c) return;
  const r=await deps.woocommerce.request('/v1/import',{merchantId:userId});
  await applyEvent(deps,{eventId:crypto.randomUUID(),type:'catalog',merchantId:userId,storeUrl:r.connection.storeUrl,
    connectionVersion:r.connection.connectionVersion,...r});
}
async function refresh(ctx) {await importCatalog(ctx.deps,ctx.auth.userId);await dispatch(ctx.deps,ctx.auth.userId);return status(ctx);}
async function disconnect(ctx) {
  const c=await connection(ctx.deps.db,ctx.auth.userId); if(!c) return status(ctx);
  // Local fail-closed first, even when remote revocation is unavailable.
  await db.update(ctx.deps.db,'woocommerce_connections',{state:'disconnected',locally_disconnected:true},q=>q.eq('user_id',ctx.auth.userId));
  if(ctx.deps.woocommerce) {
    const result=await ctx.deps.woocommerce.request('/v1/disconnect',{merchantId:ctx.auth.userId});
    if(Number.isSafeInteger(result.connectionRevision)) {
      await db.update(ctx.deps.db,'woocommerce_connections',{connection_revision:result.connectionRevision},q=>q.eq('user_id',ctx.auth.userId).lte('connection_revision',result.connectionRevision));
    }
  }
  return status(ctx);
}
async function syncView(d,userId,saleId) {
  const r=await db.selectOne(d,'woocommerce_outbox',OUTBOX_COLS,q=>q.eq('sale_id',saleId).eq('user_id',userId));
  return r?{state:r.state,orderId:r.order_id||null,errorCode:r.error_code||null,updatedAt:new Date(r.updated_at).toISOString()}:null;
}
async function dispatch(deps,userId) {
  if(!deps.woocommerce) return;
  const rows=await db.select(deps.db,'woocommerce_outbox',OUTBOX_COLS,q=>{let b=q.neq('state','synced');if(userId)b=b.eq('user_id',userId);return b.order('updated_at').limit(20);});
  for(const r of rows) {
    const c=await connection(deps.db,r.user_id); if(c?.state!=='connected') continue;
    if(r.lease_until && new Date(r.lease_until)>deps.now()) continue;
    const lease=crypto.randomUUID();
    const claimed=await db.update(deps.db,'woocommerce_outbox',{lease_id:lease,lease_until:new Date(deps.now().getTime()+60000).toISOString(),state:'submitting',attempts:r.attempts+1},
      q=>{let b=q.eq('sale_id',r.sale_id).eq('state',r.state);return r.lease_id?b.eq('lease_id',r.lease_id):b.is('lease_id',null);});
    if(!claimed.length) continue;
    try {
      const result=await deps.woocommerce.request(r.attempts?'/v1/sales/retry':'/v1/sales',r.payload);
      if(result.saleId!==r.sale_id || !STATES.includes(result.state) || !Number.isSafeInteger(result.saleRevision) || result.saleRevision<1 || !Number.isSafeInteger(result.catalogRevision) || result.catalogRevision<0 || (result.state==='synced' && !result.orderId)) throw fail('WOOCOMMERCE_INVALID_RESULT');
      await db.update(deps.db,'woocommerce_outbox',{state:result.state,result_revision:result.saleRevision||0,projection_revision:Math.max(r.projection_revision||0,c.catalog_revision||0,result.catalogRevision||0),order_id:result.orderId||r.order_id||null,error_code:result.errorCode||null,updated_at:deps.now().toISOString(),lease_until:null},
        q=>q.eq('sale_id',r.sale_id).eq('lease_id',lease).neq('state','synced').lte('result_revision',result.saleRevision||0));
    } catch {
      await db.update(deps.db,'woocommerce_outbox',{state:'unknown',error_code:'connector_outcome_unknown',updated_at:deps.now().toISOString(),lease_until:null},q=>q.eq('sale_id',r.sale_id).eq('lease_id',lease).eq('state','submitting'));
    }
  }
}
async function callback(deps,raw,headers) {
  if(!verifyCallback(deps,raw,headers)) throw err.unauthenticated();
  let e; try{e=JSON.parse(raw);}catch{throw err.validation({body:'invalid JSON'});}
  // Request replay is persisted independently of business event identity.
  if(headers['x-cobo-request-id']!==e.eventId) throw err.validation({eventId:'must equal signed request ID'});
  try {await applyEvent(deps,e,crypto.createHash('sha256').update(raw).digest('hex'));}
  catch(error) {if(require('./commerce').rejectedSetup(error))return {accepted:false};throw error;}
  return {accepted:true};
}
async function validateItems(deps,userId,items,products) {
  const c=await connection(deps.db,userId);
  const outbox=await db.select(deps.db,'woocommerce_outbox','sale_id,state,projection_revision',q=>q.eq('user_id',userId).limit(10000));
  const bySale=new Map(outbox.map(o=>[o.sale_id,o]));
  const rows=outbox.length?await db.select(deps.db,'sale_items','sale_id,product_id,quantity',q=>q.eq('user_id',userId).in('product_id',items.map(i=>i.productId)).limit(10000)):[];
  const unavailable=products.filter(p=>{
    if(p.external?.source!=='woocommerce')return false;
    const pending=rows.reduce((sum,i)=>{const o=bySale.get(i.sale_id);return sum+(i.product_id===p.id && o && (o.state!=='synced' || p.external.catalogRevision<=o.projection_revision)?i.quantity:0);},0);
    return !deps.woocommerce || c?.state!=='connected' || !c.last_synced_at || deps.now()-new Date(c.last_synced_at)>300000 || p.external.storeUrl!==c.store_url || p.external.connectionVersion!==c.connection_version || !p.external.available || p.stock_quantity-pending<items.find(i=>i.productId===p.id).quantity;
  });
  if(unavailable.length) throw err.productUnavailable(unavailable.map(p=>p.id));
}
module.exports={canonicalStore,eligible,validateItems,status,connect,refresh,disconnect,importCatalog,dispatch,syncView,applyEvent,callback};
