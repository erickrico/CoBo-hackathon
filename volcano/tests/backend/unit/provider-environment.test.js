'use strict';

// Provider environment selection (deps.js) and its capability label (merchant.js).
// No network: Pey clients are constructed, never called.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const ORIGINAL_RESOLVE = Module._resolveFilename;

const { createDeps, buildPey, peyEnvironment, PEY_BASE_URLS } = require('../../../functions/_shared/backend/deps');
const { capabilities } = require('../../../functions/_shared/backend/services/merchant');
const peyLib = require('../../../functions/_shared/pey');

const BASE = {
  VOLCANO_API_URL: 'https://api.example.test',
  VOLCANO_ANON_KEY: 'ak-unit-test',
  VOLCANO_SERVICE_KEY: 'sk-unit-test',
  COBO_DATABASE: 'app',
};

// createDeps builds a service DB client from @volcano.dev/sdk, which is only
// installed in the function runtime. db.js requires it lazily on the first
// createServiceDb call and caches the class, so stub the resolution for one
// warm-up call and restore the global resolver immediately. These tests never query.
{
  const SDK_STUB = require.resolve('./support-volcano-sdk-stub');
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function stubSdk(request, ...rest) {
    return request === '@volcano.dev/sdk' ? SDK_STUB : resolve.call(this, request, ...rest);
  };
  try {
    createDeps({ ...BASE, PEY_MODE: 'demo' });
  } finally {
    Module._resolveFilename = resolve;
  }
}
const PROD = 'https://api.pey.mx';
const SANDBOX = 'https://api.dev.pey.mx';
const live = (extra) => ({ ...BASE, PEY_MODE: 'live', PEY_API_KEY: 'unit-test-key', ...extra });

/** Captures the config each real client would be created with. */
function spyLib() {
  const calls = [];
  return { calls, lib: { ...peyLib, createPeyClient: (cfg) => { calls.push(cfg); return { demo: false }; } } };
}

test('allowlist is exactly the two documented Pey hosts over https', () => {
  assert.deepEqual({ ...PEY_BASE_URLS }, { production: PROD, sandbox: SANDBOX });
  assert.ok(Object.isFrozen(PEY_BASE_URLS));
});

test('valid live combinations select exactly one environment and its URL', () => {
  const cases = [
    [{ PEY_BASE_URL: PROD }, 'production', PROD], // unset keeps the production default
    [{ PEY_BASE_URL: PROD, PEY_ENVIRONMENT: '' }, 'production', PROD],
    [{ PEY_BASE_URL: PROD, PEY_ENVIRONMENT: 'production' }, 'production', PROD],
    [{ PEY_BASE_URL: SANDBOX, PEY_ENVIRONMENT: 'sandbox' }, 'sandbox', SANDBOX],
  ];
  for (const [extra, environment, url] of cases) {
    const env = live(extra);
    assert.equal(peyEnvironment(env), environment, JSON.stringify(extra));
    const { calls, lib } = spyLib();
    assert.ok(buildPey(env, lib, null, () => new Date()), JSON.stringify(extra));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].baseUrl, url);
  }
});

test('every other environment/URL combination fails closed without building a client', () => {
  const bad = [
    { PEY_BASE_URL: SANDBOX }, // sandbox URL under the production default
    { PEY_BASE_URL: SANDBOX, PEY_ENVIRONMENT: 'production' },
    { PEY_BASE_URL: PROD, PEY_ENVIRONMENT: 'sandbox' }, // production URL with sandbox credentials
    { PEY_BASE_URL: PROD, PEY_ENVIRONMENT: 'Production' },
    { PEY_BASE_URL: PROD, PEY_ENVIRONMENT: 'prod' },
    { PEY_BASE_URL: PROD, PEY_ENVIRONMENT: 'live' },
    { PEY_BASE_URL: PROD, PEY_ENVIRONMENT: 'test' },
    { PEY_BASE_URL: SANDBOX, PEY_ENVIRONMENT: 'SANDBOX' },
    { PEY_BASE_URL: PROD, PEY_ENVIRONMENT: 'toString' }, // no prototype lookups
    { PEY_BASE_URL: PROD, PEY_ENVIRONMENT: '__proto__' },
    { PEY_BASE_URL: 'https://api.pey.mx/' },
    { PEY_BASE_URL: 'http://api.pey.mx' },
    { PEY_BASE_URL: 'https://API.PEY.MX' },
    { PEY_BASE_URL: 'https://api.pey.mx:443' },
    { PEY_BASE_URL: 'https://api.pey.mx/v1' },
    { PEY_BASE_URL: 'https://api.pey.mx.evil.test' },
    { PEY_BASE_URL: 'https://user@api.pey.mx' },
    { PEY_BASE_URL: ' https://api.pey.mx' },
    { PEY_BASE_URL: 'https://api.dev.pey.mx/', PEY_ENVIRONMENT: 'sandbox' },
    { PEY_BASE_URL: 'https://api.staging.pey.mx', PEY_ENVIRONMENT: 'sandbox' },
    { PEY_BASE_URL: '' },
    {},
  ];
  for (const extra of bad) {
    const env = live(extra);
    assert.equal(peyEnvironment(env), null, JSON.stringify(extra));
    const { calls, lib } = spyLib();
    assert.equal(buildPey(env, lib, null, () => new Date()), null, JSON.stringify(extra));
    assert.equal(calls.length, 0, JSON.stringify(extra));
  }
  // A valid pair still needs the key.
  const { calls, lib } = spyLib();
  assert.equal(buildPey(live({ PEY_BASE_URL: SANDBOX, PEY_ENVIRONMENT: 'sandbox', PEY_API_KEY: '' }), lib, null, () => new Date()), null);
  assert.equal(calls.length, 0);
});

test('unset or unknown PEY_MODE stays unconfigured whatever the environment says', () => {
  for (const mode of [undefined, '', 'sandbox', 'production', 'LIVE']) {
    const env = { ...BASE, PEY_MODE: mode, PEY_API_KEY: 'k', PEY_BASE_URL: SANDBOX, PEY_ENVIRONMENT: 'sandbox' };
    assert.equal(peyEnvironment(env), null, String(mode));
    const deps = createDeps(env);
    assert.equal(deps.pey, null);
    assert.equal(deps.config.providerEnvironment, null);
    const caps = capabilities(deps);
    assert.equal(caps.paymentMode, 'unconfigured');
    assert.equal(caps.providerEnvironment, 'unconfigured');
  }
});

test('createDeps labels each environment unambiguously in capabilities', () => {
  const prod = createDeps(live({ PEY_BASE_URL: PROD }));
  assert.equal(prod.config.providerEnvironment, 'production');
  assert.equal(capabilities(prod).paymentMode, 'live');
  assert.equal(capabilities(prod).providerEnvironment, 'production');

  const sandbox = createDeps(live({ PEY_BASE_URL: SANDBOX, PEY_ENVIRONMENT: 'sandbox' }));
  assert.equal(sandbox.config.providerEnvironment, 'sandbox');
  // Same server-side code path and client intent ('live'); the label tells them apart.
  assert.equal(capabilities(sandbox).paymentMode, 'live');
  assert.equal(capabilities(sandbox).providerEnvironment, 'sandbox');

  const broken = createDeps(live({ PEY_BASE_URL: SANDBOX }));
  assert.equal(broken.pey, null);
  assert.equal(capabilities(broken).paymentMode, 'unconfigured');
  assert.equal(capabilities(broken).providerEnvironment, 'unconfigured');
});

test('resolver hook is restored after loading dependencies', () => {
  assert.equal(Module._resolveFilename, ORIGINAL_RESOLVE);
});

test('demo mode is unchanged and ignores the live environment variables', () => {
  for (const extra of [{}, { PEY_ENVIRONMENT: 'sandbox', PEY_BASE_URL: SANDBOX, PEY_API_KEY: 'k' }, { PEY_ENVIRONMENT: 'bogus' }]) {
    const env = { ...BASE, PEY_MODE: 'demo', ...extra };
    assert.equal(peyEnvironment(env), 'demo');
    // buildPey with a spy: the demo path must never construct a real Pey client.
    const { calls, lib } = spyLib();
    const built = buildPey(env, lib, null, () => new Date());
    assert.equal(built.demo, true);
    assert.equal(built.persistent, true);
    assert.equal(calls.length, 0, 'demo never constructs a real Pey client');
    // createDeps with the real adapter: unchanged demo wiring and labels.
    const deps = createDeps(env);
    assert.equal(deps.pey.demo, true);
    assert.equal(deps.pey.persistent, true);
    assert.equal(deps.config.providerEnvironment, 'demo');
    assert.equal(deps.config.ledgerMode, 'demo');
    const caps = capabilities(deps);
    assert.equal(caps.paymentMode, 'demo');
    assert.equal(caps.providerEnvironment, 'demo');
  }
});

test('capabilities never report a real environment without a built provider', () => {
  assert.equal(capabilities({ pey: null, config: { providerEnvironment: 'production' }, secrets: { webhook: [] } }).providerEnvironment, 'unconfigured');
  // A real (non-demo) provider with no recorded environment is not guessed.
  assert.equal(capabilities({ pey: { demo: false }, config: {}, secrets: { webhook: [] } }).providerEnvironment, 'unconfigured');
  assert.equal(capabilities({ pey: { demo: false }, config: { providerEnvironment: 'staging' }, secrets: { webhook: [] } }).providerEnvironment, 'unconfigured');
});
