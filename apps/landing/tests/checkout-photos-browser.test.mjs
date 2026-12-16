// Run with COBO_TEST_BROWSER_MODULE set to playwright-core/index.mjs. All requests are local fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

test('guest checkout renders public Woo and Shopify photos on both hosts without merchant data',
  { skip: !process.env.COBO_TEST_BROWSER_MODULE }, async t => {
    const { chromium } = await import(process.env.COBO_TEST_BROWSER_MODULE);
    const browser = await chromium.launch({ channel: process.env.COBO_TEST_BROWSER_CHANNEL || 'chrome' });
    t.after(() => browser.close());
    const bundle = await build({
      entryPoints: [new URL('../pwa/app.jsx', import.meta.url).pathname],
      bundle: true, write: false, minify: true, jsx: 'automatic', format: 'esm',
      loader: { '.svg': 'dataurl', '.css': 'empty' },
    });
    const fixtureImage = await readFile(new URL('../pwa/icon-192.png', import.meta.url));
    const gateway = 'https://02a6bh02k7.execute-api.us-east-2.amazonaws.com';
    const woo = 'https://store123.execute-api.us-east-2.amazonaws.com/wp-content/uploads/sol.jpg';
    const shop = 'https://cdn.shopify.com/s/files/sticker.jpg';
    const products = [woo, shop, 'https://unverified.example/wp-content/uploads/sol.jpg'].map((photoUrl, i) =>
      ({ id: String(i), name: ['Gorra', 'Sticker', 'Otro'][i], photoUrl, priceCents: 40, stockQuantity: 3 }));
    for (const origin of [gateway, 'https://www.cobo.run']) {
      const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' });
      page.setDefaultTimeout(12000);
      const unexpected = [];
      await page.route('**/*', route => {
        const req = route.request();
        if (req.url() === origin + '/app/') return route.fulfill({ contentType: 'text/html',
          body: '<div id="root"></div><script type="module" src="./app.js"></script>' });
        if (req.url() === origin + '/app/app.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
        if (req.url() === gateway + '/api/checkout') {
          const headers = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'content-type' };
          if (req.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
          if (req.postDataJSON().action === 'catalog') return route.fulfill({ headers,
            json: { businessName: 'Tienda de Erick', mode: 'production', maxCents: 3000, currency: 'MXN', products } });
          if (req.postDataJSON().action === 'history') return route.fulfill({ headers, json: { sales: [] } });
        }
        if ([woo, shop + '?width=420'].includes(req.url())) return route.fulfill({ contentType: 'image/png', body: fixtureImage });
        unexpected.push(req.url());
        return route.abort();
      });
      await page.goto(origin + '/app/' + (origin === gateway ? '' : '#tienda/caja'), { waitUntil: 'domcontentloaded' });
      if (origin === gateway) await page.getByRole('button', { name: 'Abrir Tienda de Erick' }).click();
      const images = page.locator('article img');
      await images.first().waitFor();
      assert.deepEqual(await images.evaluateAll(async els => {
        await Promise.all(els.map(img => img.decode()));
        return els.map(img => img.src);
      }), [woo, shop + '?width=420']);
      assert.deepEqual(unexpected, []);
      await page.close();
    }
  });
