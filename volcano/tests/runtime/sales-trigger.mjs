// CoBo runtime check: cross-function DEMO charge flow on a deployed Volcano
// target running PEY_MODE=demo (persistent demo provider). Everything goes
// through the public function API with real user tokens; the account is
// activated and the payment simulated with the authenticated, merchant-scoped
// `demo-controls` function. Simulated demo payments are NOT money.
// Usage: VOLCANO_API_URL, VOLCANO_ANON_KEY, VOLCANO_SERVICE_KEY, CRON_SECRET,
// COBO_DATABASE set, then: node tests/runtime/sales-trigger.mjs  (exit 1 on any failure)
import crypto from 'node:crypto';

const API = process.env.VOLCANO_API_URL;
const ANON = process.env.VOLCANO_ANON_KEY;
const SERVICE = process.env.VOLCANO_SERVICE_KEY;
const DB = process.env.COBO_DATABASE;
const results = [];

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
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}
const invoke = (name, token, payload = {}) => http('POST', `/functions/${name}/invoke`, { token, body: { payload } });
const dbq = (op, token, body) => http('POST', `/databases/${DB}/query/${op}`, { token, body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const finish = () => {
  const failed = results.filter((x) => !x.ok).map((x) => x.name);
  console.log(JSON.stringify({ passed: results.length - failed.length, failed }));
  process.exit(failed.length ? 1 : 0);
};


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

async function anonUser(tag) {
  const t = await testIdentity(tag);
  check(`test identity ${tag} (${t.kind})`, Boolean(t.token), `status ${t.status} user ${t.id ?? 'none'}`);
  return { token: t.token, id: t.id };
}

const A = await anonUser('a');
const B = await anonUser('b');
if (!A.token || !B.token) finish();

// Onboarding through separate functions.
await invoke('merchant-profile-upsert', A.token, { fullName: 'Caja Validación', businessName: 'Caja Validación', phoneE164: '+525500000003', email: `cobo-validation-${A.id.slice(0, 8)}@example.com` });
let r = await invoke('bank-account-submit', A.token, { holderName: 'Caja Validación', clabe: '012180015826225713', entity: 'BUSINESS', ownershipConfirmed: true, idempotencyKey: crypto.randomUUID() });
check('bank submit → pending demo account', r.status === 200 && r.json?.activation?.state === 'pending' && r.json?.bankAccount?.demo === true, `${r.status} ${r.json?.activation?.state}`);

// demo-controls security.
r = await http('POST', '/functions/demo-controls/invoke', { token: ANON, body: { payload: { action: 'activate_account' } } });
check('demo-controls refuses anon key', r.status === 401 || r.status === 403 || r.status === 404, `${r.status}`);
r = await invoke('demo-controls', B.token, { action: 'activate_account' });
check('demo-controls: other merchant without demo account → 404', r.status === 404, `${r.status}`);

r = await invoke('demo-controls', A.token, { action: 'activate_account' });
check('demo-controls activate (authenticated, own account)', r.status === 200 && r.json?.demo === true && r.json?.activation?.state === 'active', `${r.status} ${r.json?.activation?.state ?? r.json?.error?.code}`);
r = await invoke('merchant-me', A.token);
check('merchant-me (other function) sees ACTIVE', r.json?.activation?.paymentsEnabled === true);

// Cross-function QR + payment.
const p = (await invoke('products-upsert', A.token, { name: 'Gorra', priceCents: 20000, icon: 'cap', trackStock: true, stockQuantity: 5 })).json?.product;
const k1 = crypto.randomUUID();
r = await invoke('sales-create', A.token, { idempotencyKey: k1, kind: 'itemized', items: [{ productId: p?.id, quantity: 2 }] });
const sale = r.json?.sale;
check('sales-create (other function) → awaiting_payment with DEMO QR', r.status === 200 && sale?.status === 'awaiting_payment' && /^DEMO-NOT-PAYABLE:DEMOQR[0-9A-Z]{20}$/.test(sale?.charge?.qrString || '') && sale?.demo === true, `${r.status} ${sale?.status} ${sale?.charge?.failureReason ?? ''}`);
check('trigger-assigned sale number returned (RETURNING)', Number.isInteger(sale?.number) && sale.number >= 1, `number=${sale?.number}`);
check('price snapshot from server catalog', sale?.totalCents === 40000 && sale?.items?.[0]?.unitPriceCents === 20000);
r = await invoke('sales-create', A.token, { idempotencyKey: k1, kind: 'itemized', items: [{ productId: p?.id, quantity: 2 }] });
check('idempotent replay returns same sale', r.json?.sale?.id === sale?.id);
r = await invoke('sales-create', A.token, { idempotencyKey: k1, kind: 'itemized', items: [{ productId: p?.id, quantity: 3 }] });
check('same key, different body → 409', r.status === 409 && r.json?.error?.code === 'IDEMPOTENCY_CONFLICT');
r = await invoke('sales-get', A.token, { saleId: sale?.id });
check('sales-get before payment → awaiting_payment', r.json?.sale?.status === 'awaiting_payment', `${r.json?.sale?.status}`);

r = await invoke('demo-controls', B.token, { action: 'simulate_payment', saleId: sale?.id });
check('other merchant cannot simulate my payment (404)', r.status === 404, `${r.status}`);
r = await invoke('demo-controls', A.token, { action: 'simulate_payment', saleId: sale?.id });
check('simulate_payment records demo txn, sale not yet paid', r.status === 200 && r.json?.simulated === true && r.json?.sale?.status === 'awaiting_payment', `${r.status} ${r.json?.sale?.status ?? r.json?.error?.code}`);

await sleep(3200); // poll reconciliation is rate limited to 3 s
r = await invoke('sales-get', A.token, { saleId: sale?.id });
check('sales-get (other function) → paid via verified read-back', r.json?.sale?.status === 'paid' && r.json?.sale?.paidAt && r.json?.sale?.charge?.qrString === null, `${r.json?.sale?.status}`);
const stock = (await invoke('products-list', A.token)).json?.products?.find((x) => x.id === p?.id)?.stockQuantity;
check('stock decremented once (5 → 3)', stock === 3, `stock=${stock}`);
r = await invoke('reconcile-payments', SERVICE, { cronSecret: process.env.CRON_SECRET });
check('reconciler run after paid', r.status === 200 && r.json?.ok === true, `${r.status}`);
const stock2 = (await invoke('products-list', A.token)).json?.products?.find((x) => x.id === p?.id)?.stockQuantity;
check('reconciler does not re-apply stock', stock2 === 3, `stock=${stock2}`);

// Service-key query API semantics used by reconciliation.
r = await dbq('select', SERVICE, { table: 'payments', select: ['pey_transaction_id', 'disposition', 'is_demo'], filters: [{ column: 'sale_id', operator: 'eq', value: sale?.id }] });
check('one applied DEMO payment recorded (service key bypasses RLS)', r.status === 200 && r.json?.data?.length === 1 && r.json.data[0].disposition === 'applied' && r.json.data[0].is_demo === true && /^DEMOTX/.test(r.json.data[0].pey_transaction_id), `${r.status} ${JSON.stringify(r.json?.data)}`);
r = await dbq('select', A.token, { table: 'demo_pey_transactions', select: ['id'] });
check('demo provider tables hidden from users (RLS)', (r.status === 200 && r.json?.data?.length === 0) || r.status >= 400, `${r.status} n=${r.json?.data?.length}`);
const bad = await dbq('update', SERVICE, { table: 'sales', values: { status: 'expired' }, filters: [{ column: 'id', operator: 'eq', value: sale?.id }] });
check('trigger RAISE surfaces as API error (paid is terminal)', bad.status >= 400 && /invalid sale transition/.test(bad.text), `${bad.status}`);
const dupKey = `msg_dup_${crypto.randomUUID()}`;
await dbq('insert', SERVICE, { table: 'webhook_events', values: { event_id: dupKey, event_type: 't', payload: {} } });
const dup2 = await dbq('insert', SERVICE, { table: 'webhook_events', values: { event_id: dupKey, event_type: 't', payload: {} } });
check('unique violation (23505) reaches the client for dedup', dup2.status >= 400 && /23505|duplicate key/i.test(dup2.text), `${dup2.status}`);

r = await invoke('notifications-dispatch', SERVICE, { cronSecret: process.env.CRON_SECRET });
check('dispatcher: pushProvider unavailable, sent 0', r.json?.summary?.pushProvider === 'unavailable' && r.json?.summary?.sent === 0, JSON.stringify(r.json?.summary));
finish();
