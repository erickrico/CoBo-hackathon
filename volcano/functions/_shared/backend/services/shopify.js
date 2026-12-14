'use strict';
const crypto = require('node:crypto');
const db = require('../db');
const { AppError, err, isUniqueViolation } = require('../errors');
const { UUID_RE } = require('../validate');
const { verifyCallback } = require('../shopify-transport');
const CONNECTION_COLS='user_id, shop_domain, state, connection_version, data, last_synced_at, catalog_revision';
const OUTBOX_COLS='sale_id,user_id,payload,state,order_id,error_code,updated_at,lease_id,lease_until,attempts,result_revision,projection_revision';
const STATES=['queued','submitting','unknown','order_recorded','inventory_applied','synced','needs_attention'];
const fail=(code='SHOPIFY_UNAVAILABLE')=>new AppError(409,code,'Revisa la conexión con Shopify.');
const connection=(d,u)=>db.selectOne(d,'shopify_connections',CONNECTION_COLS,q=>q.eq('user_id',u));
function required(deps) { if (!deps.shopify) throw fail('SHOPIFY_UNCONFIGURED'); }
async function status({deps,auth}) {
  const c=await connection(deps.db,auth.userId);
  const binding=await require('./commerce').bindingStatus(deps,auth.userId,'shopify');
  const products=await db.select(deps.db,'products','external',q=>q.eq('user_id',auth.userId).is('archived_at',null).limit(10000));
  const pending=await db.select(deps.db,'shopify_outbox','sale_id',q=>q.eq('user_id',auth.userId).neq('state','synced').limit(10000));
  return {shopify:{configured:Boolean(deps.shopify),state:!deps.shopify?'unconfigured':(binding.store||binding.pendingStore?c?.state:'disconnected')||'disconnected',
    shopDomain:binding.store,pendingShopDomain:binding.pendingStore,verifiedBinding:Boolean(binding.store),shopName:c?.data?.shopName||null,location:c?.data?.defaultLocation?{id:c.data.defaultLocation.id,name:c.data.defaultLocation.name}:null,
    currency:c?.data?.currency==='MXN'?'MXN':null,lastSyncedAt:c?.last_synced_at?new Date(c.last_synced_at).toISOString():null,
    productCount:products.filter(p=>p.external?.source==='shopify').length,pendingSalesCount:pending.length,errorCode:c?.data?.errorCode||null}};
}
async function connect({deps,auth,input}) {
  required(deps);
  const shop=typeof input.shopDomain==='string'?input.shopDomain.trim().toLowerCase():'';
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) throw err.validation({shopDomain:'invalid Shopify domain'});
  if (!await db.selectOne(deps.db,'merchants','id',q=>q.eq('user_id',auth.userId))) throw err.profileRequired();
  const attempt=await require('./commerce').beginSetup(deps,auth.userId,'shopify',shop);
  const result=await deps.shopify.request('/v1/oauth/start',{merchantId:auth.userId,shopDomain:shop,...attempt});
  if(![result.authorizeUrl,result.callbackUrl].every(u=>{try{return new URL(u).protocol==='https:';}catch{return false;}})) throw fail();
  return {authorizeUrl:result.authorizeUrl,callbackUrl:result.callbackUrl};
}
function validateEvent(e) {
  if(!e || !UUID_RE.test(e.merchantId||'') || !UUID_RE.test(e.eventId||'') || !['catalog','connection','sale_result'].includes(e.type) ||
    !Number.isSafeInteger(e.connectionVersion) || e.connectionVersion<1 || typeof e.shopDomain!=='string') throw err.validation({event:'invalid'});
  if(e.type==='sale_result') {if(!UUID_RE.test(e.saleId||'') || !STATES.includes(e.state)) throw err.validation({result:'invalid'});return;}
  const c=e.connection;
  if(!c || c.shopDomain!==e.shopDomain || c.connectionVersion!==e.connectionVersion || !['connecting','connected','disconnected','needs_attention'].includes(c.state)) throw err.validation({connection:'invalid'});
  if(c.state==='connected' && (c.currency!=='MXN' || !c.defaultLocation?.id || c.defaultLocation.eligible!==true)) {
    c.state='needs_attention'; c.errorCode=c.currency!=='MXN'?'unsupported_currency':'default_location_ineligible';
  }
  if(e.type==='catalog' && e.complete===true) {
    if(!Number.isSafeInteger(e.catalogRevision) || e.catalogRevision<1) throw err.validation({catalogRevision:'required'});
    if(!Array.isArray(e.variants) || e.variants.length>10000) throw err.validation({variants:'invalid'});
    const ids=new Set();
    for(const v of e.variants) {
      if(!v.variantId || ids.has(v.variantId) || !v.productId || !v.inventoryItemId || !v.productTitle || !Number.isSafeInteger(v.priceCents) || v.priceCents<1 || v.priceCents>9999999 ||
        (v.stockQuantity!=null && !Number.isSafeInteger(v.stockQuantity)) || typeof v.tracked!=='boolean' || typeof v.available!=='boolean' || !Array.isArray(v.options)) throw err.validation({variants:'invalid variant'});
      ids.add(v.variantId);
      if(v.photoUrl) {try {if(new URL(v.photoUrl).protocol!=='https:') v.photoUrl=null;} catch {v.photoUrl=null;}}
    }
  }
}
async function applyEvent(deps,e,rawDigest) {
  const digest=rawDigest||crypto.createHash('sha256').update(JSON.stringify(e)).digest('hex');
  validateEvent(e);
  const c=await connection(deps.db,e.merchantId);
  if(!c || c.shop_domain!==e.shopDomain) throw fail('SHOPIFY_BINDING_MISMATCH');
  try {await db.insertOne(deps.db,'shopify_events',{id:e.eventId,user_id:e.merchantId,digest,payload:e});}
  catch(error) {if(!isUniqueViolation(error)) throw error;
    const old=await db.selectOne(deps.db,'shopify_events','digest,user_id',q=>q.eq('id',e.eventId));
    if(!old) throw fail('COMMERCE_STORE_ALREADY_BOUND');
    if(old?.digest!==digest || old?.user_id!==e.merchantId) throw fail('SHOPIFY_REPLAY_MISMATCH');
  }
}
async function importCatalog(deps,userId) {
  required(deps);
  const c=await connection(deps.db,userId); if(!c) return;
  const r=await deps.shopify.request('/v1/import',{merchantId:userId});
  await applyEvent(deps,{eventId:crypto.randomUUID(),type:'catalog',merchantId:userId,shopDomain:r.connection.shopDomain,
    connectionVersion:r.connection.connectionVersion,...r});
}
async function refresh(ctx) {await importCatalog(ctx.deps,ctx.auth.userId);await dispatch(ctx.deps,ctx.auth.userId);return status(ctx);}
async function disconnect(ctx) {
  const c=await connection(ctx.deps.db,ctx.auth.userId); if(!c) return status(ctx);
  // Local fail-closed first, even when remote revocation is unavailable.
  await db.update(ctx.deps.db,'shopify_connections',{state:'disconnected',locally_disconnected:true},q=>q.eq('user_id',ctx.auth.userId));
  if(ctx.deps.shopify) {
    const result=await ctx.deps.shopify.request('/v1/disconnect',{merchantId:ctx.auth.userId});
    if(Number.isSafeInteger(result.connectionRevision)) {
      await db.update(ctx.deps.db,'shopify_connections',{connection_revision:result.connectionRevision},q=>q.eq('user_id',ctx.auth.userId).lte('connection_revision',result.connectionRevision));
    }
  }
  return status(ctx);
}
async function syncView(d,userId,saleId) {
  const r=await db.selectOne(d,'shopify_outbox',OUTBOX_COLS,q=>q.eq('sale_id',saleId).eq('user_id',userId));
  return r?{state:r.state,orderId:r.order_id||null,errorCode:r.error_code||null,updatedAt:new Date(r.updated_at).toISOString()}:null;
}
async function dispatch(deps,userId) {
  if(!deps.shopify) return;
  const rows=await db.select(deps.db,'shopify_outbox',OUTBOX_COLS,q=>{let b=q.neq('state','synced');if(userId)b=b.eq('user_id',userId);return b.order('updated_at').limit(20);});
  for(const r of rows) {
    const c=await connection(deps.db,r.user_id); if(c?.state!=='connected') continue;
    if(r.lease_until && new Date(r.lease_until)>deps.now()) continue;
    const lease=crypto.randomUUID();
    const claimed=await db.update(deps.db,'shopify_outbox',{lease_id:lease,lease_until:new Date(deps.now().getTime()+60000).toISOString(),state:'submitting',attempts:r.attempts+1},
      q=>{let b=q.eq('sale_id',r.sale_id).eq('state',r.state);return r.lease_id?b.eq('lease_id',r.lease_id):b.is('lease_id',null);});
    if(!claimed.length) continue;
    try {
      const result=await deps.shopify.request(r.attempts?'/v1/sales/retry':'/v1/sales',r.payload);
      if(result.saleId!==r.sale_id || !STATES.includes(result.state)) throw fail('SHOPIFY_INVALID_RESULT');
      await db.update(deps.db,'shopify_outbox',{state:result.state,result_revision:result.saleRevision||0,projection_revision:Math.max(r.projection_revision||0,c.catalog_revision||0,result.catalogRevision||0),order_id:result.orderId||r.order_id||null,error_code:result.errorCode||null,updated_at:deps.now().toISOString(),lease_until:null},
        q=>q.eq('sale_id',r.sale_id).eq('lease_id',lease).neq('state','synced').lte('result_revision',result.saleRevision||0));
    } catch {
      await db.update(deps.db,'shopify_outbox',{state:'unknown',error_code:'connector_outcome_unknown',updated_at:deps.now().toISOString(),lease_until:null},q=>q.eq('sale_id',r.sale_id).eq('lease_id',lease).eq('state','submitting'));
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
  const outbox=await db.select(deps.db,'shopify_outbox','sale_id,state,projection_revision',q=>q.eq('user_id',userId).limit(10000));
  const bySale=new Map(outbox.map(o=>[o.sale_id,o]));
  const rows=outbox.length?await db.select(deps.db,'sale_items','sale_id,product_id,quantity',q=>q.eq('user_id',userId).in('product_id',items.map(i=>i.productId)).limit(10000)):[];
  const unavailable=products.filter(p=>{
    if(p.external?.source!=='shopify')return false;
    const pending=rows.reduce((sum,i)=>{const o=bySale.get(i.sale_id);return sum+(i.product_id===p.id && o && (o.state!=='synced' || p.external.catalogRevision<=o.projection_revision)?i.quantity:0);},0);
    return !deps.shopify || c?.state!=='connected' || !c.last_synced_at || deps.now()-new Date(c.last_synced_at)>300000 || !p.external.available || p.stock_quantity-pending<items.find(i=>i.productId===p.id).quantity;
  });
  if(unavailable.length) throw err.productUnavailable(unavailable.map(p=>p.id));
}
module.exports={validateItems,status,connect,refresh,disconnect,importCatalog,dispatch,syncView,applyEvent,callback};
