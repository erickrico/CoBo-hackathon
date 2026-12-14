import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const requireFromHere = createRequire(import.meta.url);
const peyWebhooks = requireFromHere(path.resolve(REPO_ROOT, 'volcano/functions/_shared/pey/webhooks.js'));

export function computeClabeCheckDigit(first17) {
  if (typeof first17 !== 'string' || !/^[0-9]{17}$/.test(first17)) {
    throw new Error(`Expected 17-digit CLABE prefix, got: ${first17}`);
  }
  const weights = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    sum += (Number(first17[i]) * weights[i % 3]) % 10;
  }
  return String((10 - (sum % 10)) % 10);
}

export function generateClabe(seed = 1, bankCode = '012', plazaCode = '180') {
  const numericSeed = typeof seed === 'number' ? Math.abs(Math.trunc(seed)) : Math.abs(parseInt(String(seed), 10) || 1);
  const bank = String(bankCode).padStart(3, '0').slice(-3);
  const plaza = String(plazaCode).padStart(3, '0').slice(-3);
  const acct = String(numericSeed).padStart(11, '0').slice(-11);
  const first17 = `${bank}${plaza}${acct}`;
  return `${first17}${computeClabeCheckDigit(first17)}`;
}

export function invalidClabe(seed = 1) {
  const valid = generateClabe(seed);
  const badDigit = String((Number(valid[17]) + 1) % 10);
  return `${valid.slice(0, 17)}${badDigit}`;
}

export function makeJpegBytes(size = 64) {
  const len = Math.max(12, size);
  const buf = Buffer.alloc(len);
  buf.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01], 0);
  buf[len - 2] = 0xff;
  buf[len - 1] = 0xd9;
  return buf;
}

export function makePngBytes(size = 64) {
  const len = Math.max(16, size);
  const buf = Buffer.alloc(len);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0);
  return buf;
}

export function makeHeicBytes(size = 64, majorBrand = 'heic') {
  const len = Math.max(24, size);
  const buf = Buffer.alloc(len);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write(String(majorBrand).slice(0, 4).padEnd(4, ' '), 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  buf.write('mif1', 16, 'ascii');
  buf.write('heic', 20, 'ascii');
  return buf;
}

export function makeAvifBytes(size = 64) {
  const len = Math.max(20, size);
  const buf = Buffer.alloc(len);
  buf.writeUInt32BE(20, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write('avif', 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  buf.write('mif1', 16, 'ascii');
  return buf;
}

export function makeSpoofedTextBytes(text = '#!/bin/sh\nnot an image\n') {
  return Buffer.from(text, 'utf8');
}

export function generateApnsKeyPair({
  keyId = 'TESTKEY123',
  teamId = 'TEAM123456',
  bundleId = 'mx.cobo.app',
} = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  return {
    keyId,
    teamId,
    bundleId,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

export function generateWebhookSecret(seed = 1) {
  const bytes = Buffer.alloc(32);
  if (typeof seed === 'number') {
    bytes.fill(seed & 0xff);
  } else {
    crypto.createHash('sha256').update(String(seed)).digest().copy(bytes);
  }
  return `whsec_${bytes.toString('base64')}`;
}

export async function signPeyWebhook({
  secret,
  webhookId = `msg_${crypto.randomUUID()}`,
  timestamp = Math.floor(Date.now() / 1000),
  rawBody,
}) {
  const bodyStr = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
  const signature = await peyWebhooks.signWebhook({
    secret,
    webhookId,
    timestamp,
    rawBody: bodyStr,
  });
  return {
    rawBody: bodyStr,
    headers: {
      'webhook-id': webhookId,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': signature,
      'content-type': 'application/json',
    },
  };
}

function escapeCsvCell(value) {
  const s = value == null ? '' : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function makeCsv({
  headers = ['nombre', 'precio', 'existencias', 'icono'],
  rows = [],
  includeHeader = true,
} = {}) {
  const lines = [];
  if (includeHeader && Array.isArray(headers) && headers.length > 0) {
    lines.push(headers.map(escapeCsvCell).join(','));
  }
  for (const row of rows) {
    if (Array.isArray(row)) {
      lines.push(row.map(escapeCsvCell).join(','));
    } else if (row && typeof row === 'object') {
      lines.push(headers.map((h) => escapeCsvCell(row[h])).join(','));
    }
  }
  return lines.join('\r\n');
}

export function makeMerchantProfile(n = 1, overrides = {}) {
  const suffix = String(n);
  return {
    fullName: `Ana López ${suffix}`,
    businessName: `Tacos Ana ${suffix}`,
    ...overrides,
  };
}

export function makePassword(seed = 1) {
  const hex = crypto.createHash('sha256').update(`cobo-e2e-pw-${seed}`).digest('hex').slice(0, 12);
  return `CoboE2E!Pass#${hex}`;
}

export function makeEmail(prefix = 'merchant', seed = crypto.randomBytes(4).toString('hex')) {
  return `${prefix}-${seed}@e2e.cobo.test`;
}
