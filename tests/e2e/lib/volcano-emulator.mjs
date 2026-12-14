import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.resolve(__dirname, 'function-worker.cjs');

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const FN_NAME_RE = /^[a-z0-9-]+$/;

const COMPROMISED_PASSWORDS = new Set([
  'password123456789',
  '123456789012345',
  'qwertyuiop12345',
  'letmein12345678',
  'admin1234567890',
]);

function base64UrlEncode(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/').padEnd(str.length + ((4 - (str.length % 4)) % 4), '=');
  return Buffer.from(padded, 'base64');
}

function signJwt(payload, secret) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const sig = base64UrlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  return `${data}.${sig}`;
}

function verifyJwt(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const data = `${h}.${p}`;
  const expectedSig = base64UrlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  const a = Buffer.from(s);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const header = JSON.parse(base64UrlDecode(h).toString('utf8'));
    const payload = JSON.parse(base64UrlDecode(p).toString('utf8'));
    if (header.alg !== 'HS256') return null;
    if (typeof payload.exp === 'number' && payload.exp <= Math.floor(Date.now() / 1000)) {
      return { expired: true, payload };
    }
    return { expired: false, payload };
  } catch {
    return null;
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, expectedHex] = String(storedHash || '').split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function stableStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function readBodyBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function parseVolcanoConfigFunctions(yamlPath) {
  const map = new Map();
  if (!fs.existsSync(yamlPath)) return map;
  const text = fs.readFileSync(yamlPath, 'utf8');
  const lines = text.split(/\r?\n/);
  let inFunctions = false;
  let current = null;
  for (const line of lines) {
    if (/^functions:\s*$/.test(line)) {
      inFunctions = true;
      continue;
    }
    if (inFunctions && /^\S/.test(line) && !line.startsWith('#')) {
      inFunctions = false;
      current = null;
      continue;
    }
    if (!inFunctions) continue;
    const nameMatch = /^\s{2}-\s+name:\s*([a-z0-9-]+)\s*$/.exec(line);
    if (nameMatch) {
      current = { name: nameMatch[1], visibility: 'authenticated', invocation_mode: 'rpc' };
      map.set(current.name, current);
      continue;
    }
    if (!current) continue;
    const visMatch = /^\s{4}visibility:\s*([a-z]+)\s*$/.exec(line);
    if (visMatch) current.visibility = visMatch[1];
    const modeMatch = /^\s{4}invocation_mode:\s*([a-z]+)\s*$/.exec(line);
    if (modeMatch) current.invocation_mode = modeMatch[1];
  }
  return map;
}

function isLoopbackUrl(candidate) {
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

function normalizeSeedBytes(bytes) {
  if (bytes == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(bytes)) return bytes;
  if (ArrayBuffer.isView(bytes)) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) return Buffer.from(bytes);
  if (Array.isArray(bytes)) return Buffer.from(bytes);
  if (typeof bytes === 'string') return Buffer.from(bytes, 'base64');
  if (typeof bytes === 'object') {
    if (bytes.type === 'Buffer' && Array.isArray(bytes.data)) {
      return Buffer.from(bytes.data);
    }
    if (typeof bytes.__e2eBase64 === 'string') {
      return Buffer.from(bytes.__e2eBase64, 'base64');
    }
    if (typeof bytes.base64 === 'string') {
      return Buffer.from(bytes.base64, 'base64');
    }
    const keys = Object.keys(bytes);
    if (keys.length === 0) return Buffer.alloc(0);
    if (keys.every((k) => /^\d+$/.test(k))) {
      const len = keys.reduce((max, k) => Math.max(max, Number(k) + 1), 0);
      const out = Buffer.alloc(len);
      for (const k of keys) {
        out[Number(k)] = Number(bytes[k]) & 0xff;
      }
      return out;
    }
  }
  throw new TypeError('storage.seedObject: unsupported bytes value');
}

function normalizeIsoTimestamp(val, fallbackIso) {
  if (val == null || val === '') return fallbackIso;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) throw new RangeError('Invalid timestamp Date');
    return val.toISOString();
  }
  if (typeof val === 'number') {
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) throw new RangeError(`Invalid timestamp number: ${val}`);
    return d.toISOString();
  }
  const s = String(val);
  if (Number.isNaN(Date.parse(s))) {
    throw new RangeError(`Invalid ISO timestamp: ${s}`);
  }
  return s;
}

export async function startVolcanoEmulator({
  db,
  volcanoDir,
  defaultEnv = {},
  externalEmulators = null,
  projectId = 'e2e-cobo-project',
  serviceKey = `sk-e2e-${crypto.randomBytes(16).toString('hex')}`,
  databaseName = 'app',
  maxWorkers = 8,
} = {}) {
  if (!db) throw new Error('startVolcanoEmulator requires db');
  const resolvedVolcanoDir = volcanoDir || path.resolve(__dirname, '../../../volcano');
  const functionsDir = path.resolve(resolvedVolcanoDir, 'functions');
  const configYamlPath = path.resolve(resolvedVolcanoDir, 'volcano-config.yaml');

  const jwtSecret = crypto.randomBytes(32);
  const nowSec = () => Math.floor(Date.now() / 1000);
  const anonKey = signJwt(
    {
      role: 'anon',
      project_id: projectId,
      iat: nowSec(),
      exp: nowSec() + 365 * 86400,
    },
    jwtSecret
  );

  // -------------------------------------------------------------------------
  // Auth Store
  // -------------------------------------------------------------------------
  const usersById = new Map();
  const usersByEmail = new Map();
  const sessionsById = new Map();
  const refreshTokens = new Map(); // token -> sessionId
  const confirmTokens = new Map(); // token -> { userId, expiresAt }
  const resetTokens = new Map(); // token -> { userId, expiresAt, used }
  const emailChangeTokens = new Map(); // token -> { userId, newEmail, expiresAt }
  const oauthCodes = new Map(); // code -> { redirectUrl, provider, email, name, sub, used }

  const authConfig = {
    require_email_confirmation: false,
    allow_anonymous: false,
    allow_password_reset: true,
    rotate_refresh_tokens: true,
    google_enabled: true,
    auto_link_verified_oauth: false,
    allowed_redirect_urls: [],
    default_google_user: {
      email: 'google.merchant@e2e.cobo.test',
      name: 'Google Merchant',
      sub: 'google-oauth-sub-001',
    },
    simulate_resend_rate_limit: false,
  };

  function toAuthUser(user) {
    return {
      id: user.id,
      project_id: projectId,
      email: user.email,
      email_confirmed: Boolean(user.email_confirmed),
      user_metadata: { ...(user.user_metadata || {}) },
      app_metadata: { ...(user.app_metadata || {}) },
      status: user.status,
      created_at: user.created_at,
      updated_at: user.updated_at,
      last_sign_in_at: user.last_sign_in_at,
    };
  }

  function mintSession(user, opts = {}) {
    const { provider = 'email', expiresIn = 3600 } = opts || {};
    const sessionId = crypto.randomUUID();
    const refreshToken = `rt_e2e_${crypto.randomBytes(24).toString('hex')}`;
    const issuedAt = nowSec();
    const session = {
      id: sessionId,
      user_id: user.id,
      provider,
      refresh_token: refreshToken,
      is_active: true,
      revoked: false,
      created_at: new Date().toISOString(),
      last_activity_at: new Date().toISOString(),
    };
    sessionsById.set(sessionId, session);
    refreshTokens.set(refreshToken, sessionId);
    const accessToken = signJwt(
      {
        sub: user.id,
        email: user.email,
        role: user.role || 'authenticated',
        project_id: projectId,
        session_id: sessionId,
        iat: issuedAt,
        exp: issuedAt + expiresIn,
      },
      jwtSecret
    );
    user.last_sign_in_at = new Date().toISOString();
    return {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: expiresIn,
      refresh_token: refreshToken,
      user: toAuthUser(user),
      session_id: sessionId,
    };
  }

  function verifyUserAccessToken(token) {
    if (!token || token === anonKey || token === serviceKey) return { ok: false, error: 'invalid or expired token' };
    const verified = verifyJwt(token, jwtSecret);
    if (!verified) return { ok: false, error: 'invalid or expired token' };
    if (verified.expired) return { ok: false, error: 'invalid or expired token' };
    const claims = verified.payload;
    if (!claims.sub || !claims.session_id || !UUID_RE.test(claims.session_id)) {
      return { ok: false, error: 'invalid or expired token' };
    }
    const session = sessionsById.get(claims.session_id);
    if (!session || session.revoked || !session.is_active) {
      return { ok: false, error: 'session has been revoked' };
    }
    const user = usersById.get(claims.sub);
    if (!user || user.status !== 'active') {
      return { ok: false, error: 'session has been revoked' };
    }
    return { ok: true, user, session, claims };
  }

  function revokeAllUserSessions(userId) {
    for (const session of sessionsById.values()) {
      if (session.user_id === userId) {
        session.revoked = true;
        session.is_active = false;
        refreshTokens.delete(session.refresh_token);
      }
    }
  }

  function validatePasswordPolicy(password) {
    if (typeof password !== 'string') return 'password must be at least 15 characters';
    const len = [...password.normalize('NFC')].length;
    if (len < 15) return 'password must be at least 15 characters';
    if (len > 128) return 'password must be at most 128 characters';
    if (COMPROMISED_PASSWORDS.has(password.toLowerCase())) {
      return 'password has been found in a data breach';
    }
    return null;
  }

  function issueConfirmToken(userId) {
    for (const [tok, info] of confirmTokens.entries()) {
      if (info.userId === userId) confirmTokens.delete(tok);
    }
    const token = crypto.randomBytes(32).toString('hex');
    confirmTokens.set(token, { userId, expiresAt: Date.now() + 24 * 3600 * 1000 });
    return token;
  }

  function issueResetToken(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    resetTokens.set(token, { userId, expiresAt: Date.now() + 3600 * 1000, used: false });
    return token;
  }

  function createAuthUserRecord({
    id = crypto.randomUUID(),
    email,
    password = null,
    emailConfirmed = true,
    provider = 'email',
    role = 'authenticated',
    userMetadata = {},
  }) {
    const normEmail = email.trim().toLowerCase();
    const nowIso = new Date().toISOString();
    const user = {
      id: id.toLowerCase(),
      email: normEmail,
      password_hash: password ? hashPassword(password) : null,
      email_confirmed: Boolean(emailConfirmed),
      provider,
      role,
      user_metadata: { ...userMetadata },
      app_metadata: {},
      pending_email: null,
      status: 'active',
      created_at: nowIso,
      updated_at: nowIso,
      last_sign_in_at: null,
    };
    usersById.set(user.id, user);
    usersByEmail.set(normEmail, user);
    return user;
  }

  // -------------------------------------------------------------------------
  // Worker Thread Pool (env-profile-keyed)
  // -------------------------------------------------------------------------
  const workerPool = new Map(); // envKey -> { worker, inflight: Map, lastUsed }
  let workerCallSeq = 0;

  function buildWorkerEnv(overrides = {}) {
    const base = {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      TMPDIR: process.env.TMPDIR || '',
      TZ: process.env.TZ || 'UTC',
      VOLCANO_API_URL: emulatorUrl,
      VOLCANO_ANON_KEY: anonKey,
      VOLCANO_SERVICE_KEY: serviceKey,
      COBO_DATABASE: databaseName,
      VOLCANO_DATABASE: databaseName,
      PEY_MODE: 'demo',
      ...defaultEnv,
      ...overrides,
    };
    if (externalEmulators?.pey) {
      base.E2E_PEY_URL = externalEmulators.pey.url;
    }
    if (externalEmulators?.apns) {
      base.E2E_APNS_SANDBOX_URL = externalEmulators.apns.sandboxUrl;
      base.E2E_APNS_PROD_URL = externalEmulators.apns.productionUrl;
    }
    if (externalEmulators?.google) {
      base.E2E_GOOGLE_OAUTH_URL = externalEmulators.google.url;
      base.E2E_GOOGLE_SHEETS_URL = externalEmulators.google.url;
    }
    // Clean out undefined entries
    for (const k of Object.keys(base)) {
      if (base[k] === undefined || base[k] === null) delete base[k];
      else base[k] = String(base[k]);
    }
    return base;
  }

  function getOrCreateWorker(workerEnv) {
    const envKey = crypto.createHash('sha256').update(stableStringify(workerEnv)).digest('hex');
    const existing = workerPool.get(envKey);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing;
    }

    if (workerPool.size >= maxWorkers) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [k, entry] of workerPool.entries()) {
        if (entry.inflight.size === 0 && entry.lastUsed < oldestTime) {
          oldestTime = entry.lastUsed;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        const victim = workerPool.get(oldestKey);
        workerPool.delete(oldestKey);
        victim.worker.terminate().catch(() => {});
      }
    }

    const worker = new Worker(WORKER_SCRIPT, { env: workerEnv });
    const entry = { worker, inflight: new Map(), lastUsed: Date.now() };
    worker.on('message', (msg) => {
      const pending = entry.inflight.get(msg.id);
      if (!pending) return;
      entry.inflight.delete(msg.id);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(msg.error?.message || 'Worker execution error'));
    });
    worker.on('error', (err) => {
      for (const pending of entry.inflight.values()) {
        pending.reject(err);
      }
      entry.inflight.clear();
      workerPool.delete(envKey);
    });
    worker.on('exit', () => {
      for (const pending of entry.inflight.values()) {
        pending.reject(new Error('Function worker exited unexpectedly'));
      }
      entry.inflight.clear();
      workerPool.delete(envKey);
    });

    workerPool.set(envKey, entry);
    return entry;
  }

  async function runInWorker(fnPath, event, envOverrides = {}) {
    const workerEnv = buildWorkerEnv(envOverrides);
    const entry = getOrCreateWorker(workerEnv);
    entry.lastUsed = Date.now();
    const id = ++workerCallSeq;
    return new Promise((resolve, reject) => {
      entry.inflight.set(id, { resolve, reject });
      entry.worker.postMessage({ id, fnPath, event });
    });
  }

  // -------------------------------------------------------------------------
  // Database Query Handler
  // -------------------------------------------------------------------------
  function encodeColumnValue(table, column, value) {
    const tableCols = db.columnTypes.get(table);
    const udt = tableCols ? tableCols.get(column) : null;
    if (udt === 'jsonb' || udt === 'json') {
      return value == null ? null : JSON.stringify(value);
    }
    if (udt && udt.startsWith('_')) {
      return value === undefined ? null : value;
    }
    if (value === undefined) return null;
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof Date) &&
      !(value instanceof Uint8Array) &&
      !Buffer.isBuffer(value)
    ) {
      return JSON.stringify(value);
    }
    return value;
  }

  function ident(name) {
    if (typeof name !== 'string' || !IDENT_RE.test(name)) {
      const e = new Error(`Invalid SQL identifier: ${name}`);
      e.status = 400;
      throw e;
    }
    return `"${name}"`;
  }

  function buildWhereClause(table, filters, params) {
    if (!filters || filters.length === 0) return '';
    if (!Array.isArray(filters)) {
      const e = new Error('filters must be an array');
      e.status = 400;
      throw e;
    }
    const parts = [];
    for (const f of filters) {
      if (!f || typeof f !== 'object') {
        const e = new Error('Invalid filter item');
        e.status = 400;
        throw e;
      }
      const col = ident(f.column);
      switch (f.operator) {
        case 'eq':
          params.push(encodeColumnValue(table, f.column, f.value));
          parts.push(`${col} = $${params.length}`);
          break;
        case 'neq':
          params.push(encodeColumnValue(table, f.column, f.value));
          parts.push(`${col} <> $${params.length}`);
          break;
        case 'gt':
          params.push(encodeColumnValue(table, f.column, f.value));
          parts.push(`${col} > $${params.length}`);
          break;
        case 'gte':
          params.push(encodeColumnValue(table, f.column, f.value));
          parts.push(`${col} >= $${params.length}`);
          break;
        case 'lt':
          params.push(encodeColumnValue(table, f.column, f.value));
          parts.push(`${col} < $${params.length}`);
          break;
        case 'lte':
          params.push(encodeColumnValue(table, f.column, f.value));
          parts.push(`${col} <= $${params.length}`);
          break;
        case 'like':
          params.push(f.value);
          parts.push(`${col} LIKE $${params.length}`);
          break;
        case 'ilike':
          params.push(f.value);
          parts.push(`${col} ILIKE $${params.length}`);
          break;
        case 'is':
          if (f.value === null) parts.push(`${col} IS NULL`);
          else if (f.value === true) parts.push(`${col} IS TRUE`);
          else if (f.value === false) parts.push(`${col} IS FALSE`);
          else {
            const e = new Error('is() filter only accepts null or boolean');
            e.status = 400;
            throw e;
          }
          break;
        case 'in':
          if (!Array.isArray(f.value)) {
            const e = new Error('in() filter requires an array');
            e.status = 400;
            throw e;
          }
          if (f.value.length === 0) {
            parts.push('FALSE');
          } else {
            params.push(f.value.map((v) => encodeColumnValue(table, f.column, v)));
            parts.push(`${col} = ANY($${params.length})`);
          }
          break;
        default: {
          const e = new Error(`Unsupported filter operator: ${f.operator}`);
          e.status = 400;
          throw e;
        }
      }
    }
    return ` WHERE ${parts.join(' AND ')}`;
  }

  async function handleDatabaseQuery(req, res, dbName, op, rawBuf) {
    if (dbName !== databaseName) {
      sendJson(res, 404, { error: 'database not found' });
      return;
    }
    if (!['select', 'insert', 'update', 'delete'].includes(op)) {
      sendJson(res, 404, { error: 'unknown operation' });
      return;
    }

    const authHeader = req.headers.authorization || '';
    const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() || null;
    let roleMode; // 'service' | 'user' | 'anon'
    let authUserId = null;

    if (!bearer) {
      sendJson(res, 401, { error: 'invalid or expired token' });
      return;
    }
    if (bearer === serviceKey) {
      roleMode = 'service';
    } else if (bearer === anonKey) {
      roleMode = 'anon';
    } else {
      const check = verifyUserAccessToken(bearer);
      if (!check.ok) {
        sendJson(res, 401, { error: check.error });
        return;
      }
      roleMode = 'user';
      authUserId = check.user.id;
    }

    let body;
    try {
      body = JSON.parse(rawBuf.toString('utf8') || '{}');
    } catch {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return;
    }

    const table = body?.table;
    try {
      ident(table);
    } catch (e) {
      sendJson(res, 400, { error: e.message });
      return;
    }

    const executeSql = async (client) => {
      const params = [];
      if (op === 'select') {
        let colsSql = '*';
        if (Array.isArray(body.select) && body.select.length > 0) {
          colsSql = body.select.map((c) => (c === '*' ? '*' : ident(c))).join(', ');
        } else if (typeof body.select === 'string' && body.select.trim() !== '' && body.select.trim() !== '*') {
          colsSql = body.select.split(',').map((c) => ident(c.trim())).join(', ');
        }
        let sql = `SELECT ${colsSql} FROM ${ident(table)}${buildWhereClause(table, body.filters, params)}`;
        if (Array.isArray(body.order) && body.order.length > 0) {
          const orderParts = body.order.map((o) => `${ident(o.column)} ${o.ascending === false ? 'DESC' : 'ASC'}`);
          sql += ` ORDER BY ${orderParts.join(', ')}`;
        }
        if (body.limit != null) {
          const lim = Number(body.limit);
          if (!Number.isInteger(lim) || lim < 0) throw Object.assign(new Error('invalid limit'), { status: 400 });
          sql += ` LIMIT ${lim}`;
        }
        if (body.offset != null) {
          const off = Number(body.offset);
          if (!Number.isInteger(off) || off < 0) throw Object.assign(new Error('invalid offset'), { status: 400 });
          sql += ` OFFSET ${off}`;
        }
        const r = await client.query(sql, params);
        return { data: r.rows, count: r.rows.length };
      }

      if (op === 'insert') {
        const rawVals = body.values;
        const rows = Array.isArray(rawVals) ? rawVals : rawVals && typeof rawVals === 'object' ? [rawVals] : null;
        if (!rows) throw Object.assign(new Error('insert requires values'), { status: 400 });
        if (rows.length === 0) return { data: [] };
        const cols = Object.keys(rows[0]);
        if (cols.length === 0) throw Object.assign(new Error('insert row cannot be empty'), { status: 400 });
        const colListSql = cols.map(ident).join(', ');
        const tuples = rows.map((row) => {
          const placeholders = cols.map((col) => {
            params.push(encodeColumnValue(table, col, row[col]));
            return `$${params.length}`;
          });
          return `(${placeholders.join(', ')})`;
        });
        const sql = `INSERT INTO ${ident(table)} (${colListSql}) VALUES ${tuples.join(', ')} RETURNING *`;
        const r = await client.query(sql, params);
        return { data: r.rows };
      }

      if (op === 'update') {
        if (!body.filters || body.filters.length === 0) {
          throw Object.assign(new Error('update requires filters'), { status: 400 });
        }
        if (!body.values || typeof body.values !== 'object' || Array.isArray(body.values)) {
          throw Object.assign(new Error('update requires values object'), { status: 400 });
        }
        const entries = Object.entries(body.values);
        if (entries.length === 0) throw Object.assign(new Error('update values cannot be empty'), { status: 400 });
        const sets = entries.map(([col, val]) => {
          params.push(encodeColumnValue(table, col, val));
          return `${ident(col)} = $${params.length}`;
        });
        const sql = `UPDATE ${ident(table)} SET ${sets.join(', ')}${buildWhereClause(table, body.filters, params)} RETURNING *`;
        const r = await client.query(sql, params);
        return { data: r.rows };
      }

      if (op === 'delete') {
        if (!body.filters || body.filters.length === 0) {
          throw Object.assign(new Error('delete requires filters'), { status: 400 });
        }
        const sql = `DELETE FROM ${ident(table)}${buildWhereClause(table, body.filters, params)} RETURNING *`;
        const r = await client.query(sql, params);
        return { data: r.rows };
      }
      return { data: [] };
    };

    try {
      const result =
        roleMode === 'service'
          ? await executeSql(db.pool)
          : await db.withUserRole(authUserId, executeSql);
      sendJson(res, 200, result);
    } catch (err) {
      if (err.status && !err.code) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      const code = err.code || null;
      const status = code === '42501' ? 403 : 400;
      sendJson(res, status, {
        error: `${err.message} (SQLSTATE ${code || 'UNKNOWN'})`,
        code,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Storage Store & Handler (/storage/:bucketName...)
  // -------------------------------------------------------------------------
  const storageObjects = new Map(); // `${bucket}/${name}` -> record
  const BUCKET_CONFIG = {
    'product-photos': {
      name: 'product-photos',
      fileSizeLimit: 5242880,
      allowedMime: new Set(['image/jpeg', 'image/png', 'image/heic']),
    },
  };

  function serializeStorageObj(rec) {
    return {
      id: rec.id,
      bucket_id: rec.bucket_id,
      name: rec.name,
      owner_id: rec.owner_id,
      is_public: Boolean(rec.is_public),
      size: rec.size,
      mime_type: rec.mime_type,
      etag: rec.etag,
      metadata: rec.metadata || {},
      created_at: rec.created_at,
      updated_at: rec.updated_at,
    };
  }

  function normalizeStoragePath(rawRest) {
    const cleaned = rawRest.replace(/^\/+/, '');
    if (!cleaned) return null;
    let segments;
    try {
      segments = cleaned.split('/').map((s) => decodeURIComponent(s));
    } catch {
      return null;
    }
    if (segments.some((s) => !s || s === '.' || s === '..' || s.includes('/') || s.includes('\0'))) {
      return null;
    }
    return segments.join('/');
  }

  async function handleStorage(req, res, urlObj, rawBuf) {
    const rest = urlObj.pathname.slice('/storage/'.length);
    const slashIdx = rest.indexOf('/');
    let bucketName;
    try {
      bucketName = decodeURIComponent(slashIdx < 0 ? rest : rest.slice(0, slashIdx));
    } catch {
      sendJson(res, 400, { error: 'invalid bucket name' });
      return;
    }
    const bucket = BUCKET_CONFIG[bucketName];
    if (!bucket) {
      sendJson(res, 404, { error: 'Bucket not found' });
      return;
    }

    const authHeader = req.headers.authorization || '';
    const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() || null;
    if (!bearer) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    let isService = false;
    let uid = null;
    if (bearer === serviceKey) {
      isService = true;
    } else if (bearer === anonKey) {
      isService = false;
      uid = null;
    } else {
      const check = verifyUserAccessToken(bearer);
      if (!check.ok) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      uid = check.user.id.toLowerCase();
    }

    const method = req.method.toUpperCase();
    const isOwner = (objPath) => Boolean(uid) && objPath.split('/')[0] === uid;
    const pathTail = slashIdx < 0 ? '' : rest.slice(slashIdx + 1);

    // List: GET /storage/:bucket?prefix=&limit=&cursor=
    if (method === 'GET' && pathTail === '') {
      const prefix = urlObj.searchParams.get('prefix') || '';
      const limitRaw = urlObj.searchParams.get('limit');
      const limit = limitRaw ? Math.min(1000, Math.max(1, Number(limitRaw) || 100)) : 100;
      const cursor = urlObj.searchParams.get('cursor') || '';

      const matching = [...storageObjects.values()]
        .filter((o) => o.bucket_id === bucketName)
        .filter((o) => (isService ? true : isOwner(o.name)))
        .filter((o) => o.name.startsWith(prefix))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      const afterCursor = cursor ? matching.filter((o) => o.name > cursor) : matching;
      const slice = afterCursor.slice(0, limit);
      const nextCursor = afterCursor.length > limit ? slice[slice.length - 1].name : null;
      sendJson(res, 200, {
        objects: slice.map(serializeStorageObj),
        next_cursor: nextCursor,
      });
      return;
    }

    // Move / Copy: POST /storage/:bucket/{move,copy}
    if (method === 'POST' && (pathTail === 'move' || pathTail === 'copy')) {
      let body;
      try {
        body = JSON.parse(rawBuf.toString('utf8') || '{}');
      } catch {
        sendJson(res, 400, { error: 'invalid JSON' });
        return;
      }
      const fromPath = normalizeStoragePath(String(body.from || ''));
      const toPath = normalizeStoragePath(String(body.to || ''));
      if (!fromPath || !toPath) {
        sendJson(res, 400, { error: 'invalid path' });
        return;
      }
      if (!isService && (!isOwner(fromPath) || !isOwner(toPath))) {
        sendJson(res, 403, { error: 'access denied by storage policy' });
        return;
      }
      const src = storageObjects.get(`${bucketName}/${fromPath}`);
      if (!src) {
        sendJson(res, 404, { error: 'Object not found' });
        return;
      }
      const nowIso = new Date().toISOString();
      const copyRec = {
        ...src,
        id: crypto.randomUUID(),
        name: toPath,
        created_at: nowIso,
        updated_at: nowIso,
      };
      storageObjects.set(`${bucketName}/${toPath}`, copyRec);
      if (pathTail === 'move') storageObjects.delete(`${bucketName}/${fromPath}`);
      sendJson(res, 200, serializeStorageObj(copyRec));
      return;
    }

    // Update visibility: PATCH /storage/:bucket/*path/visibility
    if (method === 'PATCH' && pathTail.endsWith('/visibility')) {
      const objPath = normalizeStoragePath(pathTail.slice(0, -'/visibility'.length));
      if (!objPath) {
        sendJson(res, 400, { error: 'invalid object path' });
        return;
      }
      if (!isService && !isOwner(objPath)) {
        sendJson(res, 403, { error: 'access denied by storage policy' });
        return;
      }
      const rec = storageObjects.get(`${bucketName}/${objPath}`);
      if (!rec) {
        sendJson(res, 404, { error: 'Object not found' });
        return;
      }
      let body;
      try {
        body = JSON.parse(rawBuf.toString('utf8') || '{}');
      } catch {
        sendJson(res, 400, { error: 'invalid JSON body' });
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { error: 'invalid JSON body' });
        return;
      }
      rec.is_public = Boolean(body.is_public);
      rec.updated_at = new Date().toISOString();
      sendJson(res, 200, serializeStorageObj(rec));
      return;
    }

    const objPath = normalizeStoragePath(pathTail);
    if (!objPath) {
      sendJson(res, 400, { error: 'invalid object path' });
      return;
    }

    // Upload: POST /storage/:bucket/*path
    if (method === 'POST') {
      // Policy MUST be checked BEFORE MIME/size
      if (!isService && !isOwner(objPath)) {
        sendJson(res, 403, { error: 'access denied by storage policy' });
        return;
      }

      const contentTypeHeader = String(req.headers['content-type'] || '');
      let bytes;
      let mimeType;
      if (contentTypeHeader.toLowerCase().includes('multipart/form-data')) {
        try {
          const fakeReq = new Request('http://127.0.0.1/upload', {
            method: 'POST',
            headers: { 'content-type': contentTypeHeader },
            body: rawBuf,
          });
          const form = await fakeReq.formData();
          const file = form.get('file');
          if (!file || typeof file === 'string') {
            sendJson(res, 400, { error: 'file field is required' });
            return;
          }
          bytes = Buffer.from(await file.arrayBuffer());
          mimeType = (file.type || 'application/octet-stream').split(';')[0].trim().toLowerCase();
        } catch {
          sendJson(res, 400, { error: 'malformed multipart body' });
          return;
        }
      } else {
        bytes = rawBuf;
        mimeType = contentTypeHeader.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
      }

      if (!bucket.allowedMime.has(mimeType)) {
        sendJson(res, 400, { error: 'mime type not allowed' });
        return;
      }
      if (bytes.length > bucket.fileSizeLimit) {
        sendJson(res, 400, { error: 'file size limit exceeded' });
        return;
      }

      const nowIso = new Date().toISOString();
      const rec = {
        id: crypto.randomUUID(),
        bucket_id: bucketName,
        name: objPath,
        owner_id: isService ? null : uid,
        is_public: false,
        size: bytes.length,
        mime_type: mimeType,
        etag: crypto.createHash('sha256').update(bytes).digest('hex'),
        metadata: {},
        created_at: nowIso,
        updated_at: nowIso,
        bytes,
      };
      storageObjects.set(`${bucketName}/${objPath}`, rec);
      sendJson(res, 201, serializeStorageObj(rec));
      return;
    }

    // Download: GET /storage/:bucket/*path
    if (method === 'GET') {
      const rec = storageObjects.get(`${bucketName}/${objPath}`);
      if (!rec) {
        if (!isService && !isOwner(objPath)) {
          sendJson(res, 403, { error: 'access denied by storage policy' });
          return;
        }
        sendJson(res, 404, { error: 'Object not found' });
        return;
      }
      if (!isService && !isOwner(objPath) && !rec.is_public) {
        sendJson(res, 403, { error: 'access denied by storage policy' });
        return;
      }
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/i.exec(String(rangeHeader).trim());
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(rec.bytes.length - 1, Number(m[2])) : rec.bytes.length - 1;
          const slice = start <= end ? rec.bytes.subarray(start, end + 1) : Buffer.alloc(0);
          res.writeHead(206, {
            'content-type': rec.mime_type,
            'content-length': slice.length,
            'content-range': `bytes ${start}-${end}/${rec.bytes.length}`,
            'accept-ranges': 'bytes',
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(200, {
        'content-type': rec.mime_type,
        'content-length': rec.bytes.length,
        'accept-ranges': 'bytes',
      });
      res.end(rec.bytes);
      return;
    }

    // Delete: DELETE /storage/:bucket/*path
    if (method === 'DELETE') {
      if (!isService && !isOwner(objPath)) {
        sendJson(res, 403, { error: 'access denied by storage policy' });
        return;
      }
      const key = `${bucketName}/${objPath}`;
      if (!storageObjects.has(key)) {
        sendJson(res, 404, { error: 'Object not found' });
        return;
      }
      storageObjects.delete(key);
      sendJson(res, 200, { deleted: true });
      return;
    }

    sendJson(res, 405, { error: 'method not allowed' });
  }

  // -------------------------------------------------------------------------
  // Auth HTTP Handler (/auth/* & /projects/:id/auth/users/:userId)
  // -------------------------------------------------------------------------
  function extractBearer(req) {
    return /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1]?.trim() || null;
  }

  function requireAnonKey(req, res) {
    const token = extractBearer(req);
    if (token !== anonKey) {
      sendJson(res, 401, { error: 'invalid anon key' });
      return false;
    }
    return true;
  }

  function requireUserAuth(req, res) {
    const token = extractBearer(req);
    const check = verifyUserAccessToken(token);
    if (!check.ok) {
      sendJson(res, 401, { error: check.error });
      return null;
    }
    return check;
  }

  async function handleAuth(req, res, urlObj, rawBuf) {
    const method = req.method.toUpperCase();
    const pathname = urlObj.pathname;
    let body = {};
    if (rawBuf.length > 0 && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      try {
        body = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        sendJson(res, 400, { error: 'invalid JSON body' });
        return;
      }
    }

    // GET /auth/password-policy
    if (method === 'GET' && pathname === '/auth/password-policy') {
      if (!requireAnonKey(req, res)) return;
      sendJson(res, 200, {
        effective_min_length: 15,
        min_configurable_length: 8,
        max_length: 128,
        require_uppercase: false,
        require_lowercase: false,
        require_numbers: false,
        require_special_chars: false,
        compromised_passwords_rejected: true,
      });
      return;
    }

    // POST /auth/signup
    if (method === 'POST' && pathname === '/auth/signup') {
      if (!requireAnonKey(req, res)) return;
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!EMAIL_RE.test(email)) {
        sendJson(res, 400, { error: 'invalid email format' });
        return;
      }
      const pwErr = validatePasswordPolicy(body.password);
      if (pwErr) {
        sendJson(res, 400, { error: pwErr });
        return;
      }
      const existing = usersByEmail.get(email);
      if (!existing) {
        const user = createAuthUserRecord({
          email,
          password: body.password,
          emailConfirmed: !authConfig.require_email_confirmation,
          provider: 'email',
          userMetadata: body.user_metadata && typeof body.user_metadata === 'object' ? body.user_metadata : {},
        });
        if (!user.email_confirmed) {
          issueConfirmToken(user.id);
        }
      }
      sendJson(res, 201, {
        confirmation_required: Boolean(authConfig.require_email_confirmation),
        message: 'If the account was created, you can now sign in.',
      });
      return;
    }

    // POST /auth/signup-anonymous
    if (method === 'POST' && pathname === '/auth/signup-anonymous') {
      if (!requireAnonKey(req, res)) return;
      if (!authConfig.allow_anonymous) {
        sendJson(res, 403, { error: 'anonymous signups are disabled' });
        return;
      }
      const user = createAuthUserRecord({
        email: `anon-${crypto.randomBytes(6).toString('hex')}@anonymous.volcano.internal`,
        password: null,
        emailConfirmed: false,
        provider: 'anonymous',
        role: 'anonymous',
        userMetadata: body.user_metadata && typeof body.user_metadata === 'object' ? body.user_metadata : {},
      });
      const tokRes = mintSession(user, { provider: 'anonymous' });
      sendJson(res, 201, tokRes);
      return;
    }

    // POST /auth/signin
    if (method === 'POST' && pathname === '/auth/signin') {
      if (!requireAnonKey(req, res)) return;
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!EMAIL_RE.test(email)) {
        sendJson(res, 400, { error: 'invalid email format' });
        return;
      }
      const user = usersByEmail.get(email);
      if (!user || user.status !== 'active' || !user.password_hash || !verifyPassword(body.password, user.password_hash)) {
        sendJson(res, 401, { error: 'invalid email or password' });
        return;
      }
      if (authConfig.require_email_confirmation && !user.email_confirmed) {
        sendJson(res, 403, { error: 'email confirmation required before signing in' });
        return;
      }
      const tokRes = mintSession(user, { provider: 'email' });
      sendJson(res, 200, tokRes);
      return;
    }

    // POST /auth/refresh
    if (method === 'POST' && pathname === '/auth/refresh') {
      if (!requireAnonKey(req, res)) return;
      const rt = typeof body.refresh_token === 'string' ? body.refresh_token : '';
      const sessionId = refreshTokens.get(rt);
      const session = sessionId ? sessionsById.get(sessionId) : null;
      const user = session ? usersById.get(session.user_id) : null;
      if (!session || session.revoked || !session.is_active || !user || user.status !== 'active') {
        sendJson(res, 401, { error: 'invalid or expired refresh token' });
        return;
      }
      let nextRefresh = session.refresh_token;
      if (authConfig.rotate_refresh_tokens) {
        refreshTokens.delete(session.refresh_token);
        nextRefresh = `rt_e2e_${crypto.randomBytes(24).toString('hex')}`;
        session.refresh_token = nextRefresh;
        refreshTokens.set(nextRefresh, session.id);
      }
      session.last_activity_at = new Date().toISOString();
      const issuedAt = nowSec();
      const accessToken = signJwt(
        {
          sub: user.id,
          email: user.email,
          role: user.role || 'authenticated',
          project_id: projectId,
          session_id: session.id,
          iat: issuedAt,
          exp: issuedAt + 3600,
        },
        jwtSecret
      );
      sendJson(res, 200, {
        access_token: accessToken,
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: nextRefresh,
        user: toAuthUser(user),
      });
      return;
    }

    // POST /auth/logout
    if (method === 'POST' && pathname === '/auth/logout') {
      if (!requireAnonKey(req, res)) return;
      const rt = typeof body.refresh_token === 'string' ? body.refresh_token : '';
      const sessionId = refreshTokens.get(rt);
      if (sessionId) {
        const session = sessionsById.get(sessionId);
        if (session) {
          session.revoked = true;
          session.is_active = false;
        }
        refreshTokens.delete(rt);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // GET /auth/user
    if (method === 'GET' && pathname === '/auth/user') {
      const auth = requireUserAuth(req, res);
      if (!auth) return;
      sendJson(res, 200, { user: toAuthUser(auth.user) });
      return;
    }

    // PUT /auth/user
    if (method === 'PUT' && pathname === '/auth/user') {
      const auth = requireUserAuth(req, res);
      if (!auth) return;
      if (body.password !== undefined) {
        const pwErr = validatePasswordPolicy(body.password);
        if (pwErr) {
          sendJson(res, 400, { error: pwErr });
          return;
        }
        auth.user.password_hash = hashPassword(body.password);
      }
      if (body.user_metadata && typeof body.user_metadata === 'object' && !Array.isArray(body.user_metadata)) {
        auth.user.user_metadata = { ...auth.user.user_metadata, ...body.user_metadata };
      }
      auth.user.updated_at = new Date().toISOString();
      sendJson(res, 200, { user: toAuthUser(auth.user) });
      return;
    }

    // POST /auth/confirm
    if (method === 'POST' && pathname === '/auth/confirm') {
      if (!requireAnonKey(req, res)) return;
      const token = typeof body.token === 'string' ? body.token : '';
      const entry = confirmTokens.get(token);
      if (!entry || entry.expiresAt <= Date.now()) {
        sendJson(res, 401, { error: 'invalid or expired confirmation token' });
        return;
      }
      const user = usersById.get(entry.userId);
      if (!user || user.status !== 'active') {
        sendJson(res, 401, { error: 'invalid or expired confirmation token' });
        return;
      }
      confirmTokens.delete(token);
      if (user.email_confirmed) {
        sendJson(res, 200, { message: 'Email already confirmed' });
        return;
      }
      user.email_confirmed = true;
      user.updated_at = new Date().toISOString();
      sendJson(res, 200, { message: 'Email confirmed successfully' });
      return;
    }

    // POST /auth/resend-confirmation
    if (method === 'POST' && pathname === '/auth/resend-confirmation') {
      if (!requireAnonKey(req, res)) return;
      if (authConfig.simulate_resend_rate_limit) {
        sendJson(res, 429, { error: 'rate limit exceeded, try again later' });
        return;
      }
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!EMAIL_RE.test(email)) {
        sendJson(res, 400, { error: 'invalid email format' });
        return;
      }
      const user = usersByEmail.get(email);
      if (user && user.status === 'active' && !user.email_confirmed) {
        issueConfirmToken(user.id);
      }
      sendJson(res, 200, {
        message: 'If the email exists and is unconfirmed, a confirmation link has been sent',
      });
      return;
    }

    // POST /auth/forgot-password
    if (method === 'POST' && pathname === '/auth/forgot-password') {
      if (!requireAnonKey(req, res)) return;
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!EMAIL_RE.test(email)) {
        sendJson(res, 400, { error: 'invalid email format' });
        return;
      }
      const user = usersByEmail.get(email);
      if (user && user.status === 'active') {
        issueResetToken(user.id);
      }
      sendJson(res, 200, {
        message: 'If the email exists, a password reset link has been sent',
      });
      return;
    }

    // POST /auth/reset-password
    if (method === 'POST' && pathname === '/auth/reset-password') {
      if (!requireAnonKey(req, res)) return;
      if (!authConfig.allow_password_reset) {
        sendJson(res, 403, { error: 'password reset is disabled for this project' });
        return;
      }
      const token = typeof body.token === 'string' ? body.token : '';
      const entry = resetTokens.get(token);
      if (!entry || entry.used) {
        sendJson(res, 401, { error: 'invalid or expired recovery token' });
        return;
      }
      if (entry.expiresAt <= Date.now()) {
        sendJson(res, 401, { error: 'recovery token has expired' });
        return;
      }
      const pwErr = validatePasswordPolicy(body.new_password);
      if (pwErr) {
        sendJson(res, 400, { error: pwErr });
        return;
      }
      const user = usersById.get(entry.userId);
      if (!user || user.status !== 'active') {
        sendJson(res, 401, { error: 'invalid or expired recovery token' });
        return;
      }
      entry.used = true;
      user.password_hash = hashPassword(body.new_password);
      user.updated_at = new Date().toISOString();
      revokeAllUserSessions(user.id);
      sendJson(res, 200, {
        message: 'Password reset successful. Please sign in with your new password.',
      });
      return;
    }

    // POST /auth/user/change-email
    if (method === 'POST' && pathname === '/auth/user/change-email') {
      const auth = requireUserAuth(req, res);
      if (!auth) return;
      const newEmail = typeof body.new_email === 'string' ? body.new_email.trim().toLowerCase() : '';
      if (!EMAIL_RE.test(newEmail)) {
        sendJson(res, 400, { error: 'invalid email format' });
        return;
      }
      const conflict = usersByEmail.get(newEmail);
      if (conflict && conflict.id !== auth.user.id && conflict.status === 'active') {
        sendJson(res, 409, { error: 'email already in use' });
        return;
      }
      for (const [tok, info] of emailChangeTokens.entries()) {
        if (info.userId === auth.user.id) emailChangeTokens.delete(tok);
      }
      const token = crypto.randomBytes(32).toString('hex');
      auth.user.pending_email = newEmail;
      emailChangeTokens.set(token, {
        userId: auth.user.id,
        newEmail,
        expiresAt: Date.now() + 3600 * 1000,
      });
      sendJson(res, 200, {
        message: 'Email change requested',
        new_email: newEmail,
        email_change_token: token,
      });
      return;
    }

    // POST /auth/user/confirm-email-change
    if (method === 'POST' && pathname === '/auth/user/confirm-email-change') {
      const bearer = extractBearer(req);
      let userFromAuth = null;
      if (bearer === anonKey) {
        userFromAuth = null;
      } else {
        const auth = requireUserAuth(req, res);
        if (!auth) return;
        userFromAuth = auth.user;
      }
      const token = typeof body.email_change_token === 'string' ? body.email_change_token : '';
      const entry = emailChangeTokens.get(token);
      if (!entry || entry.expiresAt <= Date.now()) {
        sendJson(res, 400, { error: 'invalid or expired email change token' });
        return;
      }
      if (userFromAuth && entry.userId !== userFromAuth.id) {
        sendJson(res, 400, { error: 'invalid or expired email change token' });
        return;
      }
      const user = usersById.get(entry.userId);
      if (!user || user.status !== 'active') {
        sendJson(res, 400, { error: 'invalid or expired email change token' });
        return;
      }
      const conflict = usersByEmail.get(entry.newEmail);
      if (conflict && conflict.id !== user.id && conflict.status === 'active') {
        sendJson(res, 409, { error: 'email already in use' });
        return;
      }
      emailChangeTokens.delete(token);
      usersByEmail.delete(user.email);
      user.email = entry.newEmail;
      user.email_confirmed = true;
      user.pending_email = null;
      user.updated_at = new Date().toISOString();
      usersByEmail.set(user.email, user);
      sendJson(res, 200, {
        message: 'Email changed successfully',
        user: toAuthUser(user),
      });
      return;
    }

    // DELETE | POST /auth/user/cancel-email-change
    if ((method === 'DELETE' || method === 'POST') && pathname === '/auth/user/cancel-email-change') {
      const auth = requireUserAuth(req, res);
      if (!auth) return;
      auth.user.pending_email = null;
      for (const [tok, info] of emailChangeTokens.entries()) {
        if (info.userId === auth.user.id) emailChangeTokens.delete(tok);
      }
      sendJson(res, 200, { message: 'Email change cancelled' });
      return;
    }

    // GET /auth/oauth/:provider/authorize
    const oauthAuthzMatch = /^\/auth\/oauth\/([^/]+)\/authorize$/.exec(pathname);
    if (method === 'GET' && oauthAuthzMatch) {
      const provider = oauthAuthzMatch[1];
      const qAnon = urlObj.searchParams.get('anon_key');
      if (qAnon !== anonKey) {
        sendJson(res, 401, { error: 'invalid anon key' });
        return;
      }
      if (provider !== 'google' || !authConfig.google_enabled) {
        sendJson(res, 404, { error: 'oauth provider not configured' });
        return;
      }
      const redirectUrl = urlObj.searchParams.get('redirect_url') || '';
      const clientState = urlObj.searchParams.get('client_state') || '';
      const allowedExplicit = authConfig.allowed_redirect_urls.includes(redirectUrl);
      if (!redirectUrl || (!allowedExplicit && !isLoopbackUrl(redirectUrl))) {
        sendJson(res, 400, { error: 'invalid redirect_url' });
        return;
      }
      const code = `vc_oauth_${crypto.randomBytes(16).toString('hex')}`;
      oauthCodes.set(code, {
        redirectUrl,
        provider,
        email: authConfig.default_google_user.email,
        name: authConfig.default_google_user.name,
        sub: authConfig.default_google_user.sub,
        used: false,
      });
      const dest = new URL(redirectUrl);
      dest.searchParams.set('code', code);
      if (clientState) dest.searchParams.set('state', clientState);
      res.writeHead(307, { Location: dest.toString() });
      res.end();
      return;
    }

    // POST /auth/oauth/exchange
    if (method === 'POST' && pathname === '/auth/oauth/exchange') {
      if (!requireAnonKey(req, res)) return;
      const code = typeof body.code === 'string' ? body.code : '';
      const redirectUrl = typeof body.redirect_url === 'string' ? body.redirect_url : '';
      const entry = oauthCodes.get(code);
      if (!entry || entry.used || entry.redirectUrl !== redirectUrl) {
        sendJson(res, 400, { error: 'invalid or expired authorization code' });
        return;
      }
      entry.used = true;
      const normEmail = entry.email.trim().toLowerCase();
      let user = usersByEmail.get(normEmail);
      if (user && user.status === 'active') {
        if (user.provider !== entry.provider && !authConfig.auto_link_verified_oauth) {
          sendJson(res, 409, { error: 'email already exists' });
          return;
        }
      } else {
        user = createAuthUserRecord({
          email: normEmail,
          password: null,
          emailConfirmed: true,
          provider: entry.provider,
          userMetadata: { full_name: entry.name, provider_sub: entry.sub },
        });
      }
      const tokRes = mintSession(user, { provider: entry.provider });
      sendJson(res, 200, tokRes);
      return;
    }

    // GET /auth/user/sessions
    if (method === 'GET' && pathname === '/auth/user/sessions') {
      const auth = requireUserAuth(req, res);
      if (!auth) return;
      const page = Math.max(1, Number(urlObj.searchParams.get('page') || 1));
      const limit = Math.min(100, Math.max(1, Number(urlObj.searchParams.get('limit') || 20)));
      const statusFilter = urlObj.searchParams.get('status');
      let all = [...sessionsById.values()]
        .filter((s) => s.user_id === auth.user.id)
        .map((s) => ({
          id: s.id,
          provider: s.provider,
          is_active: s.is_active && !s.revoked,
          is_current: s.id === auth.session.id,
          created_at: s.created_at,
          last_activity_at: s.last_activity_at,
        }));
      if (statusFilter === 'active') all = all.filter((s) => s.is_active);
      const total = all.length;
      const offset = (page - 1) * limit;
      sendJson(res, 200, {
        sessions: all.slice(offset, offset + limit),
        total,
        page,
        limit,
        total_pages: Math.max(1, Math.ceil(total / limit)),
      });
      return;
    }

    // DELETE /auth/user/sessions/:id
    const delSessionMatch = /^\/auth\/user\/sessions\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && delSessionMatch) {
      const auth = requireUserAuth(req, res);
      if (!auth) return;
      const target = sessionsById.get(delSessionMatch[1]);
      if (!target || target.user_id !== auth.user.id) {
        sendJson(res, 404, { error: 'session not found' });
        return;
      }
      target.revoked = true;
      target.is_active = false;
      refreshTokens.delete(target.refresh_token);
      res.writeHead(204);
      res.end();
      return;
    }

    // DELETE /auth/user/sessions (all OTHER sessions)
    if (method === 'DELETE' && pathname === '/auth/user/sessions') {
      const auth = requireUserAuth(req, res);
      if (!auth) return;
      for (const s of sessionsById.values()) {
        if (s.user_id === auth.user.id && s.id !== auth.session.id) {
          s.revoked = true;
          s.is_active = false;
          refreshTokens.delete(s.refresh_token);
        }
      }
      sendJson(res, 200, { message: 'Other sessions revoked' });
      return;
    }

    // Admin user get/delete: /projects/:id/auth/users/:userId
    const adminUserMatch = /^\/projects\/([^/]+)\/auth\/users\/([^/]+)$/.exec(pathname);
    if (adminUserMatch && (method === 'GET' || method === 'DELETE')) {
      const bearer = extractBearer(req);
      if (bearer !== serviceKey) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const targetUserId = decodeURIComponent(adminUserMatch[2]).toLowerCase();
      const user = usersById.get(targetUserId);
      if (!user || user.status !== 'active') {
        sendJson(res, 404, { error: 'user not found' });
        return;
      }
      if (method === 'GET') {
        sendJson(res, 200, { user: toAuthUser(user) });
        return;
      }
      user.status = 'deleted';
      user.updated_at = new Date().toISOString();
      usersByEmail.delete(user.email);
      revokeAllUserSessions(user.id);
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 404, { error: `Unknown auth route: ${method} ${pathname}` });
  }

  // -------------------------------------------------------------------------
  // Function Invocation Handler (/functions/:name/invoke & /http-functions/:name)
  // -------------------------------------------------------------------------
  function getFunctionMeta(fnName) {
    const map = parseVolcanoConfigFunctions(configYamlPath);
    if (map.has(fnName)) return map.get(fnName);
    if (fnName === 'pey-webhook') return { name: fnName, visibility: 'public', invocation_mode: 'http' };
    if (fnName === 'reconcile-payments' || fnName === 'notifications-dispatch') {
      return { name: fnName, visibility: 'private', invocation_mode: 'rpc' };
    }
    return { name: fnName, visibility: 'authenticated', invocation_mode: 'rpc' };
  }

  function extractEnvOverrides(req) {
    const hdr = req.headers['x-volcano-e2e-env'];
    if (!hdr) return {};
    try {
      const raw = String(hdr);
      if (raw.startsWith('{')) return JSON.parse(raw);
      return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    } catch {
      return {};
    }
  }

  function sendFunctionResult(res, result) {
    const status = Number(result?.statusCode) || 200;
    const headers = { ...(result?.headers || {}) };
    const bodyStr = result?.body == null ? '' : typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json; charset=utf-8';
    }
    res.writeHead(status, headers);
    res.end(bodyStr);
  }

  async function handleFunctionInvoke(req, res, fnName, rawBuf) {
    if (req.method.toUpperCase() !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    if (!FN_NAME_RE.test(fnName)) {
      sendJson(res, 400, { error: 'invalid function name' });
      return;
    }
    const fnPath = path.join(functionsDir, `${fnName}.js`);
    if (!fs.existsSync(fnPath)) {
      sendJson(res, 404, { error: 'function not found' });
      return;
    }

    const meta = getFunctionMeta(fnName);
    const bearer = extractBearer(req);

    let parsedBody;
    try {
      parsedBody = JSON.parse(rawBuf.toString('utf8') || '{}');
    } catch {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return;
    }

    const rawPayload =
      parsedBody && typeof parsedBody.payload === 'object' && parsedBody.payload !== null && !Array.isArray(parsedBody.payload)
        ? parsedBody.payload
        : {};
    const cleanPayload = { ...rawPayload };
    delete cleanPayload.__volcano_auth;
    delete cleanPayload.__volcano_http;

    let event = cleanPayload;
    if (meta.visibility === 'private') {
      if (bearer !== serviceKey) {
        sendJson(res, 404, { error: 'function not found' });
        return;
      }
    } else if (meta.invocation_mode === 'http' || meta.visibility === 'public') {
      // Called via RPC /invoke without __volcano_http -> let pey-webhook guard reject naturally
      event = cleanPayload;
    } else {
      const auth = verifyUserAccessToken(bearer);
      if (!auth.ok) {
        sendJson(res, 401, { error: auth.error });
        return;
      }
      event = {
        ...cleanPayload,
        __volcano_auth: {
          user_id: auth.user.id,
          email: auth.user.email,
          project_id: projectId,
          role: auth.user.role || 'authenticated',
          access_token: bearer,
        },
      };
    }

    const envOverrides = extractEnvOverrides(req);
    try {
      const result = await runInWorker(fnPath, event, envOverrides);
      sendFunctionResult(res, result);
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  }

  async function handleHttpFunction(req, res, fnName, rawBuf) {
    if (!FN_NAME_RE.test(fnName)) {
      sendJson(res, 400, { error: 'invalid function name' });
      return;
    }
    const fnPath = path.join(functionsDir, `${fnName}.js`);
    if (!fs.existsSync(fnPath)) {
      sendJson(res, 404, { error: 'function not found' });
      return;
    }

    const contentType = String(req.headers['content-type'] || '');
    const isTextOrJson = /^(application\/json|text\/)/i.test(contentType) || contentType === '';
    const isBinary = !isTextOrJson;
    const event = {
      __volcano_http: true,
      method: req.method.toUpperCase(),
      headers: { ...req.headers },
      body: isBinary ? rawBuf.toString('base64') : rawBuf.toString('utf8'),
      is_base64_encoded: isBinary,
    };

    const envOverrides = extractEnvOverrides(req);
    try {
      const result = await runInWorker(fnPath, event, envOverrides);
      sendFunctionResult(res, result);
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  }

  // -------------------------------------------------------------------------
  // HTTP Server Dispatch
  // -------------------------------------------------------------------------
  let emulatorUrl = '';
  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const rawBuf = await readBodyBuffer(req);

      // Database query
      const dbMatch = /^\/databases\/([^/]+)\/query\/([^/]+)$/.exec(pathname);
      if (req.method.toUpperCase() === 'POST' && dbMatch) {
        await handleDatabaseQuery(req, res, decodeURIComponent(dbMatch[1]), decodeURIComponent(dbMatch[2]), rawBuf);
        return;
      }

      // Storage
      if (pathname.startsWith('/storage/')) {
        await handleStorage(req, res, urlObj, rawBuf);
        return;
      }

      // Auth & project admin user routes
      if (pathname.startsWith('/auth/') || /^\/projects\/[^/]+\/auth\/users\/[^/]+$/.test(pathname)) {
        await handleAuth(req, res, urlObj, rawBuf);
        return;
      }

      // Function resolve
      if (req.method.toUpperCase() === 'GET' && pathname === '/functions/resolve') {
        const name = urlObj.searchParams.get('name') || '';
        if (!FN_NAME_RE.test(name) || !fs.existsSync(path.join(functionsDir, `${name}.js`))) {
          sendJson(res, 404, { error: 'function not found' });
          return;
        }
        sendJson(res, 200, { invoke_url: `${emulatorUrl}/functions/${name}/invoke` });
        return;
      }

      // Function invoke
      const fnInvokeMatch = /^\/functions\/([^/]+)\/invoke$/.exec(pathname);
      if (fnInvokeMatch) {
        await handleFunctionInvoke(req, res, decodeURIComponent(fnInvokeMatch[1]), rawBuf);
        return;
      }

      // HTTP-mode function invoke
      const httpFnMatch = /^\/http-functions\/([^/]+)$/.exec(pathname);
      if (httpFnMatch) {
        await handleHttpFunction(req, res, decodeURIComponent(httpFnMatch[1]), rawBuf);
        return;
      }

      sendJson(res, 404, { error: `Unknown emulator route: ${req.method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  const port = server.address().port;
  emulatorUrl = `http://127.0.0.1:${port}`;

  async function invokeFunction(name, { token, payload = {}, envOverrides = {} } = {}) {
    if (!FN_NAME_RE.test(name)) {
      return { status: 400, headers: {}, body: { error: 'invalid function name' }, rawBody: '{"error":"invalid function name"}' };
    }
    const res = await fetch(`${emulatorUrl}/functions/${encodeURIComponent(name)}/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(Object.keys(envOverrides).length > 0
          ? { 'x-volcano-e2e-env': Buffer.from(JSON.stringify(envOverrides)).toString('base64url') }
          : {}),
      },
      body: JSON.stringify({ payload }),
    });
    const rawText = await res.text();
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      json = null;
    }
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body: json ?? rawText,
      rawBody: rawText,
    };
  }

  async function invokeHttpFunction(name, { method = 'POST', headers = {}, rawBody = '', envOverrides = {} } = {}) {
    const res = await fetch(`${emulatorUrl}/http-functions/${encodeURIComponent(name)}`, {
      method,
      headers: {
        ...headers,
        ...(Object.keys(envOverrides).length > 0
          ? { 'x-volcano-e2e-env': Buffer.from(JSON.stringify(envOverrides)).toString('base64url') }
          : {}),
      },
      body: method === 'GET' || method === 'HEAD' ? undefined : rawBody,
    });
    const rawText = await res.text();
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      json = null;
    }
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body: json ?? rawText,
      rawBody: rawText,
    };
  }

  return {
    url: emulatorUrl,
    port,
    projectId,
    anonKey,
    serviceKey,
    databaseName,
    auth: {
      config: authConfig,
      setConfig(patch) {
        if (patch && typeof patch === 'object') {
          Object.assign(authConfig, patch);
        }
      },
      createUser(opts = {}) {
        const {
          email,
          password,
          emailConfirmed = true,
          userMetadata = {},
          id,
        } = opts || {};
        if (typeof email !== 'string' || !email.trim()) {
          throw new Error('auth.createUser requires a non-empty email');
        }
        const norm = email.trim().toLowerCase();
        const existing = usersByEmail.get(norm);
        if (existing) return existing;
        return createAuthUserRecord({
          id,
          email: norm,
          password,
          emailConfirmed,
          userMetadata: userMetadata && typeof userMetadata === 'object' ? userMetadata : {},
        });
      },
      mintSessionForUser(userId, opts = {}) {
        const safeOpts = opts && typeof opts === 'object' ? opts : {};
        const user = usersById.get(String(userId || '').toLowerCase());
        if (!user) throw new Error(`Unknown user: ${userId}`);
        return mintSession(user, safeOpts);
      },
      setEmailConfirmed(emailOrId, confirmed = true) {
        const key = String(emailOrId).trim().toLowerCase();
        const user = usersByEmail.get(key) || usersById.get(key);
        if (!user) throw new Error(`Unknown user: ${emailOrId}`);
        user.email_confirmed = Boolean(confirmed);
        user.updated_at = new Date().toISOString();
      },
      getLastConfirmToken(email) {
        const user = usersByEmail.get(email.trim().toLowerCase());
        if (!user) return null;
        let found = null;
        for (const [tok, info] of confirmTokens.entries()) {
          if (info.userId === user.id) found = tok;
        }
        return found;
      },
      getLastResetToken(email) {
        const user = usersByEmail.get(email.trim().toLowerCase());
        if (!user) return null;
        let found = null;
        for (const [tok, info] of resetTokens.entries()) {
          if (info.userId === user.id && !info.used) found = tok;
        }
        return found;
      },
      getLastEmailChangeToken(email) {
        const user = usersByEmail.get(email.trim().toLowerCase());
        if (!user) return null;
        let found = null;
        for (const [tok, info] of emailChangeTokens.entries()) {
          if (info.userId === user.id) found = tok;
        }
        return found;
      },
      issueResetTokenForEmail(email) {
        const user = usersByEmail.get(email.trim().toLowerCase());
        if (!user) throw new Error(`Unknown user: ${email}`);
        return issueResetToken(user.id);
      },
      issueConfirmTokenForEmail(email) {
        const user = usersByEmail.get(email.trim().toLowerCase());
        if (!user) throw new Error(`Unknown user: ${email}`);
        return issueConfirmToken(user.id);
      },
      seedOAuthCode(opts = {}) {
        const {
          code,
          redirectUrl,
          provider = 'google',
          email,
          name = 'OAuth User',
          sub = 'oauth-sub',
        } = opts || {};
        const c = code || `vc_oauth_${crypto.randomBytes(16).toString('hex')}`;
        oauthCodes.set(c, { redirectUrl, provider, email, name, sub, used: false });
        return c;
      },
      getUsers() {
        return [...usersById.values()].map(toAuthUser);
      },
      getUserById(userId) {
        const u = usersById.get(String(userId).toLowerCase());
        return u ? toAuthUser(u) : null;
      },
      reset() {
        usersById.clear();
        usersByEmail.clear();
        sessionsById.clear();
        refreshTokens.clear();
        confirmTokens.clear();
        resetTokens.clear();
        emailChangeTokens.clear();
        oauthCodes.clear();
        authConfig.require_email_confirmation = false;
        authConfig.allow_anonymous = false;
        authConfig.allow_password_reset = true;
        authConfig.rotate_refresh_tokens = true;
        authConfig.google_enabled = true;
        authConfig.auto_link_verified_oauth = false;
        authConfig.allowed_redirect_urls = [];
        authConfig.simulate_resend_rate_limit = false;
      },
    },
    storage: {
      seedObject(opts = {}) {
        const {
          bucket = 'product-photos',
          name,
          ownerId = null,
          isPublic = false,
          mimeType = 'image/jpeg',
          bytes,
          createdAt = null,
          updatedAt = null,
          metadata = {},
        } = opts || {};
        if (typeof name !== 'string' || !name) {
          throw new Error('storage.seedObject requires name');
        }
        const buf = normalizeSeedBytes(bytes);
        const nowIso = new Date().toISOString();
        const createdIso = normalizeIsoTimestamp(createdAt, nowIso);
        const updatedIso = normalizeIsoTimestamp(updatedAt, createdIso);
        const rec = {
          id: crypto.randomUUID(),
          bucket_id: bucket,
          name,
          owner_id: ownerId ? ownerId.toLowerCase() : null,
          is_public: Boolean(isPublic),
          size: buf.length,
          mime_type: mimeType,
          etag: crypto.createHash('sha256').update(buf).digest('hex'),
          metadata: metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? { ...metadata } : {},
          created_at: createdIso,
          updated_at: updatedIso,
          bytes: buf,
        };
        storageObjects.set(`${bucket}/${name}`, rec);
        return serializeStorageObj(rec);
      },
      getObject(name, bucket = 'product-photos') {
        const rec = storageObjects.get(`${bucket}/${name}`);
        return rec ? { ...serializeStorageObj(rec), bytes: rec.bytes } : null;
      },
      listAll(bucket = 'product-photos') {
        return [...storageObjects.values()].filter((o) => o.bucket_id === bucket).map(serializeStorageObj);
      },
      clear() {
        storageObjects.clear();
      },
    },
    invokeFunction,
    invokeHttpFunction,
    withEnv(overrides = {}) {
      return {
        envOverrides: overrides,
        invokeFunction: (name, opts = {}) =>
          invokeFunction(name, { ...opts, envOverrides: { ...overrides, ...(opts.envOverrides || {}) } }),
        invokeHttpFunction: (name, opts = {}) =>
          invokeHttpFunction(name, { ...opts, envOverrides: { ...overrides, ...(opts.envOverrides || {}) } }),
      };
    },
    async stop() {
      const terminations = [];
      for (const entry of workerPool.values()) {
        terminations.push(entry.worker.terminate().catch(() => {}));
      }
      workerPool.clear();
      await Promise.all(terminations);
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export const createVolcanoEmulator = startVolcanoEmulator;
