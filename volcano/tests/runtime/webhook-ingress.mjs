// CoBo runtime check: Pey-style Standard Webhooks delivery through the REAL
// Volcano HTTP-mode ingress of `pey-webhook`, with exact raw bytes.
// Env: VOLCANO_API_URL, VOLCANO_ANON_KEY, VOLCANO_SERVICE_KEY, COBO_DATABASE,
// PEY_WEBHOOK_SECRET (the target's TEST secret), COBO_WEBHOOK_URL (invoke_url).
// Target must run PEY_MODE=demo. Never contacts Pey. Exit 1 on any failure.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pey = require('../../functions/_shared/pey');

const API = process.env.VOLCANO_API_URL;
const ANON = process.env.VOLCANO_ANON_KEY;
const SERVICE = process.env.VOLCANO_SERVICE_KEY;
const DB = process.env.COBO_DATABASE;
const SECRET = process.env.PEY_WEBHOOK_SECRET;
const HOOK = process.env.COBO_WEBHOOK_URL;
const results = [];
const redact = (t) => String(t).replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<jwt>').replace(/\b(sk|ak)-[A-Za-z0-9_-]{8,}/g, '<key>').replace(/whsec_[A-Za-z0-9+/=]+/g, '<whsec>').replace(/v1,[A-Za-z0-9+/=]+/g, 'v1,<sig>');
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok) }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${redact(detail)}` : ''}`); };
async function http(method, url, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(url, { method, headers: { ...(raw === undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text };
}
const invoke = (name, token, payload = {}) => http('POST', `${API}/functions/${name}/invoke`, { token, body: { payload } });
const dbq = (op, body) => http('POST', `${API}/databases/${DB}/query/${op}`, { token: SERVICE, body });
const eventRow = async (id) => (await dbq('select', { table: 'webhook_events', select: ['status', 'last_error', 'event_type'], filters: [{ column: 'event_id', operator: 'eq', value: id }] })).json?.data || [];

async function signed(rawBody, { id = `msg_cobo_validation_${crypto.randomBytes(6).toString('hex')}`, ts = Math.floor(Date.now() / 1000), secret = SECRET } = {}) {
  const sig = await pey.signWebhook({ secret, webhookId: id, timestamp: ts, rawBody });
  return { id, headers: { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sig } };
}
const post = (raw, headers, contentType = 'application/json') => http('POST', HOOK, { raw, headers: { 'content-type': contentType, ...headers } });

// Exact bytes: non-ASCII, emoji, irregular whitespace and key order a re-serializer would change.
const qrUnknown = `DEMOQR${crypto.randomBytes(10).toString('hex').toUpperCase().slice(0, 20).replace(/[ILOU]/g, '0')}`;
const raw1 = `{ "type":"codi.qr.payment_received",\n  "transactionId" : "DEMOTX${'0'.repeat(20)}",\t"codiQrId":"${qrUnknown}",  "amount": 150.50 , "concept":"Taquería ñandú — 🌮", "datePaid": ${Math.floor(Date.now() / 1000)}, "numRef":"345", "bankAccountId": null }\n`;

let s = await signed(raw1);
let r = await post(raw1, s.headers);
check('signed raw body accepted through HTTP ingress', r.status === 200 && r.json?.received === true, `${r.status} ${r.text.slice(0, 120)}`);
let rows = await eventRow(s.id);
check('event stored once (unknown QR → ignored, not fulfilled)', rows.length === 1 && rows[0].status === 'ignored', JSON.stringify(rows));
r = await post(raw1, s.headers);
check('same webhook-id replay → duplicate', r.status === 200 && r.json?.duplicate === true, `${r.status} ${r.text.slice(0, 80)}`);
r = await post(raw1.replace('150.50', '150.51'), s.headers);
check('one changed byte → 401', r.status === 401, `${r.status}`);
r = await post(raw1.replace('Taquería', 'Taqueria'), s.headers);
check('normalising a non-ASCII char → 401 (bytes are exact)', r.status === 401, `${r.status}`);
const stale = await signed(raw1, { ts: Math.floor(Date.now() / 1000) - 3600 });
r = await post(raw1, stale.headers);
check('stale timestamp → 401', r.status === 401, `${r.status}`);
const forged = await signed(raw1, { secret: `whsec_${Buffer.from(crypto.randomBytes(32)).toString('base64')}` });
r = await post(raw1, forged.headers);
check('wrong secret → 401', r.status === 401, `${r.status}`);
r = await post(raw1, {});
check('missing signature headers → 401', r.status === 401, `${r.status}`);
r = await http('GET', HOOK);
check('GET → 405', r.status === 405, `${r.status}`);
const bin = await signed(raw1);
r = await post(raw1, bin.headers, 'application/octet-stream');
check('octet-stream body (base64 path) verifies', r.status === 200 && r.json?.received === true, `${r.status} ${r.text.slice(0, 80)}`);

// Positive path: webhook for a real DEMO sale triggers read-back reconciliation (no poll).
const email = `cobo-validation-wh-${crypto.randomBytes(5).toString('hex')}@example.com`;
const password = `CoBo-${crypto.randomBytes(16).toString('hex')}`;
let tok = (await http('POST', `${API}/auth/signup-anonymous`, { token: ANON, body: {} })).json?.access_token;
if (!tok) {
  await http('POST', `${API}/auth/signup`, { token: ANON, body: { email, password, user_metadata: { purpose: 'cobo-validation' } } });
  tok = (await http('POST', `${API}/auth/signin`, { token: ANON, body: { email, password } })).json?.access_token;
}
check('test identity for webhook flow', Boolean(tok));
await invoke('merchant-profile-upsert', tok, { fullName: 'Webhook Validación', businessName: 'Webhook Validación', phoneE164: '+525500000009', email });
await invoke('bank-account-submit', tok, { holderName: 'Webhook Validación', clabe: '012180015826225713', entity: 'PERSON', ownershipConfirmed: true, idempotencyKey: crypto.randomUUID() });
await invoke('demo-controls', tok, { action: 'activate_account' });
const sale = (await invoke('sales-create', tok, { idempotencyKey: crypto.randomUUID(), kind: 'quick', amountCents: 15050 })).json?.sale;
check('demo sale awaiting payment', sale?.status === 'awaiting_payment', sale?.status);
const ch = (await dbq('select', { table: 'charges', select: ['pey_qr_id', 'pey_bank_account_id'], filters: [{ column: 'sale_id', operator: 'eq', value: sale?.id }] })).json?.data?.[0];
await invoke('demo-controls', tok, { action: 'simulate_payment', saleId: sale?.id });
const raw2 = JSON.stringify({ type: 'codi.qr.payment_received', transactionId: `DEMOTX${'1'.repeat(20)}`, codiQrId: ch?.pey_qr_id, bankAccountId: ch?.pey_bank_account_id, amount: 150.5, concept: 'Webhook Validación', datePaid: Math.floor(Date.now() / 1000), numRef: '1' });
s = await signed(raw2);
r = await post(raw2, s.headers);
check('webhook for demo sale accepted', r.status === 200, `${r.status} ${r.text.slice(0, 80)}`);
rows = await eventRow(s.id);
check('event processed (read-back reconciliation ran)', rows[0]?.status === 'processed', JSON.stringify(rows));
const st = (await dbq('select', { table: 'sales', select: ['status'], filters: [{ column: 'id', operator: 'eq', value: sale?.id }] })).json?.data?.[0]?.status;
check('sale paid via webhook → provider read-back (webhook amount not trusted)', st === 'paid', st);

const failed = results.filter((x) => !x.ok).map((x) => x.name);
console.log(JSON.stringify({ passed: results.length - failed.length, failed }));
process.exit(failed.length ? 1 : 0);
