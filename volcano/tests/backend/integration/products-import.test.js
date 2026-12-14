'use strict';

/**
 * Integration tests for products-import (contract §4, Issue #26 backend)
 * against throwaway Postgres 16 with every migration applied.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { startDb, makeDeps, clock, rpcEvent, newUser, key, parse } = require('../support/harness');
const { userHandler } = require('../../../functions/_shared/backend/http');
const catalog = require('../../../functions/_shared/backend/services/catalog');
const categories = require('../../../functions/_shared/backend/services/categories');
const productsImportHandler = require('../../../functions/products-import');

let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });

function makeApi() {
  const deps = makeDeps(env.pool, { now: clock() });
  const call = (name, fn) => {
    const h = userHandler(name, fn, { getDeps: () => deps });
    return async (userId, payload) => parse(await h(rpcEvent(userId, payload)));
  };
  return {
    deps,
    imp: async (userId, payload) => {
      const h = userHandler('products-import', catalog.importProducts, { getDeps: () => deps });
      return parse(await h(rpcEvent(userId, payload)));
    },
    upsert: call('products-upsert', catalog.upsertProduct),
    archive: call('products-archive', catalog.archiveProduct),
    list: call('products-list', catalog.listProducts),
    catUpsert: call('categories-upsert', categories.upsertCategory),
    catArchive: call('categories-archive', categories.archiveCategory),
  };
}

test('products-import unauthenticated request returns 401', async () => {
  const res = await productsImportHandler.handler({
    mode: 'dry_run',
    idempotencyKey: key(),
    items: [{ name: 'Taco', priceCents: 2500 }],
  });
  assert.equal(res.statusCode, 401);
});

test('dry_run -> apply with same idempotencyKey: creates/updates, preserves photo_path, handles categoryId & archived products', async () => {
  const a = makeApi();
  const user = newUser(); // works even in needs_profile state (catalogEnabled: true)

  const catDrinks = (await a.catUpsert(user, { name: 'Bebidas', icon: 'coffee' })).body.category;
  const catFood = (await a.catUpsert(user, { name: 'Comida', icon: 'taco' })).body.category;
  const catArch = (await a.catUpsert(user, { name: 'Archivada', icon: 'bag' })).body.category;
  assert.equal((await a.catArchive(user, { id: catArch.id, archived: true })).status, 200);

  // Seed existing products: one with photo_path and category, one archived, one duplicated by name.
  const existingPhoto = (await a.upsert(user, {
    name: 'Café de Olla',
    priceCents: 3500,
    icon: 'coffee',
    categoryId: catDrinks.id,
    trackStock: true,
    stockQuantity: 10,
  })).body.product;
  const photoPath = `${user}/products/${existingPhoto.id}/${key()}.jpg`;
  await env.pool.query('UPDATE products SET photo_path = $2 WHERE id = $1', [existingPhoto.id, photoPath]);

  const toClearCat = (await a.upsert(user, {
    name: 'Torta',
    priceCents: 6000,
    categoryId: catFood.id,
  })).body.product;

  const archivedProd = (await a.upsert(user, { name: 'Tamal', priceCents: 2000 })).body.product;
  assert.equal((await a.archive(user, { id: archivedProd.id, archived: true })).status, 200);

  // First dry_run checks error reporting (archived id, archived category, photoPath) with zero DB writes.
  const k = key();
  const badItems = [
    { name: '  cafe  de olla ', priceCents: 4000, icon: 'coffee', trackStock: true, stockQuantity: 25 },
    { id: archivedProd.id, name: 'Tamal', priceCents: 2200 },
    { name: 'Jugo', priceCents: 1800, categoryId: catArch.id },
    { name: 'Con Foto', priceCents: 1500, photoPath: `${user}/products/${key()}/${key()}.jpg` },
  ];
  const badDry = await a.imp(user, { mode: 'dry_run', idempotencyKey: k, items: badItems });
  assert.equal(badDry.status, 200);
  assert.equal(badDry.body.toCreate, 0);
  assert.equal(badDry.body.toUpdate, 1);
  assert.equal(badDry.body.products, undefined);
  assert.deepEqual(
    badDry.body.errors.map((e) => [e.row, e.field]),
    [
      [1, 'id'],
      [2, 'categoryId'],
      [3, 'photoPath'],
    ],
  );
  // Zero writes after dry_run:
  assert.equal((await env.pool.query('SELECT count(*)::int n FROM product_imports WHERE user_id = $1', [user])).rows[0].n, 0);
  assert.equal((await env.pool.query('SELECT price_cents FROM products WHERE id = $1', [existingPhoto.id])).rows[0].price_cents, 3500);

  // Now run dry_run -> apply with the SAME idempotencyKey k and valid items:
  const validItems = [
    // Matches 'Café de Olla' by normalized name; omits categoryId (preserves catDrinks), preserves photo_path.
    { name: '  cafe  de olla ', priceCents: 4200, icon: 'coffee', trackStock: true, stockQuantity: 25, quickAccess: true },
    // Matches 'Torta' by explicit id and explicitly clears categoryId via null.
    { id: toClearCat.id, name: 'Torta Especial', priceCents: 6500, categoryId: null, trackStock: false },
    // Matches archived 'Tamal' name -> creates NEW active product (archived row ignored).
    { name: 'Tamal', priceCents: 2200, icon: 'taco', categoryId: catFood.id, trackStock: true, stockQuantity: 15 },
    // Brand new untracked product.
    { name: 'Agua Mineral', priceCents: 1800 },
  ];

  const dry2 = await a.imp(user, { mode: 'dry_run', idempotencyKey: k, items: validItems });
  assert.equal(dry2.status, 200);
  assert.deepEqual(dry2.body, { toCreate: 2, toUpdate: 2, errors: [] });

  const applied = await a.imp(user, { mode: 'apply', idempotencyKey: k, items: validItems });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.toCreate, 2);
  assert.equal(applied.body.toUpdate, 2);
  assert.deepEqual(applied.body.errors, []);
  assert.equal(applied.body.products.length, 4);

  const [p0, p1, p2, p3] = applied.body.products;
  assert.equal(p0.id, existingPhoto.id);
  assert.equal(p0.priceCents, 4200);
  assert.equal(p0.photoPath, photoPath, 'photo_path is preserved on update');
  assert.equal(p0.categoryId, catDrinks.id, 'omitted categoryId preserves existing category');
  assert.equal(p0.quickAccess, true);

  assert.equal(p1.id, toClearCat.id);
  assert.equal(p1.name, 'Torta Especial');
  assert.equal(p1.categoryId, null, 'explicit null clears categoryId');
  assert.equal(p1.stockQuantity, null);

  assert.notEqual(p2.id, archivedProd.id, 'archived product is never matched by name');
  assert.equal(p2.categoryId, catFood.id);
  assert.equal(p2.photoPath, null);

  assert.equal(p3.name, 'Agua Mineral');
  assert.equal(p3.icon, 'bag');
  assert.equal(p3.photoPath, null);
});

test('apply rejects row errors with zero partial writes and handles ambiguous duplicate names', async () => {
  const a = makeApi();
  const user = newUser();

  // Create two active products with the same normalized name via products-upsert.
  const d1 = (await a.upsert(user, { name: 'Empanada', priceCents: 2500 })).body.product;
  const d2 = (await a.upsert(user, { name: 'empanada', priceCents: 2600 })).body.product;

  const r = await a.imp(user, {
    mode: 'apply',
    idempotencyKey: key(),
    items: [
      { name: 'Nuevo Válido', priceCents: 1500 },
      { name: 'Empanada', priceCents: 3000 }, // ambiguous!
    ],
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  assert.deepEqual(r.body.error.details.errors.map((e) => [e.row, e.field]), [[1, 'name']]);

  // Zero partial writes: 'Nuevo Válido' was NOT created.
  const listed = (await a.list(user, {})).body.products;
  assert.deepEqual(listed.map((p) => p.id).sort(), [d1.id, d2.id].sort());

  // Specifying explicit id disambiguates cleanly.
  const ok = await a.imp(user, {
    mode: 'apply',
    idempotencyKey: key(),
    items: [
      { id: d1.id, name: 'Empanada Carne', priceCents: 3000 },
      { name: 'Nuevo Válido', priceCents: 1500 },
    ],
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.toUpdate, 1);
  assert.equal(ok.body.toCreate, 1);
});

test('apply idempotency replay, conflict detection, and concurrent duplicate apply', async () => {
  const a = makeApi();
  const user = newUser();
  const k = key();
  const items = [
    { name: 'Agua', priceCents: 1500, trackStock: true, stockQuantity: 10 },
    { name: 'Jugo', priceCents: 2500 },
  ];

  // Concurrent duplicate apply with the same key and payload:
  const [r1, r2] = await Promise.all([
    a.imp(user, { mode: 'apply', idempotencyKey: k, items }),
    a.imp(user, { mode: 'apply', idempotencyKey: k, items }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.deepEqual(r1.body, r2.body);
  assert.equal((await a.list(user, {})).body.products.length, 2, 'products created once');

  // Sequential replay with reordered object keys inside items:
  const reordered = items.map((it) => Object.fromEntries(Object.entries(it).reverse()));
  const r3 = await a.imp(user, { mode: 'apply', idempotencyKey: k, items: reordered });
  assert.equal(r3.status, 200);
  assert.deepEqual(r3.body, r1.body);

  // Conflict when same key is reused with different items:
  const conflict = await a.imp(user, {
    mode: 'apply',
    idempotencyKey: k,
    items: [{ name: 'Agua', priceCents: 9999 }],
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
});

test('tenant isolation: merchant B cannot match merchant A product by id or categoryId, and same name creates own product', async () => {
  const a = makeApi();
  const userA = newUser();
  const userB = newUser();

  const catA = (await a.catUpsert(userA, { name: 'CatA' })).body.category;
  const prodA = (await a.upsert(userA, { name: 'Taco A', priceCents: 2000, categoryId: catA.id })).body.product;

  // Merchant B cannot reference Merchant A's product id or categoryId:
  const bad = await a.imp(userB, {
    mode: 'apply',
    idempotencyKey: key(),
    items: [
      { id: prodA.id, name: 'Hijack', priceCents: 100 },
      { name: 'Propia', priceCents: 100, categoryId: catA.id },
    ],
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.error.details.errors.map((e) => [e.row, e.field]), [[0, 'id'], [1, 'categoryId']]);

  // Same name as Merchant A creates a separate product owned by Merchant B:
  const ok = await a.imp(userB, {
    mode: 'apply',
    idempotencyKey: key(),
    items: [{ name: 'Taco A', priceCents: 3000 }],
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.toCreate, 1);
  assert.notEqual(ok.body.products[0].id, prodA.id);
  assert.equal((await env.pool.query('SELECT price_cents FROM products WHERE id = $1', [prodA.id])).rows[0].price_cents, 2000);
});

test('pagination over >500 existing products matches product #505 by name without duplicating', async () => {
  const a = makeApi();
  const user = newUser();

  await env.pool.query(
    `INSERT INTO products (user_id, name, price_cents)
     SELECT $1, 'Item ' || lpad(g::text, 4, '0'), 1000 FROM generate_series(1, 505) g`,
    [user],
  );
  const item504Id = (await env.pool.query("SELECT id FROM products WHERE user_id = $1 AND name = 'Item 0504'", [user])).rows[0].id;

  const res = await a.imp(user, {
    mode: 'apply',
    idempotencyKey: key(),
    items: [
      { id: item504Id, name: 'Item 0504', priceCents: 3500 },
      { name: 'item  0505', priceCents: 4500 },
      { name: 'Item 0506', priceCents: 2000 },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.toUpdate, 2);
  assert.equal(res.body.toCreate, 1);
  assert.equal((await env.pool.query('SELECT count(*)::int n FROM products WHERE user_id = $1', [user])).rows[0].n, 506);
  assert.equal((await env.pool.query("SELECT price_cents FROM products WHERE id = $1", [item504Id])).rows[0].price_cents, 3500);
  assert.equal((await env.pool.query("SELECT price_cents FROM products WHERE user_id = $1 AND name = 'item 0505'", [user])).rows[0].price_cents, 4500);
});

test('database trigger rollback, uniqueness, and app_user RLS on product_imports', async () => {
  const user = newUser();
  const other = newUser();
  const foreignProd = (await env.pool.query(
    "INSERT INTO products (user_id, name, price_cents) VALUES ($1, 'Foreign', 1000) RETURNING id",
    [other],
  )).rows[0].id;

  // 1) Atomic trigger rollback: 1 valid create + 1 invalid foreign update rolls back BOTH.
  const badOps = {
    ops: [
      { action: 'create', id: null, name: 'Should Rollback', price_cents: 1000, icon: 'bag', track_stock: false, stock_quantity: null, quick_access: false, sort_order: 0, has_category_id: false, category_id: null },
      { action: 'update', id: foreignProd, name: 'Foreign', price_cents: 999, icon: 'bag', track_stock: false, stock_quantity: null, quick_access: false, sort_order: 0, has_category_id: false, category_id: null },
    ],
  };
  await assert.rejects(
    env.pool.query(
      `INSERT INTO product_imports (user_id, idempotency_key, request_hash, to_create, to_update, operations)
       VALUES ($1, $2, 'h', 1, 1, $3::jsonb)`,
      [user, key(), JSON.stringify(badOps)],
    ),
    /COBO_IMPORT_PRODUCT_UNAVAILABLE/,
  );
  assert.equal((await env.pool.query('SELECT count(*)::int n FROM products WHERE user_id = $1', [user])).rows[0].n, 0);
  assert.equal((await env.pool.query('SELECT count(*)::int n FROM product_imports WHERE user_id = $1', [user])).rows[0].n, 0);

  // 2) UNIQUE (user_id, idempotency_key) rejects duplicate key for same user.
  const k = key();
  const okOps = {
    ops: [
      { action: 'create', id: null, name: 'Committed', price_cents: 1000, icon: 'bag', track_stock: false, stock_quantity: null, quick_access: false, sort_order: 0, has_category_id: false, category_id: null },
    ],
  };
  await env.pool.query(
    `INSERT INTO product_imports (user_id, idempotency_key, request_hash, to_create, to_update, operations)
     VALUES ($1, $2, 'h', 1, 0, $3::jsonb)`,
    [user, k, JSON.stringify(okOps)],
  );
  await assert.rejects(
    env.pool.query(
      `INSERT INTO product_imports (user_id, idempotency_key, request_hash, to_create, to_update, operations)
       VALUES ($1, $2, 'h', 1, 0, $3::jsonb)`,
      [user, k, JSON.stringify(okOps)],
    ),
    (e) => e.code === '23505',
  );

  // 3) app_user RLS check on product_imports: SELECT sees 0 rows, INSERT fails with insufficient_privilege.
  const reader = await env.pool.connect();
  try {
    await reader.query('BEGIN');
    await reader.query('GRANT SELECT, INSERT ON product_imports TO app_user');
    await reader.query('SET LOCAL ROLE app_user');
    await reader.query("SELECT set_config('request.jwt_sub', $1, true)", [user]);
    assert.equal((await reader.query('SELECT count(*)::int n FROM product_imports')).rows[0].n, 0);
    await assert.rejects(
      reader.query(
        `INSERT INTO product_imports (user_id, idempotency_key, request_hash, to_create, to_update, operations)
         VALUES ($1, $2, 'h', 1, 0, $3::jsonb)`,
        [user, key(), JSON.stringify(okOps)],
      ),
      (e) => e.code === '42501', // insufficient_privilege
    );
  } finally {
    await reader.query('ROLLBACK');
    reader.release();
  }
});

test('apply handles maximum 200-item batch across >100 distinct categories and replays cleanly', async () => {
  const a = makeApi();
  const user = newUser();

  const catRes = await env.pool.query(
    `INSERT INTO categories (user_id, name)
     SELECT $1, 'Cat ' || lpad(g::text, 3, '0') FROM generate_series(1, 150) g
     RETURNING id`,
    [user],
  );
  const catIds = catRes.rows.map((r) => r.id);
  assert.equal(catIds.length, 150);

  const items = Array.from({ length: 200 }, (_, i) => ({
    name: `Bulk ${String(i + 1).padStart(3, '0')}`,
    priceCents: 1000 + i,
    categoryId: catIds[i % catIds.length],
  }));

  const k = key();
  const applied = await a.imp(user, { mode: 'apply', idempotencyKey: k, items });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.toCreate, 200);
  assert.equal(applied.body.toUpdate, 0);
  assert.deepEqual(applied.body.errors, []);
  assert.equal(applied.body.products.length, 200);
  assert.equal(applied.body.products[0].name, 'Bulk 001');
  assert.equal(applied.body.products[149].categoryId, catIds[149]);
  assert.equal(applied.body.products[199].name, 'Bulk 200');
  assert.equal((await env.pool.query('SELECT count(*)::int n FROM products WHERE user_id = $1', [user])).rows[0].n, 200);

  const replayed = await a.imp(user, { mode: 'apply', idempotencyKey: k, items });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.body.products.length, 200);
  assert.deepEqual(replayed.body, applied.body);
  assert.equal((await env.pool.query('SELECT count(*)::int n FROM products WHERE user_id = $1', [user])).rows[0].n, 200);
});
