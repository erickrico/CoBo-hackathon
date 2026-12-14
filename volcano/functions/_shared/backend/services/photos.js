'use strict';

// Product photos (contract §4.1): prepare → app uploads with its own user
// token → attach (server verifies) → remove. Every query is scoped by the
// platform-verified user id; payload fields never select a tenant.

const db = require('../db');
const { err } = require('../errors');
const { Checker } = require('../validate');
const { productView } = require('../views');
const { PRODUCT_COLS } = require('./catalog');
const {
  PHOTO_BUCKET,
  MAX_PHOTO_BYTES,
  PHOTO_TYPES,
  buildPhotoPath,
  parsePhotoPath,
  isOwnedPhotoPath,
  sniffImageType,
} = require('../storage');

const log = (level, msg, fields) => {
  const line = JSON.stringify({ level, msg, ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
};

async function ownProduct(deps, userId, productId, { allowArchived = false } = {}) {
  await require('./catalog').requireLocal(deps.db, userId, productId);
  const row = await db.selectOne(deps.db, 'products', PRODUCT_COLS, (q) => q.eq('id', productId).eq('user_id', userId));
  if (!row) throw err.notFound('product');
  if (row.archived_at && !allowArchived) throw err.productUnavailable([productId]);
  return row;
}

function requireStorage(deps) {
  if (!deps.storage) throw err.storageUnavailable();
  return deps.storage;
}

/** Best-effort delete of an object we no longer reference; never fails the call. */
async function discard(deps, path, userId) {
  if (!path || !parsePhotoPath(path) || parsePhotoPath(path).userId !== userId) return;
  try {
    await deps.storage.remove(PHOTO_BUCKET, path);
  } catch (e) {
    log('error', 'product photo cleanup failed', { user: userId, error: e && e.message });
  }
}

function uploadUrl(deps, path) {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return `${deps.config.apiUrl || ''}/storage/${PHOTO_BUCKET}/${encoded}`;
}

/** `product-photo-prepare`: validates intent, returns where/how to upload. Stateless. */
async function preparePhotoUpload({ deps, auth, input }) {
  const c = new Checker(input);
  const productId = c.uuid('productId');
  const contentType = c.str('contentType', { max: 40 });
  if (contentType && !PHOTO_TYPES[contentType]) c.fail('contentType', `one of ${Object.keys(PHOTO_TYPES).join(', ')}`);
  c.int('sizeBytes', { min: 1, max: MAX_PHOTO_BYTES });
  c.done();
  await ownProduct(deps, auth.userId, productId);
  const path = buildPhotoPath(auth.userId, productId, contentType);
  return {
    upload: {
      bucket: PHOTO_BUCKET,
      path,
      method: 'POST',
      url: uploadUrl(deps, path),
      formField: 'file',
      contentType,
      maxBytes: MAX_PHOTO_BYTES,
      auth: 'user_access_token',
    },
  };
}

/** Verifies the uploaded object; throws a client error describing what is wrong. */
async function verifyUploaded(deps, auth, path, parsed) {
  const storage = requireStorage(deps);
  let meta;
  let headBytes;
  try {
    meta = await storage.stat(PHOTO_BUCKET, path);
    if (meta) headBytes = await storage.head(PHOTO_BUCKET, path);
  } catch (e) {
    log('error', 'product photo verify failed', { user: auth.userId, error: e && e.message });
    throw err.storageUnavailable();
  }
  if (!meta) throw err.notFound('photo');
  let reason = null;
  if (meta.owner_id && String(meta.owner_id).toLowerCase() !== auth.userId) reason = 'not uploaded by you';
  else if (meta.is_public) reason = 'must be private';
  else if (!(meta.size > 0 && meta.size <= MAX_PHOTO_BYTES)) reason = `max ${MAX_PHOTO_BYTES} bytes`;
  else if (meta.mime_type !== parsed.contentType) reason = `stored type must be ${parsed.contentType}`;
  else if (sniffImageType(headBytes) !== parsed.contentType) reason = 'file content is not the declared image type';
  if (reason) {
    // Never keep an object we refused to reference (only when it is ours).
    if (!meta.owner_id || String(meta.owner_id).toLowerCase() === auth.userId) await discard(deps, path, auth.userId);
    throw err.validation({ path: reason });
  }
}

/** `product-photo-attach`: references a verified upload from the product; deletes the replaced object. */
async function attachPhoto({ deps, auth, input }) {
  const c = new Checker(input);
  const productId = c.uuid('productId');
  const path = c.str('path', { max: 512, trim: false });
  c.done();
  if (!isOwnedPhotoPath(path, auth.userId, productId)) throw err.validation({ path: 'not a photo path for this product' });
  const product = await ownProduct(deps, auth.userId, productId);
  if (product.photo_path === path) return { product: productView(product) }; // idempotent replay
  await verifyUploaded(deps, auth, path, parsePhotoPath(path));
  const rows = await db.update(deps.db, 'products', { photo_path: path }, (q) => q.eq('id', productId).eq('user_id', auth.userId));
  if (!rows[0]) throw err.notFound('product');
  await discard(deps, product.photo_path, auth.userId);
  return { product: productView(rows[0]) };
}

/** `product-photo-remove`: clears the reference and deletes the object. Idempotent. */
async function removePhoto({ deps, auth, input }) {
  const c = new Checker(input);
  const productId = c.uuid('productId');
  c.done();
  const product = await ownProduct(deps, auth.userId, productId, { allowArchived: true });
  if (!product.photo_path) return { product: productView(product) };
  const rows = await db.update(deps.db, 'products', { photo_path: null }, (q) => q.eq('id', productId).eq('user_id', auth.userId));
  if (!rows[0]) throw err.notFound('product');
  await discard(deps, product.photo_path, auth.userId);
  return { product: productView(rows[0]) };
}

/**
 * Sweeps abandoned product-photo uploads older than `graceSeconds` that are
 * not referenced by any product (`products.photo_path`). Never deletes an object
 * that is still referenced (active or archived) or newer than the grace window.
 */
async function sweepAbandonedPhotos(deps, { graceSeconds = 3600, limit = 100 } = {}) {
  const summary = { scanned: 0, deleted: 0, kept: 0, errors: 0 };
  if (!deps.storage || typeof deps.storage.list !== 'function') return summary;
  const cutoffMs = deps.now().getTime() - graceSeconds * 1000;
  let objects;
  try {
    objects = await deps.storage.list(PHOTO_BUCKET, '', { limit, offset: 0 });
  } catch (e) {
    log('error', 'photo sweep list failed', { error: e && e.message });
    summary.errors += 1;
    return summary;
  }
  const candidates = [];
  for (const obj of objects || []) {
    if (!obj || !obj.name) continue;
    summary.scanned += 1;
    const parsed = parsePhotoPath(obj.name);
    if (!parsed) {
      summary.kept += 1;
      continue;
    }
    const tsRaw = obj.created_at || obj.updated_at;
    const tsMs = tsRaw ? Date.parse(tsRaw) : NaN;
    if (!Number.isFinite(tsMs) || tsMs > cutoffMs) {
      summary.kept += 1;
      continue;
    }
    candidates.push(obj.name);
  }
  if (!candidates.length) return summary;
  const referenced = new Set();
  for (let i = 0; i < candidates.length; i += 50) {
    const chunk = candidates.slice(i, i + 50);
    const rows = await db.select(deps.db, 'products', 'photo_path', (q) => q.in('photo_path', chunk).limit(chunk.length));
    for (const r of rows) {
      if (r.photo_path) referenced.add(r.photo_path);
    }
  }
  for (const path of candidates) {
    if (referenced.has(path)) {
      summary.kept += 1;
      continue;
    }
    try {
      await deps.storage.remove(PHOTO_BUCKET, path);
      summary.deleted += 1;
    } catch (e) {
      summary.errors += 1;
      log('error', 'abandoned photo delete failed', { path, error: e && e.message });
    }
  }
  return summary;
}

module.exports = { preparePhotoUpload, attachPhoto, removePhoto, sweepAbandonedPhotos };
