// Product photo runtime validation against a Volcano target (raw HTTP, like the iOS app).
//
// Part 1 (bucket only, needs no CoBo deploy): the REAL `product-photos` bucket
// policies and limits with two user tokens.
// Part 2 (only when COBO_PHOTO_FUNCTIONS=1, after the three product-photo-*
// functions are deployed): prepare → upload → attach → cross-tenant → remove.
//
// Env: VOLCANO_API_URL, VOLCANO_ANON_KEY (public), optional COBO_PHOTO_FUNCTIONS=1.
// Creates two test identities (anonymous if enabled, else
// cobo-validation-photos-*@example.com), deletes every object it uploads, and
// prints the user ids so they can be removed afterwards (users cannot delete
// themselves through the public auth API). Never prints tokens or keys.
import crypto from 'node:crypto';

const API = process.env.VOLCANO_API_URL;
const ANON = process.env.VOLCANO_ANON_KEY;
const FUNCTIONS = process.env.COBO_PHOTO_FUNCTIONS === '1';
const BUCKET = 'product-photos';
const MAX = 5 * 1024 * 1024;
if (!API || !ANON) { console.error('set VOLCANO_API_URL and VOLCANO_ANON_KEY'); process.exit(2); }

const results = [];
const redact = (t) => String(t)
  .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<jwt>')
  .replace(/\b(sk|ak)-[A-Za-z0-9_.-]{8,}/g, '<key>')
  .replace(/"(access_token|refresh_token|token|password)"\s*:\s*"[^"]*"/g, '"$1":"<redacted>"');
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${redact(detail)}` : ''}`);
};

async function http(method, path, { token, json, form, headers = {} } = {}) {
  const h = { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  let body;
  if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(API + path, { method, headers: h, body });
  const buf = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder().decode(buf.slice(0, 2000));
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* binary or not json */ }
  return { status: res.status, json: parsed, text, bytes: buf };
}
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
const upload = (token, path, bytes, type) => {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), path.split('/').pop());
  return http('POST', `/storage/${BUCKET}/${enc(path)}`, { token, form });
};
const download = (token, path) => http('GET', `/storage/${BUCKET}/${enc(path)}`, { token });
const del = (token, path) => http('DELETE', `/storage/${BUCKET}/${enc(path)}`, { token });
const list = (token, prefix) => http('GET', `/storage/${BUCKET}?prefix=${encodeURIComponent(prefix)}&limit=50`, { token });
const invoke = (name, token, payload = {}) => http('POST', `/functions/${name}/invoke`, { token, json: { payload } });

async function identity(tag) {
  const anon = await http('POST', '/auth/signup-anonymous', { token: ANON, json: { user_metadata: { purpose: 'cobo-validation' } } });
  if (anon.json?.access_token) return { kind: 'anonymous', token: anon.json.access_token, id: anon.json.user?.id };
  const email = `cobo-validation-photos-${tag}-${crypto.randomBytes(5).toString('hex')}@example.com`;
  const password = `CoBo-${crypto.randomBytes(16).toString('hex')}`;
  await http('POST', '/auth/signup', { token: ANON, json: { email, password, user_metadata: { purpose: 'cobo-validation' } } });
  const si = await http('POST', '/auth/signin', { token: ANON, json: { email, password } });
  return { kind: 'password', email, token: si.json?.access_token, id: si.json?.user?.id };
}

const JPEG = (n = 4096) => { const b = new Uint8Array(n); b.set([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]); return b; };
const PNG = (n = 4096) => { const b = new Uint8Array(n); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]); return b; };

const A = await identity('a');
const B = await identity('b');
check('two test identities', A.token && B.token, `${A.kind} ${A.id ?? '-'} / ${B.kind} ${B.id ?? '-'}`);
if (!A.token || !B.token) process.exit(1);
const cleanup = [];

// ---------------- Part 1: real bucket policies ----------------
const pA = `${A.id}/products/${crypto.randomUUID()}/${crypto.randomUUID()}.jpg`;
let r = await upload(A.token, pA, JPEG(), 'image/jpeg');
check('A uploads under own prefix (user token)', r.status === 201 || r.status === 200, `status ${r.status} ${r.text.slice(0, 160)}`);
if (r.status < 300) cleanup.push([A.token, pA]);
check('stored object private, owner = A', r.json?.is_public === false && (!r.json?.owner_id || r.json.owner_id === A.id), JSON.stringify({ is_public: r.json?.is_public, owner: r.json?.owner_id === A.id }));

r = await download(A.token, pA);
check('A downloads own photo', r.status === 200 && r.bytes[0] === 0xff, `status ${r.status}`);
r = await download(B.token, pA);
check('B cannot download A photo', r.status === 403 || r.status === 404, `status ${r.status}`);
r = await download(ANON, pA);
check('anon key cannot download private photo', r.status === 401 || r.status === 403 || r.status === 404, `status ${r.status}`);
r = await http('GET', `/storage/${BUCKET}/${enc(pA)}`);
check('no credential cannot download', r.status === 401 || r.status === 403, `status ${r.status}`);
r = await list(B.token, `${A.id}/`);
check('B lists nothing under A prefix', r.status === 403 || (r.status === 200 && (r.json?.objects || []).length === 0), `status ${r.status} n=${(r.json?.objects || []).length}`);
r = await list(A.token, `${A.id}/`);
check('A lists own objects', r.status === 200 && (r.json?.objects || []).some((o) => o.name === pA), `status ${r.status}`);

const intoA = `${A.id}/products/${crypto.randomUUID()}/${crypto.randomUUID()}.jpg`;
r = await upload(B.token, intoA, JPEG(), 'image/jpeg');
check('B cannot upload into A prefix', r.status === 403, `status ${r.status}`);
if (r.status < 300) cleanup.push([B.token, intoA]);
r = await upload(B.token, `products/${crypto.randomUUID()}.jpg`, JPEG(), 'image/jpeg');
check('upload outside any user prefix refused', r.status === 403, `status ${r.status}`);
r = await del(B.token, pA);
check('B cannot delete A photo', r.status === 403 || r.status === 404, `status ${r.status}`);
r = await http('PATCH', `/storage/${BUCKET}/${enc(pA)}/visibility`, { token: B.token, json: { is_public: true } });
check('B cannot make A photo public', r.status === 403 || r.status === 404, `status ${r.status}`);
r = await download(A.token, pA);
check('A photo intact after B attempts', r.status === 200, `status ${r.status}`);

const gif = `${A.id}/products/x/${crypto.randomUUID()}.gif`;
r = await upload(A.token, gif, new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]), 'image/gif');
check('bucket refuses image/gif', r.status === 400 || r.status === 415, `status ${r.status}`);
if (r.status < 300) cleanup.push([A.token, gif]);
const big = `${A.id}/products/x/${crypto.randomUUID()}.jpg`;
r = await upload(A.token, big, JPEG(MAX + 1), 'image/jpeg');
check('bucket refuses > 5 MiB', r.status === 400 || r.status === 413, `status ${r.status}`);
if (r.status < 300) cleanup.push([A.token, big]);

// ---------------- Part 2: CoBo functions ----------------
if (FUNCTIONS) {
  // The merchant email must be the signed-in account's email (contract §3).
  const profile = { fullName: 'Prueba Fotos', businessName: 'Fotos Demo', phoneE164: '+525500000000' };
  for (const u of [A, B]) await invoke('merchant-profile-upsert', u.token, profile);
  const prodA = (await invoke('products-upsert', A.token, { id: null, name: 'Foto A', priceCents: 100, icon: 'bag' })).json?.product?.id;
  const prodB = (await invoke('products-upsert', B.token, { id: null, name: 'Foto B', priceCents: 100, icon: 'bag' })).json?.product?.id;
  check('products created', prodA && prodB);

  r = await invoke('product-photo-prepare', A.token, { productId: prodA, contentType: 'image/png', sizeBytes: 4096 });
  const up = r.json?.upload;
  check('prepare returns bound path + API upload URL', r.status === 200 && up?.path?.startsWith(`${A.id}/products/${prodA}/`) && up?.url === `${API}/storage/${BUCKET}/${enc(up.path)}`, `status ${r.status} ${r.text.slice(0, 200)}`);
  check('prepare response carries no credential', !/eyJ|sk-|service/i.test(r.text));
  r = await invoke('product-photo-prepare', B.token, { productId: prodA, contentType: 'image/png', sizeBytes: 4096 });
  check('B cannot prepare for A product', r.status === 404, `status ${r.status}`);
  r = await invoke('product-photo-prepare', A.token, { productId: prodA, contentType: 'image/gif', sizeBytes: 10 });
  check('prepare refuses gif', r.status === 400, `status ${r.status}`);

  if (up) {
    r = await upload(A.token, up.path, PNG(), 'image/png');
    check('A uploads to prepared path', r.status < 300, `status ${r.status}`);
    cleanup.push([A.token, up.path]);
    r = await invoke('product-photo-attach', B.token, { productId: prodB, path: up.path });
    check('B cannot attach A object', r.status === 400, `status ${r.status}`);
    r = await invoke('product-photo-attach', A.token, { productId: prodA, path: up.path });
    check('A attaches verified photo', r.status === 200 && r.json?.product?.photoPath === up.path, `status ${r.status} ${r.text.slice(0, 200)}`);
    r = await invoke('products-upsert', B.token, { id: prodB, name: 'Foto B', priceCents: 100, icon: 'bag', photoPath: up.path });
    check('B cannot reference A path via products-upsert', r.status === 400, `status ${r.status}`);
    r = await download(B.token, up.path);
    check('B cannot download attached A photo', r.status === 403 || r.status === 404, `status ${r.status}`);
    r = await invoke('products-upsert', A.token, { id: prodA, name: 'Foto A2', priceCents: 200, icon: 'bag' });
    check('products-upsert without photoPath keeps the photo', r.status === 200 && r.json?.product?.photoPath === up.path, `status ${r.status}`);

    // Stored MIME / extension mismatch: PNG bytes uploaded as image/png to a .jpg path.
    const mism = (await invoke('product-photo-prepare', A.token, { productId: prodA, contentType: 'image/jpeg', sizeBytes: 4096 })).json?.upload;
    if (mism) {
      r = await upload(A.token, mism.path, PNG(), 'image/png');
      check('mismatched upload accepted by bucket (type is client-declared)', r.status < 300, `status ${r.status} stored=${r.json?.mime_type}`);
      if (r.status < 300) cleanup.push([A.token, mism.path]);
      r = await invoke('product-photo-attach', A.token, { productId: prodA, path: mism.path });
      check('attach refuses stored type ≠ extension', r.status === 400, `status ${r.status} ${r.text.slice(0, 160)}`);
    }

    // Replacement: a second verified photo replaces the first; the first object is deleted.
    const rep = (await invoke('product-photo-prepare', A.token, { productId: prodA, contentType: 'image/jpeg', sizeBytes: 4096 })).json?.upload;
    if (rep) {
      await upload(A.token, rep.path, JPEG(), 'image/jpeg');
      cleanup.push([A.token, rep.path]);
      r = await invoke('product-photo-attach', B.token, { productId: prodA, path: rep.path });
      check('B cannot attach to A product', r.status === 400 || r.status === 404, `status ${r.status}`);
      r = await invoke('product-photo-attach', A.token, { productId: prodA, path: rep.path });
      check('A replaces photo', r.status === 200 && r.json?.product?.photoPath === rep.path, `status ${r.status}`);
      r = await download(A.token, up.path);
      check('replaced object deleted', r.status === 404, `status ${r.status}`);
      up.path = rep.path; // removal below targets the current photo
    }

    const bogus = (await invoke('product-photo-prepare', A.token, { productId: prodA, contentType: 'image/jpeg', sizeBytes: 64 })).json?.upload;
    if (bogus) {
      await upload(A.token, bogus.path, new TextEncoder().encode('#!/bin/sh\necho not an image\n'.padEnd(64, ' ')), 'image/jpeg');
      r = await invoke('product-photo-attach', A.token, { productId: prodA, path: bogus.path });
      check('non-image declared as jpeg refused (magic bytes)', r.status === 400, `status ${r.status} ${r.text.slice(0, 160)}`);
      r = await download(A.token, bogus.path);
      check('refused object deleted by backend', r.status === 404, `status ${r.status}`);
      if (r.status === 200) cleanup.push([A.token, bogus.path]);
    }
    r = await invoke('product-photo-remove', B.token, { productId: prodA });
    check('B cannot remove A photo', r.status === 404, `status ${r.status}`);
    r = await invoke('product-photo-remove', A.token, { productId: prodA });
    check('A removes photo', r.status === 200 && r.json?.product?.photoPath === null, `status ${r.status}`);
    r = await download(A.token, up.path);
    check('removed object deleted', r.status === 404, `status ${r.status}`);
  }
  for (const [u, id] of [[A, prodA], [B, prodB]]) if (id) await invoke('products-archive', u.token, { id, archived: true });
}

for (const [token, path] of cleanup) await del(token, path);
console.log(JSON.stringify({ passed: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).map((x) => x.name), testUsers: [A.id, B.id] }));
process.exit(results.every((x) => x.ok) ? 0 : 1);
