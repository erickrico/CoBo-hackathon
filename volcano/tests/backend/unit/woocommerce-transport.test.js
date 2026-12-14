'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const {createWooCommerceTransport,signature,verifyCallback}=require('../../../functions/_shared/backend/woocommerce-transport');
const {canonicalStore,eligible}=require('../../../functions/_shared/backend/services/woocommerce');
const {cartProvider,revalidateWoo}=require('../../../functions/_shared/backend/services/commerce');
test('canonical store preserves installation subpath and rejects unsafe URL shapes',()=>{
 assert.equal(canonicalStore('EXAMPLE.com/shop/'),'https://example.com/shop');
 for(const u of ['http://example.com','https://user:pass@example.com','https://example.com/?key=x','https://example.com/#x','localhost','https://example.com:8443'])assert.throws(()=>canonicalStore(u));
});
test('own-stock eligibility is explicit; local/Shopify behavior and unknown provider fail closed',()=>{
 const v={type:'simple',variationId:null,published:true,tracked:true,taxable:false,backorders:false,stockOwnership:'self',stockQuantity:0,priceCents:100};
 assert.equal(eligible(v),true);assert.equal(eligible({...v,type:'variation',variationId:'2'}),true);
 for(const patch of [{stockOwnership:'parent'},{stockQuantity:null},{taxable:true},{backorders:true},{tracked:undefined},{type:'grouped'}])assert.equal(eligible({...v,...patch}),false);
 assert.equal(cartProvider([{external:null}],{mode:'amount'}),null);
 assert.equal(cartProvider([{external:{source:'shopify'}},{external:null}],{mode:'amount'}),'shopify');
 assert.throws(()=>cartProvider([{id:'x',external:{source:'unknown'}}],{mode:'none'}),e=>e.code==='PRODUCT_UNAVAILABLE');
});
test('fresh remote revalidation refuses stale evidence and maps changed stock to local IDs',async()=>{
 const items=[{productId:'local',quantity:1}],products=[{id:'local',price_cents:100,external:{source:'woocommerce',storeUrl:'https://example.com',productId:'1',variationId:null,connectionVersion:1}}];
 const deps={now:()=>new Date('2026-12-02T12:00:00Z'),woocommerce:{request:async()=>({valid:true,checkedAt:'2026-12-02T11:00:00Z'})}};
 await assert.rejects(revalidateWoo(deps,'merchant',items,products),e=>e.code==='PRODUCT_UNAVAILABLE');
 deps.woocommerce.request=async()=>{throw Object.assign(Error(),{code:'paid_stock_conflict'});};
 await assert.rejects(revalidateWoo(deps,'merchant',items,products),e=>e.details.productIds[0]==='local');
});
test('missing/invalid connector config disables only integration',()=>{
 for(const url of [undefined,'bad','http://example.com','https://user:pass@example.com','https://example.com/path'])assert.equal(createWooCommerceTransport({COBO_WOOCOMMERCE_CONNECTOR_URL:url,COBO_WOOCOMMERCE_REQUEST_SECRET:'key'}),null);
});
test('injectable HTTP transport signs exact method/path/body and refuses redirects',async()=>{
 let request;
 const t=createWooCommerceTransport({COBO_WOOCOMMERCE_CONNECTOR_URL:'https://connector.example',COBO_WOOCOMMERCE_REQUEST_SECRET:'key'},async(url,opts)=>{request={url,opts};return {ok:true,json:async()=>({ok:true})};});
 assert.deepEqual(await t.request('/v1/status',{merchantId:'a'}),{ok:true});
 const {opts}=request,h=opts.headers;assert.equal(opts.redirect,'error');
 assert.equal(h['X-CoBo-Signature'],signature('key',h['X-CoBo-Timestamp'],h['X-CoBo-Request-Id'],'POST','/v1/status',opts.body));
 assert.notEqual(h['X-CoBo-Signature'],signature('key',h['X-CoBo-Timestamp'],h['X-CoBo-Request-Id'],'POST','/v1/disconnect',opts.body));
});
test('callback clock skew and method/path are bound',()=>{
 const deps={now:()=>new Date(1000000),secrets:{woocommerceCallback:'key',woocommerceCallbackPath:'/callback'}};
 const id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',ts='1000',raw='{}';
 const h={'x-cobo-timestamp':ts,'x-cobo-request-id':id,'x-cobo-signature':signature('key',ts,id,'POST','/callback',raw)};
 assert.equal(verifyCallback(deps,raw,h),true);assert.equal(verifyCallback(deps,'{"paid":true}',h),false);
 deps.now=()=>new Date(2000000);assert.equal(verifyCallback(deps,raw,h),false);
});
