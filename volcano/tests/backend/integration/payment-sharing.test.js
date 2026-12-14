'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { startDb } = require('../support/harness');
const { shareFixture } = require('../support/share-fixture');
const { shareSale, resolveShare, budget, hash, configuration } = require('../../../functions/_shared/backend/services/payment-sharing');
const { handle } = require('../../../functions/payment-share-resolve')._test;
let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });
const create = f => shareSale({ input: { saleId:f.sale }, auth: { userId:f.user }, deps:f.deps });
const tokenOf = result => result.share.url.split('/').pop();

test('concurrent/retried owner calls reuse one hash-only token and never create charge/provider requests', async () => {
  const f = await shareFixture(env.pool);
  const results = await Promise.all(Array.from({length:12}, () => create(f)));
  assert.equal(new Set(results.map(r=>r.share.url)).size,1);
  const token = tokenOf(results[0]);
  assert.match(token,/^[A-Za-z0-9_-]{43}$/);
  const rows = (await env.pool.query('SELECT * FROM payment_shares WHERE sale_id=$1',[f.sale])).rows;
  assert.equal(rows.length,1); assert.equal(rows[0].token_hash,hash(token));
  assert.ok(!JSON.stringify(rows).includes(token));
  assert.equal((await env.pool.query('SELECT count(*) FROM charges WHERE sale_id=$1',[f.sale])).rows[0].count,'1');
  const dto = await resolveShare(f.deps,token);
  assert.deepEqual(Object.keys(dto.payment).sort(), ['currency','expiresAt','merchantDisplayName','qrString','status','totalCents']);
  assert.equal(dto.payment.status,'pending');
  await assert.rejects(shareSale({input:{saleId:f.sale},auth:{userId:randomUUID()},deps:f.deps}),e=>e.status===404);
  const denied = await handle({__volcano_http:true,method:'GET',body:''},()=>{throw Error('GET must not access database');});
  assert.equal(denied.statusCode,405);
});

test('expiry boundary, verified paid, disputes, revoked tokens and binding tamper hide QR', async () => {
  const f=await shareFixture(env.pool), token=tokenOf(await create(f));
  f.now.advance(600000);
  assert.equal((await resolveShare(f.deps,token)).payment.status,'expired');
  assert.equal((await resolveShare(f.deps,token)).payment.qrString,null);
  await assert.rejects(create(f),e=>e.code==='SHARE_NOT_PAYABLE');
  f.now.advance(-600000);
  await env.pool.query('UPDATE sales SET recipient_disputed=true WHERE id=$1',[f.sale]);
  assert.equal((await resolveShare(f.deps,token)).payment.status,'unavailable');
  await env.pool.query('UPDATE sales SET recipient_disputed=false WHERE id=$1',[f.sale]);
  // Exercise persisted settlement semantics through the existing reconciliation service in other flow tests;
  // this fixture represents a trusted verified transaction, never payer input.
  const p=randomUUID();
  await env.pool.query(`INSERT INTO payments(id,pey_transaction_id,charge_id,sale_id,user_id,bank_account_id,pey_qr_id,
    provider_status,amount_cents,base_amount_cents,disposition,source,is_demo)
    VALUES($1::uuid,$1::text,$2::uuid,$3,$4,$5,$2::text,'PAID',100,100,'applied','reconciliation',false)`,[p,f.charge,f.sale,f.user,f.bank]);
  await env.pool.query("UPDATE sales SET status='paid',paid_at=now(),winning_payment_id=$2 WHERE id=$1",[f.sale,p]);
  assert.equal((await resolveShare(f.deps,token)).payment.status,'paid');
  assert.equal((await resolveShare(f.deps,token)).payment.qrString,null);
  f.now.advance(600000);
  assert.equal((await resolveShare(f.deps,token)).payment.status,'paid');
  await env.pool.query("UPDATE charges SET qr_string='tampered' WHERE id=$1",[f.charge]);
  await assert.rejects(resolveShare(f.deps,token),e=>e.status===404);
});

test('public errors/headers redact tokens; disabled configuration and malformed inputs fail closed',async()=>{
  const f=await shareFixture(env.pool), token=tokenOf(await create(f));
  const call=token=>handle({__volcano_http:true,method:'POST',body:JSON.stringify({token})},()=>f.deps);
  const missing=await call('bad'), unknown=await call('A'.repeat(43));
  assert.equal(missing.statusCode,404); assert.equal(missing.body,unknown.body);
  await env.pool.query('UPDATE payment_shares SET revoked_at=now() WHERE sale_id=$1',[f.sale]);
  assert.equal((await call(token)).body,missing.body);
  assert.equal(missing.headers['cache-control'],'no-store');
  assert.equal(missing.headers['referrer-policy'],'no-referrer');
  assert.equal(configuration({}),null);
  f.deps.sharing=null; assert.equal((await call(token)).statusCode,503);
});

test('RLS denies anonymous and both owners direct share and snapshot access', async()=>{
  const f=await shareFixture(env.pool); await create(f);
  const c=await env.pool.connect();
  try {
    await c.query('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO app_user');
    for(const uid of ['',f.user,randomUUID()]) {
      await c.query('BEGIN'); await c.query('SET LOCAL ROLE app_user');
      await c.query("SELECT set_config('request.jwt_sub',$1,true)",[uid]);
      for(const table of ['payment_shares','payment_share_snapshot','payment_share_budget']) {
        assert.equal((await c.query(`SELECT * FROM ${table}`)).rows.length,0);
      }
      assert.equal((await c.query('UPDATE payment_shares SET revoked_at=now()')).rowCount,0);
      assert.equal((await c.query('DELETE FROM payment_shares')).rowCount,0);
      await assert.rejects(c.query("INSERT INTO payment_share_budget(id) VALUES(1)"),e=>e.code==='42501');
      await c.query('ROLLBACK');
    }
  } finally { c.release(); }
});

test('expiry racing share persistence is revalidated before returning a URL', async()=>{
  const f=await shareFixture(env.pool);
  const insert=f.deps.db.insert;
  f.deps.db.insert=(table,values)=>({then(resolve,reject){
    return Promise.resolve(insert(table,values)).then(result=>{
      if(table==='payment_shares') f.now.advance(600000);
      return result;
    }).then(resolve,reject);
  }});
  await assert.rejects(create(f), e=>e.code==='SHARE_NOT_PAYABLE');
});

test('database budget remains bounded under concurrency and resets next minute', async()=>{
  const f=await shareFixture(env.pool);
  await env.pool.query('UPDATE payment_share_budget SET used=598,window_start=$1',[Math.floor(f.now().getTime()/60000)]);
  const results=await Promise.allSettled(Array.from({length:12},()=>budget(f.deps)));
  assert.equal(results.filter(x=>x.status==='fulfilled').length,2);
  assert.equal((await env.pool.query('SELECT used FROM payment_share_budget')).rows[0].used,600);
  f.now.advance(60000); await budget(f.deps);
  assert.equal((await env.pool.query('SELECT used FROM payment_share_budget')).rows[0].used,1);
});
