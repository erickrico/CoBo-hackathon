// Optional local browser check. No live auth, Shopify, Pey, or payment calls are made.
// COBO_TEST_BROWSER_MODULE=/absolute/path/to/playwright-core/index.mjs node --test tests/merchant-browser.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

test('merchant welcome, onboarding, own blank catalog, settings and return isolation in a browser', { skip: !process.env.COBO_TEST_BROWSER_MODULE }, async t => {
  const { chromium } = await import(process.env.COBO_TEST_BROWSER_MODULE);
  const dir = await mkdtemp(join(tmpdir(), 'cobo-merchant-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await build({ entryPoints: [new URL('../pwa/app.jsx', import.meta.url).pathname], outdir: dir, bundle: true, jsx: 'automatic', format: 'esm', loader: { '.svg': 'file', '.ttf': 'file' }, plugins: [{ name: 'fixture-api', setup(b) { b.onResolve({ filter: /merchant-api\.mjs$/ }, () => ({ path: 'api', namespace: 'fixture' })); b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const merchantApi = window.fixtureApi;' })); } }] });
  const server = createServer(async (req, res) => {
    if (req.url.split('?')[0] === '/' || req.url.split('?')[0] === '/app/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>'); return; }
    try { const path = req.url.split('?')[0]; const data = await readFile(join(dir, path)); res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream'); res.end(data); } catch { res.statusCode = 404; res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ channel: process.env.COBO_TEST_BROWSER_CHANNEL || 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const exceptions = []; page.on('pageerror', error => exceptions.push(error.message));
  await page.addInitScript(() => {
    let authenticated = false, merchant = null, bank = null; const products = [];
    const bankScenario = new URL(location.href).searchParams.get('bank');
    const snapshot = () => ({ merchant, bankAccount: bank, activation: {
      state: bank ? bank.status === 'REJECTED' ? 'error' : bank.status.toLowerCase() : merchant ? 'needs_bank_account' : 'needs_profile', paymentsEnabled: false,
      bankSubmission: !bank || bank.status === 'REJECTED' ? 'allowed' : 'locked',
      access: { registrationEnabled: Boolean(bankScenario && bankScenario !== 'denied' && (!bank || bank.status === 'REJECTED')) },
      recovery: { canResubmit: !bank || bank.status === 'REJECTED', canCorrect: bank?.status === 'REJECTED', sameClabeAllowed: !bank },
    }, capabilities: { paymentMode: bankScenario ? 'live' : 'unconfigured', providerEnvironment: bankScenario ? 'production' : 'unconfigured', merchantPeyAvailable: true } });
    window.calls = [];
    window.fixtureApi = {
      getSession: async () => ({ authenticated, user: authenticated ? { id: 'own-user', email: 'own@example.test', userMetadata: {} } : null }),
      googleSignInUrl: () => '/api/auth/oauth/google?returnTo=merchant',
      signIn: async credentials => { window.calls.push(['signin', credentials.email]); authenticated = true; return { authenticated: true }; },
      getMerchant: async () => snapshot(),
      saveProfile: async fields => { merchant = { id: 'own-merchant', ...fields }; return snapshot(); },
      getShopifyStatus: async () => ({ shopify: { configured: true, state: 'disconnected', productCount: 0, verifiedBinding: false } }),
      connectShopify: async ({ shopDomain }) => { window.calls.push(['shopify', shopDomain]); return { authorizeUrl: 'https://example.test/shopify-authorize', callbackUrl: 'https://example.test/callback' }; },
      listProducts: async () => ({ products, hasMore: false }), listCategories: async () => ({ categories: [], hasMore: false }),
      salesReport: async () => ({ sales: [], nextCursor: null, summary: { paid: { totalCents: 0 }, pending: { totalCents: 0 } } }),
      saveProduct: async fields => { const product = { id: 'own-product', ...fields }; products.push(product); return { product }; },
      connectPey: async ({ apiKey }) => { window.calls.push(['pey', apiKey]); return snapshot(); },
      submitBankAccount: async (fields, { signal } = {}) => {
        window.calls.push(['bank', fields.idempotencyKey]);
        if (bankScenario === 'cancel') return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(Error('Fixture cancelled'), { name: 'AbortError', ambiguous: true })), { once: true }));
        if (bankScenario === 'transport') throw Object.assign(Error('Fixture disconnected'), { ambiguous: true });
        bank = { id: 'fixture-bank', holderName: fields.holderName, entity: fields.entity, clabeMasked: '•••• •••• •••• 5713', status: bankScenario === 'rejected' ? 'REJECTED' : 'PENDING' };
        if (bankScenario === 'rejected') throw Object.assign(Error('Fixture rejection'), { code: 'PROVIDER_REJECTED', status: 422 });
        return snapshot();
      },
      logout: async () => { authenticated = false; },
      createSale: async () => { throw Error('Unexpected payment creation'); },
    };
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.goto(origin);
  await page.getByRole('button', { name: 'Continuar con Google' }).waitFor();
  await page.getByRole('button', { name: 'Continuar con correo' }).click();
  await page.getByLabel('Correo', { exact: true }).fill('own@example.test');
  await page.getByLabel('Contraseña', { exact: true }).fill('only-a-test-password');
  await page.getByRole('button', { name: 'Iniciar sesión', exact: true }).click();
  await page.getByLabel('Tu nombre', { exact: true }).fill('Ana Mercado');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await page.getByRole('heading', { name: 'Prepara tus cobros.' }).waitFor();
  assert.match(await page.locator('body').innerText(), /estimación/);
  await page.getByRole('button', { name: 'Lo haré después' }).click();
  await page.getByRole('heading', { name: '¿Ya vendes en Shopify?' }).waitFor();
  await page.getByLabel('Tu tienda Shopify').fill('ana-store.myshopify.com');
  await page.getByRole('button', { name: 'Conectar Shopify', exact: true }).click();
  await page.getByRole('link', { name: 'Continuar en Shopify ↗' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Importar mi catálogo' }).count(), 0);
  await page.getByRole('button', { name: 'Empezar sin tienda' }).click();
  await page.getByText('Tu caja está en blanco.', { exact: false }).waitFor();
  assert.equal(await page.title(), 'Caja · CoBo');
  await page.getByRole('button', { name: 'Cobro rápido', exact: true }).first().click();
  await page.waitForFunction(() => document.title === 'Cobro rápido · CoBo');
  await page.getByRole('button', { name: 'Ventas', exact: true }).click();
  await page.waitForFunction(() => document.title === 'Ventas · CoBo');
  await page.getByText('Las ventas de este periodo aparecerán aquí.').waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  await page.getByRole('button', { name: 'Caja', exact: true }).click();
  await page.waitForFunction(() => document.title === 'Caja · CoBo');
  assert.doesNotMatch(await page.locator('body').innerText(), /Erick|Bazar Luna|Playera básica/);
  await page.getByRole('button', { name: 'Agregar producto', exact: true }).click();
  await page.getByLabel('Nombre del producto').fill('Producto de Ana'); await page.getByLabel('Precio en MXN').fill('12.34');
  await page.getByRole('button', { name: 'Guardar producto' }).click();
  await page.getByText('Producto de Ana', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Agregar Producto de Ana', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: /Cobrar ·/ }).isDisabled(), true);
  await page.getByRole('button', { name: 'Ajustes de mi cuenta' }).click();
  await page.waitForFunction(() => document.title === 'Ajustes · CoBo');
  await page.getByLabel('Llave de Pey').fill('sk_live_TEST_ONLY_NOT_A_CREDENTIAL');
  await page.getByRole('checkbox').check(); await page.getByRole('button', { name: 'Conectar mi cuenta', exact: true }).click();
  await page.waitForFunction(() => window.calls.some(call => call[0] === 'pey'));
  assert.equal(await page.getByLabel('Llave de Pey').inputValue(), '');
  assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes('sk_live_')), false);
  await page.getByRole('button', { name: 'Cerrar sesión' }).click();
  await page.getByRole('button', { name: 'Continuar con correo' }).waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('cobo.merchant.own-user.pending.v1')), null);
  // All bank operations below are this in-memory fixture, never HTTP/provider mutations.
  for (const scenario of ['pending', 'transport', 'cancel', 'rejected', 'denied']) {
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(origin + '/?bank=' + scenario);
    await page.getByRole('button', { name: 'Continuar con correo' }).click();
    await page.getByLabel('Correo', { exact: true }).fill('own@example.test');
    await page.getByLabel('Contraseña', { exact: true }).fill('only-a-test-password');
    await page.getByRole('button', { name: 'Iniciar sesión', exact: true }).click();
    await page.getByLabel('Tu nombre').fill('Ana Mercado');
    await page.getByRole('button', { name: 'Continuar', exact: true }).click();
    if (scenario === 'denied') {
      await page.getByText('La activación bancaria todavía no está habilitada', { exact: false }).waitFor();
      assert.equal(await page.getByLabel('CLABE · 18 dígitos').count(), 0);
      assert.equal(await page.evaluate(() => window.calls.filter(call => call[0] === 'bank').length), 0);
      continue;
    }
    await page.getByLabel('Nombre del titular').fill('Fixture Holder');
    await page.getByLabel('CLABE · 18 dígitos').fill('012180015826225714');
    assert.equal(await page.getByRole('button', { name: 'Revisar cuenta', exact: true }).isDisabled(), true);
    await page.getByLabel('CLABE · 18 dígitos').fill('012180015826225713');
    await page.getByRole('button', { name: 'Revisar cuenta', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Iniciar activación' }).isDisabled(), true);
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Iniciar activación' }).click();
    if (scenario === 'cancel') await page.getByRole('button', { name: 'Cancelar espera' }).click();
    await page.getByRole('heading', { name: scenario === 'pending' ? 'Todo listo por tu parte.' : ['transport', 'cancel'].includes(scenario) ? 'Tu solicitud está por confirmar.' : 'Revisa tu cuenta.' }).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /Fixture disconnected|Fixture rejection/);
    assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes('012180015826225713')), false);
    assert.equal(await page.evaluate(() => window.calls.filter(call => call[0] === 'bank').length), 1);
    if (['transport', 'cancel'].includes(scenario)) {
      await page.getByRole('button', { name: 'Actualizar estado' }).click();
      await page.getByRole('heading', { name: 'Tu solicitud está por confirmar.' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Iniciar activación' }).count(), 0);
      assert.equal(await page.evaluate(() => window.calls.filter(call => call[0] === 'bank').length), 1);
    }
    if (scenario === 'rejected') {
      await page.getByRole('button', { name: 'Corregir datos' }).click();
      assert.equal(await page.getByLabel('CLABE · 18 dígitos').inputValue(), '');
      await page.getByText('registra una CLABE diferente', { exact: false }).waitFor();
    }
  }
  assert.deepEqual(exceptions, []);
});
