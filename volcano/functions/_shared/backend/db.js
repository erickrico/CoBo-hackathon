'use strict';

const { DbError } = require('./errors');

/**
 * Thin helpers over the Volcano SDK query builder (`volcano.from/insert/update/delete`).
 * The same helpers run against the pg-backed test double in tests/, which
 * implements the identical builder surface.
 */

async function run(builder, op) {
  const { data, error } = await builder;
  if (error) throw new DbError(error, op);
  return Array.isArray(data) ? data : data == null ? [] : [data];
}

/** SELECT returning rows. `build` receives `db.from(table).select(cols)`. */
function select(db, table, cols, build = (q) => q) {
  return run(build(db.from(table).select(cols)), `select ${table}`);
}

async function selectOne(db, table, cols, build) {
  const rows = await select(db, table, cols, (q) => build(q).limit(1));
  return rows[0] || null;
}

async function insertOne(db, table, values) {
  const rows = await run(db.insert(table, values), `insert ${table}`);
  return rows[0] || null;
}

/** UPDATE with filters; returns the updated rows (possibly empty). */
function update(db, table, values, build) {
  return run(build(db.update(table, values)), `update ${table}`);
}

function remove(db, table, build) {
  return run(build(db.delete(table)), `delete ${table}`);
}

let VolcanoAuthClass = null;

/**
 * Service client: Volcano service key as the bearer, which bypasses RLS.
 * Only constructed inside functions after the caller was verified (or for
 * scheduler/webhook work). Never exposed to clients.
 * @param {NodeJS.ProcessEnv} env
 */
function createServiceDb(env) {
  const apiUrl = env.VOLCANO_API_URL;
  const anonKey = env.VOLCANO_ANON_KEY;
  const serviceKey = env.VOLCANO_SERVICE_KEY;
  if (!apiUrl || !anonKey || !serviceKey) {
    throw new Error('Missing VOLCANO_API_URL, VOLCANO_ANON_KEY or VOLCANO_SERVICE_KEY');
  }
  if (!VolcanoAuthClass) {
    // eslint-disable-next-line global-require
    const sdk = require('@volcano.dev/sdk');
    VolcanoAuthClass = sdk.VolcanoAuth || sdk.default;
  }
  const volcano = new VolcanoAuthClass({ apiUrl, anonKey, accessToken: serviceKey });
  // COBO_DATABASE wins so CoBo can share a Volcano project (e.g. the shared
  // local stack) whose VOLCANO_DATABASE belongs to another app.
  volcano.database(env.COBO_DATABASE || env.VOLCANO_DATABASE || 'app');
  return volcano;
}

module.exports = { run, select, selectOne, insertOne, update, remove, createServiceDb };
