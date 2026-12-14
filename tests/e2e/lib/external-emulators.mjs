import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import { signPeyWebhook } from './fixtures.mjs';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function generateUlid(timeMs = Date.now()) {
  let t = Math.max(0, Math.floor(timeMs));
  const timeChars = new Array(10);
  for (let i = 9; i >= 0; i -= 1) {
    timeChars[i] = CROCKFORD[t % 32];
    t = Math.floor(t / 32);
  }
  const randBytes = crypto.randomBytes(16);
  const randChars = new Array(16);
  for (let i = 0; i < 16; i += 1) {
    randChars[i] = CROCKFORD[randBytes[i] % 32];
  }
  return timeChars.join('') + randChars.join('');
}

function unixSeconds() {
  return Math.floor(Date.now() / 1000);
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

function decodeBase64UrlJson(segment) {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(segment.length + ((4 - (segment.length % 4)) % 4), '=');
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

function decodeBase64UrlBuffer(segment) {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(segment.length + ((4 - (segment.length % 4)) % 4), '=');
  return Buffer.from(padded, 'base64');
}

function generateSelfSignedTlsCert() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobo-e2e-apns-tls-'));
  const keyPath = path.join(tmpDir, 'key.pem');
  const certPath = path.join(tmpDir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '2',
        '-nodes',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    return {
      key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8'),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 1. Pey Live/Sandbox Emulator
// ---------------------------------------------------------------------------
export async function startPeyEmulator({ expectedApiKeys = null } = {}) {
  const bankAccounts = new Map(); // id -> record
  const qrs = new Map(); // id -> record
  const transactions = new Map(); // id -> record
  const faultQueues = new Map(); // op -> fault[]
  const requests = [];
  const rejectedApiKeys = new Set();
  let allowedKeys = expectedApiKeys ? new Set(expectedApiKeys) : null;
  let initialBankStatus = 'PENDING';

  function takeFault(op) {
    for (const key of [op, '*']) {
      const q = faultQueues.get(key);
      if (q && q.length > 0) {
        return q.shift();
      }
    }
    return null;
  }

  async function applyFault(res, fault) {
    if (!fault) return false;
    if (fault.delayMs && fault.delayMs > 0) {
      await new Promise((r) => setTimeout(r, fault.delayMs));
    }
    if (res.writableEnded || res.destroyed) return true;
    if (fault.rawBody !== undefined) {
      res.writeHead(fault.status ?? 200, { 'content-type': fault.contentType || 'application/json' });
      res.end(fault.rawBody);
      return true;
    }
    const status = fault.status ?? 500;
    const body = fault.body ?? {
      error: {
        type: fault.type || 'INTERNAL_ERROR',
        message: fault.message || 'Injected fault',
        requestId: generateUlid(),
      },
    };
    sendJson(res, status, body);
    return true;
  }

  function extractAuthKey(req) {
    const auth = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (!m) return null;
    return m[1].trim();
  }

  function authorize(req, res) {
    const key = extractAuthKey(req);
    if (!key || rejectedApiKeys.has(key) || (allowedKeys && !allowedKeys.has(key))) {
      sendJson(res, 401, {
        error: { type: 'UNAUTHORIZED', message: 'Invalid API key', requestId: generateUlid() },
      });
      return null;
    }
    return key;
  }

  function formatTransaction(tx) {
    const omit = new Set(tx.omitFields || []);
    const out = {
      id: tx.id,
      status: tx.status ?? 'PAID',
      amount: tx.amount,
      amountBreakdown: tx.amountBreakdown ?? {
        base: tx.baseAmount ?? tx.amount,
        tip: tx.tip ?? 0,
        fee: tx.fee ?? 0,
      },
      currency: tx.currency ?? 'MXN',
      paymentMethod: tx.paymentMethod ?? 'CODI',
      payableType: tx.payableType ?? 'API_CODI_QR',
      payableId: tx.payableId ?? tx.qrId ?? null,
      dateCreated: tx.dateCreated ?? unixSeconds(),
      datePaid: tx.datePaid ?? unixSeconds(),
    };
    if (tx.metadata !== undefined) out.metadata = tx.metadata;
    if (tx.externalMetadata !== undefined) out.externalMetadata = tx.externalMetadata;
    for (const f of omit) {
      delete out[f];
    }
    return out;
  }

  function paginate(items, nextToken, pageSize) {
    const offset = nextToken ? Number(Buffer.from(nextToken, 'base64url').toString('utf8')) || 0 : 0;
    const slice = items.slice(offset, offset + pageSize);
    const nextOffset = offset + pageSize;
    return {
      items: slice,
      nextToken: nextOffset < items.length ? Buffer.from(String(nextOffset)).toString('base64url') : null,
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method.toUpperCase();
      const rawBuf = await readBodyBuffer(req);
      const rawText = rawBuf.toString('utf8');
      let jsonBody = null;
      if (rawText) {
        try {
          jsonBody = JSON.parse(rawText);
        } catch {
          jsonBody = null;
        }
      }

      requests.push({
        method,
        pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        target: req.headers['x-e2e-pey-target'] || 'production',
        body: jsonBody,
        receivedAt: new Date().toISOString(),
      });

      const apiKey = authorize(req, res);
      if (!apiKey) return;

      // POST /bank-account
      if (method === 'POST' && pathname === '/bank-account') {
        const fault = takeFault('registerBankAccount');
        if (await applyFault(res, fault)) return;

        if (!jsonBody || !jsonBody.clabe || !jsonBody.name || !jsonBody.entity) {
          sendJson(res, 400, {
            error: { type: 'INCOMPLETE_PARAMETERS', message: 'Missing required fields', requestId: generateUlid() },
          });
          return;
        }
        const id = generateUlid();
        const rec = {
          id,
          alias: jsonBody.alias || jsonBody.name,
          name: jsonBody.name,
          clabe: jsonBody.clabe,
          entity: jsonBody.entity,
          codiStatus: initialBankStatus,
          errorMessage: null,
          dateCreated: unixSeconds(),
          apiKey,
          target: req.headers['x-e2e-pey-target'] || 'production',
        };
        bankAccounts.set(id, rec);
        sendJson(res, 200, { id: rec.id, codiStatus: rec.codiStatus });
        return;
      }

      // GET /bank-account/:id
      const bankMatch = /^\/bank-account\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && bankMatch) {
        const fault = takeFault('getBankAccount');
        if (await applyFault(res, fault)) return;

        const id = decodeURIComponent(bankMatch[1]);
        const rec = bankAccounts.get(id);
        if (!rec || (rec.apiKey && rec.apiKey !== apiKey)) {
          sendJson(res, 404, {
            error: { type: 'NOT_FOUND', message: 'Bank account not found', requestId: generateUlid() },
          });
          return;
        }
        sendJson(res, 200, {
          id: rec.id,
          alias: rec.alias,
          name: rec.name,
          clabe: rec.clabe,
          entity: rec.entity,
          codiStatus: rec.codiStatus,
          errorMessage: rec.codiStatus === 'ERROR' ? rec.errorMessage || 'Provider registration error' : null,
          dateCreated: rec.dateCreated,
        });
        return;
      }

      // POST /codi/qr
      if (method === 'POST' && pathname === '/codi/qr') {
        const fault = takeFault('createQr');
        if (await applyFault(res, fault)) return;

        const ba = bankAccounts.get(jsonBody?.bankAccountId);
        if (!ba || ba.codiStatus !== 'ACTIVE') {
          sendJson(res, 400, {
            error: { type: 'INVALID_REQUEST', message: 'Bank account is not active', requestId: generateUlid() },
          });
          return;
        }
        const id = generateUlid();
        const qrString = `00020101021243260010mx.codi.qr0112${id}`;
        const qr = {
          id,
          bankAccountId: ba.id,
          amount: jsonBody.amount,
          concept: jsonBody.concept,
          expiration: jsonBody.expiration,
          numRef: jsonBody.numRef ?? null,
          metadata: jsonBody.metadata ?? null,
          qrString,
          dateCreated: unixSeconds(),
          apiKey,
          target: req.headers['x-e2e-pey-target'] || 'production',
        };
        qrs.set(id, qr);
        sendJson(res, 200, { id: qr.id, qrString: qr.qrString });
        return;
      }

      // GET /transaction/codi/qr/:qrId
      const qrTxMatch = /^\/transaction\/codi\/qr\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && qrTxMatch) {
        const fault = takeFault('getQrTransactions');
        if (await applyFault(res, fault)) return;

        const qrId = decodeURIComponent(qrTxMatch[1]);
        const qr = qrs.get(qrId);
        if (!qr) {
          sendJson(res, 404, {
            error: { type: 'NOT_FOUND', message: 'QR not found', requestId: generateUlid() },
          });
          return;
        }
        const list = [...transactions.values()]
          .filter((tx) => tx.qrId === qrId || tx.payableId === qrId)
          .sort((a, b) => (b.dateCreated - a.dateCreated) || (a.id < b.id ? 1 : -1))
          .map(formatTransaction);
        sendJson(res, 200, paginate(list, url.searchParams.get('nextToken'), 20));
        return;
      }

      // GET /transaction/bank-account/:bankAccountId
      const baTxMatch = /^\/transaction\/bank-account\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && baTxMatch) {
        const fault = takeFault('getBankTransactions');
        if (await applyFault(res, fault)) return;

        const bankAccountId = decodeURIComponent(baTxMatch[1]);
        const ba = bankAccounts.get(bankAccountId);
        if (!ba) {
          sendJson(res, 404, {
            error: { type: 'NOT_FOUND', message: 'Bank account not found', requestId: generateUlid() },
          });
          return;
        }
        const list = [...transactions.values()]
          .filter((tx) => tx.bankAccountId === bankAccountId && (tx.status ?? 'PAID') === 'PAID')
          .sort((a, b) => (b.dateCreated - a.dateCreated) || (a.id < b.id ? 1 : -1))
          .map(formatTransaction);
        sendJson(res, 200, paginate(list, url.searchParams.get('nextToken'), 80));
        return;
      }

      // GET /transaction/:id
      const txMatch = /^\/transaction\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && txMatch) {
        const fault = takeFault('getTransaction');
        if (await applyFault(res, fault)) return;

        const txId = decodeURIComponent(txMatch[1]);
        const tx = transactions.get(txId);
        if (!tx) {
          sendJson(res, 404, {
            error: { type: 'NOT_FOUND', message: 'Transaction not found', requestId: generateUlid() },
          });
          return;
        }
        sendJson(res, 200, formatTransaction(tx));
        return;
      }

      sendJson(res, 404, { error: { type: 'NOT_FOUND', message: `Unknown path ${pathname}`, requestId: generateUlid() } });
    } catch (err) {
      sendJson(res, 500, { error: { type: 'INTERNAL_ERROR', message: err.message, requestId: generateUlid() } });
    }
  });

  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    port,
    requests,
    clearRequests() {
      requests.length = 0;
    },
    setInitialBankStatus(status) {
      initialBankStatus = status;
    },
    setAllowedApiKeys(keys) {
      allowedKeys = keys ? new Set(keys) : null;
    },
    rejectApiKey(key) {
      rejectedApiKeys.add(key);
    },
    unrejectApiKey(key) {
      rejectedApiKeys.delete(key);
    },
    seedBankAccount(rawAttrs = {}) {
      const attrs = rawAttrs || {};
      const id = attrs.id || generateUlid();
      const rec = {
        id,
        alias: attrs.alias || attrs.name || 'Merchant Alias',
        name: attrs.name || 'Merchant Name',
        clabe: attrs.clabe,
        entity: attrs.entity || 'PERSON',
        codiStatus: attrs.codiStatus || 'ACTIVE',
        errorMessage: attrs.errorMessage ?? null,
        dateCreated: attrs.dateCreated ?? unixSeconds(),
        apiKey: attrs.apiKey ?? null,
        target: attrs.target || 'production',
      };
      bankAccounts.set(id, rec);
      return rec;
    },
    setBankAccountStatus(id, codiStatus, errorMessage = null) {
      const rec = bankAccounts.get(id);
      if (!rec) throw new Error(`Unknown Pey bank account: ${id}`);
      rec.codiStatus = codiStatus;
      rec.errorMessage = errorMessage;
      return rec;
    },
    getBankAccount(id) {
      return bankAccounts.get(id) || null;
    },
    getQr(id) {
      return qrs.get(id) || null;
    },
    recordQrPayment(qrId, rawOpts = {}) {
      const opts = rawOpts || {};
      const qr = qrs.get(qrId);
      if (!qr && !opts.bankAccountId) {
        throw new Error(`Unknown Pey QR: ${qrId}`);
      }
      const id = opts.id || generateUlid();
      const amount = opts.amount ?? qr?.amount ?? 100;
      const saleId = opts.saleId ?? qr?.metadata?.saleId ?? null;
      const tx = {
        id,
        qrId,
        bankAccountId: opts.bankAccountId ?? qr?.bankAccountId ?? null,
        status: opts.status ?? 'PAID',
        amount,
        baseAmount: opts.baseAmount ?? amount,
        tip: opts.tip ?? 0,
        fee: opts.fee ?? 0,
        currency: opts.currency ?? 'MXN',
        paymentMethod: opts.paymentMethod ?? 'CODI',
        payableType: opts.payableType ?? 'API_CODI_QR',
        payableId: opts.payableId ?? qrId,
        dateCreated: opts.dateCreated ?? unixSeconds(),
        datePaid: opts.datePaid ?? unixSeconds(),
        metadata: opts.metadata !== undefined
          ? opts.metadata
          : saleId
            ? { externalMetadata: { saleId } }
            : undefined,
        externalMetadata: opts.externalMetadata !== undefined
          ? opts.externalMetadata
          : saleId
            ? { saleId }
            : undefined,
        omitFields: opts.omitFields ?? [],
      };
      transactions.set(id, tx);
      return formatTransaction(tx);
    },
    recordBankTransaction(bankAccountId, rawOpts = {}) {
      const opts = rawOpts || {};
      const id = opts.id || generateUlid();
      const amount = opts.amount ?? 100;
      const tx = {
        id,
        qrId: opts.qrId ?? null,
        bankAccountId,
        status: opts.status ?? 'PAID',
        amount,
        baseAmount: opts.baseAmount ?? amount,
        tip: opts.tip ?? 0,
        fee: opts.fee ?? 0,
        currency: opts.currency ?? 'MXN',
        paymentMethod: opts.paymentMethod ?? 'CODI',
        payableType: opts.payableType ?? 'API_CODI_QR',
        payableId: opts.payableId ?? opts.qrId ?? generateUlid(),
        dateCreated: opts.dateCreated ?? unixSeconds(),
        datePaid: opts.datePaid ?? unixSeconds(),
        metadata: opts.metadata ?? (opts.saleId ? { externalMetadata: { saleId: opts.saleId } } : undefined),
        externalMetadata: opts.externalMetadata ?? (opts.saleId ? { saleId: opts.saleId } : undefined),
        omitFields: opts.omitFields ?? [],
      };
      transactions.set(id, tx);
      return formatTransaction(tx);
    },
    setNextFault(op, fault) {
      const list = faultQueues.get(op) || [];
      list.push(fault);
      faultQueues.set(op, list);
    },
    clearFaults() {
      faultQueues.clear();
    },
    signWebhook: signPeyWebhook,
    reset() {
      bankAccounts.clear();
      qrs.clear();
      transactions.clear();
      faultQueues.clear();
      requests.length = 0;
      rejectedApiKeys.clear();
      allowedKeys = expectedApiKeys ? new Set(expectedApiKeys) : null;
      initialBankStatus = 'PENDING';
    },
    async stop() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Dual APNs HTTP/2 Local Emulator (Sandbox + Production)
// ---------------------------------------------------------------------------
export async function startApnsEmulator({ trustedKeys = [] } = {}) {
  const tls = generateSelfSignedTlsCert();
  const keys = new Map(); // keyId -> { keyId, teamId, bundleId, publicKeyPem }
  for (const k of trustedKeys) {
    keys.set(k.keyId, k);
  }
  const tokenBehaviors = new Map(); // token -> { status, reason, timestamp }
  const deliveries = [];

  function respondJson(stream, status, obj, extraHeaders = {}) {
    const body = obj == null ? '' : JSON.stringify(obj);
    stream.respond({
      ':status': status,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    });
    stream.end(body);
  }

  function createApnsServer(envName) {
    const server = http2.createSecureServer({ key: tls.key, cert: tls.cert });
    server.on('stream', (stream, headers) => {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        try {
          const method = String(headers[':method'] || '').toUpperCase();
          const reqPath = String(headers[':path'] || '');
          const m = /^\/3\/device\/([^/?]+)$/.exec(reqPath);
          if (method !== 'POST' || !m) {
            respondJson(stream, 404, { reason: 'BadPath' });
            return;
          }
          const token = decodeURIComponent(m[1]);
          const authHeader = String(headers.authorization || '');
          const bearerMatch = /^bearer\s+([^\s]+)$/i.exec(authHeader);
          if (!bearerMatch) {
            respondJson(stream, 403, { reason: 'MissingProviderToken' });
            return;
          }
          const jwtParts = bearerMatch[1].split('.');
          if (jwtParts.length !== 3) {
            respondJson(stream, 403, { reason: 'InvalidProviderToken' });
            return;
          }

          let jwtHeader;
          let jwtClaims;
          let sigBuf;
          try {
            jwtHeader = decodeBase64UrlJson(jwtParts[0]);
            jwtClaims = decodeBase64UrlJson(jwtParts[1]);
            sigBuf = decodeBase64UrlBuffer(jwtParts[2]);
          } catch {
            respondJson(stream, 403, { reason: 'InvalidProviderToken' });
            return;
          }

          if (jwtHeader?.alg !== 'ES256' || typeof jwtHeader.kid !== 'string') {
            respondJson(stream, 403, { reason: 'InvalidProviderToken' });
            return;
          }

          const keyEntry = keys.get(jwtHeader.kid);
          if (!keyEntry) {
            respondJson(stream, 403, { reason: 'InvalidProviderToken' });
            return;
          }

          if (keyEntry.teamId && jwtClaims?.iss !== keyEntry.teamId) {
            respondJson(stream, 403, { reason: 'InvalidProviderToken' });
            return;
          }

          const nowSec = unixSeconds();
          if (typeof jwtClaims?.iat !== 'number' || nowSec - jwtClaims.iat > 3600) {
            respondJson(stream, 403, { reason: 'ExpiredProviderToken' });
            return;
          }

          const verified = crypto.verify(
            'sha256',
            Buffer.from(`${jwtParts[0]}.${jwtParts[1]}`),
            { key: keyEntry.publicKeyPem, dsaEncoding: 'ieee-p1363' },
            sigBuf
          );
          if (!verified) {
            respondJson(stream, 403, { reason: 'InvalidProviderToken' });
            return;
          }

          const topic = String(headers['apns-topic'] || '');
          if (keyEntry.bundleId && topic !== keyEntry.bundleId) {
            respondJson(stream, 400, { reason: 'TopicDisallowed' });
            return;
          }

          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsedBody = null;
          try {
            parsedBody = JSON.parse(rawBody);
          } catch {
            respondJson(stream, 400, { reason: 'BadMessageId' });
            return;
          }

          deliveries.push({
            env: envName,
            token,
            headers: { ...headers },
            jwtHeader,
            jwtClaims,
            body: parsedBody,
            receivedAt: new Date().toISOString(),
          });

          const override = tokenBehaviors.get(token);
          const status = override?.status ?? 200;
          if (status === 200) {
            respondJson(stream, 200, null, { 'apns-id': crypto.randomUUID() });
          } else {
            const payload = { reason: override.reason || 'InternalServerError' };
            if (status === 410) payload.timestamp = override.timestamp ?? Date.now();
            respondJson(stream, status, payload);
          }
        } catch {
          respondJson(stream, 500, { reason: 'InternalServerError' });
        }
      });
    });
    return server;
  }

  const sandboxServer = createApnsServer('sandbox');
  const prodServer = createApnsServer('production');

  await Promise.all([
    new Promise((resolve, reject) => {
      sandboxServer.listen(0, '127.0.0.1', () => resolve());
      sandboxServer.on('error', reject);
    }),
    new Promise((resolve, reject) => {
      prodServer.listen(0, '127.0.0.1', () => resolve());
      prodServer.on('error', reject);
    }),
  ]);

  const sandboxPort = sandboxServer.address().port;
  const prodPort = prodServer.address().port;

  return {
    sandboxUrl: `https://127.0.0.1:${sandboxPort}`,
    productionUrl: `https://127.0.0.1:${prodPort}`,
    sandboxPort,
    productionPort: prodPort,
    certPem: tls.cert,
    deliveries,
    registerKey({ keyId, teamId, bundleId, publicKeyPem }) {
      keys.set(keyId, { keyId, teamId, bundleId, publicKeyPem });
    },
    setTokenBehavior(token, behavior) {
      tokenBehaviors.set(token, behavior);
    },
    clearTokenBehaviors() {
      tokenBehaviors.clear();
    },
    clearDeliveries() {
      deliveries.length = 0;
    },
    reset() {
      deliveries.length = 0;
      tokenBehaviors.clear();
    },
    async stop() {
      await Promise.all([
        new Promise((resolve) => sandboxServer.close(() => resolve())),
        new Promise((resolve) => prodServer.close(() => resolve())),
      ]);
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Google OAuth + Sheets v4 Local Emulator
// ---------------------------------------------------------------------------
function parseA1Range(rawRange, spreadsheet) {
  const decoded = decodeURIComponent(rawRange);
  const bang = decoded.indexOf('!');
  let sheetTitle;
  let cellRange = null;
  if (bang >= 0) {
    sheetTitle = decoded.slice(0, bang).replace(/^'+|'+$/g, '').replace(/''/g, "'");
    cellRange = decoded.slice(bang + 1);
  } else {
    sheetTitle = decoded.replace(/^'+|'+$/g, '').replace(/''/g, "'");
  }
  if (!spreadsheet.values.has(sheetTitle)) {
    // Allow fallback to first sheet if sheetTitle looks like an A1 range without !
    if (bang < 0 && /^[A-Z]+\d+(:[A-Z]+\d+)?$/i.test(sheetTitle) && spreadsheet.sheets.length > 0) {
      cellRange = sheetTitle;
      sheetTitle = spreadsheet.sheets[0].properties.title;
    } else {
      spreadsheet.values.set(sheetTitle, []);
    }
  }
  return { sheetTitle, cellRange };
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (const ch of letters.toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx - 1;
}

function parseCellRef(ref) {
  const m = /^([A-Z]+)(\d+)$/i.exec(ref || '');
  if (!m) return null;
  return { col: colLettersToIndex(m[1]), row: Number(m[2]) - 1 };
}

function indexToColLetters(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export async function startGoogleEmulator() {
  const authCodes = new Map(); // code -> { clientId, redirectUri, scope, email, sub, used }
  const accessTokens = new Map(); // token -> { scope, email, sub, expiresAt, revoked }
  const refreshTokens = new Map(); // token -> { clientId, clientSecret, scope, email, sub, revoked }
  const spreadsheets = new Map(); // id -> { spreadsheetId, properties, sheets, spreadsheetUrl, values: Map<title, string[][]> }
  const oauthRequests = [];
  const sheetsRequests = [];
  const nextErrors = [];

  function issueTokens({ clientId, clientSecret, scope, email, sub, includeRefresh = true }) {
    const accessToken = `ya29.e2e-${crypto.randomBytes(16).toString('hex')}`;
    const refreshToken = includeRefresh ? `1//e2e-${crypto.randomBytes(16).toString('hex')}` : null;
    accessTokens.set(accessToken, {
      scope,
      email,
      sub,
      expiresAt: Date.now() + 3600 * 1000,
      revoked: false,
    });
    if (refreshToken) {
      refreshTokens.set(refreshToken, {
        clientId,
        clientSecret,
        scope,
        email,
        sub,
        revoked: false,
      });
    }
    return { accessToken, refreshToken };
  }

  function validateBearer(req, res) {
    const auth = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (!m) {
      sendJson(res, 401, {
        error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' },
      });
      return null;
    }
    const token = m[1].trim();
    const record = accessTokens.get(token);
    if (!record || record.revoked || record.expiresAt <= Date.now()) {
      sendJson(res, 401, {
        error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' },
      });
      return null;
    }
    return record;
  }

  function writeRangeValues(spreadsheet, sheetTitle, cellRange, values) {
    const rows = spreadsheet.values.get(sheetTitle) || [];
    let startRow = 0;
    let startCol = 0;
    if (cellRange) {
      const startPart = cellRange.split(':')[0];
      const parsed = parseCellRef(startPart);
      if (parsed) {
        startRow = Math.max(0, parsed.row);
        startCol = Math.max(0, parsed.col);
      } else if (/^([A-Z]+)$/i.test(startPart)) {
        startCol = colLettersToIndex(startPart);
      }
    }
    let updatedCells = 0;
    let maxCols = 0;
    for (let r = 0; r < values.length; r += 1) {
      const rowIdx = startRow + r;
      while (rows.length <= rowIdx) rows.push([]);
      const srcRow = Array.isArray(values[r]) ? values[r] : [];
      maxCols = Math.max(maxCols, srcRow.length);
      for (let c = 0; c < srcRow.length; c += 1) {
        const colIdx = startCol + c;
        while (rows[rowIdx].length < colIdx) rows[rowIdx].push('');
        rows[rowIdx][colIdx] = srcRow[c] == null ? '' : String(srcRow[c]);
        updatedCells += 1;
      }
    }
    spreadsheet.values.set(sheetTitle, rows);
    const endRow = startRow + Math.max(1, values.length);
    const endCol = startCol + Math.max(0, maxCols - 1);
    return {
      spreadsheetId: spreadsheet.spreadsheetId,
      updatedRange: `'${sheetTitle}'!${indexToColLetters(startCol)}${startRow + 1}:${indexToColLetters(endCol)}${endRow}`,
      updatedRows: values.length,
      updatedColumns: maxCols,
      updatedCells,
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method.toUpperCase();
      const rawBuf = await readBodyBuffer(req);
      const rawText = rawBuf.toString('utf8');

      // OAuth authorize: GET /o/oauth2/v2/auth
      if (method === 'GET' && (pathname === '/o/oauth2/v2/auth' || pathname === '/o/oauth2/auth')) {
        const clientId = url.searchParams.get('client_id') || '';
        const redirectUri = url.searchParams.get('redirect_uri') || '';
        const responseType = url.searchParams.get('response_type') || '';
        const scope = url.searchParams.get('scope') || '';
        const state = url.searchParams.get('state') || '';
        oauthRequests.push({ endpoint: 'authorize', clientId, redirectUri, responseType, scope, state });

        if (!clientId || !redirectUri || responseType !== 'code') {
          sendJson(res, 400, { error: 'invalid_request' });
          return;
        }
        const code = `4/e2e-${crypto.randomBytes(12).toString('hex')}`;
        authCodes.set(code, {
          clientId,
          redirectUri,
          scope,
          email: 'merchant.google@e2e.cobo.test',
          sub: 'google-sub-e2e-001',
          used: false,
        });
        const dest = new URL(redirectUri);
        dest.searchParams.set('code', code);
        if (state) dest.searchParams.set('state', state);
        if (scope) dest.searchParams.set('scope', scope);
        res.writeHead(302, { Location: dest.toString() });
        res.end();
        return;
      }

      // OAuth token: POST /token (also /oauth2/v4/token)
      if (method === 'POST' && (pathname === '/token' || pathname === '/oauth2/v4/token')) {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        let params;
        if (ct.includes('application/json')) {
          params = JSON.parse(rawText || '{}');
        } else {
          params = Object.fromEntries(new URLSearchParams(rawText).entries());
        }
        oauthRequests.push({ endpoint: 'token', grantType: params.grant_type, clientId: params.client_id });

        if (params.grant_type === 'authorization_code') {
          const entry = authCodes.get(params.code);
          if (
            !entry ||
            entry.used ||
            (entry.clientId && params.client_id && entry.clientId !== params.client_id) ||
            (entry.redirectUri && params.redirect_uri && entry.redirectUri !== params.redirect_uri)
          ) {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
            return;
          }
          entry.used = true;
          const { accessToken, refreshToken } = issueTokens({
            clientId: params.client_id,
            clientSecret: params.client_secret,
            scope: entry.scope,
            email: entry.email,
            sub: entry.sub,
            includeRefresh: true,
          });
          sendJson(res, 200, {
            access_token: accessToken,
            expires_in: 3600,
            refresh_token: refreshToken,
            scope: entry.scope,
            token_type: 'Bearer',
          });
          return;
        }

        if (params.grant_type === 'refresh_token') {
          const entry = refreshTokens.get(params.refresh_token);
          if (!entry || entry.revoked || (entry.clientId && params.client_id && entry.clientId !== params.client_id)) {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
            return;
          }
          const { accessToken } = issueTokens({
            clientId: params.client_id,
            clientSecret: params.client_secret,
            scope: entry.scope,
            email: entry.email,
            sub: entry.sub,
            includeRefresh: false,
          });
          sendJson(res, 200, {
            access_token: accessToken,
            expires_in: 3600,
            scope: entry.scope,
            token_type: 'Bearer',
          });
          return;
        }

        sendJson(res, 400, { error: 'unsupported_grant_type' });
        return;
      }

      // OAuth revoke: POST /revoke
      if (method === 'POST' && pathname === '/revoke') {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        const params = ct.includes('application/json')
          ? JSON.parse(rawText || '{}')
          : Object.fromEntries(new URLSearchParams(rawText).entries());
        const tok = params.token || url.searchParams.get('token');
        oauthRequests.push({ endpoint: 'revoke', hasToken: Boolean(tok) });
        if (!tok) {
          sendJson(res, 400, { error: 'invalid_token' });
          return;
        }
        let found = false;
        if (accessTokens.has(tok)) {
          accessTokens.get(tok).revoked = true;
          found = true;
        }
        if (refreshTokens.has(tok)) {
          refreshTokens.get(tok).revoked = true;
          found = true;
        }
        if (!found) {
          sendJson(res, 400, { error: 'invalid_token' });
          return;
        }
        sendJson(res, 200, {});
        return;
      }

      // Google userinfo
      if (method === 'GET' && (pathname === '/oauth2/v2/userinfo' || pathname === '/oauth2/v3/userinfo')) {
        const tokenRec = validateBearer(req, res);
        if (!tokenRec) return;
        sendJson(res, 200, {
          sub: tokenRec.sub,
          email: tokenRec.email,
          email_verified: true,
          name: 'Merchant Google',
        });
        return;
      }

      // Google Sheets v4 endpoints
      if (pathname.startsWith('/v4/spreadsheets')) {
        const tokenRec = validateBearer(req, res);
        if (!tokenRec) return;

        const body = rawText ? JSON.parse(rawText) : null;
        sheetsRequests.push({ method, pathname, body, receivedAt: new Date().toISOString() });

        if (nextErrors.length > 0) {
          const err = nextErrors.shift();
          sendJson(res, err.status, {
            error: { code: err.status, message: err.message || 'Injected Sheets error', status: err.grpcStatus || 'INTERNAL' },
          });
          return;
        }

        // POST /v4/spreadsheets
        if (method === 'POST' && pathname === '/v4/spreadsheets') {
          const id = `sheet_e2e_${crypto.randomBytes(6).toString('hex')}`;
          const reqSheets = Array.isArray(body?.sheets) && body.sheets.length > 0
            ? body.sheets
            : [{ properties: { title: 'Sheet1' } }];
          const valuesMap = new Map();
          const sheetsMeta = reqSheets.map((s, idx) => {
            const title = s?.properties?.title || `Sheet${idx + 1}`;
            valuesMap.set(title, []);
            return {
              properties: {
                sheetId: s?.properties?.sheetId ?? idx + 1,
                title,
                index: idx,
              },
            };
          });
          const sp = {
            spreadsheetId: id,
            properties: { title: body?.properties?.title || 'CoBo Sync', ...(body?.properties || {}) },
            sheets: sheetsMeta,
            spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${id}`,
            values: valuesMap,
          };
          spreadsheets.set(id, sp);
          sendJson(res, 200, {
            spreadsheetId: sp.spreadsheetId,
            properties: sp.properties,
            sheets: sp.sheets,
            spreadsheetUrl: sp.spreadsheetUrl,
          });
          return;
        }

        // GET /v4/spreadsheets/:id
        const metaMatch = /^\/v4\/spreadsheets\/([^/:]+)$/.exec(pathname);
        if (method === 'GET' && metaMatch) {
          const sp = spreadsheets.get(decodeURIComponent(metaMatch[1]));
          if (!sp) {
            sendJson(res, 404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
            return;
          }
          sendJson(res, 200, {
            spreadsheetId: sp.spreadsheetId,
            properties: sp.properties,
            sheets: sp.sheets,
            spreadsheetUrl: sp.spreadsheetUrl,
          });
          return;
        }

        // POST /v4/spreadsheets/:id/values:batchUpdate
        const batchValuesMatch = /^\/v4\/spreadsheets\/([^/]+)\/values:batchUpdate$/.exec(pathname);
        if (method === 'POST' && batchValuesMatch) {
          const sp = spreadsheets.get(decodeURIComponent(batchValuesMatch[1]));
          if (!sp) {
            sendJson(res, 404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
            return;
          }
          const responses = [];
          let totalUpdatedRows = 0;
          let totalUpdatedCells = 0;
          for (const entry of body?.data || []) {
            const { sheetTitle, cellRange } = parseA1Range(entry.range, sp);
            const r = writeRangeValues(sp, sheetTitle, cellRange, entry.values || []);
            totalUpdatedRows += r.updatedRows;
            totalUpdatedCells += r.updatedCells;
            responses.push(r);
          }
          sendJson(res, 200, {
            spreadsheetId: sp.spreadsheetId,
            totalUpdatedRows,
            totalUpdatedCells,
            responses,
          });
          return;
        }

        // POST /v4/spreadsheets/:id:batchUpdate
        const batchMetaMatch = /^\/v4\/spreadsheets\/([^/:]+):batchUpdate$/.exec(pathname);
        if (method === 'POST' && batchMetaMatch) {
          const sp = spreadsheets.get(decodeURIComponent(batchMetaMatch[1]));
          if (!sp) {
            sendJson(res, 404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
            return;
          }
          const replies = [];
          for (const r of body?.requests || []) {
            if (r.addSheet) {
              const title = r.addSheet.properties?.title || `Sheet${sp.sheets.length + 1}`;
              const sheetId = r.addSheet.properties?.sheetId ?? sp.sheets.length + 1;
              const meta = { properties: { sheetId, title, index: sp.sheets.length } };
              sp.sheets.push(meta);
              if (!sp.values.has(title)) sp.values.set(title, []);
              replies.push({ addSheet: meta });
            } else {
              replies.push({});
            }
          }
          sendJson(res, 200, { spreadsheetId: sp.spreadsheetId, replies });
          return;
        }

        // POST /v4/spreadsheets/:id/values/:range:append
        const appendMatch = /^\/v4\/spreadsheets\/([^/]+)\/values\/(.+):append$/.exec(pathname);
        if (method === 'POST' && appendMatch) {
          const sp = spreadsheets.get(decodeURIComponent(appendMatch[1]));
          if (!sp) {
            sendJson(res, 404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
            return;
          }
          const { sheetTitle } = parseA1Range(appendMatch[2], sp);
          const rows = sp.values.get(sheetTitle) || [];
          const startRow = rows.length;
          const updates = writeRangeValues(sp, sheetTitle, `A${startRow + 1}`, body?.values || []);
          sendJson(res, 200, {
            spreadsheetId: sp.spreadsheetId,
            tableRange: `'${sheetTitle}'!A1:Z${startRow || 1}`,
            updates,
          });
          return;
        }

        // POST /v4/spreadsheets/:id/values/:range:clear
        const clearMatch = /^\/v4\/spreadsheets\/([^/]+)\/values\/(.+):clear$/.exec(pathname);
        if (method === 'POST' && clearMatch) {
          const sp = spreadsheets.get(decodeURIComponent(clearMatch[1]));
          if (!sp) {
            sendJson(res, 404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
            return;
          }
          const { sheetTitle } = parseA1Range(clearMatch[2], sp);
          sp.values.set(sheetTitle, []);
          sendJson(res, 200, { spreadsheetId: sp.spreadsheetId, clearedRange: `'${sheetTitle}'!A1:Z1000` });
          return;
        }

        // GET /v4/spreadsheets/:id/values/:range
        // PUT /v4/spreadsheets/:id/values/:range
        const valMatch = /^\/v4\/spreadsheets\/([^/]+)\/values\/(.+)$/.exec(pathname);
        if (valMatch) {
          const sp = spreadsheets.get(decodeURIComponent(valMatch[1]));
          if (!sp) {
            sendJson(res, 404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
            return;
          }
          const { sheetTitle, cellRange } = parseA1Range(valMatch[2], sp);
          if (method === 'GET') {
            const allRows = sp.values.get(sheetTitle) || [];
            let sliced = allRows.map((row) => row.slice());
            if (cellRange && cellRange.includes(':')) {
              const [startRef, endRef] = cellRange.split(':');
              const start = parseCellRef(startRef);
              const end = parseCellRef(endRef);
              if (start && end) {
                sliced = allRows.slice(start.row, end.row + 1).map((r) => r.slice(start.col, end.col + 1));
              }
            }
            sendJson(res, 200, {
              range: `'${sheetTitle}'!${cellRange || 'A1:Z1000'}`,
              majorDimension: 'ROWS',
              values: sliced,
            });
            return;
          }
          if (method === 'PUT') {
            const updates = writeRangeValues(sp, sheetTitle, cellRange, body?.values || []);
            sendJson(res, 200, updates);
            return;
          }
        }
      }

      sendJson(res, 404, { error: { code: 404, message: `Unknown Google API endpoint: ${pathname}` } });
    } catch (err) {
      sendJson(res, 500, { error: { code: 500, message: err.message } });
    }
  });

  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    port,
    oauthRequests,
    sheetsRequests,
    issueAuthCode(rawOpts = {}) {
      const {
        clientId = 'google-client-e2e',
        redirectUri = 'http://127.0.0.1/callback',
        scope = 'https://www.googleapis.com/auth/spreadsheets',
        email = 'merchant.google@e2e.cobo.test',
        sub = 'google-sub-e2e-001',
      } = rawOpts || {};
      const code = `4/e2e-${crypto.randomBytes(12).toString('hex')}`;
      authCodes.set(code, { clientId, redirectUri, scope, email, sub, used: false });
      return code;
    },
    issueDirectAccessToken(rawOpts = {}) {
      const {
        scope = 'https://www.googleapis.com/auth/spreadsheets',
        email = 'merchant.google@e2e.cobo.test',
        sub = 'google-sub-e2e-001',
      } = rawOpts || {};
      return issueTokens({ clientId: 'direct', clientSecret: 'direct', scope, email, sub, includeRefresh: true });
    },
    setSheetValues(spreadsheetId, tabName, rows) {
      const sp = spreadsheets.get(spreadsheetId);
      if (!sp) throw new Error(`Unknown spreadsheet: ${spreadsheetId}`);
      if (!sp.values.has(tabName)) {
        sp.sheets.push({ properties: { sheetId: sp.sheets.length + 1, title: tabName, index: sp.sheets.length } });
      }
      sp.values.set(tabName, rows.map((r) => r.map((c) => (c == null ? '' : String(c)))));
    },
    getSheetValues(spreadsheetId, tabName) {
      const sp = spreadsheets.get(spreadsheetId);
      if (!sp) return null;
      return (sp.values.get(tabName) || []).map((r) => r.slice());
    },
    getSpreadsheet(spreadsheetId) {
      const sp = spreadsheets.get(spreadsheetId);
      if (!sp) return null;
      return {
        spreadsheetId: sp.spreadsheetId,
        properties: structuredClone(sp.properties),
        sheets: structuredClone(sp.sheets),
        spreadsheetUrl: sp.spreadsheetUrl,
        values: Object.fromEntries(
          [...sp.values.entries()].map(([tab, rows]) => [tab, rows.map((r) => r.slice())])
        ),
      };
    },
    expireAccessToken(token) {
      const rec = accessTokens.get(token);
      if (rec) rec.expiresAt = Date.now() - 1000;
    },
    revokeRefreshToken(token) {
      const rec = refreshTokens.get(token);
      if (rec) rec.revoked = true;
    },
    setNextSheetsError(status, message = 'Injected Sheets error', grpcStatus = 'INTERNAL') {
      nextErrors.push({
        status,
        message: message ?? 'Injected Sheets error',
        grpcStatus: grpcStatus ?? 'INTERNAL',
      });
    },
    reset() {
      authCodes.clear();
      accessTokens.clear();
      refreshTokens.clear();
      spreadsheets.clear();
      oauthRequests.length = 0;
      sheetsRequests.length = 0;
      nextErrors.length = 0;
    },
    async stop() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Unified Start Helper
// ---------------------------------------------------------------------------
export async function startExternalEmulators(opts = {}) {
  const pey = await startPeyEmulator(opts.pey);
  const apns = await startApnsEmulator(opts.apns);
  const google = await startGoogleEmulator(opts.google);
  return {
    pey,
    apns,
    google,
    resetAll() {
      pey.reset();
      apns.reset();
      google.reset();
    },
    async stop() {
      await Promise.all([pey.stop(), apns.stop(), google.stop()]);
    },
  };
}
