import test from 'node:test';
import assert from 'node:assert/strict';
import { shopifyCallbackPage } from '../lib/auth-pages.mjs';

test('Shopify callback is an inert, private browser fallback', async () => {
  const response = shopifyCallbackPage();
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(response.headers.get('Content-Security-Policy'), /connect-src 'none'/);
  assert.match(html, /history.replaceState\(null, '', '\/shopify\/callback'\)/);
  assert.match(html, /no confirma que la tienda esté conectada/);
  assert.doesNotMatch(html, /fetch\(|localStorage|cobo:\/\/|location\.search/);
});
