'use strict';

const db = require('../db');

const VIRTUAL_CATEGORIES = Object.freeze({
  uncategorized: { name: 'Sin categoría', icon: 'bag' },
  historical_unknown: { name: 'Sin registro histórico', icon: 'bag' },
  quick: { name: 'Cobro rápido', icon: 'bolt' },
});
const CATEGORY_SUMMARY_PAGE = 1000;
const CATEGORY_SUMMARY_MAX = 20000;
const empty = () => ({ count: 0, subtotalCents: 0 });

async function summarizeCategories(d, scope, statusGroups) {
  const groupOf = new Map(Object.entries(statusGroups).flatMap(([g, sts]) => sts.map((st) => [st, g === 'not_paid' ? 'notPaid' : g])));
  const buckets = new Map();
  let before = null;
  let scanned = 0;
  let dataComplete = true;
  const result = (scanComplete) => ({ buckets: [...buckets.values()], complete: scanComplete && dataComplete });
  for (;;) {
    const rows = await db.select(d, 'sale_category_totals',
      'sort_key, category_key, category_id, category_name, category_icon, category_data_complete, status, attributed_subtotal_cents', (q) => {
        let b = scope(q);
        if (before != null) b = b.lt('sort_key', before);
        return b.order('sort_key', { ascending: false }).limit(CATEGORY_SUMMARY_PAGE);
      });
    for (const row of rows) {
      const group = groupOf.get(row.status);
      if (!group) continue;
      dataComplete = dataComplete && row.category_data_complete;
      if (!buckets.has(row.category_key)) {
        const virtual = VIRTUAL_CATEGORIES[row.category_key];
        buckets.set(row.category_key, {
          key: row.category_key, categoryId: row.category_id || null,
          // Rows are newest-sale-first: label is the newest matching snapshot,
          // not a join to the current product assignment/category name.
          name: virtual?.name || row.category_name, icon: virtual?.icon || row.category_icon || 'bag',
          paid: empty(), pending: empty(), notPaid: empty(), review: empty(),
        });
      }
      const bucket = buckets.get(row.category_key)[group];
      bucket.count += 1; // view guarantees one row per distinct sale/category
      bucket.subtotalCents += row.attributed_subtotal_cents;
    }
    scanned += rows.length;
    if (rows.length < CATEGORY_SUMMARY_PAGE) return result(true);
    if (scanned >= CATEGORY_SUMMARY_MAX) return result(false);
    before = rows[rows.length - 1].sort_key;
  }
}

module.exports = { summarizeCategories, VIRTUAL_CATEGORIES };
