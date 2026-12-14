'use strict';
const db = require('../db');
const crypto = require('node:crypto');
const { AppError, err } = require('../errors');

async function assertBinding(d,userId,provider,store) {
  const b=await db.selectOne(d,'commerce_bindings','provider,store',q=>q.eq('user_id',userId));
  if(b && b.provider!==provider) throw new AppError(409,'COMMERCE_PROVIDER_ALREADY_BOUND','Ya tienes una tienda vinculada.');
  if(b && b.store!==store) throw new AppError(409,provider==='shopify'?'SHOPIFY_SHOP_ALREADY_BOUND':'WOOCOMMERCE_STORE_ALREADY_BOUND','Solo puedes reconectar la misma tienda.');
  const owner=await db.selectOne(d,'commerce_bindings','user_id',q=>q.eq('provider',provider).eq('store',store));
  if(owner && owner.user_id!==userId) throw new AppError(409,provider==='shopify'?'SHOPIFY_SHOP_ALREADY_BOUND':'WOOCOMMERCE_STORE_ALREADY_BOUND','La tienda ya está vinculada.');
}
async function beginSetup(deps,userId,provider,store) {
  await assertBinding(deps.db,userId,provider,store);
  try {
    const row=await db.insertOne(deps.db,'commerce_setup_requests',{id:crypto.randomUUID(),user_id:userId,provider,store});
    return {attemptId:row.id,attemptExpiresAt:new Date(row.expires_at).toISOString()};
  } catch(error) {await assertBinding(deps.db,userId,provider,store);throw error;}
}
async function bindingStatus(deps,userId,provider) {
  const binding=await db.selectOne(deps.db,'commerce_bindings','provider,store',q=>q.eq('user_id',userId));
  const attempt=await db.selectOne(deps.db,'commerce_setup_attempts','provider,store,expires_at',q=>q.eq('user_id',userId));
  return {store:binding?.provider===provider?binding.store:null,
    pendingStore:!binding && attempt?.provider===provider && new Date(attempt.expires_at)>deps.now()?attempt.store:null};
}
const rejectedSetup=error=>/stale_setup_attempt/.test(error.message||'') || ['COMMERCE_STORE_ALREADY_BOUND','COMMERCE_PROVIDER_ALREADY_BOUND','SHOPIFY_BINDING_MISMATCH','WOOCOMMERCE_BINDING_MISMATCH'].includes(error.code);
function cartProvider(products,tip) {
  const external=products.filter(p=>p.external);
  if(external.some(p=>!['shopify','woocommerce'].includes(p.external.source))) throw err.productUnavailable(external.map(p=>p.id));
  const providers=new Set(external.map(p=>p.external.source));
  if(providers.has('woocommerce') && (providers.size!==1 || external.length!==products.length || tip.mode!=='none')) {
    throw new AppError(409,'WOOCOMMERCE_CART_UNSUPPORTED','Usa solo productos de WooCommerce y sin propina para este cobro.');
  }
  return providers.values().next().value || null;
}
async function revalidateWoo(deps,userId,items,products) {
  const ext=products[0].external;
  let result;
  try {
    result=await deps.woocommerce.request('/v1/validate',{merchantId:userId,storeUrl:ext.storeUrl,connectionVersion:ext.connectionVersion,
      lines:items.map(i=>{const p=products.find(p=>p.id===i.productId);return {productId:p.external.productId,variationId:p.external.variationId,quantity:i.quantity,unitPriceMinor:p.price_cents};})});
  } catch(error) {
    if(['stock_changed','paid_stock_conflict','price_changed','product_ineligible'].includes(error.code)) throw err.productUnavailable(items.map(i=>i.productId));
    throw error;
  }
  const checked=Date.parse(result.checkedAt);
  if(result.valid!==true || !Number.isFinite(checked) || Math.abs(deps.now().getTime()-checked)>60000) throw err.productUnavailable(items.map(i=>i.productId));
}
module.exports={assertBinding,beginSetup,bindingStatus,rejectedSetup,cartProvider,revalidateWoo};
