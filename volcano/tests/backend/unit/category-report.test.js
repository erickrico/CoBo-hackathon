'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reportSales } = require('../../../functions/_shared/backend/services/sales');
const { saleView } = require('../../../functions/_shared/backend/views');

test('report average fails closed for corrupt nonpositive-subtotal tipped rows', async () => {
  // The current schema prevents this data, but old/partial payloads must never
  // produce Infinity or a plausible mean by silently dropping a paid tip.
  const rows = [
    {number:2,status:'paid',subtotal_cents:100,tip_cents:25,total_cents:125},
    {number:1,status:'paid',subtotal_cents:0,tip_cents:10,total_cents:10},
  ];
  const db = { from() {
    const q = { cols:'', select(cols) { this.cols=cols; return this; },
      eq(){return this;}, gte(){return this;}, lt(){return this;}, order(){return this;}, limit(){return this;},
      then(resolve,reject) { return Promise.resolve({data:this.cols.startsWith('number,') ? rows : [],error:null}).then(resolve,reject); } };
    return q;
  } };
  const r = await reportSales({deps:{db,config:{ledgerMode:'demo'}},auth:{userId:'owned'},
    input:{period:{kind:'day',date:'2026-11-20',timeZone:'UTC'}}});
  assert.equal(r.summary.tips.paidSalesWithTip,2);
  assert.equal(r.summary.tips.averageTipSampleCount,1);
  assert.equal(r.summary.tips.averageTipBasisPoints,null);
});

test('old sale item payload is explicitly unknown, never silently uncategorized', () => {
  const sale = {id:'sale',total_cents:100,created_at:'2026-11-20',updated_at:'2026-11-20'};
  const item = {product_id:'p',name_snapshot:'Old',icon_snapshot:'bag',unit_price_cents:100,quantity:1,line_total_cents:100};
  const legacy = saleView(sale,[item],null).items[0];
  assert.equal(legacy.categorySnapshotVersion,null);
  assert.equal(legacy.categoryId,null);
  const known = saleView(sale,[{...item,category_snapshot_version:1}],null).items[0];
  assert.equal(known.categorySnapshotVersion,1);
  assert.equal(known.categoryId,null);
});
