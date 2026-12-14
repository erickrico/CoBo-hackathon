'use strict';

/**
 * Test double for the subset of the Volcano SDK query builder that the
 * backend uses (`from().select()…`, `insert`, `update`, `delete`, filters
 * eq/neq/gt/gte/lt/lte/is/in/ilike, order, limit, offset), executed as real SQL on
 * a throwaway Postgres that has every migration applied. It connects as the
 * superuser, which mirrors the service key's RLS bypass; RLS itself is
 * covered by tests/sql/schema.test.sql.
 *
 * Results mirror the SDK: awaiting a builder yields `{ data, error }`, where
 * `data` is an array and `error` an Error with the server message/code.
 */

const IDENT = /^[a-z_][a-z0-9_]*$/;
const ident = (s) => {
  if (!IDENT.test(s)) throw new Error(`bad identifier ${s}`);
  return `"${s}"`;
};

function encode(v) {
  if (v === undefined) return null;
  if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Uint8Array)) {
    return JSON.stringify(v);
  }
  return v;
}

class Filters {
  constructor() {
    this.filters = [];
  }

  add(op, column, value) {
    this.filters.push({ op, column, value });
    return this;
  }

  eq(c, v) { return this.add('=', c, v); }
  neq(c, v) { return this.add('<>', c, v); }
  gt(c, v) { return this.add('>', c, v); }
  gte(c, v) { return this.add('>=', c, v); }
  lt(c, v) { return this.add('<', c, v); }
  lte(c, v) { return this.add('<=', c, v); }
  is(c, v) { return this.add('is', c, v); }
  in(c, v) { return this.add('in', c, v); }
  ilike(c, v) { return this.add('ILIKE', c, v); }

  where(params) {
    if (!this.filters.length) return '';
    const parts = this.filters.map(({ op, column, value }) => {
      if (op === 'is') {
        if (value !== null) throw new Error('is() only supports null in this double');
        return `${ident(column)} IS NULL`;
      }
      if (op === 'in') {
        params.push(value.map(encode));
        return `${ident(column)} = ANY($${params.length})`;
      }
      params.push(encode(value));
      return `${ident(column)} ${op} $${params.length}`;
    });
    return ` WHERE ${parts.join(' AND ')}`;
  }
}

class Query extends Filters {
  constructor(pool, table) {
    super();
    this.pool = pool;
    this.table = table;
    this.cols = '*';
    this.orders = [];
    this.lim = null;
    this.off = null;
  }

  select(cols = '*') {
    this.cols = cols
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => (c === '*' ? '*' : ident(c)))
      .join(', ');
    return this;
  }

  order(column, { ascending = true } = {}) {
    this.orders.push(`${ident(column)} ${ascending ? 'ASC' : 'DESC'}`);
    return this;
  }

  limit(n) { this.lim = n; return this; }
  offset(n) { this.off = n; return this; }

  async exec() {
    const params = [];
    let sql = `SELECT ${this.cols} FROM ${ident(this.table)}${this.where(params)}`;
    if (this.orders.length) sql += ` ORDER BY ${this.orders.join(', ')}`;
    if (this.lim != null) sql += ` LIMIT ${Number(this.lim)}`;
    if (this.off != null) sql += ` OFFSET ${Number(this.off)}`;
    return runSql(this.pool, sql, params);
  }

  then(resolve, reject) { return this.exec().then(resolve, reject); }
}

class Mutation extends Filters {
  constructor(pool, table, op, values) {
    super();
    this.pool = pool;
    this.table = table;
    this.op = op;
    this.values = values;
  }

  async exec() {
    const params = [];
    let sql;
    if (this.op === 'insert') {
      const rows = Array.isArray(this.values) ? this.values : [this.values];
      const cols = Object.keys(rows[0]);
      const tuples = rows.map((r) => `(${cols.map((c) => { params.push(encode(r[c])); return `$${params.length}`; }).join(', ')})`);
      sql = `INSERT INTO ${ident(this.table)} (${cols.map(ident).join(', ')}) VALUES ${tuples.join(', ')} RETURNING *`;
    } else if (this.op === 'update') {
      if (!this.filters.length) throw new Error('update without filters');
      const sets = Object.entries(this.values).map(([c, v]) => { params.push(encode(v)); return `${ident(c)} = $${params.length}`; });
      sql = `UPDATE ${ident(this.table)} SET ${sets.join(', ')}${this.where(params)} RETURNING *`;
    } else {
      if (!this.filters.length) throw new Error('delete without filters');
      sql = `DELETE FROM ${ident(this.table)}${this.where(params)} RETURNING *`;
    }
    return runSql(this.pool, sql, params);
  }

  then(resolve, reject) { return this.exec().then(resolve, reject); }
}

async function runSql(pool, sql, params) {
  try {
    const r = await pool.query(sql, params);
    return { data: r.rows, error: null };
  } catch (e) {
    const error = new Error(e.message);
    error.code = e.code;
    return { data: null, error };
  }
}

function createPgVolcano(pool) {
  return {
    from: (table) => new Query(pool, table),
    insert: (table, values) => new Mutation(pool, table, 'insert', values),
    update: (table, values) => new Mutation(pool, table, 'update', values),
    delete: (table) => new Mutation(pool, table, 'delete', null),
  };
}

module.exports = { createPgVolcano };
