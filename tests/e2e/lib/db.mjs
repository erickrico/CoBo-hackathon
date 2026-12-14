import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const VOLCANO_DIR = path.resolve(REPO_ROOT, 'volcano');

const requireFromVolcano = createRequire(path.resolve(VOLCANO_DIR, 'package.json'));
const { Pool } = requireFromVolcano('pg');

const DEFAULT_IMAGE = process.env.COBO_PG_IMAGE || 'mirror.gcr.io/library/postgres:16-alpine';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function docker(args, opts = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...opts,
  });
}

export function assertSafePgUrl(pgUrl) {
  if (!pgUrl) return;
  let parsed;
  try {
    parsed = new URL(pgUrl);
  } catch {
    throw new Error(`Invalid Postgres URL: ${pgUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || '5432';
  const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (isLocal && port === '5432' && process.env.COBO_ALLOW_EXTERNAL_PG !== '1') {
    throw new Error(
      `Refusing to connect to ${pgUrl}: port 5432 on localhost is reserved for the shared volcano-postgres stack. ` +
      'Use a throwaway container or a non-5432 port (or set COBO_ALLOW_EXTERNAL_PG=1 explicitly).'
    );
  }
}

async function waitForPool(pool, attempts = 60, delayMs = 250) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      lastErr = err;
      await sleep(delayMs);
    }
  }
  throw new Error(`Postgres failed to accept connections: ${lastErr?.message || 'unknown error'}`);
}

export async function buildColumnTypes(pool) {
  const res = await pool.query(
    `SELECT table_name, column_name, udt_name
       FROM information_schema.columns
      WHERE table_schema = 'public'`
  );
  const columnTypes = new Map();
  for (const row of res.rows) {
    let tableMap = columnTypes.get(row.table_name);
    if (!tableMap) {
      tableMap = new Map();
      columnTypes.set(row.table_name, tableMap);
    }
    tableMap.set(row.column_name, row.udt_name);
  }
  return columnTypes;
}

export async function applySchemaAndGrants(pool, {
  authShimPath = path.resolve(VOLCANO_DIR, 'tests/sql/auth-shim.sql'),
  migrationsDir = path.resolve(VOLCANO_DIR, 'migrations'),
} = {}) {
  const authShimSql = fs.readFileSync(authShimPath, 'utf8');
  await pool.query(authShimSql);

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    try {
      await pool.query(sql);
    } catch (err) {
      throw new Error(`Failed applying migration ${file}: ${err.message}`);
    }
  }

  await pool.query(`
    GRANT USAGE ON SCHEMA public TO app_user;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
  `);

  return files;
}

function createDbHandle({ pool, connectionString, containerName = null, ownsContainer = false, onStop = null }) {
  let stopped = false;
  let columnTypes = new Map();

  async function refreshSchema() {
    columnTypes = await buildColumnTypes(pool);
    return columnTypes;
  }

  async function query(sql, params) {
    return pool.query(sql, params);
  }

  async function withUserRole(userId, fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE app_user');
      await client.query("SELECT set_config('request.jwt_sub', $1, true)", [userId ? String(userId) : '']);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function grantPilot(userId, clabe, amountCents = 100) {
    const digest = crypto.createHash('sha256').update(String(clabe)).digest('hex');
    await pool.query(
      `INSERT INTO live_payment_pilots (user_id, clabe_sha256, amount_cents, enabled, charge_enabled)
       VALUES ($1, $2, $3, true, true)
       ON CONFLICT (user_id) DO UPDATE
         SET clabe_sha256 = excluded.clabe_sha256,
             amount_cents = excluded.amount_cents,
             enabled = true,
             charge_enabled = true`,
      [userId, digest, amountCents]
    );
  }

  async function resetAll() {
    const tablesRes = await pool.query(
      `SELECT tablename
         FROM pg_tables
        WHERE schemaname = 'public'`
    );
    const names = tablesRes.rows
      .map((r) => r.tablename)
      .filter((t) => /^[a-z_][a-z0-9_]*$/.test(t));
    if (names.length === 0) return;
    const quoted = names.map((t) => `"public"."${t}"`).join(', ');
    await pool.query(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`);
  }

  async function clearUser(userId) {
    const uid = String(userId).toLowerCase();
    const tables = [
      'sale_items',
      'payments',
      'charges',
      'webhook_events',
      'notification_outbox',
      'devices',
      'sales',
      'products',
      'categories',
      'product_imports',
      'bank_accounts',
      'live_payment_pilots',
      'merchant_integrations',
      'merchants',
    ];
    for (const table of tables) {
      if (!columnTypes.has(table)) continue;
      const cols = columnTypes.get(table);
      if (cols.has('user_id')) {
        await pool.query(`DELETE FROM "${table}" WHERE user_id = $1`, [uid]);
      }
    }
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (onStop) onStop();
    try {
      await pool.end();
    } catch {
      // ignore pool close errors
    }
    if (ownsContainer && containerName) {
      try {
        docker(['rm', '-f', containerName]);
      } catch {
        // container already removed
      }
    }
  }

  return {
    pool,
    connectionString,
    containerName,
    get columnTypes() {
      return columnTypes;
    },
    refreshSchema,
    query,
    withUserRole,
    grantPilot,
    resetAll,
    clearUser,
    stop,
  };
}

export async function startE2EDb(options = {}) {
  const externalUrl = options.pgUrl ?? process.env.COBO_E2E_PG_URL ?? process.env.COBO_TEST_PG_URL ?? null;
  const attachOnly = Boolean(options.attachOnly);

  if (externalUrl) {
    assertSafePgUrl(externalUrl);
    const pool = new Pool({ connectionString: externalUrl, max: options.maxConnections ?? 16 });
    await waitForPool(pool, 20, 200);
    if (!attachOnly) {
      const check = await pool.query(`SELECT to_regclass('public.merchants') AS tbl`);
      if (!check.rows[0]?.tbl || options.applyMigrations) {
        await applySchemaAndGrants(pool, options);
      }
    }
    const handle = createDbHandle({
      pool,
      connectionString: externalUrl,
      containerName: null,
      ownsContainer: false,
    });
    await handle.refreshSchema();
    return handle;
  }

  const image = options.image || DEFAULT_IMAGE;
  const containerName = `cobo-e2e-pg-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const removeSync = () => {
    try {
      docker(['rm', '-f', containerName]);
    } catch {
      // already removed
    }
  };

  docker([
    'run',
    '-d',
    '--rm',
    '--name',
    containerName,
    '-e',
    'POSTGRES_PASSWORD=test',
    '-p',
    '127.0.0.1::5432',
    image,
  ]);

  let exitHook = null;
  const registerHooks = () => {
    exitHook = () => removeSync();
    process.on('exit', exitHook);
  };
  const unregisterHooks = () => {
    if (exitHook) {
      process.off('exit', exitHook);
      exitHook = null;
    }
  };
  registerHooks();

  try {
    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        docker(['exec', containerName, 'pg_isready', '-U', 'postgres', '-q']);
        ready = true;
        break;
      } catch {
        await sleep(250);
      }
    }
    if (!ready) {
      throw new Error(`Timed out waiting for pg_isready on ${containerName}`);
    }

    const portOutput = docker(['port', containerName, '5432/tcp']).trim();
    const portStr = portOutput.split('\n')[0].split(':').pop();
    const port = Number(portStr);
    if (!Number.isInteger(port) || port <= 0 || port === 5432) {
      throw new Error(`Unexpected ephemeral port for ${containerName}: "${portOutput}"`);
    }

    const adminPool = new Pool({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      password: 'test',
      database: 'postgres',
      max: 2,
    });
    try {
      await waitForPool(adminPool, 40, 250);
      await adminPool.query('CREATE DATABASE app');
    } finally {
      await adminPool.end();
    }

    const connectionString = `postgres://postgres:test@127.0.0.1:${port}/app`;
    const pool = new Pool({
      connectionString,
      max: options.maxConnections ?? 16,
    });
    await waitForPool(pool, 20, 200);
    await applySchemaAndGrants(pool, options);

    const handle = createDbHandle({
      pool,
      connectionString,
      containerName,
      ownsContainer: true,
      onStop: unregisterHooks,
    });
    await handle.refreshSchema();
    return handle;
  } catch (err) {
    unregisterHooks();
    removeSync();
    throw err;
  }
}

export const startTestDb = startE2EDb;
