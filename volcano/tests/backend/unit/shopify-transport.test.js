'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const {createShopifyTransport,signature,verifyCallback}=require('../../../functions/_shared/backend/shopify-transport');
test('missing/invalid connector config disables only integration',()=>{
 for(const url of [undefined,'bad','http://example.com','https://user:pass@example.com','https://example.com/path'])assert.equal(createShopifyTransport({COBO_SHOPIFY_CONNECTOR_URL:url,COBO_SHOPIFY_REQUEST_SECRET:'key'}),null);
});
test('injectable HTTP transport signs exact method/path/body and refuses redirects',async()=>{
 let request;
 const t=createShopifyTransport({COBO_SHOPIFY_CONNECTOR_URL:'https://connector.example',COBO_SHOPIFY_REQUEST_SECRET:'key'},async(url,opts)=>{request={url,opts};return {ok:true,json:async()=>({ok:true})};});
 assert.deepEqual(await t.request('/v1/status',{merchantId:'a'}),{ok:true});
 const {opts}=request,h=opts.headers;assert.equal(opts.redirect,'error');
 assert.equal(h['X-CoBo-Signature'],signature('key',h['X-CoBo-Timestamp'],h['X-CoBo-Request-Id'],'POST','/v1/status',opts.body));
 assert.notEqual(h['X-CoBo-Signature'],signature('key',h['X-CoBo-Timestamp'],h['X-CoBo-Request-Id'],'POST','/v1/disconnect',opts.body));
});
test('callback clock skew and method/path are bound',()=>{
 const deps={now:()=>new Date(1000000),secrets:{shopifyCallback:'key',shopifyCallbackPath:'/callback'}};
 const id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',ts='1000',raw='{}';
 const h={'x-cobo-timestamp':ts,'x-cobo-request-id':id,'x-cobo-signature':signature('key',ts,id,'POST','/callback',raw)};
 assert.equal(verifyCallback(deps,raw,h),true);assert.equal(verifyCallback(deps,'{"paid":true}',h),false);
 deps.now=()=>new Date(2000000);assert.equal(verifyCallback(deps,raw,h),false);
});
