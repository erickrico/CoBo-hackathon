import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const apiSource = await readFile(new URL('../../web/api.js', import.meta.url), 'utf8');

test('web RPC wraps arguments and returns the unwrapped response', async () => {
  let request;
  const context = vm.createContext({ fetch: async (url, options) => {
    request = { url, ...options };
    return { ok: true, json: async () => ({ products: [] }) };
  } });
  vm.runInContext(apiSource.replaceAll('export ', ''), context);
  await vm.runInContext('bffRpc("products-list", {limit:500})', context);
  assert.equal(request.url, '/api/rpc/products-list');
  assert.deepEqual(JSON.parse(request.body), { payload: { limit: 500 } });
  assert.equal(request.credentials, 'same-origin');
});

test('web RPC exposes structured API errors as readable messages', async () => {
  const context = vm.createContext({ fetch: async () => ({
    ok: false, status: 400,
    json: async () => ({ error: { code: 'INVALID_REQUEST', message: 'Invalid period', details: { field: 'period' } } }),
  }) });
  vm.runInContext(apiSource.replaceAll('export ', ''), context);
  await assert.rejects(vm.runInContext('bffRpc("sales-report")', context), error => {
    assert.equal(error.message, 'Invalid period');
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.equal(error.status, 400);
    assert.equal(error.details.field, 'period');
    return true;
  });
});

test('authenticated load failure removes sample data and can recover', async () => {
  const element = { addEventListener() {} };
  const context = vm.createContext({
    initialData: () => ({ products: [{ id: 'sample' }], sales: [{ id: 'sample' }] }),
    document: { querySelector: () => element, addEventListener() {} },
    window: { addEventListener() {} },
  });
  let source = await readFile(new URL('../../web/app.js', import.meta.url), 'utf8');
  source = source.replace(/import[\s\S]*?from '[^']+';/g, '').replace(/bootstrap\(\);\s*$/, '');
  vm.runInContext(source, context);
  await vm.runInContext(`
    render = () => {};
    refreshBffData = async () => { throw new Error('Service unavailable'); };
    enterBff({id:'real-user'});
  `, context);
  assert.equal(vm.runInContext('data.products.length + data.sales.length', context), 0);
  assert.equal(vm.runInContext('state.bffReady', context), false);
  assert.equal(vm.runInContext('state.loadError', context), 'Service unavailable');
  await vm.runInContext('refreshBffData = async () => {}; enterBff(state.user)', context);
  assert.equal(vm.runInContext('state.bffReady', context), true);
  assert.equal(vm.runInContext('state.loadError', context), null);
});
