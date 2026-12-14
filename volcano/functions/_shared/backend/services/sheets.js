'use strict';

/**
 * Google Sheets catalog & sales synchronization (#27).
 * - Uses incremental OAuth (drive.file / spreadsheets), separate from sign-in.
 * - Encrypts refresh tokens at rest with AES-256-GCM.
 * - Ventas export is strictly one-way (CoBo -> Sheets) and never mutates sales/payments.
 * - Productos sync detects both-modified conflicts since last_synced_at.
 */

const crypto = require('node:crypto');
const db = require('../db');
const { err } = require('../errors');
const { Checker, MAX_CENTS, UUID_RE } = require('../validate');

const CONN_COLS = 'id, user_id, spreadsheet_id, spreadsheet_title, spreadsheet_url, refresh_token_encrypted, scope, last_synced_at, last_sync_summary, created_at, updated_at';

function tokenKey(deps) {
  const secret = (deps.config && deps.config.sheetsTokenKey) || process.env.COBO_SHEETS_TOKEN_KEY || process.env.VOLCANO_SERVICE_KEY || 'cobo-sheets-dev-key';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptToken(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}.${tag.toString('hex')}.${enc.toString('hex')}`;
}

function decryptToken(payload, key) {
  const parts = String(payload || '').split('.');
  if (parts.length !== 3) throw new Error('invalid encrypted token format');
  const iv = Buffer.from(parts[0], 'hex');
  const tag = Buffer.from(parts[1], 'hex');
  const data = Buffer.from(parts[2], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function getFetcher(deps) {
  return deps.fetch || globalThis.fetch;
}

async function exchangeOAuthCode(deps, { code, redirectUri }) {
  const fetcher = getFetcher(deps);
  const clientId = (deps.config && deps.config.googleClientId) || process.env.GOOGLE_CLIENT_ID || '';
  const clientSecret = (deps.config && deps.config.googleClientSecret) || process.env.GOOGLE_CLIENT_SECRET || '';
  if (!clientId || !clientSecret) throw err.providerUnavailable();
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });
  const res = await fetcher('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || !json.access_token) {
    throw err.validation({ code: 'Google OAuth code exchange failed' });
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token || null,
    scope: json.scope || 'https://www.googleapis.com/auth/drive.file',
  };
}

async function refreshOAuthToken(deps, refreshToken) {
  const fetcher = getFetcher(deps);
  const clientId = (deps.config && deps.config.googleClientId) || process.env.GOOGLE_CLIENT_ID || '';
  const clientSecret = (deps.config && deps.config.googleClientSecret) || process.env.GOOGLE_CLIENT_SECRET || '';
  if (!clientId || !clientSecret) throw err.providerUnavailable();
  const body = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
  });
  const res = await fetcher('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || !json.access_token) throw err.providerUnavailable();
  return json.access_token;
}

async function createSpreadsheet(deps, accessToken, title = 'CoBo — Catálogo y Ventas') {
  const fetcher = getFetcher(deps);
  const res = await fetcher('https://sheets.googleapis.com/v4/spreadsheets', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      properties: { title },
      sheets: [{ properties: { title: 'Productos' } }, { properties: { title: 'Ventas' } }],
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || !json.spreadsheetId) throw err.providerUnavailable();
  return {
    spreadsheetId: json.spreadsheetId,
    spreadsheetTitle: json.properties?.title || title,
    spreadsheetUrl: json.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${json.spreadsheetId}`,
  };
}

async function readSheetValues(deps, accessToken, spreadsheetId, range) {
  const fetcher = getFetcher(deps);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
  const res = await fetcher(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) return [];
  const json = await res.json().catch(() => null);
  return Array.isArray(json?.values) ? json.values : [];
}

async function writeSheetValues(deps, accessToken, spreadsheetId, range, values) {
  const fetcher = getFetcher(deps);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`;
  const res = await fetcher(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ range, majorDimension: 'ROWS', values }),
  });
  if (!res.ok) throw err.providerUnavailable();
}

async function connectSheets({ deps, auth, input }) {
  const c = new Checker(input);
  const code = c.str('code', { optional: true, max: 2048 });
  const redirectUri = c.str('redirectUri', { optional: true, max: 512 });
  const accessTokenIn = c.str('accessToken', { optional: true, max: 2048 });
  const refreshTokenIn = c.str('refreshToken', { optional: true, max: 2048 });
  const spreadsheetIdIn = c.str('spreadsheetId', { optional: true, max: 256 });
  const spreadsheetTitleIn = c.str('spreadsheetTitle', { optional: true, max: 120 });
  if (!code && !refreshTokenIn) c.fail('code', 'either code or refreshToken is required');
  if (code && !redirectUri) c.fail('redirectUri', 'required when exchanging code');
  c.done();

  let accessToken = accessTokenIn;
  let refreshToken = refreshTokenIn;
  let scope = 'https://www.googleapis.com/auth/drive.file';
  if (code) {
    const exchanged = await exchangeOAuthCode(deps, { code, redirectUri });
    accessToken = exchanged.accessToken;
    refreshToken = exchanged.refreshToken || refreshTokenIn;
    scope = exchanged.scope;
  }
  if (!refreshToken) throw err.validation({ refreshToken: 'Google OAuth did not return a refresh_token' });

  let sheetMeta;
  if (spreadsheetIdIn) {
    sheetMeta = {
      spreadsheetId: spreadsheetIdIn,
      spreadsheetTitle: spreadsheetTitleIn || 'CoBo — Catálogo y Ventas',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetIdIn}`,
    };
  } else {
    sheetMeta = await createSpreadsheet(deps, accessToken, spreadsheetTitleIn || 'CoBo — Catálogo y Ventas');
  }

  const encrypted = encryptToken(refreshToken, tokenKey(deps));
  const nowIso = deps.now().toISOString();
  const existing = await db.selectOne(deps.db, 'sheets_connections', CONN_COLS, (q) => q.eq('user_id', auth.userId));
  const row = existing
    ? (await db.update(
        deps.db,
        'sheets_connections',
        {
          spreadsheet_id: sheetMeta.spreadsheetId,
          spreadsheet_title: sheetMeta.spreadsheetTitle,
          spreadsheet_url: sheetMeta.spreadsheetUrl,
          refresh_token_encrypted: encrypted,
          scope,
          updated_at: nowIso,
        },
        (q) => q.eq('user_id', auth.userId),
      ))[0]
    : await db.insertOne(deps.db, 'sheets_connections', {
        user_id: auth.userId,
        spreadsheet_id: sheetMeta.spreadsheetId,
        spreadsheet_title: sheetMeta.spreadsheetTitle,
        spreadsheet_url: sheetMeta.spreadsheetUrl,
        refresh_token_encrypted: encrypted,
        scope,
      });

  return {
    connected: true,
    spreadsheetId: row.spreadsheet_id,
    spreadsheetTitle: row.spreadsheet_title,
    spreadsheetUrl: row.spreadsheet_url,
    lastSyncedAt: row.last_synced_at || null,
  };
}

async function syncSheets({ deps, auth, input }) {
  const c = new Checker(input || {});
  const rawResolutions = c.input.resolutions && typeof c.input.resolutions === 'object' ? c.input.resolutions : {};
  const accessTokenOverride = c.str('accessToken', { optional: true, max: 2048 });
  c.done();

  const conn = await db.selectOne(deps.db, 'sheets_connections', CONN_COLS, (q) => q.eq('user_id', auth.userId));
  if (!conn) throw err.notFound('sheets_connection');

  const refreshToken = decryptToken(conn.refresh_token_encrypted, tokenKey(deps));
  const accessToken = accessTokenOverride || (await refreshOAuthToken(deps, refreshToken));
  const nowIso = deps.now().toISOString();
  const lastSyncMs = conn.last_synced_at ? Date.parse(conn.last_synced_at) : 0;

  // 1. Load CoBo products & read Productos sheet
  const products = await db.select(
    deps.db,
    'products',
    'id, name, price_cents, track_stock, stock_quantity, updated_at',
    (q) => q.eq('user_id', auth.userId).is('archived_at', null).order('sort_order').order('name').limit(500),
  );
  const byId = new Map(products.map((p) => [p.id, p]));
  const sheetRows = await readSheetValues(deps, accessToken, conn.spreadsheet_id, 'Productos!A2:F501');

  const conflicts = [];
  let productosUpdated = 0;

  for (const r of sheetRows) {
    const id = typeof r[0] === 'string' ? r[0].trim() : '';
    if (!UUID_RE.test(id)) continue;
    const prod = byId.get(id);
    if (!prod) continue;

    const sheetName = String(r[1] || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    const priceNum = Number(r[2]);
    const sheetPriceCents = Number.isFinite(priceNum) && priceNum > 0 ? Math.round(priceNum * 100) : prod.price_cents;
    const sheetTrackStock = String(r[3] || '').toLowerCase() === 'true' || r[3] === true;
    const sheetStockQty = sheetTrackStock && r[4] !== '' && r[4] != null ? Math.trunc(Number(r[4])) : null;
    const sheetUpdatedMs = r[5] ? Date.parse(r[5]) : 0;

    if (!sheetName || sheetPriceCents < 1 || sheetPriceCents > MAX_CENTS) continue;

    const differs =
      sheetName !== prod.name ||
      sheetPriceCents !== prod.price_cents ||
      sheetTrackStock !== Boolean(prod.track_stock) ||
      (sheetTrackStock ? sheetStockQty !== prod.stock_quantity : false);

    if (!differs) continue;

    const coboUpdatedMs = prod.updated_at ? Date.parse(prod.updated_at) : 0;
    const coboModifiedSinceSync = lastSyncMs > 0 && coboUpdatedMs > lastSyncMs;
    const sheetModifiedSinceSync = lastSyncMs === 0 || (Number.isFinite(sheetUpdatedMs) && sheetUpdatedMs > lastSyncMs);
    const resolution = rawResolutions[id];

    if (coboModifiedSinceSync && sheetModifiedSinceSync && resolution !== 'use_sheet' && resolution !== 'use_cobo') {
      conflicts.push({
        productId: prod.id,
        name: prod.name,
        cobo: { name: prod.name, priceCents: prod.price_cents, trackStock: Boolean(prod.track_stock), stockQuantity: prod.stock_quantity },
        sheet: { name: sheetName, priceCents: sheetPriceCents, trackStock: sheetTrackStock, stockQuantity: sheetStockQty },
        reason: 'both_modified',
      });
      continue;
    }

    if (resolution === 'use_cobo') continue;

    const updated = await db.update(
      deps.db,
      'products',
      {
        name: sheetName,
        price_cents: sheetPriceCents,
        track_stock: sheetTrackStock,
        stock_quantity: sheetTrackStock ? (Number.isFinite(sheetStockQty) ? sheetStockQty : 0) : null,
      },
      (q) => q.eq('id', prod.id).eq('user_id', auth.userId).is('archived_at', null),
    );
    if (updated[0]) {
      byId.set(prod.id, updated[0]);
      productosUpdated += 1;
    }
  }

  // Write canonical Productos sheet
  const productValues = [
    ['ID', 'Nombre', 'Precio MXN', 'Controlar Stock', 'Stock', 'Actualizado'],
    ...Array.from(byId.values()).map((p) => [
      p.id,
      p.name,
      (p.price_cents / 100).toFixed(2),
      p.track_stock ? 'TRUE' : 'FALSE',
      p.track_stock && p.stock_quantity != null ? String(p.stock_quantity) : '',
      p.updated_at || nowIso,
    ]),
  ];
  await writeSheetValues(deps, accessToken, conn.spreadsheet_id, 'Productos!A1:F501', productValues);

  // 2. One-way Ventas export (never mutates sales/payments)
  const isDemo = Boolean(deps.pey && deps.pey.demo);
  const sales = await db.select(
    deps.db,
    'sales',
    'number, created_at, status, concept, tip_cents, total_cents',
    (q) => q.eq('user_id', auth.userId).eq('is_demo', isDemo).order('number', { ascending: false }).limit(500),
  );
  const ventasValues = [
    ['Folio', 'Fecha', 'Estado', 'Concepto', 'Propina MXN', 'Total MXN'],
    ...sales.map((s) => [
      String(s.number),
      s.created_at || '',
      s.status,
      s.concept || '',
      ((s.tip_cents || 0) / 100).toFixed(2),
      ((s.total_cents || 0) / 100).toFixed(2),
    ]),
  ];
  await writeSheetValues(deps, accessToken, conn.spreadsheet_id, 'Ventas!A1:F501', ventasValues);

  const summary = {
    ventasExported: sales.length,
    productosUpdated,
    conflictsCount: conflicts.length,
    syncedAt: nowIso,
  };
  await db.update(
    deps.db,
    'sheets_connections',
    { last_synced_at: nowIso, last_sync_summary: summary, updated_at: nowIso },
    (q) => q.eq('user_id', auth.userId),
  );

  return {
    synced: true,
    spreadsheetId: conn.spreadsheet_id,
    spreadsheetTitle: conn.spreadsheet_title,
    spreadsheetUrl: conn.spreadsheet_url,
    ventasExported: sales.length,
    productosUpdated,
    conflicts,
    lastSyncedAt: nowIso,
  };
}

async function disconnectSheets({ deps, auth }) {
  await db.remove(deps.db, 'sheets_connections', (q) => q.eq('user_id', auth.userId));
  return { connected: false };
}

module.exports = {
  connectSheets,
  syncSheets,
  disconnectSheets,
  encryptToken,
  decryptToken,
};
