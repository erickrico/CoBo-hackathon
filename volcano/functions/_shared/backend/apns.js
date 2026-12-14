'use strict';

/**
 * APNs provider-token (JWT, ES256) sender over HTTP/2.
 * Contract: docs/contracts/pending-payments.md §4, §6.
 *
 * `send()` never throws for an APNs answer: it classifies it so the outbox
 * dispatcher can decide per device. Only HTTP 200 counts as `sent`, and that
 * means APNs ACCEPTED the notification, not that anyone saw it.
 */

const crypto = require('node:crypto');
const http2 = require('node:http2');

const ORIGINS = Object.freeze({
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
});
const ENVIRONMENTS = Object.keys(ORIGINS);
// Apple: provider tokens are valid for 1 h and must not be refreshed more than
// once every 20 min. 40 min sits safely inside both bounds.
const JWT_TTL_MS = 40 * 60 * 1000;

/** Device-token problems: the token will never work for this topic/environment again. */
const INVALID_TOKEN_REASONS = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered']);
/** Our provider token/config is wrong: retry later (operator must fix), never blame the device. */
const CONFIG_REASONS = new Set([
  'ExpiredProviderToken', 'InvalidProviderToken', 'MissingProviderToken', 'BadCertificate', 'BadCertificateEnvironment',
  'Forbidden', 'BadTopic', 'MissingTopic', 'TopicDisallowed', 'TooManyProviderTokenUpdates',
]);

function parseEnvironments(raw) {
  const list = String(raw == null || raw === '' ? 'production' : raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length || list.some((e) => !ENVIRONMENTS.includes(e))) return null;
  return [...new Set(list)];
}

/**
 * Reads APNs configuration. Returns { config } or { error } (fail closed; the
 * error names the variable, never its value).
 */
function readApnsConfig(env) {
  if (env.COBO_PUSH_ENABLED !== 'true') return { error: 'push_disabled' };
  const keyId = String(env.APNS_KEY_ID || '').trim();
  const teamId = String(env.APNS_TEAM_ID || '').trim();
  const topic = String(env.APNS_TOPIC || '').trim();
  const pem = String(env.APNS_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (!/^[A-Z0-9]{10}$/.test(keyId)) return { error: 'APNS_KEY_ID' };
  if (!/^[A-Z0-9]{10}$/.test(teamId)) return { error: 'APNS_TEAM_ID' };
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/.test(topic)) return { error: 'APNS_TOPIC' };
  const environments = parseEnvironments(env.APNS_ENVIRONMENTS);
  if (!environments) return { error: 'APNS_ENVIRONMENTS' };
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(pem);
  } catch {
    return { error: 'APNS_PRIVATE_KEY' };
  }
  if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return { error: 'APNS_PRIVATE_KEY' };
  return { config: { keyId, teamId, topic, environments, privateKey } };
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function signJwt({ keyId, teamId, privateKey }, nowMs) {
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }));
  const input = `${header}.${claims}`;
  const sig = crypto.sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url(sig)}`;
}

/**
 * Minimal HTTP/2 client: one session per origin, reused for the whole
 * dispatch run, closed by close(). `connect` is injectable for tests.
 */
function createHttp2Transport({ connect = http2.connect, timeoutMs = 10000 } = {}) {
  const sessions = new Map();
  const drop = (origin, s) => { if (sessions.get(origin) === s) sessions.delete(origin); };
  function session(origin) {
    let s = sessions.get(origin);
    if (!s || s.closed || s.destroyed) {
      s = connect(origin);
      const cur = s;
      s.on('error', () => drop(origin, cur));
      s.on('goaway', () => drop(origin, cur));
      s.on('close', () => drop(origin, cur));
      sessions.set(origin, s);
    }
    return s;
  }
  function request({ origin, path, headers, body }) {
    return new Promise((resolve, reject) => {
      let req;
      try {
        req = session(origin).request({ ':method': 'POST', ':path': path, ...headers });
      } catch (e) {
        reject(e);
        return;
      }
      let status = 0;
      let resHeaders = {};
      let text = '';
      let settled = false;
      const finish = (fn, v) => { if (!settled) { settled = true; fn(v); } };
      req.setTimeout(timeoutMs, () => {
        req.close(http2.constants.NGHTTP2_CANCEL);
        finish(reject, Object.assign(new Error('apns request timed out'), { code: 'ETIMEDOUT' }));
      });
      req.on('response', (h) => { status = Number(h[':status']); resHeaders = h; });
      req.setEncoding('utf8');
      req.on('data', (c) => { if (text.length < 4096) text += c; });
      req.on('end', () => finish(resolve, { status, headers: resHeaders, body: text }));
      req.on('error', (e) => finish(reject, e));
      req.end(body);
    });
  }
  function close() {
    for (const s of sessions.values()) {
      try { s.close(); } catch { /* already closing */ }
    }
    sessions.clear();
  }
  return { request, close };
}

/** Deterministic, ≤64-byte collapse id per outbox event. */
function collapseId(dedupeKey) {
  return crypto.createHash('sha256').update(String(dedupeKey)).digest('hex').slice(0, 32);
}

/**
 * @param {{config: object, transport?: object, now?: () => Date}} opts
 * send({ token, environment, notification: { payload, collapseKey, id, expiresAt } })
 *   → { outcome: 'sent'|'invalid_token'|'retry'|'failed'|'skipped_environment', status, reason, apnsId, config? }
 */
function createApnsSender({ config, transport = createHttp2Transport(), now = () => new Date() }) {
  let jwt = null;
  let jwtAt = 0;
  const token = () => {
    const t = now().getTime();
    if (!jwt || t - jwtAt >= JWT_TTL_MS || t < jwtAt) {
      jwt = signJwt(config, t);
      jwtAt = t;
    }
    return jwt;
  };

  async function send({ token: deviceToken, environment, notification }) {
    if (!config.environments.includes(environment)) return { outcome: 'skipped_environment', status: null, reason: 'environment_not_accepted', apnsId: null };
    const body = JSON.stringify(notification.payload);
    if (Buffer.byteLength(body) > 4096) return { outcome: 'failed', status: null, reason: 'PayloadTooLarge', apnsId: null };
    const headers = {
      authorization: `bearer ${token()}`,
      'apns-topic': config.topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(new Date(notification.expiresAt).getTime() / 1000)),
      'apns-collapse-id': collapseId(notification.collapseKey),
      'content-type': 'application/json',
    };
    if (notification.id) headers['apns-id'] = notification.id;
    let res;
    try {
      res = await transport.request({ origin: ORIGINS[environment], path: `/3/device/${deviceToken}`, headers, body });
    } catch (e) {
      return { outcome: 'retry', status: null, reason: String((e && (e.code || e.message)) || 'network').slice(0, 64), apnsId: null };
    }
    const apnsId = res.headers && typeof res.headers['apns-id'] === 'string' ? res.headers['apns-id'].slice(0, 64) : null;
    if (res.status === 200) return { outcome: 'sent', status: 200, reason: null, apnsId };
    let reason = null;
    try { reason = JSON.parse(res.body || '{}').reason || null; } catch { reason = null; }
    reason = reason ? String(reason).slice(0, 64) : `http_${res.status}`;
    const out = (outcome, extra = {}) => ({ outcome, status: res.status, reason, apnsId, ...extra });
    if (res.status === 410 || INVALID_TOKEN_REASONS.has(reason)) return out('invalid_token');
    if (CONFIG_REASONS.has(reason) || res.status === 403) {
      if (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken') jwt = null;
      return out('retry', { config: true });
    }
    if (res.status === 429 || res.status >= 500) return out('retry');
    return out('failed'); // 400 malformed request, 404/405, 413: resending the same thing cannot succeed
  }

  return { send, accepts: (e) => config.environments.includes(e), environments: config.environments, close: () => transport.close && transport.close() };
}

/** Builds the sender from env, or null (logged by the caller) when not fully configured. */
function buildApnsSender(env, { transport, now } = {}) {
  const r = readApnsConfig(env);
  if (r.error) return { sender: null, error: r.error };
  return { sender: createApnsSender({ config: r.config, transport, now }), error: null };
}

module.exports = { buildApnsSender, createApnsSender, createHttp2Transport, readApnsConfig, parseEnvironments, signJwt, collapseId, ORIGINS };
