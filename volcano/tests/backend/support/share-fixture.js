'use strict';
// Disposable test DB only. Synthetic persisted charge, never a provider request.
const { randomUUID, randomInt } = require('node:crypto');
const { makeDeps, clock } = require('./harness');
async function shareFixture(pool) {
  const user = randomUUID(), merchant = randomUUID(), bank = randomUUID(), sale = randomUUID(), charge = randomUUID();
  await pool.query(`INSERT INTO merchants(id,user_id,full_name,business_name,email)
    VALUES($1,$2,'Test Merchant','Test Shop','test@example.invalid')`, [merchant,user]);
  await pool.query(`INSERT INTO bank_accounts(id,user_id,merchant_id,holder_name,entity,clabe,alias,status,
    pey_bank_account_id,idempotency_key,request_hash,ownership_confirmed_at,is_demo)
    VALUES($1,$2,$3,'Test Merchant','PERSON',$6,'test','ACTIVE',$4,$5,'test',now(),false)`,
  [bank,user,merchant,bank,randomUUID(), String(randomInt(100000000,999999999)).repeat(2)]);
  await pool.query(`INSERT INTO sales(id,user_id,merchant_id,bank_account_id,pey_bank_account_id,kind,total_cents,
    concept,idempotency_key,request_hash,is_demo) VALUES($1,$2,$3,$4::uuid,$4::text,'quick',100,'test',$5,'test',false)`, [sale,user,merchant,bank,randomUUID()]);
  await pool.query(`UPDATE sales SET status='awaiting_payment' WHERE id=$1`, [sale]);
  const now = clock();
  const expires = new Date(now().getTime()+600000).toISOString();
  await pool.query(`INSERT INTO charges(id,sale_id,user_id,status,amount_cents,pey_bank_account_id,pey_qr_id,
    qr_string,num_ref,expiration_seconds,expires_at,is_demo)
    VALUES($1::uuid,$2,$3,'active',100,$4,$1::text,'TEST-ONLY-NOT-A-PAYABLE-QR','1',600,$5,false)`, [charge,sale,user,bank,expires]);
  const deps = makeDeps(pool, { now, pey: new Proxy({}, { get() { throw new Error('Provider must not be touched'); } }) });
  deps.sharing = { origin: 'https://www.cobo.run', secret: 'ab'.repeat(32) };
  return { user, merchant, bank, sale, charge, deps, now };
}
module.exports = { shareFixture };
