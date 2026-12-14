'use strict';

const db = require('../db');
const { AppError, err, isUniqueViolation } = require('../errors');
const { Checker, ICON_RE, MAX_CENTS, UUID_RE, requestHash } = require('../validate');
const { activeCategory, categoryError, parsePage, pageMeta } = require('./categories');
const { productView } = require('../views');
const { isOwnedPhotoPath } = require('../storage');

const PRODUCT_COLS =
  'id, user_id, name, price_cents, icon, photo_path, external, size, color, track_stock, stock_quantity, quick_access, sort_order, category_id, archived_at, hidden_at, created_at, updated_at';

const LOW_STOCK_THRESHOLD = 2;

function classifyStockAlert(trackStock, stockQuantity) {
  if (!trackStock || stockQuantity == null) return null;
  if (stockQuantity <= 0) return 'out_of_stock';
  if (stockQuantity <= LOW_STOCK_THRESHOLD) return 'low_stock';
  return null;
}

async function summarizeStock(d, userId) {
  const row = await db.selectOne(d, 'product_stock_counts', 'low_stock_count, out_of_stock_count', (q) => q.eq('user_id', userId));
  return {
    lowStockCount: row ? row.low_stock_count : 0,
    outOfStockCount: row ? row.out_of_stock_count : 0,
  };
}

async function listProducts({ deps, auth, input }) {
  const c = new Checker(input);
  const includeArchived = c.bool('includeArchived', { optional: true, dflt: false });
  const p = parsePage(c);
  // Preserve the old no-argument page size for older clients. New clients
  // should request a smaller page explicitly and consume nextOffset.
  if (c.input.limit == null) p.limit = 500;
  const categoryId = c.uuid('categoryId', { optional: true });
  const uncategorized = c.bool('uncategorized', { optional: true, dflt: false });
  const quickAccess = c.bool('quickAccess', { optional: true });
  // v0.8: hidden products stay in the inventory but Caja asks for hidden:false. Omitted = both.
  const hidden = c.bool('hidden', { optional: true });
  const ids = c.input.ids;
  if (ids != null && (!Array.isArray(ids) || ids.length < 1 || ids.length > 50 || ids.some((id) => typeof id !== 'string' || !UUID_RE.test(id)))) c.fail('ids', '1 to 50 UUIDs');
  if (categoryId && uncategorized) c.fail('categoryId', 'cannot combine with uncategorized');
  c.done();
  if (categoryId) await activeCategory(deps.db, auth.userId, categoryId);
  const rows = await db.select(deps.db, 'products', PRODUCT_COLS, (q) => {
    let b = q.eq('user_id', auth.userId);
    if (!includeArchived) b = b.is('archived_at', null);
    if (categoryId) b = b.eq('category_id', categoryId);
    if (uncategorized) b = b.is('category_id', null);
    if (quickAccess != null) b = b.eq('quick_access', quickAccess);
    if (hidden === true) b = b.gt('hidden_at', '1970-01-01T00:00:00Z'); // IS NOT NULL (builder has no not())
    if (hidden === false) b = b.is('hidden_at', null);
    if (ids) b = b.in('id', ids.map((id) => id.toLowerCase()));
    if (p.pattern) b = b.ilike('name', p.pattern);
    return b.order('quick_access', { ascending: false }).order('sort_order', { ascending: true }).order('name', { ascending: true }).order('id').offset(p.offset).limit(p.limit + 1);
  });
  return { products: rows.slice(0, p.limit).map(productView), ...pageMeta(rows, p) };
}

function parseProduct(input, userId) {
  const c = new Checker(input);
  c.uuid('id', { optional: true });
  if (Object.hasOwn(c.input, 'categoryId')) c.uuid('categoryId', { optional: true });
  parseAttributes(c);
  c.str('name', { min: 1, max: 80 });
  c.int('priceCents', { min: 1, max: MAX_CENTS });
  const icon = c.input.icon == null ? (c.out.icon = 'bag') : c.match('icon', ICON_RE, 'invalid icon key');
  // photoPath is read-only here (v0.3): photos change only through
  // product-photo-attach/-remove, which verify the uploaded object. Absent or
  // null keeps the current photo; any other value must equal it.
  const photoPath = c.str('photoPath', { optional: true, max: 512, trim: false });
  if (photoPath && !isOwnedPhotoPath(photoPath, userId, c.out.id || '')) c.fail('photoPath', 'use product-photo-attach');
  const track = c.bool('trackStock', { optional: true, dflt: false });
  const stock = c.int('stockQuantity', { optional: true, min: -999999, max: 999999 });
  if (track && stock == null) c.fail('stockQuantity', 'required when trackStock is true');
  c.bool('quickAccess', { optional: true, dflt: false });
  c.int('sortOrder', { optional: true, min: -100000, max: 100000 });
  // v0.8: omission preserves the current visibility (older clients never un-hide by accident).
  if (Object.hasOwn(c.input, 'hidden')) c.bool('hidden');
  const out = c.done();
  void icon;
  return out;
}

async function upsertProduct({ deps, auth, input }) {
  const p = parseProduct(input, auth.userId);
  if (p.id) await requireLocal(deps.db, auth.userId, p.id);
  if (p.categoryId) await activeCategory(deps.db, auth.userId, p.categoryId);
  const values = {
    ...attributeValues(p),
    name: p.name,
    price_cents: p.priceCents,
    icon: p.icon,
    track_stock: p.trackStock,
    stock_quantity: p.trackStock ? p.stockQuantity : null,
    quick_access: p.quickAccess,
    sort_order: p.sortOrder == null ? 0 : p.sortOrder,
    ...(Object.hasOwn(p, 'categoryId') ? { category_id: p.categoryId } : {}),
    ...(typeof p.hidden === 'boolean' ? { hidden_at: p.hidden ? deps.now().toISOString() : null } : {}),
  };
  let row;
  try {
    if (p.id) {
      // A non-null photoPath must be the product's current photo (no-op).
      const keep = (q) => (p.photoPath ? q.eq('photo_path', p.photoPath) : q);
      const rows = await db.update(deps.db, 'products', values, (q) => keep(q.eq('id', p.id).eq('user_id', auth.userId)));
      row = rows[0];
      if (!row && p.photoPath) {
        const exists = await db.selectOne(deps.db, 'products', 'id', (q) => q.eq('id', p.id).eq('user_id', auth.userId));
        if (exists) throw err.validation({ photoPath: 'use product-photo-attach' });
      }
      if (!row) throw err.notFound('product');
    } else {
      row = await db.insertOne(deps.db, 'products', { ...values, user_id: auth.userId });
    }
  } catch (e) { throw categoryError(e); }
  return { product: productView(row) };
}

async function archiveProduct({ deps, auth, input }) {
  const c = new Checker(input);
  c.uuid('id');
  c.bool('archived', { optional: true, dflt: true });
  const p = c.done();
  await requireLocal(deps.db, auth.userId, p.id);
  let rows;
  try {
    rows = await db.update(
      deps.db,
      'products',
      { archived_at: p.archived ? deps.now().toISOString() : null },
      (q) => q.eq('id', p.id).eq('user_id', auth.userId),
    );
  } catch (e) { throw categoryError(e); }
  if (!rows[0]) throw err.notFound('product');
  return { product: productView(rows[0]) };
}

const IMPORT_MAX_ITEMS = 200;
const CATALOG_PAGE_SIZE = 500;
const IMPORT_COLS = 'id, request_hash, to_create, to_update, result_product_ids';

function normalizeProductName(name) {
  return String(name || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

async function loadActiveProducts(d, userId) {
  const all = [];
  for (let offset = 0; ; offset += CATALOG_PAGE_SIZE) {
    const page = await db.select(d, 'products', 'id, name', (q) =>
      q.eq('user_id', userId).is('external', null).is('archived_at', null).order('id').offset(offset).limit(CATALOG_PAGE_SIZE),
    );
    all.push(...page);
    if (page.length < CATALOG_PAGE_SIZE) return all;
  }
}

async function loadAppliedImportProducts(d, userId, resultIds) {
  if (!Array.isArray(resultIds) || !resultIds.length) return [];
  const rows = await db.select(d, 'products', PRODUCT_COLS, (q) => q.eq('user_id', userId).in('id', resultIds).limit(resultIds.length));
  const byResultId = new Map(rows.map((r) => [r.id, r]));
  return resultIds.map((id) => byResultId.get(id)).filter(Boolean).map(productView);
}

async function importProducts({ deps, auth, input }) {
  const c = new Checker(input);
  const mode = c.oneOf('mode', ['dry_run', 'apply']);
  const idempotencyKey = c.uuid('idempotencyKey');
  if (!Array.isArray(c.input.items) || c.input.items.length < 1 || c.input.items.length > IMPORT_MAX_ITEMS) {
    c.fail('items', `1 to ${IMPORT_MAX_ITEMS} items`);
  }
  c.done();

  const d = deps.db;
  const items = input.items;
  const hash = requestHash({ items });

  if (mode === 'apply') {
    const prior = await db.selectOne(d, 'product_imports', IMPORT_COLS, (q) =>
      q.eq('user_id', auth.userId).eq('idempotency_key', idempotencyKey),
    );
    if (prior) {
      if (prior.request_hash !== hash) throw err.idempotencyConflict();
      const products = await loadAppliedImportProducts(d, auth.userId, prior.result_product_ids);
      return { toCreate: prior.to_create, toUpdate: prior.to_update, errors: [], products };
    }
  }

  const existing = await loadActiveProducts(d, auth.userId);
  const byId = new Map(existing.map((r) => [r.id, r]));
  const byNormName = new Map();
  for (const r of existing) {
    const norm = normalizeProductName(r.name);
    if (!byNormName.has(norm)) byNormName.set(norm, []);
    byNormName.get(norm).push(r);
  }

  const catIds = [...new Set(
    items
      .map((it) => (it && typeof it === 'object' && !Array.isArray(it) && typeof it.categoryId === 'string' && UUID_RE.test(it.categoryId)
        ? it.categoryId.toLowerCase()
        : null))
      .filter(Boolean),
  )];
  const activeCategoryIds = new Set();
  if (catIds.length) {
    const catRows = await db.select(d, 'categories', 'id', (q) =>
      q.eq('user_id', auth.userId).is('archived_at', null).in('id', catIds).limit(catIds.length),
    );
    for (const r of catRows) activeCategoryIds.add(r.id);
  }

  const errors = [];
  const seenInputIds = new Set();
  const seenNormNames = new Set();
  const claimedTargetIds = new Set();
  const ops = [];
  let toCreate = 0;
  let toUpdate = 0;

  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push({ row: i, field: 'item', message: 'must be an object' });
      continue;
    }

    const rowErrStart = errors.length;
    if (raw.photoPath != null) errors.push({ row: i, field: 'photoPath', message: 'cannot set photoPath via import; use product-photo-attach' });
    if (raw.photo_path != null) errors.push({ row: i, field: 'photo_path', message: 'cannot set photo_path via import; use product-photo-attach' });

    const rc = new Checker(raw);
    rc.uuid('id', { optional: true });
    parseAttributes(rc);
    const hasCat = Object.hasOwn(raw, 'categoryId');
    if (hasCat) rc.uuid('categoryId', { optional: true });
    rc.str('name', { min: 1, max: 80 });
    rc.int('priceCents', { min: 1, max: MAX_CENTS });
    if (raw.icon == null) rc.out.icon = 'bag';
    else rc.match('icon', ICON_RE, 'invalid icon key');
    const track = rc.bool('trackStock', { optional: true, dflt: false });
    const stock = rc.int('stockQuantity', { optional: true, min: -999999, max: 999999 });
    if (track && stock == null) rc.fail('stockQuantity', 'required when trackStock is true');
    rc.bool('quickAccess', { optional: true, dflt: false });
    rc.int('sortOrder', { optional: true, min: -100000, max: 100000 });

    for (const [field, message] of Object.entries(rc.fields)) {
      errors.push({ row: i, field, message });
    }
    if (hasCat && rc.out.categoryId && !activeCategoryIds.has(rc.out.categoryId)) {
      errors.push({ row: i, field: 'categoryId', message: 'must be an active category owned by you' });
    }

    const normName = rc.out.name != null ? normalizeProductName(rc.out.name) : null;
    let idDup = false;
    let nameDup = false;
    if (rc.out.id) {
      if (seenInputIds.has(rc.out.id)) {
        errors.push({ row: i, field: 'id', message: 'duplicate product id in batch' });
        idDup = true;
      } else {
        seenInputIds.add(rc.out.id);
      }
    }
    if (normName !== null) {
      if (seenNormNames.has(normName)) {
        errors.push({ row: i, field: 'name', message: 'duplicate product name in batch' });
        nameDup = true;
      } else {
        seenNormNames.add(normName);
      }
    }

    let action = null;
    let targetId = null;
    if (!rc.fields.id && !rc.fields.name && !idDup && !nameDup) {
      if (rc.out.id) {
        if (!byId.has(rc.out.id)) {
          errors.push({ row: i, field: 'id', message: 'must be an active product owned by you' });
        } else {
          action = 'update';
          targetId = rc.out.id;
        }
      } else {
        const matches = byNormName.get(normName) || [];
        if (matches.length === 0) {
          action = 'create';
          targetId = null;
        } else if (matches.length === 1) {
          action = 'update';
          targetId = matches[0].id;
        } else {
          errors.push({ row: i, field: 'name', message: 'matches multiple existing products; specify id' });
        }
      }

      if (targetId) {
        if (claimedTargetIds.has(targetId)) {
          errors.push({ row: i, field: rc.out.id ? 'id' : 'name', message: 'duplicate target product in batch' });
          targetId = null;
          action = null;
        } else {
          claimedTargetIds.add(targetId);
        }
      }
    }

    if (errors.length === rowErrStart && action) {
      if (action === 'create') toCreate += 1;
      else toUpdate += 1;
      const p = rc.out;
      ops.push({
        ...attributeValues(p),
        action,
        id: targetId,
        name: p.name,
        price_cents: p.priceCents,
        icon: p.icon,
        track_stock: p.trackStock,
        stock_quantity: p.trackStock ? p.stockQuantity : null,
        quick_access: p.quickAccess,
        sort_order: p.sortOrder == null ? 0 : p.sortOrder,
        has_category_id: hasCat,
        category_id: hasCat ? p.categoryId : null,
      });
    }
  }

  if (mode === 'dry_run') {
    return { toCreate, toUpdate, errors };
  }

  if (errors.length > 0) {
    const fields = { items: `${errors.length} row(s) failed validation` };
    for (const e of errors) {
      const k = `items[${e.row}].${e.field}`;
      if (!fields[k]) fields[k] = e.message;
    }
    throw new AppError(400, 'VALIDATION_FAILED', 'Revisa los datos marcados.', { details: { fields, errors } });
  }

  let imp;
  try {
    imp = await db.insertOne(d, 'product_imports', {
      user_id: auth.userId,
      idempotency_key: idempotencyKey,
      request_hash: hash,
      to_create: toCreate,
      to_update: toUpdate,
      operations: { ops },
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      const raced = await db.selectOne(d, 'product_imports', IMPORT_COLS, (q) =>
        q.eq('user_id', auth.userId).eq('idempotency_key', idempotencyKey),
      );
      if (!raced) throw e;
      if (raced.request_hash !== hash) throw err.idempotencyConflict();
      const products = await loadAppliedImportProducts(d, auth.userId, raced.result_product_ids);
      return { toCreate: raced.to_create, toUpdate: raced.to_update, errors: [], products };
    }
    if (/COBO_IMPORT_PRODUCT_UNAVAILABLE/.test(e.message)) throw err.productUnavailable([]);
    throw categoryError(e);
  }

  const products = await loadAppliedImportProducts(d, auth.userId, imp.result_product_ids);
  return { toCreate, toUpdate, errors: [], products };
}

module.exports = {
  listProducts,
  upsertProduct,
  archiveProduct,
  importProducts,
  normalizeProductName,
  summarizeStock,
  classifyStockAlert,
  LOW_STOCK_THRESHOLD,
  PRODUCT_COLS,
};

async function requireLocal(d, userId, id) {
  const p = await db.selectOne(d, 'products', 'external', q => q.eq('id', id).eq('user_id', userId));
  if (p?.external) throw new AppError(409, p.external.source==='woocommerce'?'WOOCOMMERCE_MANAGED_PRODUCT':'SHOPIFY_MANAGED_PRODUCT', p.external.source==='woocommerce'?'Edita este producto en WooCommerce.':'Edita este producto en Shopify.');
}
module.exports.requireLocal = requireLocal;

// Omission preserves old values; explicit null/blank clears the optional label.
function parseAttributes(c) {
  for (const field of ['size', 'color']) {
    if (!Object.hasOwn(c.input, field)) continue;
    const value = c.input[field];
    if (value == null || (typeof value === 'string' && !value.trim())) c.out[field] = null;
    else {
      c.str(field, { max: 40 });
      if (typeof value === 'string' && /[\x00-\x1f\x7f]/.test(value)) c.fail(field, 'must not contain control characters');
    }
  }
}
function attributeValues(p) {
  return Object.fromEntries(['size', 'color'].filter(field => Object.hasOwn(p, field)).map(field => [field, p[field]]));
}
