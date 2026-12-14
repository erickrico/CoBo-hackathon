// Usage: set VOLCANO_API_URL, VOLCANO_ANON_KEY, VOLCANO_SERVICE_KEY, CRON_SECRET, COBO_DATABASE
// (and COBO_RUNTIME_TARGET=cloud for cloud), then: node tests/runtime/auth-rls.mjs
// CoBo runtime validation against a deployed Volcano target (raw HTTP, like the iOS app).
// Env: VOLCANO_API_URL, VOLCANO_ANON_KEY, VOLCANO_SERVICE_KEY, CRON_SECRET, COBO_DATABASE
// Never calls Pey; demo mode only. Test users are named cobo-validation-*@example.com.
import crypto from 'node:crypto';

const API = process.env.VOLCANO_API_URL;
const ANON = process.env.VOLCANO_ANON_KEY;
const SERVICE = process.env.VOLCANO_SERVICE_KEY;
const DB = process.env.COBO_DATABASE;
const results = [];
// Diagnostics never print credentials: JWTs, keys and token fields are scrubbed.
function redact(text) {
  return String(text)
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<jwt>')
    .replace(/\b(sk|ak)-[A-Za-z0-9_-]{8,}/g, '<key>')
    .replace(/whsec_[A-Za-z0-9+/=]+/g, '<whsec>')
    .replace(/"(access_token|refresh_token|token|password)"\s*:\s*"[^"]*"/g, '"$1":"<redacted>"');
}
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${redact(detail)}` : ''}`);
};

async function http(method, path, { token, body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}
const invoke = (name, token, payload = {}) => http('POST', `/functions/${name}/invoke`, { token, body: { payload } });
const dbq = (op, token, body) => http('POST', `/databases/${DB}/query/${op}`, { token, body });


// Isolated test identity: anonymous sign-in when the project allows it, else an
// email/password test account (cobo-validation-*@example.com, random password,
// never printed). This is platform auth for validation only, not product signup.
async function testIdentity(tag) {
  const anon = await http('POST', '/auth/signup-anonymous', { token: ANON, body: { user_metadata: { purpose: 'cobo-validation' } } });
  if ((anon.status === 200 || anon.status === 201) && anon.json?.access_token) {
    return { kind: 'anonymous', status: anon.status, token: anon.json.access_token, refresh: anon.json.refresh_token, id: anon.json.user?.id };
  }
  const email = `cobo-validation-${tag}-${crypto.randomBytes(5).toString('hex')}@example.com`;
  const password = `CoBo-${crypto.randomBytes(16).toString('hex')}`;
  const su = await http('POST', '/auth/signup', { token: ANON, body: { email, password, user_metadata: { purpose: 'cobo-validation' } } });
  const si = await http('POST', '/auth/signin', { token: ANON, body: { email, password } });
  return { kind: 'password', email, status: `${su.status}/${si.status}`, token: si.json?.access_token, refresh: si.json?.refresh_token, id: si.json?.user?.id };
}

async function user(tag) {
  const t = await testIdentity(tag);
  check(`test identity ${tag} (${t.kind})`, Boolean(t.token), `status ${t.status} user ${t.id ?? 'none'}`);
  return { email: t.email || `cobo-validation-${tag}-${(t.id || 'x').slice(0, 8)}@example.com`, token: t.token, refresh: t.refresh, id: t.id };
}

const A = await user('a');
const B = await user('b');
if (!A.token || !B.token) { console.log(JSON.stringify({ failed: results.filter((x) => !x.ok).map((x) => x.name) })); process.exit(1); }

// refresh works natively
const rf = await http('POST', '/auth/refresh', { token: ANON, body: { refresh_token: A.refresh } });
check('auth refresh', rf.status === 200 && rf.json?.access_token, `status ${rf.status}`);
if (rf.json?.access_token) A.token = rf.json.access_token;

// package import + service DB + routing to COBO_DATABASE
let r = await invoke('merchant-me', A.token);
check('merchant-me runs (SDK import, service DB)', r.status === 200 && r.json?.activation?.state === 'needs_profile', `${r.status} ${r.text.slice(0, 160)}`);
check('capabilities honest', r.json?.capabilities?.phoneOtp === false && r.json?.capabilities?.pushDelivery === false && r.json?.capabilities?.cancelCharge === false, JSON.stringify(r.json?.capabilities));

r = await invoke('merchant-me', ANON);
check('anon key cannot call authenticated fn', r.status === 401 || r.status === 403 || r.status === 404, `status ${r.status}`);
r = await http('POST', '/functions/merchant-me/invoke', { body: { payload: {} } });
// Local mode documents that a request with no Authorization header is treated as
// the local service key; the cloud must refuse it.
if (process.env.COBO_RUNTIME_TARGET === 'cloud') check('no credential rejected', r.status === 401 || r.status === 404, `status ${r.status}`);
else console.log(`INFO no-credential call returned ${r.status} (local mode treats it as the service key; documented)`);

// forged auth in payload is stripped by the platform
r = await invoke('merchant-me', A.token, { __volcano_auth: { user_id: B.id } });
check('forged __volcano_auth ignored', r.status === 200 && r.json?.activation?.state === 'needs_profile');

// writes + RETURNING
r = await invoke('merchant-profile-upsert', A.token, { fullName: 'Ana Validación', businessName: 'Tacos Validación', phoneE164: '+525500000001', email: A.email });
check('profile upsert (insert RETURNING path)', r.status === 200 && r.json?.merchant?.businessName === 'Tacos Validación', `${r.status} ${r.text.slice(0, 160)}`);
r = await invoke('merchant-profile-upsert', A.token, { fullName: 'Ana Validación', businessName: 'Tacos Validación 2', phoneE164: '+525500000001', email: A.email });
check('profile update', r.status === 200 && r.json?.merchant?.businessName === 'Tacos Validación 2');
r = await invoke('products-upsert', A.token, { name: 'Taco', priceCents: 2500, icon: 'taco', trackStock: true, stockQuantity: 10 });
const prod = r.json?.product;
check('product insert returns row (RETURNING)', r.status === 200 && prod?.id && prod.stockQuantity === 10, `${r.status} ${r.text.slice(0, 200)}`);
r = await invoke('products-upsert', A.token, { id: prod?.id, name: 'Taco', priceCents: 2600, icon: 'taco', trackStock: true, stockQuantity: 9 });
check('product update returns row (update RETURNING)', r.status === 200 && r.json?.product?.priceCents === 2600, `${r.status} ${r.text.slice(0, 200)}`);
r = await invoke('products-upsert', A.token, { name: '', priceCents: 0 });
check('validation envelope', r.status === 400 && r.json?.error?.code === 'VALIDATION_FAILED');

// bank account (demo Pey) → pending; charging blocked server-side
r = await invoke('bank-account-submit', A.token, { holderName: 'Ana Validación', clabe: '012180015826225713', entity: 'PERSON', ownershipConfirmed: true, idempotencyKey: crypto.randomUUID() });
check('bank submit (demo) → pending, alias = business name', r.status === 200 && r.json?.activation?.state === 'pending' && r.json?.bankAccount?.demo === true && r.json?.bankAccount?.alias === 'Tacos Validación 2', `${r.status} ${r.text.slice(0, 200)}`);
r = await invoke('sales-create', A.token, { idempotencyKey: crypto.randomUUID(), kind: 'quick', amountCents: 100 });
check('sales-create blocked while pending', r.status === 409 && r.json?.error?.code === 'PAYMENTS_DISABLED', `${r.status}`);

// B: tenant isolation through functions
await invoke('merchant-profile-upsert', B.token, { fullName: 'Beto Validación', businessName: 'Café Validación', phoneE164: '+525500000002', email: B.email });
r = await invoke('products-upsert', B.token, { id: prod?.id, name: 'Hack', priceCents: 1 });
check('B cannot update A product (404)', r.status === 404, `${r.status}`);
r = await invoke('products-list', B.token);
check('B product list excludes A', r.status === 200 && r.json?.products?.length === 0);
r = await invoke('products-list', A.token);
check('A sees own product', r.status === 200 && r.json?.products?.length === 1);

// Direct database API with USER tokens (real Volcano RLS, not the pg double)
r = await dbq('select', A.token, { table: 'products', select: ['id', 'user_id', 'name'] });
check('RLS: A direct select sees only own rows', r.status === 200 && Array.isArray(r.json?.data) && r.json.data.length === 1 && r.json.data[0].user_id === A.id, `${r.status} n=${r.json?.data?.length}`);
r = await dbq('select', B.token, { table: 'products', select: ['id'] });
check('RLS: B direct select sees none of A', r.status === 200 && r.json?.data?.length === 0, `${r.status} n=${r.json?.data?.length}`);
r = await dbq('select', B.token, { table: 'merchants', select: ['id', 'user_id'] });
check('RLS: B sees only own merchant', r.status === 200 && r.json?.data?.length === 1 && r.json.data[0].user_id === B.id, `n=${r.json?.data?.length}`);
r = await dbq('update', A.token, { table: 'products', values: { stock_quantity: 999 }, filters: [{ column: 'id', operator: 'eq', value: prod?.id }] });
const stockAfter = (await dbq('select', A.token, { table: 'products', select: ['stock_quantity'] })).json?.data?.[0]?.stock_quantity;
check('RLS: user cannot write products directly', stockAfter === 9, `update status ${r.status} data=${JSON.stringify(r.json?.data)?.slice(0, 80)} stock=${stockAfter}`);
r = await dbq('insert', A.token, { table: 'products', values: { user_id: A.id, name: 'x', price_cents: 1 } });
check('RLS: user cannot insert directly', r.status >= 400, `status ${r.status} ${r.text.slice(0, 120)}`);
r = await dbq('update', A.token, { table: 'bank_accounts', values: { status: 'ACTIVE' }, filters: [{ column: 'user_id', operator: 'eq', value: A.id }] });
const me = await invoke('merchant-me', A.token);
check('RLS: user cannot self-activate bank account', me.json?.activation?.state === 'pending', `update status ${r.status}; state ${me.json?.activation?.state}`);
r = await dbq('select', A.token, { table: 'webhook_events', select: ['id'] });
check('RLS: service-only table hidden', (r.status === 200 && r.json?.data?.length === 0) || r.status >= 400, `${r.status} n=${r.json?.data?.length}`);
r = await dbq('select', ANON, { table: 'products', select: ['id'] });
check('anon key direct select returns nothing', (r.status === 200 && r.json?.data?.length === 0) || r.status >= 400, `${r.status} n=${r.json?.data?.length}`);

// Scheduler functions (private): service key + cron secret
r = await invoke('reconcile-payments', A.token, { cronSecret: process.env.CRON_SECRET });
check('private scheduler fn hidden from users (404)', r.status === 404, `${r.status}`);
r = await invoke('reconcile-payments', SERVICE, { cronSecret: 'wrong' });
check('scheduler fn rejects wrong cron secret', r.status === 401, `${r.status}`);
r = await invoke('reconcile-payments', SERVICE, { cronSecret: process.env.CRON_SECRET });
check('reconcile-payments via service key', r.status === 200 && r.json?.ok === true, `${r.status} ${r.text.slice(0, 200)}`);
r = await invoke('notifications-dispatch', SERVICE, { cronSecret: process.env.CRON_SECRET });
check('notifications-dispatch reports APNs unavailable, nothing sent', r.status === 200 && r.json?.summary?.pushProvider === 'unavailable' && r.json?.summary?.sent === 0, `${r.status} ${r.text.slice(0, 200)}`);

// Webhook function via RPC: Volcano must strip a caller-forged __volcano_http marker.
r = await invoke('pey-webhook', SERVICE, { __volcano_http: true, method: 'POST', headers: {}, body: '{}', is_base64_encoded: false });
check('HTTP-mode webhook cannot be reached via RPC (forged event refused)', r.status === 400 && /HTTP-mode functions must be invoked through their function DNS URL|http_mode_event_required/.test(r.text), `${r.status} ${r.text.slice(0, 120)}`);

const failed = results.filter((x) => !x.ok).map((x) => x.name);
console.log(JSON.stringify({ userIds: [A.id, B.id], passed: results.length - failed.length, failed }));
process.exit(failed.length ? 1 : 0);
