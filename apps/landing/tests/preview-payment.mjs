// Explicit local QA only: real handler + disposable SQL fixture, never a provider.
// Run from apps/landing: node tests/preview-payment.mjs
import { createRequire } from 'node:module';
import { createServer } from 'node:https';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
const require = createRequire(import.meta.url);
const { startDb } = require('../../../volcano/tests/backend/support/harness');
const { shareFixture } = require('../../../volcano/tests/backend/support/share-fixture');
const { shareSale } = require('../../../volcano/functions/_shared/backend/services/payment-sharing');
const { handle } = require('../../../volcano/functions/payment-share-resolve')._test;
const db = await startDb();
let f;
try { f = await shareFixture(db.pool); } catch (error) { await db.stop(); throw error; }
const { share } = await shareSale({ input: { saleId: f.sale }, auth: { userId: f.user }, deps: f.deps });
const dir = mkdtempSync(join(tmpdir(), 'cobo-payment-qa-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
const server = createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, async (req, res) => {
  // These controls exist only in this explicit throwaway QA process, never the shipped app.
  if (req.method === 'POST' && req.url === '/__test/expired') { f.now.advance(600000); res.end('expired'); return; }
  if (req.method === 'POST' && req.url === '/__test/paid') {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO payments(id,pey_transaction_id,charge_id,sale_id,user_id,bank_account_id,pey_qr_id,provider_status,amount_cents,base_amount_cents,disposition,source,is_demo) VALUES($1::uuid,$1::text,$2::uuid,$3,$4,$5,$2::text,'PAID',100,100,'applied','reconciliation',false)`, [id, f.charge, f.sale, f.user, f.bank]);
    await db.pool.query("UPDATE sales SET status='paid',paid_at=now(),winning_payment_id=$2 WHERE id=$1", [f.sale, id]);
    res.end('paid'); return;
  }
  let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 1024) { res.writeHead(413); res.end(); return; } }
  const result = await handle({ __volcano_http: true, method: req.method, body }, () => f.deps);
  res.writeHead(result.statusCode, result.headers); res.end(result.body);
});
await new Promise(resolve => server.listen(3220, '127.0.0.1', resolve));
const child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-p', '3218'], {
  stdio: 'inherit', env: { ...process.env, NODE_EXTRA_CA_CERTS: join(dir, 'cert.pem'), COBO_PAYMENT_SHARE_RESOLVER_URL: 'https://localhost:3220/resolve' },
});
console.log('TEST DATA ONLY — ' + share.url.replace('https://www.cobo.run', 'http://localhost:3218'));
async function cleanup() { child.kill('SIGTERM'); server.close(); await db.stop(); rmSync(dir, { recursive: true, force: true }); process.exit(); }
process.on('SIGINT', cleanup); process.on('SIGTERM', cleanup);
