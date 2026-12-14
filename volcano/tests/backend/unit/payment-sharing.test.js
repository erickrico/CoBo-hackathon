'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { configuration, tokenFor, payment, hash } = require('../../../functions/_shared/backend/services/payment-sharing');
const publicHandler = require('../../../functions/payment-share-resolve')._test.handle;
const ownerHandler = require('../../../functions/sales-share')._test.handle;

test('sharing config fails closed for demo, disabled, wrong HTTPS origin and bad secret', () => {
  const env = { COBO_PAYMENT_SHARING_ENABLED:'true', PEY_MODE:'live',
    COBO_PAYMENT_SHARE_ORIGIN:'https://www.cobo.run', COBO_PAYMENT_SHARE_SECRET:'ab'.repeat(32) };
  assert.ok(configuration(env));
  for (const [key,value] of [['PEY_MODE','demo'],['COBO_PAYMENT_SHARING_ENABLED','false'],
    ['COBO_PAYMENT_SHARE_ORIGIN','https://cobo.run'],['COBO_PAYMENT_SHARE_ORIGIN','http://www.cobo.run'],
    ['COBO_PAYMENT_SHARE_SECRET','short']]) assert.equal(configuration({...env,[key]:value}),null);
  const a=tokenFor(env.COBO_PAYMENT_SHARE_SECRET,'sale','charge');
  assert.equal(a,tokenFor(env.COBO_PAYMENT_SHARE_SECRET,'sale','charge'));
  assert.notEqual(a,tokenFor('cd'.repeat(32),'sale','charge'));
  assert.notEqual(a,tokenFor(env.COBO_PAYMENT_SHARE_SECRET,'sale','other-charge'));
});

test('owner handler requires platform auth; resolver rejects RPC, GET, malformed and oversized body',async()=>{
  const noDeps=()=>{throw Error('must not construct deps');};
  assert.equal((await ownerHandler({saleId:'x'},noDeps)).statusCode,401);
  assert.equal((await publicHandler({token:'x'},noDeps)).statusCode,405);
  for(const body of ['{','x'.repeat(1025)]) {
    assert.equal((await publicHandler({__volcano_http:true,method:'POST',body},noDeps)).statusCode,404);
  }
});

test('status evaluation never exposes QR for unknown, expired, paid without proof, or disputed states',()=>{
  const row={sale_id:'s',charge_sale:'s',user_id:'u',sale_user:'u',charge_user:'u',merchant_user:'u',
    merchant_id:'m',sale_merchant:'m',bank_user:'u',bank_merchant:'m',bank_recipient:'b',bank_status:'ACTIVE',total_cents:100,sale_total:100,amount_cents:100,
    recipient_id:'b',sale_recipient:'b',charge_recipient:'b',qr_string:'qr',qr_hash:hash('qr'),
    expires_at:'2030-01-01T00:00:00Z',charge_expiry:'2030-01-01T00:00:00Z',
    sale_status:'awaiting_payment',charge_status:'active',business_name:'Shop'};
  const now=new Date('2029-01-01');
  assert.equal(payment(row,now).status,'pending');
  for(const change of [{charge_status:'unknown'},{sale_status:'paid'},{recipient_disputed:true},
    {charge_status:'failed'},{sale_status:'creation_unknown'}]) {
    assert.equal(payment({...row,...change},now).qrString,null);
  }
  assert.equal(payment(row,new Date(row.expires_at)).status,'expired');
  for(const change of [{charge_recipient:'other'},{amount_cents:101},{charge_user:'other'},
    {merchant_user:'other'},{charge_expiry:'2031-01-01'}, {revoked_at:now},{sale_demo:true}]) {
    assert.throws(()=>payment({...row,...change},now),e=>e.status===404);
  }
});
