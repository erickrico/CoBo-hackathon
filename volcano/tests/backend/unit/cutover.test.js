'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const cutover = require('../../../functions/_shared/backend/cutover');
const { userHandler } = require('../../../functions/_shared/backend/http');
test('legacy writers fence before local dependencies and forward only the original bearer and payload', async t => {
  t.after(() => { delete process.env.COBO_LEGACY_APPLICATION_MODE; delete process.env.COBO_AWS_APPLICATION_ORIGIN; mock.restoreAll(); });
  const rpc = userHandler('merchant-me', () => { throw Error('local writer invoked'); }, { getDeps: () => { throw Error('local deps invoked'); } });
  const caller = { __volcano_auth: { user_id: 'fixture', access_token: 'fixture-token' }, value: 42 };
  process.env.COBO_LEGACY_APPLICATION_MODE = 'maintenance';
  assert.equal((await rpc(caller)).statusCode, 503);
  assert.equal(cutover.schedule(() => assert.fail()).skipped, true);
  process.env.COBO_LEGACY_APPLICATION_MODE = 'aws';
  process.env.COBO_AWS_APPLICATION_ORIGIN = 'https://fixture.execute-api.us-east-1.amazonaws.com/api';
  const calls = [];
  mock.method(global, 'fetch', async (url, init) => {
    calls.push({url, init});
    return Response.json({success: true});
  });
  assert.equal((await rpc(caller)).statusCode, 200);
  assert.deepEqual(JSON.parse(calls[0].init.body), { payload: { value: 42 } });
  assert.equal(calls[0].init.headers.authorization, 'Bearer fixture-token');
  const raw = '{  "example": "sí" }';
  assert.equal((await cutover.ingress('pey-webhook', {__volcano_http: true, method: 'POST',
    body: Buffer.from(raw).toString('base64'), is_base64_encoded: true, headers: {'webhook-id':['fixture'], authorization:'discard'}},
    () => assert.fail())).statusCode, 200);
  assert.equal(calls[1].init.body.toString(), raw);
  assert.equal(calls[1].init.headers.authorization, undefined);
  assert.equal(calls[1].init.headers['webhook-id'], 'fixture');
  process.env.COBO_AWS_APPLICATION_ORIGIN = 'https://example.invalid/api';
  assert.equal((await rpc(caller)).statusCode, 503);
  assert.equal(calls.length, 2);
});
