'use strict';
// Labels on one sellable row, not a matrix or separate inventory buckets.
module.exports = function productAttributeMigrations(add, migrations) {
  for (const field of ['size', 'color']) {
    add(`products_${field}`, `ALTER TABLE products ADD COLUMN IF NOT EXISTS ${field} TEXT CHECK (${field} IS NULL OR (char_length(${field}) BETWEEN 1 AND 40 AND ${field} = btrim(${field})))`);
  }
  for (const field of ['size', 'color']) {
    add(`sale_items_${field}`, `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS ${field}_snapshot TEXT`);
  }
  add('product_attributes_snapshot', `CREATE OR REPLACE FUNCTION cobo_product_attributes_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prod products%ROWTYPE;
BEGIN
  SELECT * INTO prod FROM products WHERE id=NEW.product_id AND user_id=NEW.user_id FOR SHARE;
  NEW.size_snapshot := prod.size;
  NEW.color_snapshot := prod.color;
  RETURN NEW;
END;
$$`);
  // After the Shopify snapshot trigger, keeping its connection/product lock order.
  add('product_attributes_snapshot_trigger', 'CREATE OR REPLACE TRIGGER trg_product_attributes_snapshot BEFORE INSERT ON sale_items FOR EACH ROW EXECUTE FUNCTION cobo_product_attributes_snapshot()');
  const prior = migrations.find(([name]) => name === 'fn_apply_product_import')[1];
  add('product_attributes_import', prior
    .replace('quick_access, sort_order, category_id', 'quick_access, sort_order, category_id, size, color')
    .replace('                cat_id\n', "                cat_id, op->>'size', op->>'color'\n")
    .replace('SET name =', "SET size = CASE WHEN op ? 'size' THEN op->>'size' ELSE size END,\n                   color = CASE WHEN op ? 'color' THEN op->>'color' ELSE color END,\n                   name =")
    .replace('AND archived_at IS NULL', 'AND archived_at IS NULL AND external IS NULL'));
};
