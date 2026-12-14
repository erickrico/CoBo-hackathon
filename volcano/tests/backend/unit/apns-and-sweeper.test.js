'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
// APNs sender coverage is consolidated in apns.test.js (per-device delivery contract).
const { sweepAbandonedPhotos } = require('../../../functions/_shared/backend/services/photos');
const { createFakeStorage, JPEG } = require('../support/fake-storage');

test('sweepAbandonedPhotos deletes only unreferenced objects older than grace window', async () => {
  const storage = createFakeStorage();
  const uid = '11111111-1111-4111-8111-111111111111';
  const pid1 = '22222222-2222-4222-8222-222222222222';
  const pid2 = '33333333-3333-4333-8333-333333333333';
  const oldIso = '2026-11-30T10:00:00.000Z';
  const recentIso = '2026-11-30T11:55:00.000Z';

  const abandonedPath = `${uid}/products/${pid1}/44444444-4444-4444-8444-444444444444.jpg`;
  const referencedPath = `${uid}/products/${pid2}/55555555-5555-4555-8555-555555555555.jpg`;
  const recentPath = `${uid}/products/${pid1}/66666666-6666-4666-8666-666666666666.jpg`;

  storage.plant('product-photos', abandonedPath, JPEG(), 'image/jpeg', { created_at: oldIso });
  storage.plant('product-photos', referencedPath, JPEG(), 'image/jpeg', { created_at: oldIso });
  storage.plant('product-photos', recentPath, JPEG(), 'image/jpeg', { created_at: recentIso });
  storage.plant('product-photos', 'unrelated/readme.txt', new Uint8Array([1, 2, 3]), 'text/plain', { created_at: oldIso });

  // Minimal fake db matching db.select(deps.db, 'products', 'photo_path', cb)
  const fakeDb = {
    from(table) {
      assert.equal(table, 'products');
      return {
        select() { return this; },
        in() { return this; },
        limit() { return Promise.resolve({ data: [{ photo_path: referencedPath }], error: null }); },
      };
    },
  };

  const res = await sweepAbandonedPhotos(
    { db: fakeDb, storage, now: () => new Date('2026-11-30T12:00:00.000Z') },
    { graceSeconds: 3600 },
  );
  assert.equal(res.scanned, 4);
  assert.equal(res.deleted, 1);
  assert.equal(res.kept, 3);
  assert.equal(res.errors, 0);
  assert.equal(storage.has('product-photos', abandonedPath), false);
  assert.equal(storage.has('product-photos', referencedPath), true);
  assert.equal(storage.has('product-photos', recentPath), true);
  assert.equal(storage.has('product-photos', 'unrelated/readme.txt'), true);
});
