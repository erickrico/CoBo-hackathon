'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { importProducts, normalizeProductName } = require('../../../functions/_shared/backend/services/catalog');
const { handler } = require('../../../functions/products-import');

const USER = '11111111-1111-4111-8111-111111111111';
const KEY = '22222222-2222-4222-8222-222222222222';
const PROD_1 = '33333333-3333-4333-8333-333333333333';

function makeMockDb({ products = [], categories = [], onInsert } = {}) {
  return {
    from(table) {
      const state = { table, offset: 0, limit: 500 };
      return {
        select() { return this; },
        eq() { return this; },
        is() { return this; },
        in() { return this; },
        order() { return this; },
        offset(n) { state.offset = n; return this; },
        limit(n) { state.limit = n; return this; },
        then(resolve) {
          if (state.table === 'product_imports') return Promise.resolve({ data: [], error: null }).then(resolve);
          if (state.table === 'products') {
            return Promise.resolve({ data: products.slice(state.offset, state.offset + state.limit), error: null }).then(resolve);
          }
          if (state.table === 'categories') {
            return Promise.resolve({ data: categories, error: null }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
    },
    insert(table, values) {
      if (onInsert) onInsert(table, values);
      throw new Error('insert should not be called');
    },
  };
}

test('products-import handler rejects unauthenticated calls with 401', async () => {
  const res = await handler({ mode: 'dry_run', idempotencyKey: KEY, items: [{ name: 'Taco', priceCents: 100 }] });
  assert.equal(res.statusCode, 401);
});

test('normalizeProductName folds diacritics, collapses spaces, trims and lowercases', () => {
  assert.equal(normalizeProductName('  Café  Moka '), 'cafe moka');
  assert.equal(normalizeProductName('CAFÉ MOKA'), 'cafe moka');
  assert.equal(normalizeProductName('cafe\u0301  moka'), 'cafe moka');
  assert.equal(normalizeProductName('Água   de   Horchata'), 'agua de horchata');
});

test('products-import rejects invalid top-level mode, idempotencyKey, and items bounds', async () => {
  const deps = { db: makeMockDb() };
  const auth = { userId: USER };

  for (const [input, field] of [
    [{ idempotencyKey: KEY, items: [{ name: 'A', priceCents: 100 }] }, 'mode'],
    [{ mode: 'preview', idempotencyKey: KEY, items: [{ name: 'A', priceCents: 100 }] }, 'mode'],
    [{ mode: 'dry_run', idempotencyKey: 'not-a-uuid', items: [{ name: 'A', priceCents: 100 }] }, 'idempotencyKey'],
    [{ mode: 'dry_run', idempotencyKey: KEY, items: [] }, 'items'],
    [{ mode: 'dry_run', idempotencyKey: KEY, items: 'not-array' }, 'items'],
    [{ mode: 'dry_run', idempotencyKey: KEY, items: Array.from({ length: 201 }, (_, i) => ({ name: `P${i}`, priceCents: 100 })) }, 'items'],
  ]) {
    await assert.rejects(
      importProducts({ deps, auth, input }),
      (e) => e.code === 'VALIDATION_FAILED' && e.status === 400 && Boolean(e.details?.fields?.[field]),
      JSON.stringify(input),
    );
  }
});

test('products-import row validation matches products-upsert and forbids photoPath/photo_path', async () => {
  let inserted = false;
  const deps = {
    db: makeMockDb({
      onInsert() { inserted = true; },
    }),
  };
  const auth = { userId: USER };

  const items = [
    'not-an-object',
    { name: '   ', priceCents: 0, icon: 'BAD ICON!', trackStock: true, sortOrder: 100001, categoryId: 'bad-uuid' },
    { name: 'Café', priceCents: 12.5, trackStock: false, stockQuantity: '10' },
    { name: 'Taco', priceCents: 10000000, trackStock: true, stockQuantity: 1000000 },
    { name: 'Foto 1', priceCents: 100, photoPath: `${USER}/products/${PROD_1}/up.jpg` },
    { name: 'Foto 2', priceCents: 100, photo_path: 'anything.jpg' },
    { name: 'x'.repeat(81), priceCents: 100, stockQuantity: -1000000 },
  ];

  const dry = await importProducts({ deps, auth, input: { mode: 'dry_run', idempotencyKey: KEY, items } });
  assert.equal(dry.toCreate, 0);
  assert.equal(dry.toUpdate, 0);
  assert.equal(dry.products, undefined);

  const byRowField = new Set(dry.errors.map((e) => `${e.row}:${e.field}`));
  assert.ok(byRowField.has('0:item'));
  assert.ok(byRowField.has('1:name'));
  assert.ok(byRowField.has('1:priceCents'));
  assert.ok(byRowField.has('1:icon'));
  assert.ok(byRowField.has('1:stockQuantity'));
  assert.ok(byRowField.has('1:sortOrder'));
  assert.ok(byRowField.has('1:categoryId'));
  assert.ok(byRowField.has('2:priceCents'));
  assert.ok(byRowField.has('2:stockQuantity'));
  assert.ok(byRowField.has('3:priceCents'));
  assert.ok(byRowField.has('3:stockQuantity'));
  assert.ok(byRowField.has('4:photoPath'));
  assert.ok(byRowField.has('5:photo_path'));
  assert.ok(byRowField.has('6:name'));
  assert.ok(byRowField.has('6:stockQuantity'));

  await assert.rejects(
    importProducts({ deps, auth, input: { mode: 'apply', idempotencyKey: KEY, items } }),
    (e) => e.code === 'VALIDATION_FAILED' && e.status === 400 && e.details.errors.length === dry.errors.length,
  );
  assert.equal(inserted, false, 'apply with row errors never inserts into product_imports');
});

test('products-import detects within-batch duplicate id, duplicate normalized name, and ignores null photoPath', async () => {
  const deps = {
    db: makeMockDb({
      products: [{ id: PROD_1, name: 'Café Moka' }],
    }),
  };
  const auth = { userId: USER };

  const dry = await importProducts({
    deps,
    auth,
    input: {
      mode: 'dry_run',
      idempotencyKey: KEY,
      items: [
        { id: PROD_1, name: 'Café Moka', priceCents: 4500, photoPath: null, trackStock: false, stockQuantity: 99 },
        { id: PROD_1, name: 'Otro Producto', priceCents: 3000 },
        { name: '  cafe   moka ', priceCents: 5000 },
        { name: 'Nuevo', priceCents: 1000 },
        { name: 'NUEVO', priceCents: 1200 },
      ],
    },
  });

  assert.equal(dry.toUpdate, 1);
  assert.equal(dry.toCreate, 1);
  assert.deepEqual(
    dry.errors.map((e) => [e.row, e.field]),
    [
      [1, 'id'],
      [2, 'name'],
      [4, 'name'],
    ],
  );
});

test('products-import handles combining-mark-only names across batch deduplication and existing DB products', async () => {
  const PROD_2 = '44444444-4444-4444-8444-444444444444';
  const auth = { userId: USER };

  let inserted = false;
  const emptyDeps = { db: makeMockDb({ onInsert() { inserted = true; } }) };
  const dupItems = [{ name: '\u0301', priceCents: 100 }, { name: '\u0302', priceCents: 200 }];

  const dryDup = await importProducts({ deps: emptyDeps, auth, input: { mode: 'dry_run', idempotencyKey: KEY, items: dupItems } });
  assert.equal(dryDup.toCreate, 1);
  assert.equal(dryDup.toUpdate, 0);
  assert.deepEqual(dryDup.errors, [{ row: 1, field: 'name', message: 'duplicate product name in batch' }]);

  await assert.rejects(
    importProducts({ deps: emptyDeps, auth, input: { mode: 'apply', idempotencyKey: KEY, items: dupItems } }),
    (e) => e.code === 'VALIDATION_FAILED' && e.status === 400 && e.details.errors.length === 1,
  );
  assert.equal(inserted, false);

  const singleDeps = { db: makeMockDb({ products: [{ id: PROD_1, name: '\u0301' }] }) };
  const drySingle = await importProducts({
    deps: singleDeps,
    auth,
    input: { mode: 'dry_run', idempotencyKey: KEY, items: [{ name: '\u0302', priceCents: 200 }] },
  });
  assert.deepEqual(drySingle, { toCreate: 0, toUpdate: 1, errors: [] });

  const ambigDeps = { db: makeMockDb({ products: [{ id: PROD_1, name: '\u0301' }, { id: PROD_2, name: '\u0302' }] }) };
  const dryAmbig = await importProducts({
    deps: ambigDeps,
    auth,
    input: { mode: 'dry_run', idempotencyKey: KEY, items: [{ name: '\u0301', priceCents: 200 }] },
  });
  assert.equal(dryAmbig.toCreate, 0);
  assert.equal(dryAmbig.toUpdate, 0);
  assert.deepEqual(dryAmbig.errors, [{ row: 0, field: 'name', message: 'matches multiple existing products; specify id' }]);
});

test('products-import passes explicit .limit() on .in() queries for categories and applied products', async () => {
  const catIds = Array.from({ length: 150 }, (_, i) => `55555555-5555-4555-8555-${String(i + 1).padStart(12, '0')}`);
  const items = Array.from({ length: 200 }, (_, i) => ({
    name: `Bulk ${String(i + 1).padStart(3, '0')}`,
    priceCents: 100 + i,
    categoryId: catIds[i % catIds.length],
  }));

  const inQueries = [];
  let appliedRows = [];
  const spyDb = {
    from(table) {
      const state = { table, limit: null, usedIn: false, inCount: 0 };
      return {
        select() { return this; },
        eq() { return this; },
        is() { return this; },
        in(_col, vals) { state.usedIn = true; state.inCount = vals.length; return this; },
        order() { return this; },
        offset() { return this; },
        limit(n) { state.limit = n; return this; },
        then(resolve) {
          if (state.usedIn) inQueries.push({ table: state.table, limit: state.limit, inCount: state.inCount });
          const cap = state.limit == null ? 100 : state.limit;
          if (state.table === 'categories') {
            return Promise.resolve({ data: catIds.map((id) => ({ id })).slice(0, cap), error: null }).then(resolve);
          }
          if (state.table === 'products' && state.usedIn) {
            return Promise.resolve({ data: appliedRows.slice(0, cap), error: null }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
    },
    insert(table, values) {
      assert.equal(table, 'product_imports');
      appliedRows = values.operations.ops.map((op, i) => ({
        id: `66666666-6666-4666-8666-${String(i + 1).padStart(12, '0')}`,
        user_id: USER,
        name: op.name,
        price_cents: op.price_cents,
        icon: op.icon,
        photo_path: null,
        track_stock: op.track_stock,
        stock_quantity: op.stock_quantity,
        quick_access: op.quick_access,
        sort_order: op.sort_order,
        category_id: op.category_id,
        archived_at: null,
        created_at: '2026-11-24T00:00:00.000Z',
        updated_at: '2026-11-24T00:00:00.000Z',
      }));
      return Promise.resolve({
        data: [{
          id: 'imp-1',
          request_hash: values.request_hash,
          to_create: values.to_create,
          to_update: values.to_update,
          result_product_ids: appliedRows.map((r) => r.id),
        }],
        error: null,
      });
    },
  };

  const res = await importProducts({
    deps: { db: spyDb },
    auth: { userId: USER },
    input: { mode: 'apply', idempotencyKey: KEY, items },
  });

  assert.deepEqual(inQueries, [
    { table: 'categories', limit: 150, inCount: 150 },
    { table: 'products', limit: 200, inCount: 200 },
  ]);
  assert.equal(res.toCreate, 200);
  assert.equal(res.toUpdate, 0);
  assert.deepEqual(res.errors, []);
  assert.equal(res.products.length, 200);
  assert.equal(res.products[0].name, 'Bulk 001');
  assert.equal(res.products[149].categoryId, catIds[149]);
  assert.equal(res.products[199].name, 'Bulk 200');
});
