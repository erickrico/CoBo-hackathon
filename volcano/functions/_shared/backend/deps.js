'use strict';

const { createServiceDb } = require('./db');
const { createPersistentDemoPeyClient } = require('./demo-pey');
const { createServiceStorage } = require('./storage');
const { createAccountLookup } = require('./account');
const { buildApnsSender, parseEnvironments } = require('./apns');
const { createWooCommerceTransport } = require('./woocommerce-transport');
const { createShopifyTransport } = require('./shopify-transport');
const { log } = require('./http');

/**
 * Runtime wiring. Everything a service touches comes through `deps`, so the
 * same services run against a pg-backed builder and the Pey demo/fixture
 * clients in tests.
 *
 * PEY_MODE:
 *   - 'live' requires PEY_API_KEY + PEY_BASE_URL (server-only variables).
 *     PEY_ENVIRONMENT selects which Pey API those credentials belong to:
 *     unset/'production' → exactly https://api.pey.mx; 'sandbox' → exactly
 *     https://api.dev.pey.mx. Any other value, or a URL that is not the exact
 *     allowlisted one for that environment, leaves payments unconfigured.
 *     Sandbox and production ledgers are indistinguishable in the schema
 *     (both are is_demo=false), so each MUST run in its own Volcano project,
 *     database, auth users, Pey key and webhook secret. Never repoint one
 *     project between environments.
 *   - 'demo' uses the PERSISTENT demo provider (./demo-pey.js): simulated
 *     provider state in CoBo-owned demo_pey_* tables, shared by every function
 *     and cold start; DEMO ids, DEMO-NOT-PAYABLE QR strings, never money.
 *     (The adapter's in-memory createDemoPeyClient stays a test fixture.)
 *   - unset → payments are not configured and calls fail closed.
 */

const DEFAULT_CONFIG = Object.freeze({
  qrExpirationSeconds: 600,
  expiryGraceSeconds: 60,
  reconcileWindowSeconds: 24 * 3600,
  pollMinIntervalMs: 3000,
  bankRefreshMinIntervalMs: 30000,
  stuckCreatingSeconds: 120,
  photoSweepGraceSeconds: 3600,
  qrConfirmMaxPages: 5,
  orphanScanMaxPages: 3,
  // Delivery readiness is separate from reset/change destination readiness.
  // CoBo SMTP + real confirmation/resend verified on 2026-11-22; reset/change remain unverified.
  emailDelivery: true,
  passwordReset: false,
  emailChange: false,
});

let cached = null;

function callbackPath(value) {
  try { const url = new URL(value); return url.protocol === 'https:' ? url.pathname : null; } catch { return null; }
}

/** Exact base URL per Pey environment. No other host, scheme, port or path is accepted. */
const PEY_BASE_URLS = Object.freeze({
  production: 'https://api.pey.mx',
  sandbox: 'https://api.dev.pey.mx',
});

/**
 * Which provider environment this deployment talks to, or null when the
 * combination is not allowed (fail closed).
 * @returns {'demo'|'production'|'sandbox'|null}
 */
function peyEnvironment(env) {
  if (env.PEY_MODE === 'demo') return 'demo';
  if (env.PEY_MODE !== 'live') return null;
  const raw = env.PEY_ENVIRONMENT;
  const name = raw === undefined || raw === '' ? 'production' : raw;
  if (!Object.prototype.hasOwnProperty.call(PEY_BASE_URLS, name)) return null;
  return env.PEY_BASE_URL === PEY_BASE_URLS[name] ? name : null;
}

function buildPey(env, peyLib, d, now) {
  const mode = env.PEY_MODE;
  if (mode === 'demo') {
    const auto = env.COBO_DEMO_AUTO_ACTIVATE_SECONDS ? Number(env.COBO_DEMO_AUTO_ACTIVATE_SECONDS) : null;
    return createPersistentDemoPeyClient({ db: d, now, peyLib, autoActivateSeconds: Number.isFinite(auto) && auto > 0 ? auto : null });
  }
  if (mode === 'live') {
    // A scoped function without the live credentials cannot call Pey.
    const environment = peyEnvironment(env);
    if (!env.PEY_API_KEY || !environment) return null;
    return peyLib.createPeyClient({
      apiKey: env.PEY_API_KEY,
      baseUrl: PEY_BASE_URLS[environment],
      timeoutMs: env.PEY_TIMEOUT_MS ? Number(env.PEY_TIMEOUT_MS) : undefined,
    });
  }
  return null;
}

function webhookSecrets(env) {
  if (env.PEY_MODE === 'live') return [env.PEY_LIVE_WEBHOOK_SECRET, env.PEY_LIVE_WEBHOOK_SECRET_PREVIOUS].filter(Boolean);
  return [env.PEY_WEBHOOK_SECRET, env.PEY_WEBHOOK_SECRET_PREVIOUS].filter(Boolean);
}

function buildPush(env) {
  // Functions without the scoped key (e.g. devices-register) never build one.
  if (env.COBO_PUSH_ENABLED !== 'true' || !env.APNS_PRIVATE_KEY) return null;
  const { sender, error } = buildApnsSender(env);
  if (error) log('error', 'apns sender not configured', { invalid: error });
  return sender;
}

/** @param {NodeJS.ProcessEnv} [env] */
function createDeps(env = process.env) {
  // eslint-disable-next-line global-require
  const peyLib = require('../pey');
  const d = createServiceDb(env);
  const now = () => new Date();
  const apiUrl = String(env.VOLCANO_API_URL).replace(/\/+$/, '');
  const pey = buildPey(env, peyLib, d, now);
  return {
    db: d,
    shopify: createShopifyTransport(env),
    woocommerce: createWooCommerceTransport(env),
    // Service-key storage: only to verify/clean product photos (contract §4.1).
    storage: createServiceStorage(d),
    pey,
    peyLib,
    now,
    // providerEnvironment is reported only when a provider was actually built.
    config: {
      ...DEFAULT_CONFIG,
      emailChange: env.COBO_EMAIL_CHANGE_ENABLED === 'true',
      apiUrl,
      ledgerMode: env.PEY_MODE,
      providerEnvironment: pey ? peyEnvironment(env) : null,
      // Second, deployment-level opt-in for live grants allowing more than one sale.
      liveMultiChargeEnabled: env.COBO_LIVE_MULTI_CHARGE_ENABLED === 'true',
      // Declared push intent (non-secret), reported by devices-register.
      push: { enabled: env.COBO_PUSH_ENABLED === 'true', environments: parseEnvironments(env.APNS_ENVIRONMENTS) || [] },
    },
    // Reads the caller's own auth account (email_confirmed) with their token.
    lookupAccount: createAccountLookup({ apiUrl }),
    secrets: { woocommerceCallback: env.COBO_WOOCOMMERCE_CALLBACK_SECRET || null, woocommerceCallbackPath: callbackPath(env.COBO_WOOCOMMERCE_CALLBACK_URL), shopifyCallback: env.COBO_SHOPIFY_CALLBACK_SECRET || null, shopifyCallbackPath: callbackPath(env.COBO_SHOPIFY_CALLBACK_URL), cron: env.CRON_SECRET || null, webhook: webhookSecrets(env) },
    // APNs sender only where its credentials are scoped (notifications-dispatch).
    pushSender: buildPush(env),
  };
}

/** Deps are cached per warm instance. */
function getDeps() {
  if (!cached) cached = createDeps();
  return cached;
}

module.exports = { createDeps, getDeps, DEFAULT_CONFIG, PEY_BASE_URLS, peyEnvironment, buildPey };
