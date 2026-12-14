'use strict';
// Append-only migrations; keep deployed 001–178 byte-for-byte unchanged.
module.exports = function shopifyMigrations(add, migrations) {
  add('shopify_connections', `CREATE TABLE IF NOT EXISTS shopify_connections (
    user_id UUID PRIMARY KEY, shop_domain TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
    connection_version INTEGER NOT NULL DEFAULT 0, data JSONB NOT NULL DEFAULT '{}', catalog_revision BIGINT NOT NULL DEFAULT 0, connection_revision BIGINT NOT NULL DEFAULT 0, locally_disconnected BOOLEAN NOT NULL DEFAULT false,
    last_synced_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  add('shopify_connections_rls', 'ALTER TABLE shopify_connections ENABLE ROW LEVEL SECURITY');
  add('products_external', 'ALTER TABLE products ADD COLUMN IF NOT EXISTS external JSONB');
  add('products_external_identity', `CREATE UNIQUE INDEX IF NOT EXISTS products_shopify_identity ON products(user_id, (external->>'shopDomain'), (external->>'variantId')) WHERE external IS NOT NULL`);
  add('sale_items_external', 'ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS external JSONB');
  add('shopify_outbox', `CREATE TABLE IF NOT EXISTS shopify_outbox (
    sale_id UUID PRIMARY KEY REFERENCES sales(id), user_id UUID NOT NULL,
    payload JSONB NOT NULL, state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','submitting','unknown','order_recorded','inventory_applied','synced','needs_attention')), result_revision BIGINT NOT NULL DEFAULT 0, order_id TEXT, error_code TEXT,
    projection_revision BIGINT NOT NULL DEFAULT 0, lease_id UUID, lease_until TIMESTAMPTZ, attempts INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  add('shopify_outbox_rls', 'ALTER TABLE shopify_outbox ENABLE ROW LEVEL SECURITY');
  add('shopify_events', `CREATE TABLE IF NOT EXISTS shopify_events (
    id TEXT PRIMARY KEY, user_id UUID NOT NULL, digest TEXT NOT NULL, payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  add('shopify_events_rls', 'ALTER TABLE shopify_events ENABLE ROW LEVEL SECURITY');
  add('shopify_projection', `CREATE OR REPLACE FUNCTION cobo_shopify_projection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c shopify_connections%ROWTYPE; v JSONB; conn JSONB; ext JSONB;
BEGIN
  SELECT * INTO c FROM shopify_connections WHERE user_id = NEW.user_id FOR UPDATE;
  IF NOT FOUND OR c.shop_domain <> NEW.payload->>'shopDomain' THEN
    RAISE EXCEPTION 'shopify binding mismatch' USING ERRCODE='check_violation';
  END IF;
  IF (NEW.payload->>'connectionVersion')::INTEGER < c.connection_version AND NEW.payload->>'type' <> 'sale_result' THEN RETURN NEW; END IF;
  IF NEW.payload->>'type' = 'sale_result' THEN
    UPDATE shopify_outbox SET state = NEW.payload->>'state', order_id = COALESCE(NEW.payload->>'orderId', order_id),
      error_code = NEW.payload->>'errorCode', result_revision=COALESCE((NEW.payload->>'saleRevision')::BIGINT,0), projection_revision=c.catalog_revision, updated_at=now()
    WHERE user_id=NEW.user_id AND sale_id=(NEW.payload->>'saleId')::UUID
      AND payload->>'shopDomain'=c.shop_domain
      AND payload->>'connectionVersion'=NEW.payload->>'connectionVersion'
      AND state <> 'synced' AND COALESCE((NEW.payload->>'saleRevision')::BIGINT,0) >= result_revision;
    RETURN NEW;
  END IF;
  IF c.locally_disconnected OR c.data->>'errorCode'='default_location_changed' THEN RETURN NEW; END IF;
  IF COALESCE((NEW.payload->'connection'->>'connectionRevision')::BIGINT,0) < c.connection_revision THEN RETURN NEW; END IF;
  IF NEW.payload->>'type'='catalog' AND (NEW.payload->>'complete')::BOOLEAN AND COALESCE((NEW.payload->>'catalogRevision')::BIGINT,0) <= c.catalog_revision THEN RETURN NEW; END IF;
  conn := NEW.payload->'connection';
  IF conn IS NULL THEN RAISE EXCEPTION 'missing connection'; END IF;
  IF c.data->'defaultLocation'->>'id' IS NOT NULL AND conn->'defaultLocation'->>'id' IS DISTINCT FROM c.data->'defaultLocation'->>'id' THEN
    UPDATE shopify_connections SET state='needs_attention', data=jsonb_set(data,'{errorCode}','"default_location_changed"'), updated_at=now() WHERE user_id=NEW.user_id;
    RETURN NEW;
  END IF;
  UPDATE shopify_connections SET state=conn->>'state', data=conn,
    connection_version=(conn->>'connectionVersion')::INTEGER, connection_revision=COALESCE((conn->>'connectionRevision')::BIGINT,0), updated_at=now() WHERE user_id=NEW.user_id;
  IF NEW.payload->>'type' <> 'catalog' OR NEW.payload->>'complete' <> 'true' THEN RETURN NEW; END IF;
  IF conn->>'state' <> 'connected' OR conn->>'currency' <> 'MXN' OR conn->'defaultLocation'->>'eligible' <> 'true' THEN RETURN NEW; END IF;
  UPDATE products SET archived_at=now() WHERE user_id=NEW.user_id AND external IS NOT NULL;
  FOR v IN SELECT value FROM jsonb_array_elements(NEW.payload->'variants') LOOP
    ext := jsonb_build_object('source','shopify','shopDomain',c.shop_domain,'productId',v->>'productId',
      'variantId',v->>'variantId','inventoryItemId',v->>'inventoryItemId','locationId',conn->'defaultLocation'->>'id',
      'connectionVersion',(conn->>'connectionVersion')::INTEGER,'catalogRevision',(NEW.payload->>'catalogRevision')::BIGINT,'taxable',v->'taxable','productTitle',v->>'productTitle','variantTitle',v->>'variantTitle',
      'options',v->'options','photoUrl',v->'photoUrl','inventorySource','shopify',
      'available',(v->>'available')::BOOLEAN AND (v->>'tracked')::BOOLEAN,'lastSyncedAt',COALESCE((conn->>'lastSyncedAt')::TIMESTAMPTZ,now()));
    INSERT INTO products(user_id,name,price_cents,icon,track_stock,stock_quantity,external)
      VALUES(NEW.user_id,left(concat_ws(' · ',v->>'productTitle',NULLIF(v->>'variantTitle','Default Title')),80),
        (v->>'priceCents')::INTEGER,'bag',true,COALESCE((v->>'stockQuantity')::INTEGER,0),ext)
    ON CONFLICT(user_id,(external->>'shopDomain'),(external->>'variantId')) WHERE external IS NOT NULL
      DO UPDATE SET name=excluded.name,price_cents=excluded.price_cents,stock_quantity=excluded.stock_quantity,
        external=excluded.external,archived_at=NULL;
  END LOOP;
  UPDATE shopify_connections SET last_synced_at=COALESCE((conn->>'lastSyncedAt')::TIMESTAMPTZ,now()), catalog_revision=(NEW.payload->>'catalogRevision')::BIGINT WHERE user_id=NEW.user_id;
  RETURN NEW;
END;
$$`);
  add('shopify_projection_trigger', 'CREATE OR REPLACE TRIGGER shopify_projection AFTER INSERT ON shopify_events FOR EACH ROW EXECUTE FUNCTION cobo_shopify_projection()');
  add('shopify_sale_snapshot', `CREATE OR REPLACE FUNCTION cobo_shopify_sale_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p products%ROWTYPE; c shopify_connections%ROWTYPE; pending INTEGER;
BEGIN
  SELECT * INTO c FROM shopify_connections WHERE user_id=NEW.user_id FOR SHARE;
  SELECT * INTO p FROM products WHERE id=NEW.product_id AND user_id=NEW.user_id FOR SHARE;
  NEW.external := p.external;
  IF p.external IS NULL THEN RETURN NEW; END IF;
  IF c.user_id IS NULL OR NEW.unit_price_cents <> p.price_cents OR c.state <> 'connected' OR c.last_synced_at IS NULL OR c.last_synced_at < now()-interval '5 minutes'
     OR p.external->>'available' <> 'true' OR p.external->>'locationId' <> c.data->'defaultLocation'->>'id' THEN
    RAISE EXCEPTION 'SHOPIFY_UNAVAILABLE' USING ERRCODE='check_violation';
  END IF;
  SELECT COALESCE(sum(i.quantity),0)::INTEGER INTO pending FROM sale_items i JOIN shopify_outbox o ON o.sale_id=i.sale_id
    WHERE i.product_id=p.id AND (o.state <> 'synced' OR (p.external->>'catalogRevision')::BIGINT <= o.projection_revision);
  IF p.stock_quantity-pending < NEW.quantity THEN
    RAISE EXCEPTION 'SHOPIFY_OUT_OF_STOCK' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$`);
  add('shopify_sale_snapshot_trigger', 'CREATE OR REPLACE TRIGGER shopify_sale_snapshot BEFORE INSERT ON sale_items FOR EACH ROW EXECUTE FUNCTION cobo_shopify_sale_snapshot()');
  // Replace only in a NEW migration. Original settlement logic stays intact.
  const previous = migrations.find(([name]) => name === 'fn_sales_guard_transition_cancel')[1];
  add('shopify_stock_projection_guard', previous.replace('AND p.track_stock;', 'AND p.track_stock AND p.external IS NULL;'));
  add('shopify_paid_intent', `CREATE OR REPLACE FUNCTION cobo_shopify_paid_intent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ext JSONB; body JSONB;
BEGIN
  IF NEW.status <> 'paid' OR OLD.status = 'paid' THEN RETURN NEW; END IF;
  SELECT external INTO ext FROM sale_items WHERE sale_id=NEW.id AND external IS NOT NULL ORDER BY line_no LIMIT 1;
  IF ext IS NULL THEN RETURN NEW; END IF;
  IF NEW.winning_payment_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM payments WHERE id=NEW.winning_payment_id AND sale_id=NEW.id AND user_id=NEW.user_id AND disposition IN ('pending','applied') AND provider_status='PAID' AND base_amount_cents=NEW.total_cents) THEN
    RAISE EXCEPTION 'verified payment required for Shopify export' USING ERRCODE='check_violation';
  END IF;
  SELECT jsonb_build_object('merchantId',NEW.user_id,'shopDomain',ext->>'shopDomain',
    'connectionVersion',ext->'connectionVersion','saleId',NEW.id,'paymentId',NEW.winning_payment_id,
    'currency','MXN','paidTotalMinor',NEW.total_cents,'subtotalMinor',NEW.subtotal_cents,
    'tipMinor',NEW.tip_cents,'taxMinor',CASE WHEN bool_and(COALESCE(i.external->>'taxable','true')='false') THEN 0 ELSE NULL END,'paidAt',NEW.paid_at,'locationId',ext->>'locationId','isDemo',NEW.is_demo,
    'lines',jsonb_agg(jsonb_build_object('productId',i.external->>'productId','variantId',i.external->>'variantId',
      'inventoryItemId',i.external->>'inventoryItemId','quantity',i.quantity,'unitPriceMinor',i.unit_price_cents,'title',i.name_snapshot) ORDER BY i.line_no))
    INTO body FROM sale_items i WHERE i.sale_id=NEW.id;
  INSERT INTO shopify_outbox(sale_id,user_id,payload) VALUES(NEW.id,NEW.user_id,body) ON CONFLICT(sale_id) DO NOTHING;
  RETURN NEW;
END;
$$`);
  add('shopify_outbox_guard', `CREATE OR REPLACE FUNCTION cobo_shopify_outbox_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.sale_id IS DISTINCT FROM OLD.sale_id OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.payload IS DISTINCT FROM OLD.payload THEN
  RAISE EXCEPTION 'immutable Shopify intent' USING ERRCODE='check_violation';
 END IF;
 RETURN NEW;
END;
$$`);
  add('shopify_outbox_guard_trigger', 'CREATE OR REPLACE TRIGGER shopify_outbox_guard BEFORE UPDATE ON shopify_outbox FOR EACH ROW EXECUTE FUNCTION cobo_shopify_outbox_guard()');
  add('shopify_paid_intent_trigger', 'CREATE OR REPLACE TRIGGER shopify_paid_intent AFTER UPDATE ON sales FOR EACH ROW EXECUTE FUNCTION cobo_shopify_paid_intent()');
};
