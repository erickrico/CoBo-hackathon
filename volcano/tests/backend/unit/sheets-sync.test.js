'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { connectSheets, syncSheets, disconnectSheets, encryptToken, decryptToken } = require('../../../functions/_shared/backend/services/sheets');

function makeChain(exec) {
  const chain = {
    select() { return chain; },
    eq() { return chain; },
    is() { return chain; },
    order() { return chain; },
    limit() { return Promise.resolve(exec()); },
    then(resolve, reject) { return Promise.resolve(exec()).then(resolve, reject); },
  };
  return chain;
}

test('AES-256-GCM token encryption round-trip', () => {
  const key = crypto.createHash('sha256').update('test-key').digest();
  const enc = encryptToken('1//refresh-secret', key);
  assert.notEqual(enc, '1//refresh-secret');
  assert.equal(decryptToken(enc, key), '1//refresh-secret');
});

test('sheets-connect creates spreadsheet, encrypts refresh token, and sheets-sync exports Ventas + detects Productos conflicts', async () => {
  const uid = '11111111-1111-4111-8111-111111111111';
  const pid = '22222222-2222-4222-8222-222222222222';
  let connRow = null;
  let productRow = {
    id: pid,
    name: 'Taco al pastor',
    price_cents: 2500,
    track_stock: true,
    stock_quantity: 10,
    updated_at: '2026-11-30T11:30:00.000Z',
  };
  const sheetWrites = [];

  const fakeDb = {
    from(table) {
      return makeChain(() => {
        if (table === 'sheets_connections') return { data: connRow ? [connRow] : [], error: null };
        if (table === 'products') return { data: [productRow], error: null };
        if (table === 'sales') return { data: [{ number: 1, created_at: '2026-11-30T11:00:00Z', status: 'paid', concept: 'Taco', tip_cents: 0, total_cents: 2500 }], error: null };
        return { data: [], error: null };
      });
    },
    insert(table, row) {
      return makeChain(() => {
        if (table === 'sheets_connections') connRow = { ...row, last_synced_at: '2026-11-30T11:00:00.000Z' };
        return { data: [connRow], error: null };
      });
    },
    update(table, patch) {
      return makeChain(() => {
        if (table === 'sheets_connections' && connRow) connRow = { ...connRow, ...patch };
        if (table === 'products') productRow = { ...productRow, ...patch };
        return { data: [table === 'products' ? productRow : connRow], error: null };
      });
    },
    delete(table) {
      return makeChain(() => {
        if (table === 'sheets_connections') connRow = null;
        return { data: [], error: null };
      });
    },
  };

  const fakeFetch = async (url, opts = {}) => {
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets') {
      return { ok: true, json: async () => ({ spreadsheetId: 'sheet_123', properties: { title: 'CoBo' }, spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_123' }) };
    }
    if (url.includes('Productos') && opts.method !== 'PUT') {
      return { ok: true, json: async () => ({ values: [[pid, 'Taco especial', '30.00', 'TRUE', '8', '2026-11-30T11:45:00.000Z']] }) };
    }
    if (opts.method === 'PUT') {
      sheetWrites.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, json: async () => ({}) };
    }
    return { ok: false, json: async () => ({}) };
  };

  const deps = {
    db: fakeDb,
    fetch: fakeFetch,
    now: () => new Date('2026-11-30T12:00:00.000Z'),
    config: { sheetsTokenKey: 'unit-test-secret' },
  };

  const connected = await connectSheets({
    deps,
    auth: { userId: uid },
    input: { accessToken: 'ya29.abc', refreshToken: '1//ref' },
  });
  assert.equal(connected.connected, true);
  assert.equal(connected.spreadsheetId, 'sheet_123');

  // Sync without resolution -> detects both_modified conflict
  const sync1 = await syncSheets({ deps, auth: { userId: uid }, input: { accessToken: 'ya29.abc' } });
  assert.equal(sync1.ventasExported, 1);
  assert.equal(sync1.conflicts.length, 1);
  assert.equal(sync1.conflicts[0].reason, 'both_modified');
  assert.equal(productRow.price_cents, 2500);

  // Sync with use_sheet resolution -> updates product
  const sync2 = await syncSheets({
    deps,
    auth: { userId: uid },
    input: { accessToken: 'ya29.abc', resolutions: { [pid]: 'use_sheet' } },
  });
  assert.equal(sync2.productosUpdated, 1);
  assert.equal(sync2.conflicts.length, 0);
  assert.equal(productRow.price_cents, 3000);
  assert.equal(productRow.name, 'Taco especial');
  assert.equal(sheetWrites.length, 4); // Productos + Ventas per sync

  const disc = await disconnectSheets({ deps, auth: { userId: uid } });
  assert.equal(disc.connected, false);
  assert.equal(connRow, null);
});
