'use strict';
const crypto = require('node:crypto');
const { AppError } = require('./errors');
function signature(secret, timestamp, requestId, method, path, raw) {
  return crypto.createHmac('sha256', secret).update([timestamp, requestId, method, path, raw].join('\n')).digest('hex');
}
function createWooCommerceTransport(env, fetchImpl = globalThis.fetch) {
  if (!env.COBO_WOOCOMMERCE_CONNECTOR_URL || !env.COBO_WOOCOMMERCE_REQUEST_SECRET) return null;
  let base;
  try { base = new URL(env.COBO_WOOCOMMERCE_CONNECTOR_URL); } catch { return null; }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') return null;
  return { async request(path, payload) {
    const raw = JSON.stringify(payload), timestamp = String(Math.floor(Date.now()/1000)), requestId = crypto.randomUUID();
    const res = await fetchImpl(new URL(path, base), { method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
      headers: { 'content-type':'application/json', 'X-CoBo-Timestamp':timestamp, 'X-CoBo-Request-Id':requestId,
        'X-CoBo-Signature':signature(env.COBO_WOOCOMMERCE_REQUEST_SECRET,timestamp,requestId,'POST',path,raw) }, body:raw });
    if (!res.ok) {
      let reason; try {reason=(await res.json()).errorCode;}catch {}
      reason=({store_not_allowlisted:'store_not_allowed',unsafe_destination:'invalid_store_url',unsupported_currency:'currency_not_mxn',provider_request_rejected:'rest_blocked',provider_redirect_refused:'rest_blocked'})[reason]||reason;
      const allowed=['woo_not_found','rest_blocked','currency_not_mxn','invalid_store_url','store_not_allowed','stock_changed','paid_stock_conflict','price_changed','product_ineligible','woocommerce_reconnect_required'];
      throw new AppError(409,allowed.includes(reason)?reason:'WOOCOMMERCE_UNAVAILABLE','No pudimos actualizar WooCommerce.',{retryable:true});
    }
    return res.json();
  }};
}
function verifyCallback(deps, raw, headers) {
  const { woocommerceCallback: secret, woocommerceCallbackPath: path } = deps.secrets || {};
  if (!secret || !path) return false;
  const ts=headers['x-cobo-timestamp'], id=headers['x-cobo-request-id'], got=headers['x-cobo-signature'];
  if (typeof ts !== 'string' || !/^\d+$/.test(ts) || Math.abs(deps.now().getTime()/1000-Number(ts))>300 ||
      typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id) || typeof got !== 'string' || !/^[0-9a-f]{64}$/.test(got)) return false;
  return crypto.timingSafeEqual(Buffer.from(got,'hex'),Buffer.from(signature(secret,ts,id,'POST',path,raw),'hex'));
}
module.exports={signature,createWooCommerceTransport,verifyCallback};
