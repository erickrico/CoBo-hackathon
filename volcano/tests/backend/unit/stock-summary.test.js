'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LOW_STOCK_THRESHOLD,
  classifyStockAlert,
  summarizeStock,
} = require('../../../functions/_shared/backend/services/catalog');
const { reportSales } = require('../../../functions/_shared/backend/services/sales');

test('classifyStockAlert enforces <= 0 out_of_stock and 1..2 low_stock for tracked products', () => {
  assert.equal(LOW_STOCK_THRESHOLD, 2);
  for (const qty of [-5, -1, 0]) {
    assert.equal(classifyStockAlert(true, qty), 'out_of_stock', `qty ${qty}`);
  }
  for (const qty of [1, 2]) {
    assert.equal(classifyStockAlert(true, qty), 'low_stock', `qty ${qty}`);
  }
  for (const qty of [3, 10, 100]) {
    assert.equal(classifyStockAlert(true, qty), null, `qty ${qty}`);
  }
  for (const qty of [0, 1, 2, -1, null, undefined]) {
    assert.equal(classifyStockAlert(false, qty), null, `untracked qty ${qty}`);
  }
  assert.equal(classifyStockAlert(true, null), null);
  assert.equal(classifyStockAlert(true, undefined), null);
});

test('summarizeStock returns zeros when view has no rows and maps view counts when present', async () => {
  const emptyDb = {
    from(table) {
      assert.equal(table, 'product_stock_counts');
      return {
        select() { return this; },
        eq() { return this; },
        limit() { return this; },
        then(resolve) { return Promise.resolve({ data: [], error: null }).then(resolve); },
      };
    },
  };
  assert.deepEqual(await summarizeStock(emptyDb, 'u1'), { lowStockCount: 0, outOfStockCount: 0 });

  const populatedDb = {
    from(table) {
      assert.equal(table, 'product_stock_counts');
      return {
        select() { return this; },
        eq() { return this; },
        limit() { return this; },
        then(resolve) {
          return Promise.resolve({ data: [{ low_stock_count: 3, out_of_stock_count: 2 }], error: null }).then(resolve);
        },
      };
    },
  };
  assert.deepEqual(await summarizeStock(populatedDb, 'u1'), { lowStockCount: 3, outOfStockCount: 2 });
});

test('reportSales includes stock summary in unconfigured mode when includeSummary and skips when suppressed', async () => {
  let stockQueries = 0;
  const db = {
    from(table) {
      if (table === 'product_stock_counts') stockQueries += 1;
      return {
        select() { return this; },
        eq() { return this; },
        limit() { return this; },
        then(resolve) {
          const data = table === 'product_stock_counts' ? [{ low_stock_count: 4, out_of_stock_count: 1 }] : [];
          return Promise.resolve({ data, error: null }).then(resolve);
        },
      };
    },
  };

  const baseInput = { period: { kind: 'day', date: '2026-11-20', timeZone: 'UTC' } };
  const r1 = await reportSales({ deps: { db, config: { ledgerMode: 'unconfigured' } }, auth: { userId: 'u1' }, input: baseInput });
  assert.equal(stockQueries, 1);
  assert.equal(r1.summary.lowStockCount, 4);
  assert.equal(r1.summary.outOfStockCount, 1);
  assert.equal(r1.summary.paid.count, 0);

  const r2 = await reportSales({
    deps: { db, config: { ledgerMode: 'unconfigured' } },
    auth: { userId: 'u1' },
    input: { ...baseInput, includeSummary: false },
  });
  assert.equal(r2.summary, null);
  assert.equal(stockQueries, 1, 'skips stock query when includeSummary is false');

  const r3 = await reportSales({
    deps: { db, config: { ledgerMode: 'unconfigured' } },
    auth: { userId: 'u1' },
    input: { ...baseInput, categoryKey: 'quick' },
  });
  assert.equal(r3.summary, null);
  assert.equal(stockQueries, 1, 'skips stock query when categoryKey is selected');
});
