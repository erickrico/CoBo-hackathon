import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PNG } from 'pngjs';
import jsQR from 'jsqr';
import { resolvePayment } from '../lib/payment-resolve.mjs';
const require = createRequire(import.meta.url);

// Opt in: disposable PostgreSQL with all real migrations; no provider or cloud calls.
test('real SQL share -> HTTP handler -> landing proxy -> decodable QR -> expiry/dispute', { skip: process.env.COBO_PAYMENT_INTEGRATION !== '1' }, async () => {
  const { startDb } = require('../../../volcano/tests/backend/support/harness');
  const { shareFixture } = require('../../../volcano/tests/backend/support/share-fixture');
  const { shareSale } = require('../../../volcano/functions/_shared/backend/services/payment-sharing');
  const { handle } = require('../../../volcano/functions/payment-share-resolve')._test;
  const db = await startDb();
  try {
    const f = await shareFixture(db.pool);
    const { share } = await shareSale({ input: { saleId: f.sale }, auth: { userId: f.user }, deps: f.deps });
    const token = new URL(share.url).pathname.split('/')[2];
    const call = async () => resolvePayment(new Request('https://www.cobo.run/p/status', {
      method: 'POST', headers: { origin: 'https://www.cobo.run', 'content-type': 'application/json' }, body: JSON.stringify({ token }),
    }), { endpoint: 'https://isolated-test.invalid/resolve', now: () => f.now().getTime(), fetcher: async (_url, init) => {
      const result = await handle({ __volcano_http: true, method: init.method, body: init.body }, () => f.deps);
      return new Response(result.body, { status: result.statusCode, headers: result.headers });
    } });
    const pending = await (await call()).json();
    assert.equal(pending.status, 'payable'); assert.equal(pending.amountMinor, 100);
    const png = PNG.sync.read(Buffer.from(pending.qrImage.split(',')[1], 'base64'));
    assert.equal(jsQR(new Uint8ClampedArray(png.data), png.width, png.height).data, 'TEST-ONLY-NOT-A-PAYABLE-QR');
    f.now.advance(600000);
    assert.deepEqual(await (await call()).json(), { status: 'expired' });
    f.now.advance(-600000);
    await db.pool.query('UPDATE sales SET recipient_disputed=true WHERE id=$1', [f.sale]);
    assert.deepEqual(await (await call()).json(), { status: 'unavailable' });
    await db.pool.query('UPDATE payment_shares SET revoked_at=now() WHERE sale_id=$1', [f.sale]);
    assert.deepEqual(await (await call()).json(), { status: 'unavailable' });
    assert.equal((await db.pool.query('SELECT count(*) FROM charges WHERE sale_id=$1', [f.sale])).rows[0].count, '1');
  } finally { await db.stop(); }
});
