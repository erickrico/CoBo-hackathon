'use strict';

/**
 * In-memory stand-in for the `product-photos` bucket. It models what Volcano
 * enforces for a USER-token request (the app's direct upload), using the same
 * rules as volcano-config.yaml: bucket MIME allow-list, 5 MiB file_size_limit,
 * and owner-prefix policies `split_part(name,'/',1) = auth.uid()` for
 * SELECT/INSERT/UPDATE/DELETE. The service side (`stat`/`head`/`remove`) is the
 * interface of `createServiceStorage` and bypasses policies, like the service key.
 * The real bucket policies are checked by tests/runtime/storage-photos.mjs.
 */

const BUCKET = { name: 'product-photos', fileSizeLimit: 5242880, mime: ['image/jpeg', 'image/png', 'image/heic'] };

function createFakeStorage() {
  const objects = new Map(); // `${bucket}/${path}` → { name, size, mime_type, owner_id, is_public, bytes }
  const calls = { stat: 0, head: 0, remove: 0 };
  const k = (b, p) => `${b}/${p}`;
  const policy = (uid, path) => Boolean(uid) && path.split('/')[0] === uid;
  let failNext = null;

  function check(bucket) {
    if (bucket !== BUCKET.name) throw Object.assign(new Error('Bucket not found'), { status: 404 });
  }

  return {
    objects,
    calls,
    /** Makes the next service call throw (simulates a storage outage). */
    failNextServiceCall(msg = 'storage down') { failNext = msg; },

    /** App-side upload with a user token. Returns an HTTP-like status. */
    userUpload(uid, bucket, path, bytes, contentType, { asPublic = false } = {}) {
      check(bucket);
      if (!policy(uid, path)) return { status: 403 };
      if (!BUCKET.mime.includes(contentType)) return { status: 400, reason: 'mime' };
      if (bytes.length > BUCKET.fileSizeLimit) return { status: 400, reason: 'size' };
      objects.set(k(bucket, path), { name: path, size: bytes.length, mime_type: contentType, owner_id: uid, is_public: asPublic, created_at: new Date().toISOString(), bytes: Uint8Array.from(bytes) });
      return { status: 201 };
    },
    userDownload(uid, bucket, path) {
      check(bucket);
      const o = objects.get(k(bucket, path));
      if (!o) return { status: 404 };
      if (!policy(uid, path) && !o.is_public) return { status: 403 };
      return { status: 200, bytes: o.bytes };
    },
    userDelete(uid, bucket, path) {
      check(bucket);
      if (!policy(uid, path)) return { status: 403 };
      return { status: objects.delete(k(bucket, path)) ? 200 : 404 };
    },
    /** Test-only: plant an object as if written by the service (owner_id null). */
    plant(bucket, path, bytes, contentType, extra = {}) {
      objects.set(k(bucket, path), { name: path, size: bytes.length, mime_type: contentType, owner_id: null, is_public: false, bytes: Uint8Array.from(bytes), ...extra });
    },
    has: (bucket, path) => objects.has(k(bucket, path)),

    // ---- service interface (createServiceStorage) ----
    async list(bucket, prefix = '', { limit = 100, offset = 0 } = {}) {
      check(bucket);
      const prefixKey = `${bucket}/${prefix}`;
      const matched = [];
      for (const [key, o] of objects.entries()) {
        if (key.startsWith(prefixKey)) {
          const { bytes, ...meta } = o;
          void bytes;
          matched.push({ ...meta });
        }
      }
      return matched.slice(offset, offset + limit);
    },
    async stat(bucket, path) {
      calls.stat += 1;
      if (failNext) { const m = failNext; failNext = null; throw new Error(m); }
      check(bucket);
      const o = objects.get(k(bucket, path));
      if (!o) return null;
      const { bytes, ...meta } = o;
      void bytes;
      return { ...meta };
    },
    async head(bucket, path, n = 32) {
      calls.head += 1;
      check(bucket);
      const o = objects.get(k(bucket, path));
      if (!o) throw new Error('File not found');
      return o.bytes.slice(0, n);
    },
    async remove(bucket, path) {
      calls.remove += 1;
      check(bucket);
      objects.delete(k(bucket, path));
    },
  };
}

const JPEG = (n = 2048) => { const b = new Uint8Array(n); b.set([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]); return b; };
const PNG = (n = 2048) => { const b = new Uint8Array(n); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]); return b; };
const HEIC = (n = 2048) => {
  const b = new Uint8Array(n);
  b.set([0, 0, 0, 0x18]);
  b.set([...Buffer.from('ftypheic')], 4);
  b.set([0, 0, 0, 0], 12);
  b.set([...Buffer.from('mif1heic')], 16);
  return b;
};
const TEXT = (n = 2048) => new Uint8Array(Buffer.from('#!/bin/sh\necho not an image\n'.padEnd(n, ' ')));

module.exports = { createFakeStorage, JPEG, PNG, HEIC, TEXT };
