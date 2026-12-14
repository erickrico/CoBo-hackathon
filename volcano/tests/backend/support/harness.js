'use strict';

/**
 * Integration harness: throwaway Postgres 16 container + every migration +
 * the REAL Pey adapter (demo client, or the live client over a scripted
 * fetch using the Pey agent's fixtures). Never touches the shared Volcano
 * stack, the CoBo-App cloud project, or Pey.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const peyLib = require('../../../functions/_shared/pey');
const { DEFAULT_CONFIG } = require('../../../functions/_shared/backend/deps');
const { createPgVolcano } = require('./pgdb');

const ROOT = path.join(__dirname, '..', '..', '..');
const IMAGE = process.env.COBO_PG_IMAGE || 'mirror.gcr.io/library/postgres:16-alpine';

function sh(args, opts = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });
}

async function startDb() {
  if (process.env.COBO_TEST_PG_URL) {
    const pool = new Pool({ connectionString: process.env.COBO_TEST_PG_URL, max: 8 });
    return { pool, stop: () => pool.end() };
  }
  const name = `cobo-it-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  sh(['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_PASSWORD=test', '-p', '127.0.0.1::5432', IMAGE]);
  const stop = () => {
    try { sh(['rm', '-f', name]); } catch { /* already gone */ }
  };
  try {
    for (let i = 0; i < 60; i += 1) {
      try { sh(['exec', name, 'pg_isready', '-U', 'postgres', '-q']); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
    }
    await new Promise((r) => setTimeout(r, 800));
    const port = sh(['port', name, '5432/tcp']).trim().split(':').pop();
    const psql = (sql, db = 'postgres') => sh(['exec', '-i', name, 'psql', '-q', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db], { input: sql });
    psql('CREATE DATABASE app');
    psql(fs.readFileSync(path.join(ROOT, 'tests/sql/auth-shim.sql'), 'utf8'), 'app');
    for (const f of fs.readdirSync(path.join(ROOT, 'migrations')).filter((x) => x.endsWith('.sql')).sort()) {
      psql(fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8'), 'app');
    }
    const pool = new Pool({ host: '127.0.0.1', port: Number(port), user: 'postgres', password: 'test', database: 'app', max: 8 });
    return { pool, stop: async () => { await pool.end(); stop(); } };
  } catch (e) {
    stop();
    throw e;
  }
}

/** A controllable clock. */
/** Starts at real time so DB-side NOW() defaults and the service clock agree. */
function clock(startIso) {
  let t = startIso ? new Date(startIso).getTime() : Date.now();
  const now = () => new Date(t);
  now.advance = (ms) => { t += ms; };
  now.set = (iso) => { t = new Date(iso).getTime(); };
  return now;
}

// One demo client per test process: demo state (accounts, QRs, simulated
// payments) lives in memory per client instance.
let sharedDemo = null;
function sharedDemoPey() {
  if (!sharedDemo) sharedDemo = peyLib.createDemoPeyClient();
  return sharedDemo;
}

function makeDeps(pool, { pey, now = clock(), webhookSecrets = [], cronSecret = 'cron-test-secret', pushSender = null, config = {}, storage = null, lookupAccount = null } = {}) {
  return {
    db: createPgVolcano(pool),
    storage,
    pey: pey === undefined ? sharedDemoPey() : pey,
    peyLib,
    now,
    config: { ...DEFAULT_CONFIG, apiUrl: 'https://api.volcano.test', ...config },
    secrets: { cron: cronSecret, webhook: webhookSecrets },
    pushSender,
    lookupAccount,
  };
}

/**
 * Volcano-shaped RPC event for a signed-in user. The account email (the
 * token's `email` claim) defaults to the email the payload echoes, i.e. the
 * user signed up with it; pass `opts.email` to simulate a different account.
 */
function rpcEvent(userId, payload = {}, opts = {}) {
  const echoed = payload && typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
  const email = opts.email !== undefined ? opts.email : echoed || `${userId.slice(0, 8)}@example.com`;
  return {
    ...payload,
    __volcano_auth: { user_id: userId, email, project_id: 'p', role: opts.role || 'authenticated', access_token: opts.accessToken || `test-token-${userId}` },
  };
}

const newUser = () => crypto.randomUUID();
const key = () => crypto.randomUUID();

/** Parses a function response; returns { status, body }. */
function parse(res) {
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

// Authorize a synthetic recipient on the disposable database only.
async function grantPilot(pool, userId, clabe, amountCents = 100) {
  const digest = crypto.createHash('sha256').update(clabe).digest('hex');
  await pool.query(`INSERT INTO live_payment_pilots(user_id, clabe_sha256, amount_cents, enabled, charge_enabled)
    VALUES ($1, $2, $3, true, true) ON CONFLICT (user_id) DO UPDATE
      SET clabe_sha256=excluded.clabe_sha256, amount_cents=excluded.amount_cents, enabled=true, charge_enabled=true`,
    [userId, digest, amountCents]);
}

module.exports = { grantPilot, startDb, makeDeps, sharedDemoPey, clock, rpcEvent, newUser, key, parse, peyLib };
