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
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const browser = await chromium.launch({ channel: process.env.COBO_TEST_BROWSER_CHANNEL || 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  const exceptions = []; page.on('pageerror', error => exceptions.push(error.message));
  await page.addInitScript(() => {
    let authenticated = false, merchant = null, bank = null; const products = [];
    if (new URL(location.href).searchParams.get('catalog') === 'long') {
      for (let i = 0; i < 40; i++) products.push({ id: 'fixture-product-' + i, name: 'Producto de prueba ' + (i + 1), priceCents: 1234, icon: 'box', trackStock: false, quickAccess: true });
    }
    const bankScenario = new URL(location.href).searchParams.get('bank');
    const snapshot = () => ({ merchant, bankAccount: bank, activation: {
      state: bank ? bank.status === 'REJECTED' ? 'error' : bank.status.toLowerCase() : merchant ? 'needs_bank_account' : 'needs_profile', paymentsEnabled: false,
      bankSubmission: !bank || bank.status === 'REJECTED' ? 'allowed' : 'locked',
      access: { registrationEnabled: Boolean(bankScenario && bankScenario !== 'denied' && (!bank || bank.status === 'REJECTED')) },
      recovery: { canResubmit: !bank || bank.status === 'REJECTED', canCorrect: bank?.status === 'REJECTED', sameClabeAllowed: !bank },
    }, capabilities: { paymentMode: bankScenario ? 'live' : 'unconfigured', providerEnvironment: bankScenario ? 'production' : 'unconfigured', merchantPeyAvailable: true } });
    window.calls = [];
    window.holds = {};
    window.holdNext = name => { window.holds[name] = {}; window.holds[name].promise = new Promise(resolve => { window.holds[name].release = resolve; }); };

    window.fixtureApi = {
      getSession: async () => ({ authenticated, user: authenticated ? { id: 'own-user', email: 'own@example.test', userMetadata: {} } : null }),
      googleSignInUrl: () => '/api/auth/oauth/google?returnTo=merchant',
      signIn: async credentials => { window.calls.push(['signin', credentials.email]); authenticated = true; return { authenticated: true }; },
      getMerchant: async () => snapshot(),
      saveProfile: async fields => { merchant = { id: 'own-merchant', ...fields }; return snapshot(); },
      getShopifyStatus: async () => ({ shopify: { configured: true, state: 'disconnected', productCount: 0, verifiedBinding: false } }),
      getWooCommerceStatus: async () => ({ woocommerce: window.wooStatus || { configured: true, state: 'disconnected', verifiedBinding: false } }),
      connectWooCommerce: async ({ storeUrl }) => {
        window.calls.push(['woo-connect', storeUrl]);
        window.wooStatus = { configured: true, state: 'connecting', pendingStoreUrl: storeUrl, verifiedBinding: false };
        return { authorizeUrl: storeUrl + '/wc-auth/v1/authorize?user_id=fixture', callbackUrl: 'https://www.cobo.run/woocommerce/callback' };
      },
      importWooCommerce: async () => {
        window.calls.push(['woo-import']);
        return { woocommerce: { ...window.wooStatus, importedCount: 1 } };
      },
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
    const slow = Math.min(15000, Number(new URL(location.href).searchParams.get('slow')) || 0);
    for (const [name, fn] of Object.entries(window.fixtureApi)) {
      if (name === 'googleSignInUrl') continue;
      window.fixtureApi[name] = async (...args) => {
        const hold = window.holds[name];
        if (hold && !hold.started) { hold.started = true; await hold.promise; }
        if (slow) await new Promise(resolve => setTimeout(resolve, slow));
        const signal = args.at(-1)?.signal;
        if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        return fn(...args);
      };
    }
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.goto(origin);
  await page.getByRole('button', { name: 'Continuar con Google' }).waitFor();
  assert.equal(await page.locator('.welcome-art').evaluate(el => getComputedStyle(el).backgroundImage), 'none');
  assert.equal(await page.locator('.welcome-art canvas').count(), 1);
  await page.getByRole('button', { name: 'Continuar con correo' }).click();
  await page.getByLabel('Correo', { exact: true }).fill('own@example.test');
  await page.getByLabel('Contraseña', { exact: true }).fill('only-a-test-password');
  await page.evaluate(() => window.holdNext('signIn'));
  await page.getByRole('button', { name: 'Iniciar sesión', exact: true }).click();
  const signing = page.getByRole('button', { name: 'Iniciando sesión…', exact: true });
  await signing.waitFor();
  assert.equal(await signing.getAttribute('aria-busy'), 'true');
  assert.equal(await signing.getAttribute('disabled'), null);
  await signing.click({ force: true });
  await page.evaluate(() => window.holds.signIn.release());

  await page.getByLabel('Tu nombre', { exact: true }).fill('Ana Mercado');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await page.getByRole('heading', { name: 'Prepara tus cobros.' }).waitFor();
  assert.match(await page.locator('body').innerText(), /estimación/);
  await page.getByRole('button', { name: 'Lo haré después' }).click();
  await page.getByRole('heading', { name: '¿Ya vendes en línea?' }).waitFor();
  await page.getByRole('button', { name: 'Shopify', exact: true }).click();
  await page.getByRole('heading', { name: '¿Ya vendes en Shopify?' }).waitFor();
  const shopField = page.getByLabel('Tu tienda Shopify');
  const connectShop = page.getByRole('button', { name: 'Conectar Shopify', exact: true });
  const authorizeShop = page.getByRole('link', { name: 'Continuar en Shopify ↗' });
  const shopCalls = () => page.evaluate(() => window.calls.filter(([action]) => action === 'shopify'));
  // Reproduce a mobile paste without reading or changing the system clipboard.
  await shopField.evaluate(input => {
    const text = '  HTTPS://9BDMVX-0P.MYSHOPIFY.COM/products/cafe?ref=copy#taza\u00a0';
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }));
  });
  assert.equal(await shopField.inputValue(), '9bdmvx-0p.myshopify.com');
  assert.deepEqual(await shopCalls(), []);
  await shopField.fill('https://9bdmvx-0p.myshopify.com/');
  await connectShop.click();
  assert.equal(await shopField.inputValue(), '9bdmvx-0p.myshopify.com');
  await authorizeShop.waitFor();
  assert.deepEqual(await shopCalls(), [['shopify', '9bdmvx-0p.myshopify.com']]);
  await shopField.fill('https://9bdmvx-0p.myshopify.com.example.org/');
  await connectShop.click();
  assert.equal(await shopField.getAttribute('aria-invalid'), 'true');
  assert.equal(await authorizeShop.count(), 0);
  assert.equal((await shopCalls()).length, 1);
  await shopField.fill('ana-store.myshopify.com');
  await shopField.press('Enter');
  await authorizeShop.waitFor();
  assert.deepEqual((await shopCalls()).at(-1), ['shopify', 'ana-store.myshopify.com']);
  assert.equal(await page.getByRole('button', { name: 'Importar mi catálogo' }).count(), 0);
  await page.getByRole('button', { name: 'Cambiar tienda' }).click();
  await page.getByRole('button', { name: 'WooCommerce', exact: true }).click();
  assert.equal(await authorizeShop.count(), 0);
  const wooField = page.getByLabel('Dirección de tu tienda WooCommerce');
  await wooField.fill('https://usuario:clave@tienda.example/');
  await page.getByRole('button', { name: 'Conectar WooCommerce' }).click();
  assert.equal(await wooField.getAttribute('aria-invalid'), 'true');
  assert.equal(await page.evaluate(() => window.calls.some(call => call[0] === 'woo-connect')), false);
  await page.getByRole('button', { name: 'Empezar sin tienda' }).click();
  await page.getByText('Tu caja está en blanco.', { exact: false }).waitFor();
  assert.equal(await page.title(), 'Caja · CoBo');
  await page.getByRole('button', { name: 'Traer productos de Shopify o WooCommerce' }).click();
  await page.getByRole('button', { name: 'WooCommerce', exact: true }).click();
  await wooField.fill('  HTTPS://Tienda.Example/mi-tienda/ ');
  await wooField.press('Enter');
  const wooLink = page.getByRole('link', { name: 'Continuar en WooCommerce ↗' });
  await wooLink.waitFor();
  assert.equal(await wooField.inputValue(), 'https://tienda.example/mi-tienda');
  assert.equal(await wooLink.getAttribute('href'), 'https://tienda.example/mi-tienda/wc-auth/v1/authorize?user_id=fixture');
  assert.equal(await wooLink.getAttribute('target'), '_blank');
  await page.getByRole('button', { name: 'Revisar estado' }).click();
  assert.equal(await page.getByRole('button', { name: 'Importar mi catálogo' }).count(), 0);
  await page.evaluate(() => {
    window.wooStatus = { configured: true, state: 'connected', verifiedBinding: true, storeUrl: 'https://tienda.example/mi-tienda',
      currency: 'MXN', lastSyncedAt: '2026-12-15T10:00:00Z', productCount: 1, readyCount: 1, unavailableCount: 0 };
    window.dispatchEvent(new Event('focus'));
  });
  await page.getByRole('button', { name: 'Ir a mi Caja' }).waitFor();
  assert.equal(await page.evaluate(() => window.calls.some(call => call[0] === 'woo-import')), false);
  await page.getByRole('button', { name: 'Actualizar catálogo' }).click();
  await page.getByRole('heading', { name: 'Trayendo tu catálogo' }).waitFor();
  assert.equal(await page.getByText('Catálogo actualizado').count(), 0);
  await page.evaluate(() => {
    window.wooStatus.lastSyncedAt = '2026-12-15T10:05:00Z';
    window.originalProducts = window.fixtureApi.listProducts;
    window.fixtureApi.listProducts = async () => ({ products: [{ id: 'woo-id', name: 'Taza de barro', priceCents: 1500, stockQuantity: 3,
      external: { source: 'woocommerce', storeUrl: window.wooStatus.storeUrl, productTitle: 'Taza de barro', productId: '42', available: true } }], hasMore: false });
  });
  await page.getByRole('button', { name: 'Revisar estado' }).click();
  await page.getByRole('heading', { name: 'Catálogo actualizado' }).waitFor();
  await page.getByRole('button', { name: 'Ir a mi Caja' }).click();
  await page.getByRole('button', { name: 'Agregar Taza de barro' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([name]) => name.startsWith('woo-'))), [['woo-connect', 'https://tienda.example/mi-tienda'], ['woo-import']]);
  await page.getByRole('button', { name: 'Mi cuenta', exact: true }).click();
  await page.getByRole('button', { name: 'Tienda en línea · Shopify o WooCommerce' }).click();
  await page.getByRole('heading', { name: 'Tu tienda en WooCommerce' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Shopify', exact: true }).count(), 0);
  await page.evaluate(() => { window.fixtureApi.listProducts = window.originalProducts; });
  await page.getByRole('button', { name: 'Ir a mi Caja', exact: true }).click();
  await page.getByText('Tu caja está en blanco.', { exact: false }).waitFor();
  // Only the root vertical gesture compacts chrome; layout and horizontal changes do not.
  await page.evaluate(() => { const filler = document.createElement('div'); filler.id = 'scroll-fixture'; filler.style.height = '1800px'; document.querySelector('.app-main').append(filler); });
  assert.equal(await page.locator('.tabs').evaluate(el => el.getBoundingClientRect().height), 56);
  await page.waitForTimeout(300);
  await page.mouse.move(190, 400); await page.mouse.wheel(0, 160);
  await page.waitForTimeout(250);
  await page.waitForFunction(() => document.querySelector('.tabs.compact'));
  assert.equal(await page.locator('.tabs').evaluate(el => el.getBoundingClientRect().height), 44);
  assert.equal(await page.getByRole('button', { name: 'Ventas', exact: true }).count(), 1);
  assert.equal(await page.locator('.quick-circle').evaluate(el => el.getBoundingClientRect().width), 44);
  await page.evaluate(() => { document.querySelector('#scroll-fixture').style.height = '2000px'; });
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.tabs.compact').count(), 1);
  await page.mouse.wheel(0, -80);
  await page.waitForTimeout(150);
  await page.waitForFunction(() => !document.querySelector('.tabs.compact'));
  await page.mouse.wheel(120, 0);
  assert.equal(await page.locator('.tabs.compact').count(), 0);
  await page.mouse.wheel(0, 100);
  await page.waitForFunction(() => document.querySelector('.tabs.compact'));
  await page.getByRole('button', { name: 'Ventas', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.tabs.compact'));
  await page.getByRole('button', { name: 'Caja', exact: true }).click();
  await page.evaluate(() => { document.querySelector('#scroll-fixture')?.remove(); document.querySelector('.app-main').scrollTop = 0; });

  await page.getByRole('button', { name: 'Cobro rápido', exact: true }).first().click();
  await page.waitForFunction(() => document.title === 'Cobro rápido · CoBo');
  await page.getByRole('button', { name: 'Ventas', exact: true }).click();
  await page.waitForFunction(() => document.title === 'Ventas · CoBo');
  await page.getByText('Las ventas de este periodo aparecerán aquí.').waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  await page.evaluate(() => window.holdNext('salesReport'));
  await page.getByRole('button', { name: 'Semana', exact: true }).click();
  await page.waitForFunction(() => window.holds.salesReport.started);
  assert.equal(await page.getByText('Las ventas de este periodo aparecerán aquí.').count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Día', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.getByText('Actualizando ventas', { exact: true }).waitFor({ state: 'attached' });
  await page.evaluate(() => window.holds.salesReport.release());
  await page.waitForFunction(() => document.querySelector('.segments button:last-child')?.getAttribute('aria-pressed') === 'true');

  await page.getByRole('button', { name: 'Caja', exact: true }).click();
  await page.waitForFunction(() => document.title === 'Caja · CoBo');
  assert.doesNotMatch(await page.locator('body').innerText(), /Erick|Bazar Luna|Playera básica/);
  await page.getByRole('button', { name: 'Agregar producto', exact: true }).click();
  await page.getByLabel('Nombre del producto').fill('Producto de Ana'); await page.getByLabel('Precio en MXN').fill('12.34');
  await page.getByRole('button', { name: 'Guardar producto' }).click();
  await page.getByText('Producto de Ana', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Agregar Producto de Ana', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: /Cobrar ·/ }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Ajustes de mi cuenta' }).count(), 0);
  assert.equal(await page.locator('.activation-banner').count(), 0);
  await page.evaluate(() => { window.holdNext('getSession'); window.holdNext('listProducts'); window.dispatchEvent(new Event('focus')); });
  await page.waitForFunction(() => window.holds.getSession.started && window.holds.listProducts.started);
  assert.equal(await page.getByText('Producto de Ana', { exact: true }).count(), 1);
  assert.match(await page.getByRole('button', { name: /Cobrar ·/ }).innerText(), /12.34/);
  assert.equal(await page.getByText('Preparando tu tienda', { exact: true }).count(), 0);
  await page.evaluate(() => { window.holds.getSession.release(); window.holds.listProducts.release(); });
  await page.waitForFunction(() => !document.querySelector('.refresh-indicator'));
  assert.equal(await page.evaluate(() => window.calls.filter(call => call[0] === 'signin').length), 1);

  await page.getByRole('button', { name: 'Mi cuenta', exact: true }).click();
  await page.waitForFunction(() => document.title === 'Ajustes · CoBo');
  await page.getByLabel('Llave de Pey').fill('sk_live_TEST_ONLY_NOT_A_CREDENTIAL');
  await page.getByRole('checkbox').check(); await page.getByRole('button', { name: 'Conectar mi cuenta', exact: true }).click();
  await page.waitForFunction(() => window.calls.some(call => call[0] === 'pey'));
  assert.equal(await page.getByLabel('Llave de Pey').inputValue(), '');
  assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes('sk_live_')), false);
  // Only in-memory service doubles enable this charge path; no QR or provider call exists.
  await page.evaluate(() => {
    const getMerchant = window.fixtureApi.getMerchant;
    window.fixtureApi.getMerchant = async (...args) => {
      const value = await getMerchant(...args);
      return { ...value, activation: { ...value.activation, state: 'active', paymentsEnabled: true }, capabilities: { ...value.capabilities, paymentMode: 'live', providerEnvironment: 'production' } };
    };
    window.holdNext('createSale'); window.holdNext('getSale');
    const sale = { id: 'fixture-sale', status: 'creation_unknown', totalCents: 1234, createdAt: new Date().toISOString() };
    window.fixtureApi.createSale = async request => { window.calls.push(['charge', request.idempotencyKey]); window.holds.createSale.started = true; await window.holds.createSale.promise; return { sale }; };
    window.fixtureApi.getSale = async () => { window.holds.getSale.started = true; await window.holds.getSale.promise; return { sale }; };
    location.hash = '#merchant/caja'; window.dispatchEvent(new Event('focus'));
  });
  await page.getByRole('button', { name: /Cobrar ·/ }).click();
  await page.getByRole('button', { name: 'Generar QR', exact: true }).click();
  await page.waitForFunction(() => window.holds.createSale.started);
  await page.getByRole('button', { name: 'Creando código…' }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Revisar cobro' }).count(), 1);
  await page.getByRole('button', { name: 'Creando código…' }).click({ force: true });
  assert.equal(await page.evaluate(() => window.calls.filter(call => call[0] === 'charge').length), 1);
  await page.evaluate(() => { window.holds.createSale.release(); window.holds.getSale.release(); });
  await page.getByRole('button', { name: 'Consultar estado' }).waitFor();
  await page.evaluate(() => window.holdNext('getSale'));
  await page.getByRole('button', { name: 'Consultar estado' }).click();
  await page.getByRole('button', { name: 'Consultando…', exact: true }).waitFor();
  assert.equal(await page.locator('.charge-total').count(), 1);
  await page.evaluate(() => window.holds.getSale.release());
  await page.getByRole('button', { name: 'Consultar estado' }).waitFor();
  await page.getByRole('button', { name: 'Volver a Caja', exact: true }).click();
  // Use two providers and a second Woo shop, with overlapping remote product identifiers.
  await page.evaluate(() => {
    const base = { state: 'connected', configured: true, verifiedBinding: true, currency: 'MXN', productCount: 1, lastSyncedAt: '2026-12-15T11:30:00Z' };
    const one = { ...base, shopDomain: 'uno.myshopify.com' };
    const two = { ...base, storeUrl: 'https://dos.example', storeId: '11111111-1111-5111-8111-111111111111' };
    const three = { ...base, storeUrl: 'https://tres.example', storeId: '22222222-2222-5222-8222-222222222222' };
    window.fixtureApi.getShopifyStatus = async () => ({ shopify: { ...one, multiStore: true, stores: [one] } });
    window.fixtureApi.getWooCommerceStatus = async () => ({ woocommerce: { ...base, multiStore: true, stores: [two, three] } });
    window.fixtureApi.importWooCommerce = async ({ storeId }) => {
      window.calls.push(['scoped-import', storeId]);
      three.lastSyncedAt = '2026-12-15T11:40:00Z';
      return window.fixtureApi.getWooCommerceStatus();
    };
    const products = [one, two, three].map((shop, i) => ({ id: 'remote-' + i, name: ['Café', 'Pan', 'Taza'][i], priceCents: [4500, 3500, 7000][i],
      stockQuantity: 3, trackStock: true, external: { source: i ? 'woocommerce' : 'shopify', productId: '48', available: true, eligible: true,
        storeUrl: shop.storeUrl, shopDomain: shop.shopDomain } }));
    window.fixtureApi.listProducts = async () => ({ products, hasMore: false });
    window.fixtureApi.createSale = async request => {
      window.calls.push(['combined', request]);
      return { sale: { id: 'combined', status: 'paid', totalCents: 8000 } };
    };
    window.fixtureApi.getSale = async () => ({ sale: { id: 'combined', status: 'paid', totalCents: 8000, createdAt: new Date().toISOString(), number: 1,
      items: products.slice(0, 2).map(p => ({ productId: p.id, quantity: 1, name: p.name, unitPriceCents: p.priceCents })),
      storeOrders: [{ provider: 'shopify', address: one.shopDomain, state: 'synced', totalCents: 4500 },
        { provider: 'woocommerce', address: two.storeUrl, state: 'synced', totalCents: 3500 }] } });
  });
  await page.getByRole('button', { name: 'Mi cuenta', exact: true }).click();
  await page.getByRole('button', { name: 'Tienda en línea · Shopify o WooCommerce' }).click();
  await page.getByRole('heading', { name: 'Tus tiendas' }).waitFor();
  assert.equal(await page.locator('.store-row').count(), 3);
  await page.getByRole('button', { name: /tres\.example/ }).click();
  await page.getByRole('button', { name: 'Actualizar catálogo' }).click();
  await page.getByRole('heading', { name: 'Catálogo actualizado' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c[0] === 'scoped-import')), [['scoped-import', '22222222-2222-5222-8222-222222222222']]);
  await page.getByRole('button', { name: 'Ir a mi Caja' }).click();
  await page.getByRole('button', { name: 'Agregar Café', exact: true }).click();
  await page.getByRole('button', { name: 'Agregar Pan', exact: true }).click();
  await page.getByText('2 tiendas · Un solo QR').waitFor();
  await page.getByRole('button', { name: /Cobrar · .*80/ }).click();
  const review = page.getByRole('dialog');
  await review.getByText('Un solo QR para 2 tiendas').waitFor();
  assert.match(await review.innerText(), /uno\.myshopify\.com[\s\S]*45/);
  assert.match(await review.innerText(), /dos\.example[\s\S]*35/);
  await page.getByRole('button', { name: 'Generar QR' }).click();
  await page.getByRole('button', { name: 'Ver comprobante' }).click();
  await page.getByText('Pedido confirmado', { exact: true }).nth(1).waitFor();
  const combined = await page.evaluate(() => window.calls.filter(c => c[0] === 'combined'));
  assert.equal(combined.length, 1);
  assert.equal(combined[0][1].expectedTotalCents, 8000);
  assert.deepEqual(combined[0][1].items, [{ productId: 'remote-0', quantity: 1 }, { productId: 'remote-1', quantity: 1 }]);
  await page.evaluate(() => { location.hash = '#merchant/perfil'; });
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
  await page.goto(origin + '/?slow=1500');
  await page.getByText('Preparando tu tienda', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Reintentar sesión' }).count(), 0);
  await page.getByRole('button', { name: 'Continuar con correo' }).waitFor();
  for (const route of ['demo/caja', 'demo/venta/old-sale', 'demo/recibo/old-sale']) {
    await page.goto(origin + '/#' + route);
    await page.getByRole('button', { name: 'Continuar con correo' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Probar sin dinero real' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: /Simular pago|Generar QR/ }).count(), 0);
    assert.equal(await page.evaluate(() => location.hash), '');
    assert.deepEqual(await page.evaluate(() => window.calls), []);
  }
  assert.deepEqual(exceptions, []);
});
