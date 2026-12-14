'use strict';
// Append only: deployed migrations 001–204 remain byte-for-byte unchanged.
module.exports = function(add, migrations) {
 const prior=name=>migrations.find(([n])=>n===name)[1];
 const woo=sql=>sql.replaceAll('shopify','woocommerce').replaceAll('Shopify','WooCommerce').replaceAll('SHOPIFY','WOOCOMMERCE').replaceAll('shop_domain','store_url').replaceAll('shopDomain','storeUrl');
 add('commerce_bindings', `CREATE TABLE IF NOT EXISTS commerce_bindings (
 user_id UUID PRIMARY KEY, provider TEXT NOT NULL CHECK(provider IN ('shopify','woocommerce')), store TEXT NOT NULL,
 UNIQUE(provider,store))`);
 add('commerce_bindings_rls','ALTER TABLE commerce_bindings ENABLE ROW LEVEL SECURITY');
 add('commerce_bindings_backfill', `INSERT INTO commerce_bindings(user_id,provider,store)
 SELECT user_id,'shopify',shop_domain FROM shopify_connections c WHERE
 (data->>'currency'='MXN' AND data->'defaultLocation'->>'id' IS NOT NULL)
 OR EXISTS(SELECT 1 FROM shopify_outbox o WHERE o.user_id=c.user_id)
 ON CONFLICT(user_id) DO NOTHING`);
 add('woocommerce_connections',woo(prior('shopify_connections')));
 add('woocommerce_connections_rls','ALTER TABLE woocommerce_connections ENABLE ROW LEVEL SECURITY');
 add('commerce_binding_guard', `CREATE OR REPLACE FUNCTION cobo_commerce_binding_guard() RETURNS trigger LANGUAGE plpgsql AS $$
 DECLARE provider_name TEXT; store_name TEXT; b commerce_bindings%ROWTYPE;
 BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'permanent commerce binding' USING ERRCODE='check_violation'; END IF;
 provider_name:=CASE WHEN TG_TABLE_NAME='shopify_connections' THEN 'shopify' ELSE 'woocommerce' END;
 store_name:=CASE WHEN provider_name='shopify' THEN to_jsonb(NEW)->>'shop_domain' ELSE to_jsonb(NEW)->>'store_url' END;
 IF TG_OP='UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN RAISE EXCEPTION 'immutable merchant'; END IF;
 SELECT * INTO b FROM commerce_bindings WHERE user_id=NEW.user_id FOR UPDATE;
 IF FOUND AND (b.provider<>provider_name OR b.store<>store_name) THEN RAISE EXCEPTION 'COMMERCE_PROVIDER_ALREADY_BOUND' USING ERRCODE='check_violation'; END IF;
 IF NEW.state='connected' AND b.user_id IS NULL THEN RAISE EXCEPTION 'verified binding required' USING ERRCODE='check_violation'; END IF;
 RETURN NEW;
 END;
 $$`);
 for(const provider of ['shopify','woocommerce']) add(provider+'_binding_trigger',`CREATE OR REPLACE TRIGGER commerce_binding BEFORE INSERT OR UPDATE OR DELETE ON ${provider}_connections FOR EACH ROW EXECUTE FUNCTION cobo_commerce_binding_guard()`);
 add('commerce_binding_immutable', `CREATE OR REPLACE FUNCTION cobo_commerce_binding_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'permanent commerce binding' USING ERRCODE='check_violation'; END; $$`);
 add('commerce_binding_immutable_trigger','CREATE OR REPLACE TRIGGER commerce_binding_immutable BEFORE UPDATE OR DELETE ON commerce_bindings FOR EACH ROW EXECUTE FUNCTION cobo_commerce_binding_immutable()');
 for(const name of ['shopify_outbox','shopify_outbox_rls','shopify_events','shopify_events_rls','shopify_outbox_guard','shopify_outbox_guard_trigger']) add(name.replace('shopify','woocommerce'),woo(prior(name)).replace("'inventory_applied',",''));
 add('woocommerce_product_identity', `CREATE UNIQUE INDEX IF NOT EXISTS products_woocommerce_identity ON products(user_id,(external->>'storeUrl'),(external->>'productId'),(COALESCE(external->>'variationId',''))) WHERE external->>'source'='woocommerce'`);
 add('shopify_provider_projection',prior('shopify_projection_revision_floor').replace('AND external IS NOT NULL;',"AND external->>'source'='shopify';"));
 add('shopify_provider_paid_intent',prior('shopify_paid_intent').replace('AND external IS NOT NULL ORDER',"AND external->>'source'='shopify' ORDER"));
 add('woocommerce_projection', `CREATE OR REPLACE FUNCTION cobo_woocommerce_projection() RETURNS trigger LANGUAGE plpgsql AS $$
 DECLARE c woocommerce_connections%ROWTYPE; v JSONB; conn JSONB; ext JSONB; eligible BOOLEAN; imported INTEGER:=0;
 BEGIN
 SELECT * INTO c FROM woocommerce_connections WHERE user_id=NEW.user_id FOR UPDATE;
 IF NOT FOUND OR c.store_url IS DISTINCT FROM NEW.payload->>'storeUrl' THEN RAISE EXCEPTION 'woocommerce binding mismatch'; END IF;
 IF NEW.payload->>'type'='sale_result' THEN
 UPDATE woocommerce_outbox SET state=NEW.payload->>'state',order_id=COALESCE(NEW.payload->>'orderId',order_id),error_code=NEW.payload->>'errorCode',
 result_revision=(NEW.payload->>'saleRevision')::BIGINT,projection_revision=GREATEST(projection_revision,c.catalog_revision,(NEW.payload->>'catalogRevision')::BIGINT),updated_at=now()
 WHERE sale_id=(NEW.payload->>'saleId')::UUID AND user_id=NEW.user_id AND payload->>'storeUrl'=c.store_url
 AND payload->>'connectionVersion'=NEW.payload->>'connectionVersion' AND state<>'synced' AND (NEW.payload->>'saleRevision')::BIGINT>result_revision;
 RETURN NEW;
 END IF;
 IF c.locally_disconnected OR (NEW.payload->>'connectionVersion')::INTEGER<c.connection_version THEN RETURN NEW; END IF;
 conn:=NEW.payload->'connection';
 IF (conn->>'connectionRevision')::BIGINT<c.connection_revision THEN RETURN NEW; END IF;
 IF NEW.payload->>'type'='catalog' AND NEW.payload->>'complete'='true' AND (NEW.payload->>'catalogRevision')::BIGINT<=c.catalog_revision THEN RETURN NEW; END IF;
 UPDATE woocommerce_connections SET state=conn->>'state',data=conn,connection_version=(conn->>'connectionVersion')::INTEGER,connection_revision=(conn->>'connectionRevision')::BIGINT,updated_at=now() WHERE user_id=NEW.user_id;
 IF NEW.payload->>'type'<>'catalog' OR NEW.payload->>'complete' IS DISTINCT FROM 'true' OR conn->>'state'<>'connected' OR conn->>'currency'<>'MXN' THEN RETURN NEW; END IF;
 UPDATE products SET archived_at=now() WHERE user_id=NEW.user_id AND external->>'source'='woocommerce' AND external->>'storeUrl'=c.store_url;
 FOR v IN SELECT value FROM jsonb_array_elements(NEW.payload->'variants') LOOP
 eligible:=COALESCE(v->>'eligible'='true' AND v->>'taxable'='false' AND v->>'tracked'='true' AND v->>'published'='true' AND v->>'backorders'='false' AND v->>'stockOwnership'='self',false);
 IF eligible THEN imported:=imported+1; END IF;
 ext:=jsonb_build_object('source','woocommerce','storeUrl',c.store_url,'productId',v->>'productId','variationId',v->'variationId',
 'productTitle',v->>'productTitle','variantTitle',v->>'variantTitle','options',v->'options','photoUrl',v->'photoUrl','taxable',v->'taxable',
 'inventorySource','woocommerce','eligible',eligible,'available',eligible AND v->>'available'='true',
 'connectionVersion',(conn->>'connectionVersion')::INTEGER,'catalogRevision',(NEW.payload->>'catalogRevision')::BIGINT,
 'lastSyncedAt',COALESCE((conn->>'lastSyncedAt')::TIMESTAMPTZ,now()));
 INSERT INTO products(user_id,name,price_cents,icon,track_stock,stock_quantity,external) VALUES(NEW.user_id,left(concat_ws(' · ',v->>'productTitle',NULLIF(v->>'variantTitle','')),80),(v->>'priceCents')::INTEGER,'bag',true,(v->>'stockQuantity')::INTEGER,ext)
 ON CONFLICT(user_id,(external->>'storeUrl'),(external->>'productId'),(COALESCE(external->>'variationId',''))) WHERE external->>'source'='woocommerce'
 DO UPDATE SET name=excluded.name,price_cents=excluded.price_cents,stock_quantity=excluded.stock_quantity,external=excluded.external,archived_at=NULL;
 END LOOP;
 UPDATE woocommerce_connections SET data=jsonb_set(data,'{importedCount}',to_jsonb(imported)),last_synced_at=COALESCE((conn->>'lastSyncedAt')::TIMESTAMPTZ,now()),catalog_revision=(NEW.payload->>'catalogRevision')::BIGINT WHERE user_id=NEW.user_id;
 RETURN NEW;
 END; $$`);
 add('woocommerce_projection_trigger','CREATE OR REPLACE TRIGGER woocommerce_projection AFTER INSERT ON woocommerce_events FOR EACH ROW EXECUTE FUNCTION cobo_woocommerce_projection()');
 let snapshot=prior('shopify_sale_snapshot').replace('pending INTEGER;','pending INTEGER; w woocommerce_connections%ROWTYPE;');
 snapshot=snapshot.replace('IF p.external IS NULL THEN RETURN NEW; END IF;',`IF p.external IS NULL THEN RETURN NEW; END IF;
 IF p.external->>'source'='woocommerce' THEN
 SELECT * INTO w FROM woocommerce_connections WHERE user_id=NEW.user_id FOR SHARE;
 IF w.user_id IS NULL OR w.state<>'connected' OR w.locally_disconnected OR w.last_synced_at IS NULL OR w.last_synced_at<now()-interval '5 minutes'
 OR p.archived_at IS NOT NULL OR NEW.unit_price_cents<>p.price_cents OR p.external->>'available' IS DISTINCT FROM 'true'
 OR p.external->>'storeUrl' IS DISTINCT FROM w.store_url OR (p.external->>'connectionVersion')::INTEGER IS DISTINCT FROM w.connection_version THEN
 RAISE EXCEPTION 'WOOCOMMERCE_UNAVAILABLE' USING ERRCODE='check_violation'; END IF;
 SELECT COALESCE(sum(i.quantity),0)::INTEGER INTO pending FROM sale_items i JOIN woocommerce_outbox o ON o.sale_id=i.sale_id
 WHERE i.product_id=p.id AND (o.state<>'synced' OR (p.external->>'catalogRevision')::BIGINT<=o.projection_revision);
 IF p.stock_quantity-pending<NEW.quantity THEN RAISE EXCEPTION 'WOOCOMMERCE_OUT_OF_STOCK' USING ERRCODE='check_violation'; END IF;
 RETURN NEW;
 END IF;
 IF p.external->>'source' IS DISTINCT FROM 'shopify' THEN RAISE EXCEPTION 'unknown commerce provider' USING ERRCODE='check_violation'; END IF;`);
 add('commerce_sale_snapshot',snapshot);
 add('woocommerce_charge_guard',`CREATE OR REPLACE FUNCTION cobo_woocommerce_charge_guard() RETURNS trigger LANGUAGE plpgsql AS $$
 DECLARE s sales%ROWTYPE;
 BEGIN
 IF EXISTS(SELECT 1 FROM sale_items WHERE sale_id=NEW.sale_id AND external->>'source'='woocommerce') THEN
 SELECT * INTO s FROM sales WHERE id=NEW.sale_id;
 IF s.tip_cents<>0 OR EXISTS(SELECT 1 FROM sale_items WHERE sale_id=s.id AND (external->>'source' IS DISTINCT FROM 'woocommerce' OR external->>'taxable' IS DISTINCT FROM 'false'))
 OR (SELECT sum(line_total_cents) FROM sale_items WHERE sale_id=s.id) IS DISTINCT FROM s.total_cents::BIGINT THEN
 RAISE EXCEPTION 'WOOCOMMERCE_CART_UNSUPPORTED' USING ERRCODE='check_violation'; END IF;
 END IF;
 RETURN NEW;
 END; $$`);
 add('woocommerce_charge_guard_trigger','CREATE OR REPLACE TRIGGER woocommerce_charge_guard BEFORE INSERT ON charges FOR EACH ROW EXECUTE FUNCTION cobo_woocommerce_charge_guard()');
 let paid=woo(prior('shopify_paid_intent')).replace('AND external IS NOT NULL ORDER',"AND external->>'source'='woocommerce' ORDER")
 .replace(",'locationId',ext->>'locationId'",'').replace("'variantId',i.external->>'variantId'","'variationId',i.external->>'variationId'").replace("'inventoryItemId',i.external->>'inventoryItemId',",'');
 add('woocommerce_paid_intent',paid);
 add('woocommerce_paid_intent_trigger','CREATE OR REPLACE TRIGGER woocommerce_paid_intent AFTER UPDATE ON sales FOR EACH ROW EXECUTE FUNCTION cobo_woocommerce_paid_intent()');
 add('woocommerce_outbox_revision_guard',woo(prior('shopify_outbox_guard')).replace(' RETURN NEW;',` NEW.projection_revision:=GREATEST(OLD.projection_revision,NEW.projection_revision);
 IF OLD.order_id IS NOT NULL THEN NEW.order_id:=OLD.order_id; END IF;
 RETURN NEW;`));
 add('commerce_setup_attempts',`CREATE TABLE IF NOT EXISTS commerce_setup_attempts (
 user_id UUID PRIMARY KEY, id UUID NOT NULL UNIQUE, provider TEXT NOT NULL CHECK(provider IN ('shopify','woocommerce')),
 store TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, accepted_at TIMESTAMPTZ)`);
 add('commerce_setup_attempts_rls','ALTER TABLE commerce_setup_attempts ENABLE ROW LEVEL SECURITY');
 add('commerce_setup_requests',`CREATE TABLE IF NOT EXISTS commerce_setup_requests (
 id UUID PRIMARY KEY,user_id UUID NOT NULL,provider TEXT NOT NULL CHECK(provider IN ('shopify','woocommerce')),store TEXT NOT NULL,
 expires_at TIMESTAMPTZ NOT NULL DEFAULT now()+interval '10 minutes')`);
 add('commerce_setup_requests_rls','ALTER TABLE commerce_setup_requests ENABLE ROW LEVEL SECURITY');
 // Pending URLs are not ownership reservations. Verified ownership has its own
 // unique index in commerce_bindings and is only acquired by an accepted event.
 add('shopify_pending_store_uniqueness','ALTER TABLE shopify_connections DROP CONSTRAINT IF EXISTS shopify_connections_shop_domain_key');
 add('woocommerce_pending_store_uniqueness','ALTER TABLE woocommerce_connections DROP CONSTRAINT IF EXISTS woocommerce_connections_store_url_key');
 add('commerce_setup_request',`CREATE OR REPLACE FUNCTION cobo_commerce_setup_request() RETURNS trigger LANGUAGE plpgsql AS $$
 DECLARE b commerce_bindings%ROWTYPE;
 BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::TEXT,0));
 SELECT * INTO b FROM commerce_bindings WHERE user_id=NEW.user_id;
 IF FOUND AND (b.provider<>NEW.provider OR b.store<>NEW.store) THEN RAISE EXCEPTION 'COMMERCE_PROVIDER_ALREADY_BOUND' USING ERRCODE='check_violation'; END IF;
 IF EXISTS(SELECT 1 FROM commerce_bindings WHERE provider=NEW.provider AND store=NEW.store AND user_id<>NEW.user_id) THEN RAISE EXCEPTION 'COMMERCE_STORE_ALREADY_BOUND' USING ERRCODE='unique_violation'; END IF;
 NEW.expires_at:=now()+interval '10 minutes';
 INSERT INTO commerce_setup_attempts(user_id,id,provider,store,expires_at) VALUES(NEW.user_id,NEW.id,NEW.provider,NEW.store,NEW.expires_at)
 ON CONFLICT(user_id) DO UPDATE SET id=excluded.id,provider=excluded.provider,store=excluded.store,expires_at=excluded.expires_at,accepted_at=NULL;
 IF NEW.provider='shopify' THEN
 INSERT INTO shopify_connections(user_id,shop_domain,state) VALUES(NEW.user_id,NEW.store,'connecting')
 ON CONFLICT(user_id) DO UPDATE SET shop_domain=excluded.shop_domain,state='connecting',locally_disconnected=false,
 data=CASE WHEN b.user_id IS NULL THEN '{}'::JSONB ELSE shopify_connections.data END,
 connection_version=CASE WHEN b.user_id IS NULL THEN 0 ELSE shopify_connections.connection_version END,
 connection_revision=CASE WHEN b.user_id IS NULL THEN 0 ELSE shopify_connections.connection_revision END,
 catalog_revision=CASE WHEN b.user_id IS NULL THEN 0 ELSE shopify_connections.catalog_revision END,
 last_synced_at=CASE WHEN b.user_id IS NULL THEN NULL ELSE shopify_connections.last_synced_at END;
 ELSE
 INSERT INTO woocommerce_connections(user_id,store_url,state) VALUES(NEW.user_id,NEW.store,'connecting')
 ON CONFLICT(user_id) DO UPDATE SET store_url=excluded.store_url,state='connecting',locally_disconnected=false,
 data=CASE WHEN b.user_id IS NULL THEN '{}'::JSONB ELSE woocommerce_connections.data END,
 connection_version=CASE WHEN b.user_id IS NULL THEN 0 ELSE woocommerce_connections.connection_version END,
 connection_revision=CASE WHEN b.user_id IS NULL THEN 0 ELSE woocommerce_connections.connection_revision END,
 catalog_revision=CASE WHEN b.user_id IS NULL THEN 0 ELSE woocommerce_connections.catalog_revision END,
 last_synced_at=CASE WHEN b.user_id IS NULL THEN NULL ELSE woocommerce_connections.last_synced_at END;
 END IF;
 RETURN NEW;
 END; $$`);
 add('commerce_setup_request_trigger','CREATE OR REPLACE TRIGGER commerce_setup_request BEFORE INSERT ON commerce_setup_requests FOR EACH ROW EXECUTE FUNCTION cobo_commerce_setup_request()');
 add('commerce_event_binding',`CREATE OR REPLACE FUNCTION cobo_commerce_event_binding() RETURNS trigger LANGUAGE plpgsql AS $$
 DECLARE b commerce_bindings%ROWTYPE; a commerce_setup_attempts%ROWTYPE; provider_name TEXT; store_name TEXT; token TEXT;
 BEGIN
 IF NEW.payload->>'type'='sale_result' THEN RETURN NEW; END IF;
 provider_name:=CASE WHEN TG_TABLE_NAME='shopify_events' THEN 'shopify' ELSE 'woocommerce' END;
 store_name:=CASE WHEN provider_name='shopify' THEN NEW.payload->>'shopDomain' ELSE NEW.payload->>'storeUrl' END;
 token:=COALESCE(NEW.payload->>'attemptId',NEW.payload->'connection'->>'attemptId');
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::TEXT,0));
 SELECT * INTO b FROM commerce_bindings WHERE user_id=NEW.user_id;
 SELECT * INTO a FROM commerce_setup_attempts WHERE user_id=NEW.user_id;
 IF b.user_id IS NOT NULL THEN
 IF b.provider<>provider_name OR b.store<>store_name THEN RAISE EXCEPTION 'stale_setup_attempt' USING ERRCODE='check_violation'; END IF;
 IF token IS NOT NULL AND a.id IS NOT NULL AND token<>a.id::TEXT THEN RAISE EXCEPTION 'stale_setup_attempt' USING ERRCODE='check_violation'; END IF;
 IF NEW.payload->'connection'->>'pendingFinalization'='true' THEN
 IF a.id IS NULL OR token IS DISTINCT FROM a.id::TEXT OR (a.expires_at<=now() AND a.accepted_at IS NULL) THEN RAISE EXCEPTION 'stale_setup_attempt' USING ERRCODE='check_violation'; END IF;
 UPDATE commerce_setup_attempts SET accepted_at=COALESCE(accepted_at,now()) WHERE user_id=NEW.user_id;
 END IF;
 RETURN NEW;
 END IF;
 IF a.id IS NULL OR a.provider<>provider_name OR a.store<>store_name OR a.expires_at<=now() OR token IS DISTINCT FROM a.id::TEXT THEN
 RAISE EXCEPTION 'stale_setup_attempt' USING ERRCODE='check_violation'; END IF;
 IF (provider_name='shopify' AND NOT EXISTS(SELECT 1 FROM shopify_connections WHERE user_id=NEW.user_id AND shop_domain=store_name AND NOT locally_disconnected))
 OR (provider_name='woocommerce' AND NOT EXISTS(SELECT 1 FROM woocommerce_connections WHERE user_id=NEW.user_id AND store_url=store_name AND NOT locally_disconnected)) THEN
 RAISE EXCEPTION 'stale_setup_attempt' USING ERRCODE='check_violation'; END IF;
 IF NEW.payload->'connection'->>'state'='connected' THEN
 INSERT INTO commerce_bindings(user_id,provider,store) VALUES(NEW.user_id,provider_name,store_name);
 UPDATE commerce_setup_attempts SET accepted_at=now() WHERE user_id=NEW.user_id;
 END IF;
 RETURN NEW;
 END; $$`);
 for(const provider of ['shopify','woocommerce']) add(provider+'_verified_binding_trigger',`CREATE OR REPLACE TRIGGER commerce_event_binding BEFORE INSERT ON ${provider}_events FOR EACH ROW EXECUTE FUNCTION cobo_commerce_event_binding()`);
};
