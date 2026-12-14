'use strict';

/**
 * Product photo storage rules (contract §4.1) and the service-side storage
 * adapter used to VERIFY what a merchant uploaded.
 *
 * Who writes bytes: the app uploads directly to Volcano Storage with the
 * merchant's own user access token. The private `product-photos` bucket's
 * owner-prefix policies (volcano-config.yaml) only allow a user to read/write
 * objects whose first path segment is their own user id, and the bucket
 * itself enforces the 5 MiB limit and the MIME allow-list.
 *
 * What the backend adds: a server-chosen, merchant- and product-bound path;
 * verification (existence, size, declared MIME, magic bytes, owner, private)
 * before a path is ever referenced from `products.photo_path`; and cleanup of
 * replaced/removed objects. The service key never leaves the function.
 */

const crypto = require('crypto');

const PHOTO_BUCKET = 'product-photos';
const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // must equal the bucket's file_size_limit (5242880)
const PHOTO_TYPES = Object.freeze({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic' });
const SNIFF_BYTES = 32;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PHOTO_PATH_RE = new RegExp(`^(${UUID})/products/(${UUID})/(${UUID})\\.(jpg|png|heic)$`);

/** `{userId}/products/{productId}/{uploadId}.{ext}` — all lower-case UUIDs. */
function buildPhotoPath(userId, productId, contentType, uploadId = crypto.randomUUID()) {
  const ext = PHOTO_TYPES[contentType];
  if (!ext) throw new Error(`unsupported content type ${contentType}`);
  return `${userId.toLowerCase()}/products/${productId.toLowerCase()}/${uploadId.toLowerCase()}.${ext}`;
}

/** Parses a product photo path; null when it is not exactly our shape. */
function parsePhotoPath(path) {
  if (typeof path !== 'string') return null;
  const m = PHOTO_PATH_RE.exec(path);
  if (!m) return null;
  const contentType = Object.keys(PHOTO_TYPES).find((t) => PHOTO_TYPES[t] === m[4]);
  return { userId: m[1], productId: m[2], uploadId: m[3], ext: m[4], contentType };
}

/** True when `path` is a photo path owned by `userId` for `productId`. */
function isOwnedPhotoPath(path, userId, productId) {
  const p = parsePhotoPath(path);
  return Boolean(p && p.userId === userId.toLowerCase() && p.productId === productId.toLowerCase());
}

// HEVC-coded HEIF brands. Generic `mif1`/`msf1` alone are not enough: AVIF
// files also declare them, and AVIF is not an allowed type.
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx']);

/**
 * Detects the image type from the first bytes. Returns a MIME type from
 * PHOTO_TYPES or null. The bucket trusts the client's declared Content-Type,
 * so this is what stops a non-image renamed `.png` from being referenced.
 * @param {Uint8Array} b
 */
function sniffImageType(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((v, i) => b[i] === v)) return 'image/png';
  const ascii = (from, to) => String.fromCharCode(...b.slice(from, to));
  if (ascii(4, 8) === 'ftyp') {
    const major = ascii(8, 12);
    if (major === 'avif' || major === 'avis') return null;
    if (HEIC_BRANDS.has(major)) return 'image/heic';
    // Compatible brands follow the 4-byte minor version (offset 16).
    const boxSize = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    const end = Math.min(b.length, boxSize >= 16 ? boxSize : b.length);
    const compat = [];
    for (let i = 16; i + 4 <= end; i += 4) compat.push(ascii(i, i + 4));
    if (compat.includes('avif') || compat.includes('avis')) return null;
    if ((major === 'mif1' || major === 'msf1') && compat.some((x) => HEIC_BRANDS.has(x))) return 'image/heic';
  }
  return null;
}

/**
 * Service-key storage adapter over the Volcano SDK (`volcano.storage.from`).
 * Tests replace it with tests/backend/support/fake-storage.js, which has the
 * same three methods.
 * @param {any} volcano VolcanoAuth constructed with the service key
 */
function createServiceStorage(volcano) {
  const bucket = (name) => volcano.storage.from(name);
  return {
    /** Lists objects in a bucket under `prefix`. */
    async list(bucketName, prefix = '', { limit = 100, offset = 0 } = {}) {
      const { data, error } = await bucket(bucketName).list(prefix, { limit, offset });
      if (error) throw new Error(`storage list failed: ${error.message}`);
      return data || [];
    },
    /** Object metadata `{ name, size, mime_type, owner_id, is_public }` or null. */
    async stat(bucketName, path) {
      const { data, error } = await bucket(bucketName).list(path, { limit: 20 });
      if (error) throw new Error(`storage list failed: ${error.message}`);
      return (data || []).find((o) => o && o.name === path) || null;
    },
    /** First `n` bytes of the object as a Uint8Array. */
    async head(bucketName, path, n = SNIFF_BYTES) {
      const { data, error } = await bucket(bucketName).download(path, { range: `bytes=0-${n - 1}` });
      if (error) throw new Error(`storage download failed: ${error.message}`);
      return new Uint8Array(await data.arrayBuffer()).slice(0, n);
    },
    /** Deletes one object; missing objects are not an error. */
    async remove(bucketName, path) {
      const { error } = await bucket(bucketName).remove(path);
      if (error && !/not found/i.test(error.message || '')) throw new Error(`storage delete failed: ${error.message}`);
    },
  };
}

module.exports = {
  PHOTO_BUCKET,
  MAX_PHOTO_BYTES,
  PHOTO_TYPES,
  SNIFF_BYTES,
  buildPhotoPath,
  parsePhotoPath,
  isOwnedPhotoPath,
  sniffImageType,
  createServiceStorage,
};
