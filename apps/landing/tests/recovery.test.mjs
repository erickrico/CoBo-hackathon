import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resetPage, resetScript } from '../lib/auth-pages.mjs';
import { resetPassword, passwordProblem } from '../lib/reset.mjs';

// Deterministic fixtures only: no network, no email, no real account. Upstream shapes are Volcano's
// AuthResetPassword handler (internal/handlers/auth_password_reset.go): 64-hex token, `new_password`,
// 401 for unknown/used/expired tokens, 400 policy errors, 403 when reset is disabled.
const token = 'b'.repeat(64);
const password = 'una frase larga y segura de verdad';
const SUCCESS = 'Password reset successful. Please sign in with your new password.';

function request(body = { token, password }, headers = {}) {
  return new Request('https://cobo.test/reset', { method: 'POST',
    headers: { origin: 'https://cobo.test', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
const upstream = (status, body) => ({ anonKey: 'test-public-anon', fetcher: async (url, init) => {
  assert.equal(url, 'https://api.volcano.dev/auth/reset-password');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bearer test-public-anon');
  assert.deepEqual(JSON.parse(init.body), { token, new_password: password });
  return Response.json(body, { status });
} });
const never = { anonKey: 'public', fetcher() { assert.fail('unexpected upstream request'); } };

test('reset succeeds only on Volcano\'s exact success and never returns a session', async () => {
  const ok = await resetPassword(request(), upstream(200, { message: SUCCESS, access_token: 'must-not-return' }));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { reset: true });
  assert.equal(ok.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal((await resetPassword(request(), upstream(200, { message: 'something else' }))).status, 502);
});

test('expired, used and unknown tokens are a dead link; a bad anon key is not', async () => {
  for (const error of ['invalid or expired recovery token', 'recovery token has expired']) {
    const r = await resetPassword(request(), upstream(401, { error }));
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: 'invalid_link' });
  }
  assert.equal((await resetPassword(request(), upstream(401, { error: 'invalid anon key' }))).status, 502);
});

test('policy errors map to closed codes and never echo upstream text', async () => {
  for (const [error, code] of [
    ['password must be at least 15 characters', 'short_password'],
    ['password appears in a known data breach; choose a different password', 'compromised_password'],
    ['password was used recently, cannot reuse last 3 passwords', 'reused_password'],
    ['password must contain at least one number', 'weak_password'],
  ]) {
    const r = await resetPassword(request(), upstream(400, { error }));
    assert.equal(r.status, 400);
    const text = await r.text();
    assert.deepEqual(JSON.parse(text), { error: code });
    assert.ok(!text.includes(error));
  }
  assert.equal(passwordProblem(undefined), 'weak_password');
  // A non-password 400 (e.g. "recovery token is required") is not a policy problem.
  assert.equal((await resetPassword(request(), upstream(400, { error: 'recovery token is required' }))).status, 502);
});

test('disabled capability, throttling, outages and misconfiguration fail honestly', async () => {
  const disabled = await resetPassword(request(), upstream(403, { error: 'password reset is disabled for this project' }));
  assert.equal(disabled.status, 503);
  assert.deepEqual(await disabled.json(), { error: 'disabled' });
  assert.equal((await resetPassword(request(), upstream(429, {}))).status, 429);
  for (const status of [500, 503]) {
    const r = await resetPassword(request(), upstream(status, { error: token }));
    assert.equal(r.status, 502);
    assert.ok(!(await r.text()).includes(token));
  }
  assert.equal((await resetPassword(request(), { anonKey: '' })).status, 503);
  assert.equal((await resetPassword(request(), { anonKey: 'sk-service' })).status, 503);
  assert.equal((await resetPassword(request(), { anonKey: 'public', fetcher: async () => { throw Error(password); } })).status, 502);
});

test('cross-origin, malformed, short and oversized input never reaches Volcano', async () => {
  assert.equal((await resetPassword(request(undefined, { origin: 'https://evil.test' }), never)).status, 403);
  assert.equal((await resetPassword(request(undefined, { 'sec-fetch-site': 'cross-site' }), never)).status, 403);
  assert.equal((await resetPassword(request(undefined, { 'content-type': 'text/plain' }), never)).status, 415);
  for (const body of [null, {}, [], { token }, { token: 'bad', password }, { token, password, extra: 1 },
    { token: token.slice(1), password }, { token, new_password: password }]) {
    assert.ok([400].includes((await resetPassword(request(body), never)).status), JSON.stringify(body));
  }
  const short = await resetPassword(request({ token, password: 'corta' }), never);
  assert.deepEqual(await short.json(), { error: 'short_password' });
  // 15 code points of a 4-byte emoji is long enough even though it is 30 UTF-16 units.
  const emoji = await resetPassword(request({ token, password: '🌮'.repeat(14) }), never);
  assert.deepEqual(await emoji.json(), { error: 'short_password' });
  assert.equal((await resetPassword(request({ token, password: 'x'.repeat(129) }), never)).status, 400);
  assert.equal((await resetPassword(request({ token, password: 'x'.repeat(4096) }), never)).status, 413);
});

test('reset page isolates resources, authorizes only its exact script/style and is private', async () => {
  const response = resetPage();
  const html = await response.text();
  const csp = response.headers.get('content-security-policy');
  for (const tag of ['script', 'style']) {
    const content = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))[1];
    assert.ok(csp.includes(createHash('sha256').update(content).digest('base64')), tag);
  }
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /form-action 'none'/);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  assert.ok(!html.includes('localStorage') && !html.includes('cobo://'));
  assert.match(html, /autocomplete="new-password"/);
});

function browser(search, fetcher, hash = '') {
  const listeners = {};
  const ids = ['reset-form', 'password', 'password-repeat', 'reset-button', 'field-error', 'status', 'title'];
  const elements = Object.fromEntries(ids.map(id => [id, { hidden: id === 'reset-form', value: '', textContent: '',
    setAttribute() {}, removeAttribute() {}, addEventListener(name, fn) { this[name] = fn; } }]));
  const history = { replaceState(_s, _t, url) { this.url = url; } };
  const context = { URL, URLSearchParams, AbortSignal, location: { search, hash }, history,
    addEventListener(name, fn) { listeners[name] = fn; }, document: { getElementById: id => elements[id] }, fetch: fetcher };
  vm.runInNewContext(resetScript, context);
  listeners.DOMContentLoaded();
  const submit = () => elements['reset-form'].submit({ preventDefault() {} });
  const fill = (a, b = a) => { elements.password.value = a; elements['password-repeat'].value = b; };
  return { elements, history, listeners, submit, fill };
}
const envelope = (url) => '#reset_url=' + encodeURIComponent(url);
const generated = `https://volcano.dev/auth/reset?token=${token}`;

test('opening the email link scrubs the URL and never consumes the token', () => {
  const page = browser('', () => assert.fail('page load must not reset'), envelope(generated));
  assert.equal(page.history.url, '/reset');
  assert.equal(page.elements['reset-form'].hidden, false);
});

test('explicit valid submit resets once, then clears everything', async () => {
  let calls = 0;
  const page = browser('', async (url, init) => {
    calls++;
    assert.equal(url, '/reset');
    assert.equal(init.credentials, 'omit');
    assert.deepEqual(JSON.parse(init.body), { token, password });
    return Response.json({ reset: true });
  }, envelope(generated));
  page.fill(password);
  await page.submit();
  assert.equal(calls, 1);
  assert.equal(page.elements.title.textContent, 'Contraseña actualizada');
  assert.equal(page.elements['reset-form'].hidden, true);
  assert.equal(page.elements.password.value, '');
  await page.submit();
  assert.equal(calls, 1, 'a used token is never sent again');
});

test('client checks length and match before any request', async () => {
  const page = browser('', () => assert.fail('invalid input must not be sent'), envelope(generated));
  page.fill('corta');
  await page.submit();
  assert.equal(page.elements['field-error'].textContent, 'Usa al menos 15 caracteres.');
  page.fill(password, password + '!');
  await page.submit();
  assert.equal(page.elements['field-error'].textContent, 'Las contraseñas no coinciden.');
});

test('dead link ends the flow; policy and transient errors keep the form', async () => {
  const dead = browser('', async () => Response.json({ error: 'invalid_link' }, { status: 400 }), envelope(generated));
  dead.fill(password); await dead.submit();
  assert.equal(dead.elements.title.textContent, 'El enlace ya no es válido');
  assert.equal(dead.elements['reset-form'].hidden, true);

  const weak = browser('', async () => Response.json({ error: 'compromised_password' }, { status: 400 }), envelope(generated));
  weak.fill(password); await weak.submit();
  assert.match(weak.elements['field-error'].textContent, /filtración/);
  assert.equal(weak.elements['reset-form'].hidden, false);

  const offline = browser('', async () => { throw new TypeError('offline'); }, envelope(generated));
  offline.fill(password); await offline.submit();
  assert.match(offline.elements.status.textContent, /No pudimos comprobar/);
  assert.equal(offline.elements['reset-form'].hidden, false);
  assert.equal(offline.elements['reset-button'].disabled, false);
});

test('missing, duplicate, mixed and non-http envelopes stay inert', () => {
  const good = envelope(generated).slice('#reset_url='.length);
  for (const [search, hash] of [
    ['', ''], ['?token=bad', ''], [`?token=${token}&token=${token}`, ''],
    [`?token=${token}`, '#reset_url=' + good],
    ['', '#reset_url=' + good + '&reset_url=' + good],
    ['', envelope(`javascript:alert(1)?token=${token}`)],
    ['', envelope(`https://user:pw@volcano.dev/auth/reset?token=${token}`)],
    ['', envelope(`https://volcano.dev/auth/reset?token=${token}&token=${token}`)],
    ['', '#confirmation_url=' + good],
    ['', '#reset_url=not-a-url'],
  ]) {
    const page = browser(search, () => assert.fail('unexpected request'), hash);
    assert.equal(page.elements['reset-form'].hidden, true, `${search}${hash}`);
    assert.equal(page.elements.title.textContent, 'Necesitas un enlace válido');
    assert.equal(page.history.url, '/reset');
  }
});

test('password-reset templates wrap the generated URL in the fragment with urlquery', () => {
  for (const file of ['password-reset.html', 'password-reset.txt']) {
    const body = readFileSync(new URL(`../email/${file}`, import.meta.url), 'utf8');
    assert.match(body, /\/reset#reset_url=\{\{\.ResetURL \| urlquery\}\}/, file);
    assert.ok(!/\/reset\?/.test(body), `${file}: no query-string token`);
    assert.ok(!/ConfirmationURL/.test(body), file);
  }
});
