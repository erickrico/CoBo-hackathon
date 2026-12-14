'use strict';

// Test helpers. All data here is FIXTURE data; nothing calls Pey.

const path = require('node:path');
const fs = require('node:fs');

const pey = require('../../functions/_shared/pey');

const FIXTURE_DIR = path.join(__dirname, 'fixtures');
/** Fake Standard Webhooks secret for tests only. */
const TEST_SECRET = 'whsec_' + Buffer.from('cobo-fixture-secret-not-real-0001').toString('base64');
const OTHER_SECRET = 'whsec_' + Buffer.from('cobo-fixture-secret-not-real-0002').toString('base64');
const MERCHANT_BA = '01JBAVWE4NS5TGXHWGMX3KH23Q';
const VALID_CLABE = '012180015826225713';

function fixtureText(name) {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8').trim();
}

/**
 * Scripted fetch. `routes` is an array of {method, path, status, body|text|throw}.
 * Records every call. Any unmatched request fails the test (proves no live calls).
 */
function fakeFetch(routes) {
  const calls = [];
  const queue = routes.slice();
  const fn = async (url, init) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname + u.search, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    if (u.host !== 'api.test.invalid') throw new Error(`unexpected host ${u.host}`);
    const idx = queue.findIndex((r) => r.method === call.method && r.path === call.path);
    if (idx < 0) throw new Error(`unexpected request ${call.method} ${call.path}`);
    const r = queue.splice(idx, 1)[0];
    if (r.throw) throw r.throw;
    if (r.hang) {
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }
    const text = r.text !== undefined ? r.text : JSON.stringify(r.body);
    return { status: r.status, text: async () => text };
  };
  fn.calls = calls;
  return fn;
}

function client(routes, extra) {
  const f = fakeFetch(routes);
  const c = pey.createPeyClient({ apiKey: 'sk_fixture_not_real', baseUrl: 'https://api.test.invalid', fetch: f, nowSeconds: () => 1_790_000_000, ...extra });
  return { c, f };
}

async function signedRequest(rawBody, { secret = TEST_SECRET, webhookId = 'msg_fixture_1', timestamp = 1_790_724_820 } = {}) {
  const sig = await pey.signWebhook({ secret, webhookId, timestamp, rawBody });
  return {
    rawBody,
    headers: { 'webhook-id': webhookId, 'webhook-timestamp': String(timestamp), 'webhook-signature': sig },
    nowSeconds: timestamp + 5,
  };
}

module.exports = { pey, fixtureText, fakeFetch, client, signedRequest, TEST_SECRET, OTHER_SECRET, MERCHANT_BA, VALID_CLABE };
