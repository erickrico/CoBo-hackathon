import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { authPage, confirmationScript, callbackScript } from '../lib/auth-pages.mjs';
import { confirmEmail } from '../lib/confirm.mjs';

const token = 'a'.repeat(64);
function request(body = { token }, headers = {}) {
  return new Request('https://cobo.test/confirm', { method: 'POST', headers: { origin: 'https://cobo.test', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
const options = (status, body) => ({ anonKey: 'test-public-anon', fetcher: async (url, init) => {
  assert.equal(url, 'https://api.volcano.dev/auth/confirm');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bearer test-public-anon');
  assert.deepEqual(JSON.parse(init.body), { token });
  return Response.json(body, { status });
} });

test('confirmation accepts only documented success; never creates a session', async () => {
  for (const message of ['Email confirmed successfully', 'Email already confirmed']) {
    const response = await confirmEmail(request(), options(200, { message, access_token: 'must-not-return' }));
    assert.deepEqual(await response.json(), { confirmed: true });
    assert.equal(response.headers.get('cache-control'), 'no-store, max-age=0');
  }
  assert.equal((await confirmEmail(request(), options(200, { message: 'anything else' }))).status, 502);
});
test('maps expiry, throttling, bad configuration, upstream failure safely', async () => {
  for (const [status, body, expected] of [
    [401, { error: 'invalid or expired confirmation token' }, 400],
    [401, { error: 'invalid anon key' }, 502], [429, {}, 429], [500, { error: token }, 502],
  ]) {
    const response = await confirmEmail(request(), options(status, body));
    assert.equal(response.status, expected);
    assert.ok(!(await response.text()).includes(token));
  }
  assert.equal((await confirmEmail(request(), { anonKey: '' })).status, 503);
  assert.equal((await confirmEmail(request(), { anonKey: 'sk-secret' })).status, 503);
  assert.equal((await confirmEmail(request(), { anonKey: 'public', fetcher: async () => { throw Error(token); } })).status, 502);
});
test('rejects cross-origin, malformed and oversized input without upstream requests', async () => {
  const never = { anonKey: 'public', fetcher: () => { assert.fail('unexpected token consumption'); } };
  assert.equal((await confirmEmail(request({}, { origin: 'https://evil.test' }), never)).status, 403);
  assert.equal((await confirmEmail(request({}, { 'sec-fetch-site': 'cross-site' }), never)).status, 403);
  assert.equal((await confirmEmail(request({}, { 'content-type': 'text/plain' }), never)).status, 415);
  for (const body of [{}, { token: 'bad' }, { token, redirect: 'https://evil.test' }, null]) {
    assert.equal((await confirmEmail(request(body), never)).status, 400);
  }
  assert.equal((await confirmEmail(request({ token: 'a'.repeat(2048) }), never)).status, 413);
});
test('auth documents isolate resources and authorize only their exact scripts/styles', async () => {
  for (const kind of ['confirm', 'callback']) {
    const response = authPage(kind);
    const html = await response.text();
    const csp = response.headers.get('content-security-policy');
    for (const tag of ['script', 'style']) {
      const content = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))[1];
      assert.ok(csp.includes(createHash('sha256').update(content).digest('base64')));
    }
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.ok(!html.includes('cobo://'));
    assert.ok(!html.includes('localStorage'));
  }
});
function browser(search, fetcher, hash = '') {
  const listeners = {};
  const elements = Object.fromEntries(['confirm', 'title', 'status', 'resend-form', 'resend-button', 'resend-status', 'email'].map(id => [id, { hidden: id === 'confirm', setAttribute() {}, removeAttribute() {}, addEventListener(name, fn) { this[name] = fn; } }]));
  const history = { replaceState(_state, _title, url) { this.url = url; } };
  const context = { URL, URLSearchParams, AbortSignal, setTimeout() {}, location: { search, hash }, history,
    addEventListener(name, fn) { listeners[name] = fn; },
    document: { getElementById: id => elements[id] }, fetch: fetcher };
  vm.runInNewContext(confirmationScript, context);
  listeners.DOMContentLoaded();
  return { elements, history, listeners };
}
test('prefetch/page load never consumes token; explicit click shows success', async () => {
  let calls = 0;
  const page = browser(`?token=${token}`, async () => { calls++; return Response.json({ confirmed: true }); });
  assert.equal(calls, 0);
  assert.equal(page.history.url, '/confirm');
  assert.equal(page.elements.confirm.hidden, false);
  const pending = page.elements.confirm.click();
  assert.equal(page.elements.confirm.disabled, true);
  assert.equal(page.elements.confirm.textContent, 'Confirmando…');
  await pending;
  assert.equal(calls, 1);
  assert.equal(page.elements.title.textContent, 'Correo confirmado');
  assert.equal(page.elements.confirm.hidden, true);
  await page.elements.confirm.click();
  assert.equal(calls, 1);
});
test('missing/duplicate tokens disabled, errors honest, OAuth fallback only scrubs URL', async () => {
  for (const search of ['', '?token=bad', `?token=${token}&token=${token}`]) {
    const page = browser(search, () => assert.fail('unexpected request'));
    assert.equal(page.elements.confirm.hidden, true);
    assert.equal(page.elements.title.textContent, 'Necesitas un enlace válido');
  }
  const page = browser(`?token=${token}`, async () => Response.json({ error: 'invalid_link' }, { status: 400 }));
  await page.elements.confirm.click();
  assert.equal(page.elements.title.textContent, 'El enlace ya no es válido');
  let clean;
  vm.runInNewContext(callbackScript, { history: { replaceState: (_s, _t, path) => { clean = path; } } });
  assert.equal(clean, '/auth/callback');
  const fallback = authPage('callback');
  assert.match(fallback.headers.get('content-security-policy'), /connect-src 'none'/);
  assert.match(await fallback.text(), /Continuar con correo/);
});


test('template fragment carries generated URL without requesting it or consuming on load', async () => {
  let calls = 0;
  const generated = `https://platform.example/auth/verify?token=${token}`;
  const page = browser('', async (url, init) => {
    calls++;
    assert.equal(url, '/confirm');
    assert.equal(JSON.parse(init.body).token, token);
    return Response.json({ confirmed: true });
  }, '#confirmation_url=' + encodeURIComponent(generated));
  assert.equal(calls, 0);
  assert.equal(page.history.url, '/confirm');
  assert.equal(page.elements.confirm.hidden, false);
  await page.elements.confirm.click();
  assert.equal(calls, 1);
});
test('rejects mixed, duplicate, malformed and non-http URL envelopes', () => {
  const good = encodeURIComponent(`https://platform.example/auth/verify?token=${token}`);
  for (const [search, fragment] of [
    [`?token=${token}`, '#confirmation_url=' + good],
    ['', '#confirmation_url=' + good + '&confirmation_url=' + good],
    ['', '#confirmation_url=' + encodeURIComponent(`javascript:alert(1)?token=${token}`)],
    ['', '#confirmation_url=' + encodeURIComponent(`https://platform.example/auth/verify?token=${token}&token=${token}`)],
    ['', '#confirmation_url=not-a-url'],
    ['', '#unexpected=value'],
  ]) {
    assert.equal(browser(search, () => assert.fail('unexpected request'), fragment).elements.confirm.hidden, true);
  }
});

test('resend is explicit, generic and remains disabled during cooldown', async () => {
  let calls = 0;
  const page = browser('', async (url, init) => {
    calls++; assert.equal(url, '/confirm/resend');
    assert.equal(JSON.parse(init.body).email, 'test@example.com');
    return Response.json({ accepted: true });
  });
  assert.equal(calls, 0);
  page.elements.email.value = 'test@example.com';
  page.elements['resend-form'].reportValidity = () => true;
  await page.elements['resend-form'].submit({ preventDefault() {} });
  assert.match(page.elements['resend-status'].textContent, /Si hay una cuenta/);
  assert.equal(page.elements['resend-button'].disabled, true);
  await page.elements['resend-form'].submit({ preventDefault() {} });
  assert.equal(calls, 1);
});

test('resend transport rejects unsafe requests and hides upstream account data', async () => {
  const { resendEmail } = await import('../lib/resend.mjs');
  const never = { anonKey: 'public', fetcher() { assert.fail('unexpected request'); } };
  for (const body of [null, {}, { email: 'bad' }, { email: 'x@example.com', token }, { email: 'a'.repeat(2048) }]) {
    assert.ok([400, 413].includes((await resendEmail(request(body), never)).status));
  }
  assert.equal((await resendEmail(request({ email: 'x@example.com' }, { origin: 'https://evil.test' }), never)).status, 403);
  for (const [upstream, expected] of [[200, 200], [429, 429], [401, 502], [500, 502]]) {
    const result = await resendEmail(request({ email: 'x@example.com' }), { anonKey: 'public', fetcher: async (url, init) => {
      assert.equal(url, 'https://api.volcano.dev/auth/resend-confirmation');
      assert.equal(init.redirect, 'error');
      return Response.json({ email_exists: true, token }, { status: upstream });
    } });
    assert.equal(result.status, expected);
    const body = await result.text(); assert.ok(!body.includes(token)); assert.ok(!body.includes('email_exists'));
  }
});
