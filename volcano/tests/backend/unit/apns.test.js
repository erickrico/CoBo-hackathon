'use strict';

// APNs sender: config parsing, ES256 provider token, request shape and the
// classification of every APNs answer. Uses a scripted transport plus one
// real local HTTP/2 (h2c) server. Never contacts Apple.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http2 = require('node:http2');

const apns = require('../../../functions/_shared/backend/apns');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const ENV = { COBO_PUSH_ENABLED: 'true', APNS_KEY_ID: 'ABC123DEFG', APNS_TEAM_ID: 'TEAM123456', APNS_TOPIC: 'run.cobo.app', APNS_PRIVATE_KEY: PEM.replace(/\n/g, '\\n') };
const TOKEN = 'ab'.repeat(32);
const NOTE = { payload: { aps: { alert: { title: 'Pago recibido', body: 'Venta #1 · $1.00' } }, cobo: { v: 1, kind: 'payment_received', saleId: 's', route: 'sale' } },
  collapseKey: 'payment_received:s', id: '0b6f7c1e-1111-4222-8333-444455556666', expiresAt: '2026-11-26T18:00:00Z' };

function scripted(responses) {
  const calls = [];
  return {
    calls,
    closed: 0,
    async request(req) {
      calls.push(req);
      const r = responses.shift();
      if (!r) throw new Error('unexpected request');
      if (r.throw) throw Object.assign(new Error(r.throw), { code: r.throw });
      return { status: r.status, headers: r.headers || {}, body: r.body ? JSON.stringify(r.body) : '' };
    },
    close() { this.closed += 1; },
  };
}

function sender(responses, now = () => new Date('2026-11-26T12:00:00Z')) {
  const t = scripted(responses);
  const { sender: s, error } = apns.buildApnsSender(ENV, { transport: t, now });
  assert.equal(error, null);
  return { s, t };
}

test('config fails closed on every missing or malformed variable', () => {
  assert.equal(apns.readApnsConfig({}).error, 'push_disabled');
  assert.equal(apns.readApnsConfig({ ...ENV, COBO_PUSH_ENABLED: '1' }).error, 'push_disabled');
  assert.equal(apns.readApnsConfig({ ...ENV, APNS_KEY_ID: 'short' }).error, 'APNS_KEY_ID');
  assert.equal(apns.readApnsConfig({ ...ENV, APNS_TEAM_ID: '' }).error, 'APNS_TEAM_ID');
  assert.equal(apns.readApnsConfig({ ...ENV, APNS_TOPIC: 'bad topic' }).error, 'APNS_TOPIC');
  assert.equal(apns.readApnsConfig({ ...ENV, APNS_PRIVATE_KEY: 'not a key' }).error, 'APNS_PRIVATE_KEY');
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal(apns.readApnsConfig({ ...ENV, APNS_PRIVATE_KEY: rsa }).error, 'APNS_PRIVATE_KEY');
  assert.equal(apns.readApnsConfig({ ...ENV, APNS_ENVIRONMENTS: 'prod' }).error, 'APNS_ENVIRONMENTS');
  assert.deepEqual(apns.readApnsConfig(ENV).config.environments, ['production'], 'production only by default');
  assert.deepEqual(apns.readApnsConfig({ ...ENV, APNS_ENVIRONMENTS: 'sandbox, production' }).config.environments, ['sandbox', 'production']);
});

test('request shape: ES256 provider token, topic, collapse id, stable apns-id, environment host', async () => {
  const { s, t } = sender([{ status: 200, headers: { 'apns-id': NOTE.id } }]);
  const r = await s.send({ token: TOKEN, environment: 'production', notification: NOTE });
  assert.deepEqual(r, { outcome: 'sent', status: 200, reason: null, apnsId: NOTE.id });
  const [req] = t.calls;
  assert.equal(req.origin, 'https://api.push.apple.com');
  assert.equal(req.path, `/3/device/${TOKEN}`);
  assert.equal(req.headers['apns-topic'], 'run.cobo.app');
  assert.equal(req.headers['apns-push-type'], 'alert');
  assert.equal(req.headers['apns-priority'], '10');
  assert.equal(req.headers['apns-id'], NOTE.id);
  assert.equal(req.headers['apns-collapse-id'], apns.collapseId('payment_received:s'));
  assert.ok(req.headers['apns-collapse-id'].length <= 64);
  assert.equal(req.headers['apns-expiration'], String(Date.parse(NOTE.expiresAt) / 1000));
  assert.deepEqual(JSON.parse(req.body), NOTE.payload);
  const jwt = req.headers.authorization.replace(/^bearer /, '');
  const [h, c, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'ABC123DEFG' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), { iss: 'TEAM123456', iat: Date.parse('2026-11-26T12:00:00Z') / 1000 });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), 'signature verifies');
});

test('a device of a non-accepted environment is skipped, never sent nor invalidated', async () => {
  const { s, t } = sender([]);
  const r = await s.send({ token: TOKEN, environment: 'sandbox', notification: NOTE });
  assert.equal(r.outcome, 'skipped_environment');
  assert.equal(t.calls.length, 0);
  const both = apns.buildApnsSender({ ...ENV, APNS_ENVIRONMENTS: 'sandbox,production' }, { transport: scripted([{ status: 200 }]) }).sender;
  assert.equal((await both.send({ token: TOKEN, environment: 'sandbox', notification: NOTE })).outcome, 'sent');
});

test('APNs answers are classified: invalid token vs retry vs permanent failure', async () => {
  const cases = [
    [{ status: 410, body: { reason: 'Unregistered', timestamp: 1 } }, 'invalid_token'],
    [{ status: 400, body: { reason: 'BadDeviceToken' } }, 'invalid_token'],
    [{ status: 400, body: { reason: 'DeviceTokenNotForTopic' } }, 'invalid_token'],
    [{ status: 429, body: { reason: 'TooManyRequests' } }, 'retry'],
    [{ status: 500, body: { reason: 'InternalServerError' } }, 'retry'],
    [{ status: 503, body: { reason: 'ServiceUnavailable' } }, 'retry'],
    [{ throw: 'ECONNRESET' }, 'retry'],
    [{ status: 403, body: { reason: 'InvalidProviderToken' } }, 'retry'],
    [{ status: 400, body: { reason: 'BadTopic' } }, 'retry'],
    [{ status: 413, body: { reason: 'PayloadTooLarge' } }, 'failed'],
    [{ status: 400, body: { reason: 'BadCollapseId' } }, 'failed'],
    [{ status: 405, body: {} }, 'failed'],
  ];
  for (const [resp, outcome] of cases) {
    const { s } = sender([resp]);
    const r = await s.send({ token: TOKEN, environment: 'production', notification: NOTE });
    assert.equal(r.outcome, outcome, JSON.stringify(resp));
    if (resp.body && resp.body.reason) assert.equal(r.reason, resp.body.reason);
  }
  const { s } = sender([{ status: 403, body: { reason: 'BadTopic' } }]);
  assert.equal((await s.send({ token: TOKEN, environment: 'production', notification: NOTE })).config, true, 'config errors are flagged');
});

test('provider token is cached, then re-signed after 40 min or after ExpiredProviderToken', async () => {
  let t0 = Date.parse('2026-11-26T12:00:00Z');
  const now = () => new Date(t0);
  const { s, t } = sender([{ status: 200 }, { status: 200 }, { status: 403, body: { reason: 'ExpiredProviderToken' } }, { status: 200 }, { status: 200 }], now);
  const send = () => s.send({ token: TOKEN, environment: 'production', notification: NOTE });
  await send();
  t0 += 60 * 1000;
  await send();
  assert.equal(t.calls[0].headers.authorization, t.calls[1].headers.authorization, 'cached');
  t0 += 60 * 1000;
  assert.equal((await send()).outcome, 'retry');
  await send();
  assert.notEqual(t.calls[3].headers.authorization, t.calls[2].headers.authorization, 're-signed after rejection');
  t0 += 41 * 60 * 1000;
  await send();
  assert.notEqual(t.calls[4].headers.authorization, t.calls[3].headers.authorization, 're-signed after TTL');
});

test('oversized payloads are refused locally', async () => {
  const { s, t } = sender([]);
  const big = { ...NOTE, payload: { aps: { alert: { body: 'x'.repeat(5000) } } } };
  assert.equal((await s.send({ token: TOKEN, environment: 'production', notification: big })).outcome, 'failed');
  assert.equal(t.calls.length, 0);
});

test('HTTP/2 transport round-trip against a local h2c server (session reused, then closed)', async () => {
  const seen = [];
  const server = http2.createServer();
  let sessions = 0;
  server.on('session', () => { sessions += 1; });
  server.on('stream', (stream, headers) => {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', (c) => { body += c; });
    stream.on('end', () => {
      seen.push({ headers, body });
      const gone = headers[':path'].endsWith('dead');
      stream.respond({ ':status': gone ? 410 : 200, 'apns-id': headers['apns-id'] || 'srv-id', 'content-type': 'application/json' });
      stream.end(gone ? JSON.stringify({ reason: 'Unregistered', timestamp: 1 }) : '');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const transport = apns.createHttp2Transport({ connect: () => http2.connect(`http://127.0.0.1:${port}`), timeoutMs: 2000 });
  const { sender: s } = apns.buildApnsSender(ENV, { transport });
  try {
    const ok = await s.send({ token: TOKEN, environment: 'production', notification: NOTE });
    assert.equal(ok.outcome, 'sent');
    assert.equal(ok.apnsId, NOTE.id);
    const gone = await s.send({ token: `${'cd'.repeat(30)}dead`.replace('dead', 'dead'), environment: 'production', notification: { ...NOTE, id: null } });
    assert.equal(gone.outcome, 'invalid_token');
    assert.equal(gone.reason, 'Unregistered');
    assert.equal(sessions, 1, 'one HTTP/2 session for the run');
    assert.equal(seen[0].headers[':method'], 'POST');
    assert.equal(seen[0].headers['apns-topic'], 'run.cobo.app');
    assert.deepEqual(JSON.parse(seen[0].body), NOTE.payload);
  } finally {
    s.close();
    await new Promise((r) => server.close(r));
  }
});

test('HTTP/2 transport times out a hung request as retryable', async () => {
  const server = http2.createServer();
  server.on('stream', () => { /* never answers */ });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const transport = apns.createHttp2Transport({ connect: () => http2.connect(`http://127.0.0.1:${port}`), timeoutMs: 100 });
  const { sender: s } = apns.buildApnsSender(ENV, { transport });
  try {
    const r = await s.send({ token: TOKEN, environment: 'production', notification: NOTE });
    assert.equal(r.outcome, 'retry');
    assert.equal(r.reason, 'ETIMEDOUT');
  } finally {
    s.close();
    await new Promise((r) => server.close(r));
  }
});
