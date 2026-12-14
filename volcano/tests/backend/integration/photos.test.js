'use strict';

// Product photo flow (contract §4.1) over the real migrated schema, the real
// handler wrapper and a policy-faithful fake bucket (support/fake-storage.js).
// Focus: per-merchant isolation of paths, references and cleanup.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { startDb, makeDeps, rpcEvent, newUser, parse } = require('../support/harness');
const { createFakeStorage, JPEG, PNG, HEIC, TEXT } = require('../support/fake-storage');
const { userHandler } = require('../../../functions/_shared/backend/http');
const merchant = require('../../../functions/_shared/backend/services/merchant');
const catalog = require('../../../functions/_shared/backend/services/catalog');
const photos = require('../../../functions/_shared/backend/services/photos');

const B = 'product-photos';
const MAX = 5 * 1024 * 1024;

let env;
test.before(async () => { env = await startDb(); });
test.after(async () => { if (env) await env.stop(); });

function api(deps) {
  const wrap = (name, fn) => {
    const h = userHandler(name, fn, { getDeps: () => deps });
    return async (userId, payload) => parse(await h(userId ? rpcEvent(userId, payload) : payload));
  };
  return {
    profile: wrap('merchant-profile-upsert', merchant.upsertProfile),
    plist: wrap('products-list', catalog.listProducts),
    pupsert: wrap('products-upsert', catalog.upsertProduct),
    parchive: wrap('products-archive', catalog.archiveProduct),
    prepare: wrap('product-photo-prepare', photos.preparePhotoUpload),
    attach: wrap('product-photo-attach', photos.attachPhoto),
    remove: wrap('product-photo-remove', photos.removePhoto),
  };
}

function world() {
  const storage = createFakeStorage();
  const deps = makeDeps(env.pool, { pey: null, storage });
  return { storage, deps, a: api(deps) };
}

async function merchantWithProduct(a, name = 'Taco') {
  const user = newUser();
  assert.equal((await a.profile(user, { fullName: 'Ana López', businessName: 'Tacos Ana', phoneE164: '+525512345678', email: 'a@example.com' })).status, 200);
  const r = await a.pupsert(user, { id: null, name, priceCents: 2500, icon: 'taco' });
  assert.equal(r.status, 200);
  return { user, productId: r.body.product.id };
}

/** prepare → app upload with its own token → attach. */
async function upload(w, user, productId, { type = 'image/jpeg', bytes = JPEG() } = {}) {
  const prep = await w.a.prepare(user, { productId, contentType: type, sizeBytes: bytes.length });
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const up = w.storage.userUpload(user, prep.body.upload.bucket, prep.body.upload.path, bytes, type);
  assert.equal(up.status, 201);
  return prep.body.upload;
}

test('prepare returns a server-chosen, merchant- and product-bound private upload target', async () => {
  const w = world();
  const { user, productId } = await merchantWithProduct(w.a);
  for (const [type, ext] of [['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/heic', 'heic']]) {
    const r = await w.a.prepare(user, { productId, contentType: type, sizeBytes: 1000 });
    assert.equal(r.status, 200);
    const u = r.body.upload;
    assert.equal(u.bucket, B);
    assert.match(u.path, new RegExp(`^${user}/products/${productId}/[0-9a-f-]{36}\\.${ext}$`));
    assert.equal(u.url, `https://api.volcano.test/storage/${B}/${u.path}`);
    assert.equal(u.method, 'POST');
    assert.equal(u.formField, 'file');
    assert.equal(u.maxBytes, MAX);
    assert.equal(u.auth, 'user_access_token');
    assert.ok(!JSON.stringify(r.body).match(/service|secret|eyJ/i), 'no credentials in the response');
  }
  const two = await Promise.all([1, 2].map(() => w.a.prepare(user, { productId, contentType: 'image/png', sizeBytes: 1 })));
  assert.notEqual(two[0].body.upload.path, two[1].body.upload.path, 'every upload gets a fresh path (no overwrite)');
});

test('prepare validation: MIME allow-list, 5 MiB limit, product must be the caller’s and active', async () => {
  const w = world();
  const { user, productId } = await merchantWithProduct(w.a);
  const bad = async (payload) => (await w.a.prepare(user, { productId, contentType: 'image/jpeg', sizeBytes: 10, ...payload }));
  for (const contentType of ['image/gif', 'image/svg+xml', 'application/pdf', 'text/html', 'IMAGE/JPEG']) {
    const r = await bad({ contentType });
    assert.equal(r.status, 400, contentType);
    assert.ok(r.body.error.details.fields.contentType);
  }
  assert.equal((await bad({ sizeBytes: MAX + 1 })).status, 400);
  assert.equal((await bad({ sizeBytes: 0 })).status, 400);
  assert.equal((await bad({ sizeBytes: MAX })).status, 200);
  assert.equal((await bad({ productId: 'nope' })).status, 400);
  assert.equal((await bad({ productId: crypto.randomUUID() })).status, 404);

  const other = await merchantWithProduct(w.a);
  const cross = await bad({ productId: other.productId });
  assert.equal(cross.status, 404, 'another merchant’s product is indistinguishable from missing');

  await w.a.parchive(user, { id: productId, archived: true });
  assert.equal((await bad({})).body.error.code, 'PRODUCT_UNAVAILABLE');
  assert.equal((await w.a.prepare(null, { productId, contentType: 'image/jpeg', sizeBytes: 1 })).status, 401);
});

test('happy path: upload → attach references the photo; list shows it; replace deletes the old object; remove clears', async () => {
  const w = world();
  const { user, productId } = await merchantWithProduct(w.a);
  const first = await upload(w, user, productId);
  const att = await w.a.attach(user, { productId, path: first.path });
  assert.equal(att.status, 200, JSON.stringify(att.body));
  assert.equal(att.body.product.photoPath, first.path);
  assert.equal((await w.a.plist(user, {})).body.products[0].photoPath, first.path);
  assert.equal(w.storage.userDownload(user, B, first.path).status, 200, 'owner can download with own token');

  // Idempotent replay.
  const again = await w.a.attach(user, { productId, path: first.path });
  assert.equal(again.status, 200);
  assert.ok(w.storage.has(B, first.path));

  // Replace with PNG and HEIC: previous objects are deleted.
  const second = await upload(w, user, productId, { type: 'image/png', bytes: PNG() });
  assert.equal((await w.a.attach(user, { productId, path: second.path })).body.product.photoPath, second.path);
  assert.ok(!w.storage.has(B, first.path), 'replaced object deleted');
  const third = await upload(w, user, productId, { type: 'image/heic', bytes: HEIC() });
  assert.equal((await w.a.attach(user, { productId, path: third.path })).status, 200);
  assert.ok(!w.storage.has(B, second.path));

  // products-upsert keeps the photo when photoPath is absent, null, or unchanged.
  const base = { id: productId, name: 'Taco 2', priceCents: 2600, icon: 'taco' };
  assert.equal((await w.a.pupsert(user, base)).body.product.photoPath, third.path);
  assert.equal((await w.a.pupsert(user, { ...base, photoPath: null })).body.product.photoPath, third.path);
  assert.equal((await w.a.pupsert(user, { ...base, photoPath: third.path })).body.product.photoPath, third.path);

  const rm = await w.a.remove(user, { productId });
  assert.equal(rm.status, 200);
  assert.equal(rm.body.product.photoPath, null);
  assert.ok(!w.storage.has(B, third.path), 'removed object deleted');
  assert.equal((await w.a.remove(user, { productId })).status, 200, 'remove is idempotent');
});

test('isolation: merchant B can neither upload into, attach, reference, read nor delete merchant A’s photos', async () => {
  const w = world();
  const A = await merchantWithProduct(w.a, 'A taco');
  const Bm = await merchantWithProduct(w.a, 'B taco');
  const aUp = await upload(w, A.user, A.productId);
  assert.equal((await w.a.attach(A.user, { productId: A.productId, path: aUp.path })).status, 200);

  // Bucket policy: B's token cannot write/read/delete under A's prefix.
  assert.equal(w.storage.userUpload(Bm.user, B, `${A.user}/products/${A.productId}/${crypto.randomUUID()}.jpg`, JPEG(), 'image/jpeg').status, 403);
  assert.equal(w.storage.userDownload(Bm.user, B, aUp.path).status, 403);
  assert.equal(w.storage.userDelete(Bm.user, B, aUp.path).status, 403);

  // Backend: B attaching A's object to B's product, or to A's product, is refused.
  const toOwn = await w.a.attach(Bm.user, { productId: Bm.productId, path: aUp.path });
  assert.equal(toOwn.status, 400);
  const toA = await w.a.attach(Bm.user, { productId: A.productId, path: aUp.path });
  assert.equal(toA.status, 400, 'path not under caller id is rejected before any lookup');
  const ownPathForeignProduct = `${Bm.user}/products/${A.productId}/${crypto.randomUUID()}.jpg`;
  w.storage.userUpload(Bm.user, B, ownPathForeignProduct, JPEG(), 'image/jpeg');
  assert.equal((await w.a.attach(Bm.user, { productId: A.productId, path: ownPathForeignProduct })).status, 404);
  // B's photo for product A' path cannot be attached to B's own product either (product id is in the path).
  assert.equal((await w.a.attach(Bm.user, { productId: Bm.productId, path: ownPathForeignProduct })).status, 400);

  // products-upsert cannot smuggle a reference to someone else's (or any unverified) path.
  const smuggle = await w.a.pupsert(Bm.user, { id: Bm.productId, name: 'x', priceCents: 1, icon: 'bag', photoPath: aUp.path });
  assert.equal(smuggle.status, 400);
  const unverified = `${Bm.user}/products/${Bm.productId}/${crypto.randomUUID()}.jpg`;
  const smuggle2 = await w.a.pupsert(Bm.user, { id: Bm.productId, name: 'x', priceCents: 1, icon: 'bag', photoPath: unverified });
  assert.equal(smuggle2.status, 400);
  assert.equal(smuggle2.body.error.details.fields.photoPath, 'use product-photo-attach');
  const onCreate = await w.a.pupsert(Bm.user, { id: null, name: 'x', priceCents: 1, icon: 'bag', photoPath: unverified });
  assert.equal(onCreate.status, 400);
  // Cross-tenant upsert of A's product is a plain 404 (no existence oracle).
  assert.equal((await w.a.pupsert(Bm.user, { id: A.productId, name: 'x', priceCents: 1, icon: 'bag' })).status, 404);

  // B's remove on A's product → 404 and A's object survives.
  assert.equal((await w.a.remove(Bm.user, { productId: A.productId })).status, 404);
  assert.ok(w.storage.has(B, aUp.path));
  const aList = (await w.a.plist(A.user, {})).body.products;
  assert.equal(aList[0].photoPath, aUp.path);
  const bList = (await w.a.plist(Bm.user, {})).body.products;
  assert.ok(bList.every((p) => p.photoPath === null));

  // A replacing its photo never deletes anything outside A's prefix.
  const aUp2 = await upload(w, A.user, A.productId, { type: 'image/png', bytes: PNG() });
  await w.a.attach(A.user, { productId: A.productId, path: aUp2.path });
  assert.ok(w.storage.has(B, ownPathForeignProduct), 'B object untouched');
});

test('attach verification: missing, wrong content, wrong stored type, oversize, public, foreign owner, malformed paths', async () => {
  const w = world();
  const { user, productId } = await merchantWithProduct(w.a);
  const pathFor = (ext) => `${user}/products/${productId}/${crypto.randomUUID()}.${ext}`;

  // Not uploaded yet.
  const missing = await w.a.attach(user, { productId, path: pathFor('jpg') });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.details.resource, 'photo');

  // A shell script uploaded as image/jpeg passes the bucket but fails magic-byte sniffing, and is deleted.
  const p1 = pathFor('jpg');
  assert.equal(w.storage.userUpload(user, B, p1, TEXT(), 'image/jpeg').status, 201);
  const sniff = await w.a.attach(user, { productId, path: p1 });
  assert.equal(sniff.status, 400);
  assert.match(sniff.body.error.details.fields.path, /not the declared image type/);
  assert.ok(!w.storage.has(B, p1), 'rejected upload cleaned up');

  // PNG bytes stored under a .jpg path.
  const p2 = pathFor('jpg');
  w.storage.userUpload(user, B, p2, PNG(), 'image/jpeg');
  assert.equal((await w.a.attach(user, { productId, path: p2 })).status, 400);
  // Stored MIME differs from the extension.
  const p3 = pathFor('png');
  w.storage.userUpload(user, B, p3, PNG(), 'image/jpeg');
  assert.match((await w.a.attach(user, { productId, path: p3 })).body.error.details.fields.path, /stored type/);

  // Public object (owner flipped visibility) is refused.
  const p4 = pathFor('jpg');
  w.storage.userUpload(user, B, p4, JPEG(), 'image/jpeg', { asPublic: true });
  assert.match((await w.a.attach(user, { productId, path: p4 })).body.error.details.fields.path, /private/);

  // Oversize (bucket limit is the first gate; the backend re-checks stored size).
  assert.equal(w.storage.userUpload(user, B, pathFor('jpg'), JPEG(MAX + 1), 'image/jpeg').status, 400);
  const p5 = pathFor('jpg');
  w.storage.plant(B, p5, JPEG(16), 'image/jpeg', { size: MAX + 1, owner_id: user });
  assert.match((await w.a.attach(user, { productId, path: p5 })).body.error.details.fields.path, /max/);

  // Object under my prefix whose recorded owner is someone else is refused and NOT deleted.
  const p6 = pathFor('jpg');
  w.storage.plant(B, p6, JPEG(), 'image/jpeg', { owner_id: crypto.randomUUID() });
  assert.match((await w.a.attach(user, { productId, path: p6 })).body.error.details.fields.path, /not uploaded by you/);
  assert.ok(w.storage.has(B, p6));

  // Malformed / traversal / wrong-shape paths never reach storage.
  const before = w.storage.calls.stat;
  for (const path of [
    `${user}/products/${productId}/../x.jpg`,
    `${user}/${productId}/${crypto.randomUUID()}.jpg`,
    `${user}/products/${productId}/${crypto.randomUUID()}.gif`,
    `${user.toUpperCase()}/products/${productId}/${crypto.randomUUID()}.jpg`,
    `/${user}/products/${productId}/${crypto.randomUUID()}.jpg`,
    `${user}/products/${productId}/${crypto.randomUUID()}.jpg?x=1`,
    '',
  ]) {
    assert.equal((await w.a.attach(user, { productId, path })).status, 400, path);
  }
  assert.equal(w.storage.calls.stat, before, 'no storage lookups for invalid paths');

  // Storage outage → 503 retryable, product unchanged.
  const ok = await upload(w, user, productId);
  w.storage.failNextServiceCall();
  const down = await w.a.attach(user, { productId, path: ok.path });
  assert.equal(down.status, 503);
  assert.equal(down.body.error.code, 'STORAGE_UNAVAILABLE');
  assert.equal(down.body.error.retryable, true);
  assert.equal((await w.a.plist(user, {})).body.products[0].photoPath, null);
  assert.equal((await w.a.attach(user, { productId, path: ok.path })).status, 200, 'retry after outage succeeds');
});

test('archived products: cannot attach new photos, can still remove', async () => {
  const w = world();
  const { user, productId } = await merchantWithProduct(w.a);
  const up = await upload(w, user, productId);
  await w.a.attach(user, { productId, path: up.path });
  const up2 = await upload(w, user, productId, { type: 'image/png', bytes: PNG() });
  await w.a.parchive(user, { id: productId, archived: true });
  assert.equal((await w.a.attach(user, { productId, path: up2.path })).body.error.code, 'PRODUCT_UNAVAILABLE');
  const rm = await w.a.remove(user, { productId });
  assert.equal(rm.status, 200);
  assert.equal(rm.body.product.photoPath, null);
  assert.ok(!w.storage.has(B, up.path));
});
