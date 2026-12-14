import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { bffFetch, createCookieJar, startBffServer } from './bff-server.mjs';
import { launchBrowser, resolveDashboardUrl, startWebProxyServer } from './browser.mjs';
import { startE2EDb } from './db.mjs';
import { startExternalEmulators } from './external-emulators.mjs';
import * as fixtures from './fixtures.mjs';
import { startVolcanoEmulator } from './volcano-emulator.mjs';

let sharedEntry = null;
let sharedInitPromise = null;
let sharedRefCount = 0;

function randomHex(n = 16) {
  return crypto.randomBytes(n).toString('hex');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function resolveControlTarget(targets, targetName) {
  if (targetName === 'pey') return targets.external.pey;
  if (targetName === 'apns') return targets.external.apns;
  if (targetName === 'google') return targets.external.google;
  if (targetName === 'authAdmin') return targets.volcano.auth;
  if (targetName === 'storageAdmin') return targets.volcano.storage;
  return null;
}

export async function startControlServer({ db, external, volcano }) {
  const secret = randomHex(24);
  const targets = { db, external, volcano };

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/__e2e/control') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      if (req.headers['x-e2e-control-secret'] !== secret) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const { target, method, args = [] } = await readJsonBody(req);
      const obj = resolveControlTarget(targets, target);
      if (!obj) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `Unknown control target: ${target}` }));
        return;
      }

      let result;
      if (method === '__getProp') {
        result = obj[args[0]];
      } else if (typeof obj[method] === 'function') {
        result = await obj[method](...args);
      } else {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `Unknown control method: ${target}.${method}` }));
        return;
      }

      const body = JSON.stringify({ ok: true, result: result === undefined ? null : result });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
    } catch (err) {
      const body = JSON.stringify({ ok: false, error: err?.message || String(err) });
      res.writeHead(500, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
    }
  });

  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/__e2e/control`,
    secret,
    async stop() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function buildControlClient({ localObj = null, targetName, controlUrl = null, controlSecret = null }) {
  async function invoke(method, ...args) {
    if (localObj) {
      if (method === '__getProp') {
        return localObj[args[0]];
      }
      return localObj[method](...args);
    }
    if (!controlUrl) {
      throw new Error(`Control bridge unavailable for ${targetName}.${method}`);
    }
    const trimmedArgs = args.slice();
    while (trimmedArgs.length > 0 && trimmedArgs[trimmedArgs.length - 1] === undefined) {
      trimmedArgs.pop();
    }
    const res = await fetch(controlUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-e2e-control-secret': controlSecret,
      },
      body: JSON.stringify({ target: targetName, method, args: trimmedArgs }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Control call failed: ${targetName}.${method} (${res.status})`);
    }
    return data.result;
  }

  return { invoke };
}

function encodeBridgeBytes(bytes) {
  if (bytes === undefined || bytes === null) return bytes;
  let buf;
  if (Buffer.isBuffer(bytes)) {
    buf = bytes;
  } else if (ArrayBuffer.isView(bytes)) {
    buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } else if (bytes instanceof ArrayBuffer) {
    buf = Buffer.from(bytes);
  } else if (Array.isArray(bytes)) {
    buf = Buffer.from(bytes);
  } else if (typeof bytes === 'string') {
    return bytes;
  } else if (typeof bytes === 'object' && bytes.type === 'Buffer' && Array.isArray(bytes.data)) {
    buf = Buffer.from(bytes.data);
  } else if (typeof bytes === 'object' && (typeof bytes.__e2eBase64 === 'string' || typeof bytes.base64 === 'string')) {
    return bytes;
  } else {
    return bytes;
  }
  return { __e2eBase64: buf.toString('base64') };
}

function reviveBridgeBytes(bytes) {
  if (!bytes || Buffer.isBuffer(bytes)) return bytes;
  if (bytes.type === 'Buffer' && Array.isArray(bytes.data)) {
    return Buffer.from(bytes.data);
  }
  if (typeof bytes.__e2eBase64 === 'string') {
    return Buffer.from(bytes.__e2eBase64, 'base64');
  }
  if (ArrayBuffer.isView(bytes)) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) {
    return Buffer.from(bytes);
  }
  return bytes;
}

function makeBridges({ external = null, volcano = null, controlUrl = null, controlSecret = null }) {
  const peyRpc = buildControlClient({ localObj: external?.pey, targetName: 'pey', controlUrl, controlSecret });
  const apnsRpc = buildControlClient({ localObj: external?.apns, targetName: 'apns', controlUrl, controlSecret });
  const googleRpc = buildControlClient({ localObj: external?.google, targetName: 'google', controlUrl, controlSecret });
  const authRpc = buildControlClient({ localObj: volcano?.auth, targetName: 'authAdmin', controlUrl, controlSecret });
  const storageRpc = buildControlClient({ localObj: volcano?.storage, targetName: 'storageAdmin', controlUrl, controlSecret });

  return {
    pey: {
      getRequests: () => peyRpc.invoke('__getProp', 'requests'),
      clearRequests: () => peyRpc.invoke('clearRequests'),
      setInitialBankStatus: (s) => peyRpc.invoke('setInitialBankStatus', s),
      setAllowedApiKeys: (keys) => peyRpc.invoke('setAllowedApiKeys', keys),
      rejectApiKey: (k) => peyRpc.invoke('rejectApiKey', k),
      unrejectApiKey: (k) => peyRpc.invoke('unrejectApiKey', k),
      seedBankAccount: (attrs = {}) => peyRpc.invoke('seedBankAccount', attrs),
      setBankAccountStatus: (id, status, errMsg = null) => peyRpc.invoke('setBankAccountStatus', id, status, errMsg),
      getBankAccount: (id) => peyRpc.invoke('getBankAccount', id),
      getQr: (id) => peyRpc.invoke('getQr', id),
      recordQrPayment: (qrId, opts = {}) => peyRpc.invoke('recordQrPayment', qrId, opts),
      recordBankTransaction: (baId, opts = {}) => peyRpc.invoke('recordBankTransaction', baId, opts),
      setNextFault: (op, fault) => peyRpc.invoke('setNextFault', op, fault),
      clearFaults: () => peyRpc.invoke('clearFaults'),
      reset: () => peyRpc.invoke('reset'),
      signWebhook: fixtures.signPeyWebhook,
    },
    apns: {
      getDeliveries: () => apnsRpc.invoke('__getProp', 'deliveries'),
      clearDeliveries: () => apnsRpc.invoke('clearDeliveries'),
      registerKey: (k) => apnsRpc.invoke('registerKey', k),
      setTokenBehavior: (token, behavior) => apnsRpc.invoke('setTokenBehavior', token, behavior),
      clearTokenBehaviors: () => apnsRpc.invoke('clearTokenBehaviors'),
      reset: () => apnsRpc.invoke('reset'),
    },
    google: {
      getOAuthRequests: () => googleRpc.invoke('__getProp', 'oauthRequests'),
      getSheetsRequests: () => googleRpc.invoke('__getProp', 'sheetsRequests'),
      issueAuthCode: (opts = {}) => googleRpc.invoke('issueAuthCode', opts),
      issueDirectAccessToken: (opts = {}) => googleRpc.invoke('issueDirectAccessToken', opts),
      setSheetValues: (spId, tab, rows) => googleRpc.invoke('setSheetValues', spId, tab, rows),
      getSheetValues: (spId, tab) => googleRpc.invoke('getSheetValues', spId, tab),
      getSpreadsheet: (spId) => googleRpc.invoke('getSpreadsheet', spId),
      expireAccessToken: (tok) => googleRpc.invoke('expireAccessToken', tok),
      revokeRefreshToken: (tok) => googleRpc.invoke('revokeRefreshToken', tok),
      setNextSheetsError: (status, message = 'Injected Sheets error', grpcStatus = 'INTERNAL') =>
        googleRpc.invoke('setNextSheetsError', status, message, grpcStatus),
      reset: () => googleRpc.invoke('reset'),
    },
    authAdmin: {
      getConfig: () => authRpc.invoke('__getProp', 'config'),
      setConfig: (patch) => authRpc.invoke('setConfig', patch),
      createUser: (opts = {}) => authRpc.invoke('createUser', opts),
      mintSessionForUser: (uid, opts = {}) => authRpc.invoke('mintSessionForUser', uid, opts),
      setEmailConfirmed: (emailOrId, confirmed = true) => authRpc.invoke('setEmailConfirmed', emailOrId, confirmed),
      getLastConfirmToken: (email) => authRpc.invoke('getLastConfirmToken', email),
      getLastResetToken: (email) => authRpc.invoke('getLastResetToken', email),
      getLastEmailChangeToken: (email) => authRpc.invoke('getLastEmailChangeToken', email),
      issueResetTokenForEmail: (email) => authRpc.invoke('issueResetTokenForEmail', email),
      issueConfirmTokenForEmail: (email) => authRpc.invoke('issueConfirmTokenForEmail', email),
      seedOAuthCode: (opts = {}) => authRpc.invoke('seedOAuthCode', opts),
      getUsers: () => authRpc.invoke('getUsers'),
      getUserById: (uid) => authRpc.invoke('getUserById', uid),
      reset: () => authRpc.invoke('reset'),
    },
    storageAdmin: {
      seedObject: (opts = {}) => {
        const safeOpts = opts || {};
        if (!volcano && safeOpts.bytes !== undefined && safeOpts.bytes !== null) {
          return storageRpc.invoke('seedObject', {
            ...safeOpts,
            bytes: encodeBridgeBytes(safeOpts.bytes),
          });
        }
        return storageRpc.invoke('seedObject', safeOpts);
      },
      getObject: async (name, bucket = 'product-photos') => {
        const res = await storageRpc.invoke('getObject', name, bucket);
        if (!res) return null;
        return { ...res, bytes: reviveBridgeBytes(res.bytes) };
      },
      listAll: (bucket = 'product-photos') => storageRpc.invoke('listAll', bucket),
      clear: () => storageRpc.invoke('clear'),
    },
  };
}

export async function bootE2EStack(options = {}) {
  const cronSecret = options.cronSecret || `cron_e2e_${randomHex(16)}`;
  const peyWebhookSecret = options.peyWebhookSecret || fixtures.generateWebhookSecret(11);
  const peyLiveWebhookSecret = options.peyLiveWebhookSecret || fixtures.generateWebhookSecret(22);
  const peyApiKey = options.peyApiKey || `pey_e2e_${randomHex(16)}`;

  const db = await startE2EDb(options.db || {});
  let external = null;
  let volcano = null;
  let bff = null;
  let webProxy = null;
  let control = null;

  try {
    external = await startExternalEmulators(options.external || {});
    volcano = await startVolcanoEmulator({
      db,
      externalEmulators: external,
      defaultEnv: {
        PEY_MODE: 'demo',
        CRON_SECRET: cronSecret,
        PEY_WEBHOOK_SECRET: peyWebhookSecret,
        PEY_LIVE_WEBHOOK_SECRET: peyLiveWebhookSecret,
        ...(options.defaultEnv || {}),
      },
      ...(options.volcano || {}),
    });

    bff = await startBffServer({
      volcanoApiUrl: volcano.url,
      anonKey: volcano.anonKey,
      ...(options.bff || {}),
    });

    webProxy = await startWebProxyServer({
      bffUrl: bff.url,
      ...(options.webProxy || {}),
    });

    if (options.enableControlServer) {
      control = await startControlServer({ db, external, volcano });
    }

    const urls = {
      pg: db.connectionString,
      volcano: volcano.url,
      bff: bff.url,
      web: webProxy.url,
      pey: external.pey.url,
      apnsSandbox: external.apns.sandboxUrl,
      apnsProd: external.apns.productionUrl,
      google: external.google.url,
      control: control?.url || null,
    };

    const keys = {
      anonKey: volcano.anonKey,
      serviceKey: volcano.serviceKey,
      cronSecret,
      peyWebhookSecret,
      peyLiveWebhookSecret,
      peyApiKey,
      controlSecret: control?.secret || null,
    };

    return {
      managed: false,
      db,
      external,
      volcano,
      bff,
      webProxy,
      control,
      urls,
      keys,
      bridges: makeBridges({ external, volcano }),
      async stop() {
        const steps = [
          () => control?.stop(),
          () => webProxy?.stop(),
          () => bff?.stop(),
          () => volcano?.stop(),
          () => external?.stop(),
          () => db?.stop(),
        ];
        for (const step of steps) {
          try {
            await step();
          } catch {
            // best-effort reverse teardown
          }
        }
      },
    };
  } catch (err) {
    for (const stopFn of [
      () => control?.stop(),
      () => webProxy?.stop(),
      () => bff?.stop(),
      () => volcano?.stop(),
      () => external?.stop(),
      () => db?.stop(),
    ]) {
      try {
        await stopFn();
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

async function createSharedEnvEntry(options = {}) {
  const isManaged = process.env.COBO_E2E_SHARED_MANAGED === '1' && !options.forceStandalone;
  let browserInstance = null;
  let browserPromise = null;

  async function getBrowser() {
    if (browserInstance) return browserInstance;
    if (!browserPromise) {
      browserPromise = launchBrowser(options.browser || {}).then((b) => {
        browserInstance = b;
        return b;
      });
    }
    return browserPromise;
  }

  async function closeBrowser() {
    if (browserPromise) {
      try {
        const b = await browserPromise;
        await b.close();
      } catch {
        // ignore
      }
      browserInstance = null;
      browserPromise = null;
    }
  }

  if (isManaged) {
    const pgUrl = process.env.COBO_E2E_PG_URL;
    const volcanoUrl = process.env.COBO_E2E_VOLCANO_URL;
    const bffUrl = process.env.COBO_E2E_BFF_URL;
    const webUrl = process.env.COBO_E2E_WEB_URL;
    if (!pgUrl || !volcanoUrl || !bffUrl || !webUrl) {
      throw new Error('COBO_E2E_SHARED_MANAGED=1 requires COBO_E2E_{PG,VOLCANO,BFF,WEB}_URL');
    }

    const db = await startE2EDb({ pgUrl, attachOnly: true });
    const controlUrl = process.env.COBO_E2E_CONTROL_URL || null;
    const controlSecret = process.env.COBO_E2E_CONTROL_SECRET || null;

    const urls = {
      pg: pgUrl,
      volcano: volcanoUrl,
      bff: bffUrl,
      web: webUrl,
      pey: process.env.COBO_E2E_PEY_URL || null,
      apnsSandbox: process.env.COBO_E2E_APNS_SANDBOX_URL || null,
      apnsProd: process.env.COBO_E2E_APNS_PROD_URL || null,
      google: process.env.COBO_E2E_GOOGLE_URL || null,
      control: controlUrl,
    };

    const keys = {
      anonKey: process.env.COBO_E2E_ANON_KEY || '',
      serviceKey: process.env.COBO_E2E_SERVICE_KEY || '',
      cronSecret: process.env.COBO_E2E_CRON_SECRET || '',
      peyWebhookSecret: process.env.COBO_E2E_PEY_WEBHOOK_SECRET || '',
      peyLiveWebhookSecret: process.env.COBO_E2E_PEY_LIVE_WEBHOOK_SECRET || '',
      peyApiKey: process.env.COBO_E2E_PEY_API_KEY || '',
      controlSecret,
    };

    return {
      managed: true,
      db,
      external: null,
      volcano: null,
      bff: null,
      webProxy: null,
      urls,
      keys,
      bridges: makeBridges({ controlUrl, controlSecret }),
      getBrowser,
      async stop() {
        await closeBrowser();
        await db.stop();
      },
    };
  }

  const dbOpts = { ...(options.db || {}) };
  if (options.forceStandalone && dbOpts.pgUrl === undefined) {
    dbOpts.pgUrl = '';
  }
  const stack = await bootE2EStack(options.forceStandalone ? { ...options, db: dbOpts } : options);
  let sigHandler = null;
  const cleanupOnSignal = async () => {
    await closeBrowser();
    await stack.stop();
  };
  sigHandler = () => {
    cleanupOnSignal().finally(() => process.exit(1));
  };
  process.once('SIGINT', sigHandler);
  process.once('SIGTERM', sigHandler);

  return {
    ...stack,
    getBrowser,
    async stop() {
      if (sigHandler) {
        process.off('SIGINT', sigHandler);
        process.off('SIGTERM', sigHandler);
        sigHandler = null;
      }
      await closeBrowser();
      await stack.stop();
    },
  };
}

export async function acquireSharedEnv(options = {}) {
  if (options.forceStandalone) {
    const isolatedEntry = await createSharedEnvEntry(options);
    let released = false;
    return {
      ...isolatedEntry,
      async release() {
        if (released) return;
        released = true;
        await isolatedEntry.stop();
      },
    };
  }

  sharedRefCount += 1;
  if (!sharedEntry) {
    if (!sharedInitPromise) {
      sharedInitPromise = createSharedEnvEntry(options)
        .then((entry) => {
          sharedEntry = entry;
          return entry;
        })
        .catch((err) => {
          sharedInitPromise = null;
          throw err;
        });
    }
    try {
      await sharedInitPromise;
    } catch (err) {
      sharedRefCount = Math.max(0, sharedRefCount - 1);
      throw err;
    }
  }

  let released = false;
  return {
    ...sharedEntry,
    async release() {
      if (released) return;
      released = true;
      sharedRefCount = Math.max(0, sharedRefCount - 1);
      if (sharedRefCount === 0 && sharedEntry) {
        const toStop = sharedEntry;
        sharedEntry = null;
        sharedInitPromise = null;
        await toStop.stop();
      }
    },
  };
}

export async function createE2EContext(opts = {}) {
  const shared = await acquireSharedEnv(opts);
  const openedPages = [];
  const jar = createCookieJar();
  let defaultSession = null;

  const volcanoUrl = shared.urls.volcano;
  const anonKey = shared.keys.anonKey;
  const serviceKey = shared.keys.serviceKey;

  async function dbQuery(sql, params) {
    return shared.db.query(sql, params);
  }

  async function withUserRole(userId, fn) {
    return shared.db.withUserRole(userId, fn);
  }

  async function grantPilot(userId, clabe, amountCents = 100) {
    return shared.db.grantPilot(userId, clabe, amountCents);
  }

  async function signInAuthUser(email, password) {
    const res = await fetch(`${volcanoUrl}/auth/signin`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${anonKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.error || `Sign in failed (${res.status})`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    const out = {
      userId: data.user.id,
      email: data.user.email,
      password,
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      user: data.user,
    };
    defaultSession = out;
    return out;
  }

  async function createAuthUser({
    email = fixtures.makeEmail('merchant'),
    password = fixtures.makePassword(crypto.randomBytes(4).toString('hex')),
    emailConfirmed = true,
    userMetadata = {},
  } = {}) {
    const signupRes = await fetch(`${volcanoUrl}/auth/signup`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${anonKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email, password, user_metadata: userMetadata }),
    });
    const signupBody = await signupRes.json();
    if (signupRes.status !== 201 && signupRes.status !== 200) {
      throw new Error(`Signup failed (${signupRes.status}): ${JSON.stringify(signupBody)}`);
    }
    if (emailConfirmed) {
      await shared.bridges.authAdmin.setEmailConfirmed(email, true);
    }
    return signInAuthUser(email, password);
  }

  async function invokeFunction(name, payloadOrOpts = {}, maybeOpts = undefined) {
    let payload = payloadOrOpts;
    let callOpts = maybeOpts || {};

    // Support both invokeFunction(name, payload, opts) and invokeFunction(name, { token, payload, envOverrides })
    if (
      maybeOpts === undefined &&
      payloadOrOpts &&
      typeof payloadOrOpts === 'object' &&
      !Array.isArray(payloadOrOpts) &&
      ('token' in payloadOrOpts || 'accessToken' in payloadOrOpts || 'envOverrides' in payloadOrOpts) &&
      payloadOrOpts.payload !== undefined
    ) {
      callOpts = payloadOrOpts;
      payload = payloadOrOpts.payload;
    }

    const token = callOpts.accessToken !== undefined
      ? callOpts.accessToken
      : callOpts.token !== undefined
        ? callOpts.token
        : defaultSession?.accessToken || null;
    const envOverrides = { ...(opts.defaultEnv || {}), ...(callOpts.envOverrides || {}) };

    const res = await fetch(`${volcanoUrl}/functions/${encodeURIComponent(name)}/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(Object.keys(envOverrides).length > 0
          ? { 'x-volcano-e2e-env': Buffer.from(JSON.stringify(envOverrides)).toString('base64url') }
          : {}),
      },
      body: JSON.stringify({ payload: payload ?? {} }),
    });
    const rawBody = await res.text();
    let json = null;
    try {
      json = JSON.parse(rawBody);
    } catch {
      json = null;
    }
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body: json ?? rawBody,
      rawBody,
    };
  }

  async function invokeWebhook(rawBody, headers = {}, callOpts = {}) {
    const method = String(callOpts.method || 'POST').toUpperCase();
    const envOverrides = { ...(opts.defaultEnv || {}), ...(callOpts.envOverrides || {}) };
    const hasBody = method !== 'GET' && method !== 'HEAD' && rawBody !== undefined;
    const bodyStr = !hasBody
      ? undefined
      : typeof rawBody === 'string' || Buffer.isBuffer(rawBody) || rawBody instanceof Uint8Array
        ? rawBody
        : JSON.stringify(rawBody);
    const res = await fetch(`${volcanoUrl}/http-functions/pey-webhook`, {
      method,
      headers: {
        ...headers,
        ...(Object.keys(envOverrides).length > 0
          ? { 'x-volcano-e2e-env': Buffer.from(JSON.stringify(envOverrides)).toString('base64url') }
          : {}),
      },
      body: bodyStr,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body: json ?? text,
      rawBody: text,
    };
  }

  async function sendSignedPeyWebhook(eventPayload, {
    secret = shared.keys.peyWebhookSecret,
    webhookId = `msg_${crypto.randomUUID()}`,
    timestamp = Math.floor(Date.now() / 1000),
    envOverrides = {},
  } = {}) {
    const signed = await fixtures.signPeyWebhook({
      secret,
      webhookId,
      timestamp,
      rawBody: eventPayload,
    });
    return invokeWebhook(signed.rawBody, signed.headers, { envOverrides });
  }

  async function invokeCron(name, { cronSecret = shared.keys.cronSecret, envOverrides = {}, token = serviceKey } = {}) {
    return invokeFunction(name, { cronSecret }, { accessToken: token, envOverrides });
  }

  const storage = {
    async upload(objPath, bytes, { contentType = 'image/jpeg', token = defaultSession?.accessToken } = {}) {
      const form = new FormData();
      const filename = path.posix.basename(objPath);
      form.append('file', new Blob([bytes], { type: contentType }), filename);
      const encoded = objPath.split('/').map(encodeURIComponent).join('/');
      const res = await fetch(`${volcanoUrl}/storage/product-photos/${encoded}`, {
        method: 'POST',
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: form,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, body: json ?? text };
    },
    async download(objPath, { token = defaultSession?.accessToken, range = null } = {}) {
      const encoded = objPath.split('/').map(encodeURIComponent).join('/');
      const res = await fetch(`${volcanoUrl}/storage/product-photos/${encoded}`, {
        method: 'GET',
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(range ? { range } : {}),
        },
      });
      const bytes = Buffer.from(await res.arrayBuffer());
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        bytes,
      };
    },
    async list(prefix = '', { token = defaultSession?.accessToken, limit = 100, cursor = '' } = {}) {
      const qs = new URLSearchParams({ prefix, limit: String(limit) });
      if (cursor) qs.set('cursor', cursor);
      const res = await fetch(`${volcanoUrl}/storage/product-photos?${qs.toString()}`, {
        method: 'GET',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      const body = await res.json();
      return { status: res.status, body };
    },
    async remove(objPath, { token = defaultSession?.accessToken } = {}) {
      const encoded = objPath.split('/').map(encodeURIComponent).join('/');
      const res = await fetch(`${volcanoUrl}/storage/product-photos/${encoded}`, {
        method: 'DELETE',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      const body = await res.json().catch(() => null);
      return { status: res.status, body };
    },
  };

  const bffBaseUrl = opts.useWebProxyForBff ? shared.urls.web : shared.urls.bff;
  const doBffFetch = (reqPath, init = {}) =>
    bffFetch(bffBaseUrl, reqPath, { jar, ...init });

  const bff = {
    url: bffBaseUrl,
    jar,
    fetch: doBffFetch,
    signUp: (email, password, userMetadata) =>
      doBffFetch('/api/auth/signup', {
        method: 'POST',
        json: userMetadata ? { email, password, user_metadata: userMetadata } : { email, password },
      }),
    signIn: (email, password) =>
      doBffFetch('/api/auth/signin', {
        method: 'POST',
        json: { email, password },
      }),
    logout: () =>
      doBffFetch('/api/auth/logout', {
        method: 'POST',
        json: {},
      }),
    session: () => doBffFetch('/api/auth/session', { method: 'GET' }),
    rpc: (functionName, payload = {}, init = {}) =>
      doBffFetch(`/api/rpc/${encodeURIComponent(functionName)}`, {
        method: 'POST',
        json: { payload },
        ...init,
      }),
    uploadPhoto: (objPath, bytes, { contentType = 'image/jpeg', filename, ...init } = {}) => {
      const fd = new FormData();
      fd.append('path', objPath);
      fd.append('file', new Blob([bytes], { type: contentType }), filename || path.posix.basename(objPath));
      return doBffFetch('/api/photos/upload', {
        method: 'POST',
        body: fd,
        ...init,
      });
    },
    downloadPhoto: (objPath, init = {}) => {
      const encoded = objPath.split('/').map(encodeURIComponent).join('/');
      return doBffFetch(`/api/photos/${encoded}`, { method: 'GET', ...init });
    },
  };

  async function openDashboardPage(pageOpts = {}) {
    const browser = await shared.getBrowser();
    const targetUrl = await resolveDashboardUrl(shared.urls.bff, shared.urls.web, { url: pageOpts.url });
    const opened = await browser.openPage(targetUrl, pageOpts);
    openedPages.push(opened);
    return opened;
  }

  async function openLandingPage(reqPath = '/', pageOpts = {}) {
    const browser = await shared.getBrowser();
    const targetUrl = `${shared.urls.bff.replace(/\/+$/, '')}${reqPath.startsWith('/') ? '' : '/'}${reqPath}`;
    const opened = await browser.openPage(targetUrl, pageOpts);
    openedPages.push(opened);
    return opened;
  }

  function liveSandboxEnv(extra = {}) {
    return {
      PEY_MODE: 'live',
      PEY_ENVIRONMENT: 'sandbox',
      PEY_BASE_URL: 'https://api.dev.pey.mx',
      PEY_API_KEY: shared.keys.peyApiKey,
      PEY_LIVE_WEBHOOK_SECRET: shared.keys.peyLiveWebhookSecret,
      ...extra,
    };
  }

  function liveProdEnv(extra = {}) {
    return {
      PEY_MODE: 'live',
      PEY_ENVIRONMENT: 'production',
      PEY_BASE_URL: 'https://api.pey.mx',
      PEY_API_KEY: shared.keys.peyApiKey,
      PEY_LIVE_WEBHOOK_SECRET: shared.keys.peyLiveWebhookSecret,
      ...extra,
    };
  }

  function unconfiguredEnv(extra = {}) {
    return {
      PEY_MODE: '',
      PEY_ENVIRONMENT: '',
      PEY_BASE_URL: '',
      PEY_API_KEY: '',
      ...extra,
    };
  }

  let cleaned = false;
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    for (const p of openedPages) {
      try {
        await p.close();
      } catch {
        // ignore
      }
    }
    openedPages.length = 0;
    await shared.release();
  }

  return {
    shared,
    urls: shared.urls,
    keys: shared.keys,
    fixtures,
    dbQuery,
    withUserRole,
    grantPilot,
    createAuthUser,
    signInAuthUser,
    invokeFunction,
    invokeWebhook,
    sendSignedPeyWebhook,
    invokeCron,
    storage,
    createCookieJar,
    bffFetch: doBffFetch,
    bff,
    openDashboardPage,
    openLandingPage,
    liveSandboxEnv,
    liveProdEnv,
    unconfiguredEnv,
    pey: shared.bridges.pey,
    apns: shared.bridges.apns,
    google: shared.bridges.google,
    authAdmin: shared.bridges.authAdmin,
    storageAdmin: shared.bridges.storageAdmin,
    cleanup,
  };
}
