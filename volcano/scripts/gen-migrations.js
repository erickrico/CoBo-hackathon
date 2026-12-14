// Generates one-statement-per-file Volcano migrations for CoBo.
// Usage: node gen-migrations.js <outDir>
'use strict';
const fs = require('fs');
const path = require('path');

const out = process.argv[2];
const M = [];
const add = (name, sql) => M.push([name, sql.trim() + '\n']);

const ts = `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`;

// ---------- tables ----------
add('create_merchants', `
CREATE TABLE IF NOT EXISTS merchants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL UNIQUE,
    full_name TEXT NOT NULL CHECK (char_length(full_name) BETWEEN 2 AND 120),
    business_name TEXT NOT NULL CHECK (char_length(business_name) BETWEEN 2 AND 60),
    phone_e164 TEXT NOT NULL CHECK (phone_e164 ~ '^\\+52[0-9]{10}$'),
    phone_verified_at TIMESTAMPTZ,
    email TEXT NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
    sale_seq INTEGER NOT NULL DEFAULT 0 CHECK (sale_seq >= 0),
    ${ts}
)`);

add('create_bank_accounts', `
CREATE TABLE IF NOT EXISTS bank_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    merchant_id UUID NOT NULL REFERENCES merchants(id),
    holder_name TEXT NOT NULL CHECK (char_length(holder_name) BETWEEN 2 AND 255),
    entity TEXT NOT NULL CHECK (entity IN ('PERSON', 'BUSINESS')),
    clabe TEXT NOT NULL CHECK (clabe ~ '^[0-9]{18}$'),
    alias TEXT NOT NULL CHECK (char_length(alias) BETWEEN 1 AND 255),
    status TEXT NOT NULL CHECK (status IN ('SUBMITTING', 'SUBMISSION_UNKNOWN', 'PENDING', 'PROCESSING', 'ACTIVE', 'ERROR', 'REJECTED')),
    pey_bank_account_id TEXT,
    error_message TEXT,
    is_current BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    idempotency_key UUID NOT NULL,
    request_hash TEXT NOT NULL,
    ownership_confirmed_at TIMESTAMPTZ NOT NULL,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_checked_at TIMESTAMPTZ,
    activated_at TIMESTAMPTZ,
    ${ts},
    UNIQUE (user_id, idempotency_key)
)`);

add('create_products', `
CREATE TABLE IF NOT EXISTS products (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
    price_cents INTEGER NOT NULL CHECK (price_cents BETWEEN 1 AND 9999999),
    icon TEXT NOT NULL DEFAULT 'bag' CHECK (icon ~ '^[a-z0-9_-]{1,40}$'),
    photo_path TEXT CHECK (photo_path IS NULL OR char_length(photo_path) <= 512),
    track_stock BOOLEAN NOT NULL DEFAULT FALSE,
    stock_quantity INTEGER CHECK (stock_quantity IS NULL OR stock_quantity BETWEEN -999999 AND 999999),
    quick_access BOOLEAN NOT NULL DEFAULT FALSE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    archived_at TIMESTAMPTZ,
    ${ts},
    CHECK (NOT track_stock OR stock_quantity IS NOT NULL)
)`);

add('create_sales', `
CREATE TABLE IF NOT EXISTS sales (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    merchant_id UUID NOT NULL REFERENCES merchants(id),
    number INTEGER,
    kind TEXT NOT NULL CHECK (kind IN ('quick', 'itemized')),
    status TEXT NOT NULL DEFAULT 'creating' CHECK (status IN ('creating', 'awaiting_payment', 'paid', 'expired', 'creation_failed', 'creation_unknown')),
    total_cents INTEGER NOT NULL CHECK (total_cents BETWEEN 1 AND 9999999),
    concept TEXT NOT NULL CHECK (char_length(concept) BETWEEN 1 AND 40),
    idempotency_key UUID NOT NULL,
    request_hash TEXT NOT NULL,
    bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
    pey_bank_account_id TEXT NOT NULL,
    paid_at TIMESTAMPTZ,
    stock_applied_at TIMESTAMPTZ,
    payment_issues TEXT[] NOT NULL DEFAULT '{}',
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    ${ts},
    UNIQUE (user_id, idempotency_key),
    UNIQUE (merchant_id, number)
)`);

add('create_sale_items', `
CREATE TABLE IF NOT EXISTS sale_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sale_id UUID NOT NULL REFERENCES sales(id),
    user_id UUID NOT NULL,
    line_no INTEGER NOT NULL CHECK (line_no BETWEEN 1 AND 50),
    product_id UUID NOT NULL REFERENCES products(id),
    name_snapshot TEXT NOT NULL,
    icon_snapshot TEXT NOT NULL,
    unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents BETWEEN 1 AND 9999999),
    quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 999),
    line_total_cents INTEGER NOT NULL CHECK (line_total_cents = unit_price_cents * quantity),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (sale_id, line_no)
)`);

add('create_charges', `
CREATE TABLE IF NOT EXISTS charges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sale_id UUID NOT NULL UNIQUE REFERENCES sales(id),
    user_id UUID NOT NULL,
    status TEXT NOT NULL DEFAULT 'requesting' CHECK (status IN ('requesting', 'active', 'failed', 'unknown', 'expired', 'paid')),
    amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 1 AND 9999999),
    pey_bank_account_id TEXT NOT NULL,
    pey_qr_id TEXT UNIQUE,
    qr_string TEXT,
    num_ref TEXT NOT NULL CHECK (num_ref ~ '^[0-9]{1,7}$'),
    expiration_seconds INTEGER NOT NULL CHECK (expiration_seconds >= 360),
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ,
    reconcile_until TIMESTAMPTZ,
    last_reconciled_at TIMESTAMPTZ,
    provider_error JSONB,
    ${ts}
)`);

add('create_payments', `
CREATE TABLE IF NOT EXISTS payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    pey_transaction_id TEXT NOT NULL UNIQUE,
    charge_id UUID REFERENCES charges(id),
    sale_id UUID REFERENCES sales(id),
    user_id UUID NOT NULL,
    bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
    pey_qr_id TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    provider_status TEXT NOT NULL CHECK (provider_status IN ('PENDING', 'PAID')),
    amount_cents INTEGER NOT NULL,
    base_amount_cents INTEGER NOT NULL,
    disposition TEXT NOT NULL DEFAULT 'pending' CHECK (disposition IN ('pending', 'applied', 'duplicate_payment', 'amount_mismatch', 'orphan')),
    provider_paid_at TIMESTAMPTZ,
    source TEXT NOT NULL CHECK (source IN ('webhook', 'reconciliation', 'poll')),
    ${ts},
    CHECK (disposition = 'orphan' OR (charge_id IS NOT NULL AND sale_id IS NOT NULL))
)`);

add('create_webhook_events', `
CREATE TABLE IF NOT EXISTS webhook_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider TEXT NOT NULL DEFAULT 'pey',
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    payload JSONB NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ,
    UNIQUE (provider, event_id)
)`);

add('create_notification_outbox', `
CREATE TABLE IF NOT EXISTS notification_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('payment_received', 'activation_active', 'activation_error', 'duplicate_payment', 'payment_needs_review')),
    dedupe_key TEXT NOT NULL UNIQUE,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    claimed_until TIMESTAMPTZ,
    last_error TEXT,
    ${ts}
)`);

add('create_devices', `
CREATE TABLE IF NOT EXISTS devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    apns_token TEXT NOT NULL UNIQUE CHECK (apns_token ~ '^[0-9a-f]{32,200}$'),
    environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    ${ts}
)`);

// ---------- indexes ----------
add('idx_bank_accounts_one_current', `CREATE UNIQUE INDEX IF NOT EXISTS bank_accounts_one_current_idx ON bank_accounts(user_id) WHERE is_current`);
add('idx_bank_accounts_pey_id', `CREATE INDEX IF NOT EXISTS bank_accounts_pey_id_idx ON bank_accounts(pey_bank_account_id)`);
add('idx_bank_accounts_status', `CREATE INDEX IF NOT EXISTS bank_accounts_status_idx ON bank_accounts(status) WHERE status IN ('PENDING', 'PROCESSING', 'SUBMITTING')`);
add('idx_products_user', `CREATE INDEX IF NOT EXISTS products_user_idx ON products(user_id, archived_at)`);
add('idx_sales_user_created', `CREATE INDEX IF NOT EXISTS sales_user_created_idx ON sales(user_id, created_at DESC)`);
add('idx_sales_status', `CREATE INDEX IF NOT EXISTS sales_status_idx ON sales(status, created_at) WHERE status IN ('creating', 'awaiting_payment', 'expired')`);
add('idx_sale_items_sale', `CREATE INDEX IF NOT EXISTS sale_items_sale_idx ON sale_items(sale_id)`);
add('idx_charges_reconcile', `CREATE INDEX IF NOT EXISTS charges_reconcile_idx ON charges(status, reconcile_until) WHERE status IN ('active', 'expired', 'requesting')`);
add('idx_payments_charge', `CREATE INDEX IF NOT EXISTS payments_charge_idx ON payments(charge_id)`);
add('idx_outbox_pending', `CREATE INDEX IF NOT EXISTS notification_outbox_pending_idx ON notification_outbox(status, next_attempt_at)`);
add('idx_devices_user', `CREATE INDEX IF NOT EXISTS devices_user_idx ON devices(user_id)`);

// ---------- functions & triggers ----------
add('fn_set_updated_at', `
CREATE OR REPLACE FUNCTION cobo_set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$`);

for (const t of ['merchants', 'bank_accounts', 'products', 'sales', 'charges', 'payments', 'notification_outbox', 'devices']) {
  add(`trg_${t}_updated_at_drop`, `DROP TRIGGER IF EXISTS ${t}_set_updated_at ON ${t}`);
  add(`trg_${t}_updated_at_create`, `CREATE TRIGGER ${t}_set_updated_at BEFORE UPDATE ON ${t} FOR EACH ROW EXECUTE FUNCTION cobo_set_updated_at()`);
}

// Per-merchant sequential sale number, allocated under the merchant row lock.
add('fn_sales_assign_number', `
CREATE OR REPLACE FUNCTION cobo_sales_assign_number() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE merchants
       SET sale_seq = sale_seq + 1
     WHERE id = NEW.merchant_id AND user_id = NEW.user_id
    RETURNING sale_seq INTO NEW.number;
    IF NEW.number IS NULL THEN
        RAISE EXCEPTION 'merchant % does not belong to user %', NEW.merchant_id, NEW.user_id
            USING ERRCODE = 'foreign_key_violation';
    END IF;
    RETURN NEW;
END;
$$`);
add('trg_sales_assign_number_drop', `DROP TRIGGER IF EXISTS sales_assign_number ON sales`);
add('trg_sales_assign_number_create', `CREATE TRIGGER sales_assign_number BEFORE INSERT ON sales FOR EACH ROW EXECUTE FUNCTION cobo_sales_assign_number()`);

// Sale state machine + exactly-once stock decrement + paid notification,
// all inside the UPDATE's own transaction.
add('fn_sales_guard_transition', `
CREATE OR REPLACE FUNCTION cobo_sales_guard_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.merchant_id IS DISTINCT FROM OLD.merchant_id
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.total_cents IS DISTINCT FROM OLD.total_cents
       OR NEW.number IS DISTINCT FROM OLD.number
       OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
       OR NEW.pey_bank_account_id IS DISTINCT FROM OLD.pey_bank_account_id
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
       OR NEW.is_demo IS DISTINCT FROM OLD.is_demo THEN
        RAISE EXCEPTION 'immutable sale field changed for sale %', OLD.id
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.stock_applied_at IS DISTINCT FROM OLD.stock_applied_at THEN
        RAISE EXCEPTION 'stock_applied_at is managed by trigger'
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF NOT (
               (OLD.status = 'creating' AND NEW.status IN ('awaiting_payment', 'creation_failed', 'creation_unknown'))
            OR (OLD.status = 'awaiting_payment' AND NEW.status IN ('paid', 'expired'))
            OR (OLD.status = 'expired' AND NEW.status = 'paid')
        ) THEN
            RAISE EXCEPTION 'invalid sale transition % -> % for sale %', OLD.status, NEW.status, OLD.id
                USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.status = 'paid' THEN
            NEW.paid_at := COALESCE(NEW.paid_at, NOW());
            IF OLD.stock_applied_at IS NULL THEN
                UPDATE products p
                   SET stock_quantity = p.stock_quantity - agg.qty
                  FROM (
                        SELECT si.product_id, SUM(si.quantity)::INTEGER AS qty
                          FROM sale_items si
                         WHERE si.sale_id = NEW.id
                         GROUP BY si.product_id
                       ) agg
                 WHERE p.id = agg.product_id
                   AND p.user_id = NEW.user_id
                   AND p.track_stock;
                NEW.stock_applied_at := NOW();
            END IF;
            INSERT INTO notification_outbox (user_id, kind, dedupe_key, payload)
            VALUES (
                NEW.user_id,
                'payment_received',
                'payment_received:' || NEW.id::TEXT,
                jsonb_build_object('saleId', NEW.id, 'number', NEW.number, 'totalCents', NEW.total_cents)
            )
            ON CONFLICT (dedupe_key) DO NOTHING;
        END IF;
    END IF;
    RETURN NEW;
END;
$$`);
add('trg_sales_guard_transition_drop', `DROP TRIGGER IF EXISTS sales_guard_transition ON sales`);
add('trg_sales_guard_transition_create', `CREATE TRIGGER sales_guard_transition BEFORE UPDATE ON sales FOR EACH ROW EXECUTE FUNCTION cobo_sales_guard_transition()`);

// Sale lines are price snapshots: immutable once written.
add('fn_sale_items_immutable', `
CREATE OR REPLACE FUNCTION cobo_sale_items_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'sale_items are immutable snapshots'
        USING ERRCODE = 'check_violation';
END;
$$`);
add('trg_sale_items_immutable_drop', `DROP TRIGGER IF EXISTS sale_items_immutable ON sale_items`);
add('trg_sale_items_immutable_create', `CREATE TRIGGER sale_items_immutable BEFORE UPDATE OR DELETE ON sale_items FOR EACH ROW EXECUTE FUNCTION cobo_sale_items_immutable()`);

// Bank account activation notifications (deduplicated per account+outcome).
add('fn_bank_accounts_status_change', `
CREATE OR REPLACE FUNCTION cobo_bank_accounts_status_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF OLD.status = 'ACTIVE' THEN
            RAISE EXCEPTION 'ACTIVE bank account % cannot change status (assisted recovery only)', OLD.id
                USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.status = 'ACTIVE' THEN
            NEW.activated_at := COALESCE(NEW.activated_at, NOW());
            INSERT INTO notification_outbox (user_id, kind, dedupe_key, payload)
            VALUES (NEW.user_id, 'activation_active', 'activation_active:' || NEW.id::TEXT,
                    jsonb_build_object('bankAccountId', NEW.id))
            ON CONFLICT (dedupe_key) DO NOTHING;
        ELSIF NEW.status IN ('ERROR', 'REJECTED') THEN
            INSERT INTO notification_outbox (user_id, kind, dedupe_key, payload)
            VALUES (NEW.user_id, 'activation_error', 'activation_error:' || NEW.id::TEXT,
                    jsonb_build_object('bankAccountId', NEW.id))
            ON CONFLICT (dedupe_key) DO NOTHING;
        END IF;
    END IF;
    RETURN NEW;
END;
$$`);
add('trg_bank_accounts_status_change_drop', `DROP TRIGGER IF EXISTS bank_accounts_status_change ON bank_accounts`);
add('trg_bank_accounts_status_change_create', `CREATE TRIGGER bank_accounts_status_change BEFORE UPDATE ON bank_accounts FOR EACH ROW EXECUTE FUNCTION cobo_bank_accounts_status_change()`);

// ---------- RLS ----------
// All writes go through Functions using the service key (RLS bypass) after
// verifying the caller. Clients may only READ their own rows directly.
// webhook_events and notification_outbox have RLS with no policies: service only.
const ownRead = ['merchants', 'bank_accounts', 'products', 'sales', 'sale_items', 'charges', 'payments', 'devices'];
const all = [...ownRead, 'webhook_events', 'notification_outbox'];
for (const t of all) add(`rls_${t}_enable`, `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
for (const t of ownRead) {
  add(`rls_${t}_select_own_drop`, `DROP POLICY IF EXISTS ${t}_select_own ON ${t}`);
  add(`rls_${t}_select_own_create`, `CREATE POLICY ${t}_select_own ON ${t} FOR SELECT USING (user_id = auth.uid())`);
}

// ---------- persistent DEMO Pey provider (PEY_MODE=demo only) ----------
// Provider-side simulation state, kept apart from CoBo business tables and
// from live data. Service-only (RLS on, no policies). Ids are DEMO-prefixed.
add('create_demo_pey_bank_accounts', `
CREATE TABLE IF NOT EXISTS demo_pey_bank_accounts (
    id TEXT PRIMARY KEY CHECK (id ~ '^DEMOBA[0-9A-Z]{20}$'),
    alias TEXT NOT NULL,
    name TEXT NOT NULL,
    clabe TEXT NOT NULL CHECK (clabe ~ '^[0-9]{18}$'),
    entity TEXT NOT NULL CHECK (entity IN ('PERSON', 'BUSINESS')),
    codi_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (codi_status IN ('PENDING', 'PROCESSING', 'ACTIVE', 'ERROR')),
    error_message TEXT,
    auto_activate_at TIMESTAMPTZ,
    ${ts}
)`);
add('create_demo_pey_qrs', `
CREATE TABLE IF NOT EXISTS demo_pey_qrs (
    id TEXT PRIMARY KEY CHECK (id ~ '^DEMOQR[0-9A-Z]{20}$'),
    bank_account_id TEXT NOT NULL REFERENCES demo_pey_bank_accounts(id),
    amount_cents INTEGER NOT NULL CHECK (amount_cents >= 1),
    concept TEXT NOT NULL,
    num_ref TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    qr_string TEXT NOT NULL CHECK (qr_string LIKE 'DEMO-NOT-PAYABLE:%'),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`);
add('create_demo_pey_transactions', `
CREATE TABLE IF NOT EXISTS demo_pey_transactions (
    id TEXT PRIMARY KEY CHECK (id ~ '^DEMOTX[0-9A-Z]{20}$'),
    qr_id TEXT NOT NULL REFERENCES demo_pey_qrs(id),
    bank_account_id TEXT NOT NULL REFERENCES demo_pey_bank_accounts(id),
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'PAID')),
    amount_cents INTEGER NOT NULL CHECK (amount_cents >= 1),
    base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    paid_at TIMESTAMPTZ
)`);
add('idx_demo_pey_qrs_account', `CREATE INDEX IF NOT EXISTS demo_pey_qrs_account_idx ON demo_pey_qrs(bank_account_id)`);
add('idx_demo_pey_transactions_qr', `CREATE INDEX IF NOT EXISTS demo_pey_transactions_qr_idx ON demo_pey_transactions(qr_id, created_at DESC)`);
add('idx_demo_pey_transactions_account', `CREATE INDEX IF NOT EXISTS demo_pey_transactions_account_idx ON demo_pey_transactions(bank_account_id, created_at DESC)`);
for (const t of ['demo_pey_bank_accounts', 'demo_pey_qrs', 'demo_pey_transactions']) add(`rls_${t}_enable`, `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
add('trg_demo_pey_bank_accounts_updated_at_drop', `DROP TRIGGER IF EXISTS demo_pey_bank_accounts_set_updated_at ON demo_pey_bank_accounts`);
add('trg_demo_pey_bank_accounts_updated_at_create', `CREATE TRIGGER demo_pey_bank_accounts_set_updated_at BEFORE UPDATE ON demo_pey_bank_accounts FOR EACH ROW EXECUTE FUNCTION cobo_set_updated_at()`);

// ---------- social-first onboarding (contract v0.5) ----------
// Pey's POST /bank-account needs alias, name, clabe, entity only (no phone),
// so the merchant phone becomes an optional legacy contact. Additive and
// re-runnable: existing values are kept, nothing is backfilled or deleted, and
// the original CHECK still applies to every non-NULL value. full_name stays
// NOT NULL: when a provider supplies no name the app asks for it (never invented).
add('alter_merchants_phone_nullable', `ALTER TABLE merchants ALTER COLUMN phone_e164 DROP NOT NULL`);
// Lookup for adopting an unknown-outcome registration when Pey later reports
// the account ACTIVE (webhook carries the full CLABE).
add('idx_bank_accounts_unknown_clabe', `CREATE INDEX IF NOT EXISTS bank_accounts_unknown_clabe_idx ON bank_accounts(clabe) WHERE status IN ('SUBMITTING', 'SUBMISSION_UNKNOWN') AND is_current`);
// At most one live Pey registration attempt per CLABE. Every stored attempt
// reached Pey (local refusals are deleted) and no Pey response documents that
// nothing was created, so REJECTED rows count too. Pey has no
// idempotency/list/delete, so a second POST could duplicate the CLABE. Demo
// rows never reach Pey. CoBo-App has only demo rows (PEY_MODE=demo).
add('idx_bank_accounts_live_clabe_unique', `CREATE UNIQUE INDEX IF NOT EXISTS bank_accounts_live_clabe_unique_idx ON bank_accounts(clabe) WHERE NOT is_demo`);

// Preserve historical/demo accounts while allowing a separate current live account.
add('idx_bank_accounts_current_mode', `CREATE UNIQUE INDEX IF NOT EXISTS bank_accounts_current_mode_idx ON bank_accounts(user_id, is_demo) WHERE is_current`);
add('drop_bank_accounts_one_current', `DROP INDEX IF EXISTS bank_accounts_one_current_idx`);
// Service-only, explicit authorization for a single pilot charge. Disable the
// row to freeze new writes without interrupting webhook and scheduler reads.
add('create_live_payment_pilots', `
DO $$ BEGIN
CREATE TABLE IF NOT EXISTS live_payment_pilots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL UNIQUE,
    clabe_sha256 TEXT NOT NULL CHECK (clabe_sha256 ~ '^[0-9a-f]{64}$'),
    amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 1 AND 9999999),
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    charge_enabled BOOLEAN NOT NULL DEFAULT FALSE
);
ALTER TABLE live_payment_pilots ENABLE ROW LEVEL SECURITY;
END $$`);
add('restrict_live_payment_pilots', `REVOKE ALL ON live_payment_pilots FROM PUBLIC`);
add('sales_pilot_grant', `ALTER TABLE sales ADD COLUMN IF NOT EXISTS live_pilot_id UUID UNIQUE REFERENCES live_payment_pilots(id)`);
// Persist the winner in the same UPDATE that applies stock. A competing
// confirmer can recover either side of a crash without inferring the winner.
add('sales_winning_payment', `ALTER TABLE sales ADD COLUMN IF NOT EXISTS winning_payment_id UUID REFERENCES payments(id)`);

add('sales_recipient_disputed', `ALTER TABLE sales ADD COLUMN IF NOT EXISTS recipient_disputed BOOLEAN NOT NULL DEFAULT FALSE`);
// Mode-filtered scheduler scans must apply the mode filter BEFORE LIMIT.
add('charges_mode', `ALTER TABLE charges ADD COLUMN IF NOT EXISTS is_demo BOOLEAN`);
add('fn_charges_copy_mode', `
CREATE OR REPLACE FUNCTION cobo_charges_copy_mode() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    SELECT s.is_demo INTO STRICT NEW.is_demo FROM sales s WHERE s.id = NEW.sale_id AND s.user_id = NEW.user_id;
    RETURN NEW;
END;
$$`);
add('trg_charges_copy_mode', `CREATE OR REPLACE TRIGGER charges_copy_mode BEFORE INSERT OR UPDATE OF sale_id, user_id, is_demo ON charges FOR EACH ROW EXECUTE FUNCTION cobo_charges_copy_mode()`);
add('backfill_charges_mode', `UPDATE charges c SET is_demo = s.is_demo FROM sales s WHERE c.sale_id = s.id AND c.is_demo IS NULL`);
add('require_charges_mode', `ALTER TABLE charges ALTER COLUMN is_demo SET NOT NULL`);

// A signed event may precede the QR response, or its worker may crash after
// storing it. Check all durable live recipient claims at the stock transition.
add('idx_live_webhook_qr', `CREATE INDEX IF NOT EXISTS webhook_live_qr_idx ON webhook_events ((payload->>'qrId')) WHERE provider = 'pey-live' AND event_type = 'codi.qr.payment_received'`);
add('fn_check_live_recipient', `
CREATE OR REPLACE FUNCTION cobo_check_live_recipient() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT NEW.is_demo AND NEW.status = 'paid' AND OLD.status <> 'paid' AND EXISTS (
        SELECT 1 FROM charges c JOIN webhook_events w ON w.payload->>'qrId' = c.pey_qr_id
        WHERE c.sale_id = NEW.id AND w.provider = 'pey-live' AND w.event_type = 'codi.qr.payment_received'
          AND NULLIF(w.payload->>'bankAccountId', '') <> NEW.pey_bank_account_id
    ) THEN
        NEW.status := OLD.status;
        NEW.paid_at := OLD.paid_at;
        NEW.winning_payment_id := OLD.winning_payment_id;
        NEW.recipient_disputed := TRUE;
        IF NOT ('recipient_mismatch' = ANY(NEW.payment_issues)) THEN
            NEW.payment_issues := array_append(NEW.payment_issues, 'recipient_mismatch');
        END IF;
    END IF;
    RETURN NEW;
END;
$$`);
// BEFORE triggers run in name order; this guard runs before sales_guard_transition.
add('trg_check_live_recipient', `CREATE OR REPLACE TRIGGER check_live_recipient BEFORE UPDATE OF status ON sales FOR EACH ROW EXECUTE FUNCTION cobo_check_live_recipient()`);

add('idx_one_applied_payment', `CREATE UNIQUE INDEX IF NOT EXISTS payments_one_applied_idx ON payments(sale_id) WHERE disposition = 'applied'`);

// ---------- v0.6 tips (propinas) and Ventas reporting ----------
// Merchant opt-in; OFF by default. Not tied to any business vertical.
add('merchants_tips_enabled', `ALTER TABLE merchants ADD COLUMN IF NOT EXISTS tips_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
// Snapshot on the sale: total_cents stays the QR amount (= subtotal + tip), so
// payment reconciliation and the live recipient guard are unchanged. Historical
// rows read as mode 'none', tip 0 and subtotal = total. The tip is never a
// sale_items line, so it can never touch stock.
//   tip_mode 'none'    no tip
//   tip_mode 'percent' tip_basis_points (1500 = 15%; presets 10/15/20 % and custom)
//                      applied to the SUBTOTAL, rounded half up to centavos
//   tip_mode 'amount'  custom fixed tip_cents
add('sales_tip_mode', `ALTER TABLE sales ADD COLUMN IF NOT EXISTS tip_mode TEXT NOT NULL DEFAULT 'none' CHECK (tip_mode IN ('none', 'percent', 'amount'))`);
add('sales_tip_basis_points', `ALTER TABLE sales ADD COLUMN IF NOT EXISTS tip_basis_points INTEGER CHECK (tip_basis_points IS NULL OR tip_basis_points >= 1)`);
add('sales_tip_cents', `ALTER TABLE sales ADD COLUMN IF NOT EXISTS tip_cents INTEGER NOT NULL DEFAULT 0 CHECK (tip_cents >= 0)`);
add('sales_subtotal_cents', `ALTER TABLE sales ADD COLUMN IF NOT EXISTS subtotal_cents INTEGER`);
// Fills subtotal for writers that predate v0.6 (functions are deployed after
// migrations) and makes the tip snapshot immutable once set.
add('fn_sales_tip_snapshot', `
CREATE OR REPLACE FUNCTION cobo_sales_tip_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.subtotal_cents IS NULL THEN
            NEW.subtotal_cents := NEW.total_cents - NEW.tip_cents;
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.tip_mode IS DISTINCT FROM OLD.tip_mode
       OR NEW.tip_basis_points IS DISTINCT FROM OLD.tip_basis_points
       OR NEW.tip_cents IS DISTINCT FROM OLD.tip_cents
       OR (OLD.subtotal_cents IS NOT NULL AND NEW.subtotal_cents IS DISTINCT FROM OLD.subtotal_cents)
       OR (OLD.subtotal_cents IS NULL AND NEW.subtotal_cents IS NOT NULL AND NEW.subtotal_cents <> OLD.total_cents - OLD.tip_cents) THEN
        RAISE EXCEPTION 'immutable tip snapshot changed for sale %', OLD.id
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$`);
add('trg_sales_tip_snapshot', `CREATE OR REPLACE TRIGGER sales_tip_snapshot BEFORE INSERT OR UPDATE ON sales FOR EACH ROW EXECUTE FUNCTION cobo_sales_tip_snapshot()`);
add('backfill_sales_subtotal', `UPDATE sales SET subtotal_cents = total_cents - tip_cents WHERE subtotal_cents IS NULL`);
add('require_sales_subtotal', `ALTER TABLE sales ALTER COLUMN subtotal_cents SET NOT NULL`);
// Server rounding rule, enforced in the database too (bigint: no overflow).
add('check_sales_tip_math', `
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sales_tip_math_chk' AND conrelid = 'sales'::regclass) THEN
        ALTER TABLE sales ADD CONSTRAINT sales_tip_math_chk CHECK (
            subtotal_cents >= 1
            AND subtotal_cents + tip_cents = total_cents
            AND CASE tip_mode
                WHEN 'none' THEN tip_cents = 0 AND tip_basis_points IS NULL
                WHEN 'percent' THEN tip_basis_points IS NOT NULL
                    AND tip_cents::BIGINT = (subtotal_cents::BIGINT * tip_basis_points + 5000) / 10000
                WHEN 'amount' THEN tip_cents >= 1 AND tip_basis_points IS NULL
                ELSE FALSE
            END
        );
    END IF;
END $$`);
// Ventas: stable keyset order (per-merchant number is unique and monotonic)
// and time-range scans, both scoped to the owner and ledger mode.
add('idx_sales_user_mode_number', `CREATE INDEX IF NOT EXISTS sales_user_mode_number_idx ON sales(user_id, is_demo, number DESC)`);
add('idx_sales_user_mode_created', `CREATE INDEX IF NOT EXISTS sales_user_mode_created_idx ON sales(user_id, is_demo, created_at DESC)`);

// ---------- v0.7 merchant categories and immutable line classification ----------
add('create_categories', `CREATE TABLE IF NOT EXISTS categories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL DEFAULT auth.uid(),
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80 AND name = btrim(name)),
    icon TEXT NOT NULL DEFAULT 'bag' CHECK (icon ~ '^[a-z0-9_-]{1,40}$'),
    archived_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`);
add('idx_categories_active_name', `CREATE UNIQUE INDEX IF NOT EXISTS categories_active_name_idx ON categories(user_id, lower(name)) WHERE archived_at IS NULL`);
add('products_category', `ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id UUID REFERENCES categories(id)`);
add('idx_products_category', `CREATE INDEX IF NOT EXISTS products_category_idx ON products(user_id, category_id) WHERE archived_at IS NULL`);
add('rls_categories_enable', `ALTER TABLE categories ENABLE ROW LEVEL SECURITY`);
add('rls_categories_select_own_drop', `DROP POLICY IF EXISTS categories_select_own ON categories`);
add('rls_categories_select_own_create', `CREATE POLICY categories_select_own ON categories FOR SELECT USING (user_id = auth.uid())`);
add('trg_categories_updated_at', `CREATE OR REPLACE TRIGGER categories_updated_at BEFORE UPDATE ON categories FOR EACH ROW EXECUTE FUNCTION cobo_set_updated_at()`);
// Serialize assignments/restores with category archive. Stock-only updates do
// not take category locks, preserving the existing paid/stock lock ordering.
add('fn_products_category_guard', `CREATE OR REPLACE FUNCTION cobo_products_category_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cat categories%ROWTYPE;
BEGIN
    IF NEW.category_id IS NULL THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.category_id IS NOT DISTINCT FROM OLD.category_id
           AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id
           AND NOT (OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL) THEN RETURN NEW; END IF;
    END IF;
    SELECT * INTO cat FROM categories WHERE id = NEW.category_id FOR UPDATE;
    IF NOT FOUND OR cat.user_id <> NEW.user_id OR cat.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'COBO_CATEGORY_UNAVAILABLE' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$`);
add('trg_products_category_guard', `CREATE OR REPLACE TRIGGER products_category_guard BEFORE INSERT OR UPDATE ON products FOR EACH ROW EXECUTE FUNCTION cobo_products_category_guard()`);
add('fn_categories_archive_guard', `CREATE OR REPLACE FUNCTION cobo_categories_archive_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
        RAISE EXCEPTION 'category owner is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM products WHERE user_id = OLD.user_id AND category_id = OLD.id AND archived_at IS NULL
    ) THEN
        RAISE EXCEPTION 'COBO_CATEGORY_IN_USE' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$`);
add('trg_categories_archive_guard', `CREATE OR REPLACE TRIGGER categories_archive_guard BEFORE UPDATE ON categories FOR EACH ROW EXECUTE FUNCTION cobo_categories_archive_guard()`);
// No backfill: NULL version means genuinely unknown historical classification.
add('sale_items_category_version', `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS category_snapshot_version INTEGER CHECK (category_snapshot_version = 1)`);
add('sale_items_category_id', `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS category_id_snapshot UUID REFERENCES categories(id)`);
add('sale_items_category_name', `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS category_name_snapshot TEXT`);
add('sale_items_category_icon', `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS category_icon_snapshot TEXT`);
// A DB trigger captures the classification for old AND new function writers.
// Lock the product then category until line insert commits. Never trust a
// caller-supplied snapshot or resolve history via the current catalog.
add('fn_sale_items_category_snapshot', `CREATE OR REPLACE FUNCTION cobo_sale_items_category_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prod products%ROWTYPE;
DECLARE cat categories%ROWTYPE;
BEGIN
    SELECT * INTO prod FROM products WHERE id = NEW.product_id FOR SHARE;
    IF NOT FOUND OR prod.user_id <> NEW.user_id OR prod.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'sale item product unavailable' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM sales WHERE id = NEW.sale_id AND user_id = NEW.user_id AND status = 'creating') THEN
        RAISE EXCEPTION 'sale item owner or state invalid' USING ERRCODE = 'check_violation';
    END IF;
    NEW.category_snapshot_version := 1;
    NEW.category_id_snapshot := prod.category_id;
    NEW.category_name_snapshot := NULL;
    NEW.category_icon_snapshot := NULL;
    IF prod.category_id IS NOT NULL THEN
        SELECT * INTO cat FROM categories WHERE id = prod.category_id FOR SHARE;
        IF NOT FOUND OR cat.user_id <> NEW.user_id OR cat.archived_at IS NOT NULL THEN
            RAISE EXCEPTION 'COBO_CATEGORY_UNAVAILABLE' USING ERRCODE = 'check_violation';
        END IF;
        NEW.category_name_snapshot := cat.name;
        NEW.category_icon_snapshot := cat.icon;
    END IF;
    RETURN NEW;
END;
$$`);
add('trg_sale_items_category_snapshot', `CREATE OR REPLACE TRIGGER sale_items_category_snapshot BEFORE INSERT ON sale_items FOR EACH ROW EXECUTE FUNCTION cobo_sale_items_category_snapshot()`);
add('product_category_counts', `CREATE OR REPLACE VIEW product_category_counts WITH (security_invoker = true, security_barrier = true) AS
    SELECT user_id, category_id, count(*)::INTEGER AS product_count FROM products WHERE archived_at IS NULL GROUP BY user_id, category_id`);
add('idx_sale_items_category', `CREATE INDEX IF NOT EXISTS sale_items_category_idx ON sale_items(user_id, category_id_snapshot, sale_id)`);

// One row per sale + snapshot category bucket. This lets the query builder
// filter/paginate distinct sales and aggregate matching merchandise only.
add('sale_category_totals', `CREATE OR REPLACE VIEW sale_category_totals WITH (security_invoker = true, security_barrier = true) AS
WITH line_totals AS NOT MATERIALIZED (
    SELECT sale_id, user_id, sum(line_total_cents) AS subtotal FROM sale_items GROUP BY sale_id, user_id
), classified AS NOT MATERIALIZED (
    SELECT sale_id, user_id, line_total_cents,
        CASE WHEN category_snapshot_version IS NULL THEN 'historical_unknown'
             WHEN category_id_snapshot IS NULL THEN 'uncategorized'
             ELSE category_id_snapshot::TEXT END AS category_key,
        CASE WHEN category_snapshot_version = 1 THEN category_id_snapshot END AS category_id,
        CASE WHEN category_snapshot_version = 1 THEN category_name_snapshot END AS category_name,
        CASE WHEN category_snapshot_version = 1 THEN category_icon_snapshot END AS category_icon
    FROM sale_items
), line_groups AS NOT MATERIALIZED (
    SELECT sale_id, user_id, category_key, category_id,
        min(category_name) AS category_name, min(category_icon) AS category_icon,
        sum(line_total_cents) AS attributed_subtotal_cents
    FROM classified GROUP BY sale_id, user_id, category_key, category_id
), allocations AS (
    SELECT s.id AS sale_id, s.user_id, s.is_demo, s.number, s.status, s.created_at, s.concept, s.tip_cents,
        g.category_key, g.category_id, g.category_name, g.category_icon,
        g.attributed_subtotal_cents::INTEGER, TRUE AS category_data_complete
    FROM sales s
    JOIN line_totals t ON t.sale_id = s.id AND t.user_id = s.user_id AND t.subtotal = s.subtotal_cents
    JOIN line_groups g ON g.sale_id = s.id AND g.user_id = s.user_id
    WHERE s.kind = 'itemized'
    UNION ALL
    SELECT s.id, s.user_id, s.is_demo, s.number, s.status, s.created_at, s.concept, s.tip_cents,
        CASE WHEN s.kind = 'quick' THEN 'quick' ELSE 'historical_unknown' END,
        NULL::UUID, NULL::TEXT, NULL::TEXT, s.subtotal_cents,
        s.kind = 'quick'
    FROM sales s LEFT JOIN line_totals t ON t.sale_id = s.id AND t.user_id = s.user_id
    WHERE s.kind = 'quick' OR (s.kind = 'itemized' AND (t.subtotal IS NULL OR t.subtotal <> s.subtotal_cents))
)
SELECT allocations.*, lpad(number::TEXT, 10, '0') || ':' || category_key AS sort_key FROM allocations`);

// ---------- v0.8 merchant category order (Inventario drag reorder) ----------
// Existing rows tie at 0 and keep name, id order. A reorder is ONE UPDATE over all of the caller's active
// categories carrying the full ordered id list; the row trigger derives sort_order from its position, so the
// statement either orders every row or (any active row missing from the list) raises and changes nothing.
add('categories_sort_order', `ALTER TABLE categories ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0)`);
add('categories_reorder_ids', `ALTER TABLE categories ADD COLUMN IF NOT EXISTS reorder_ids UUID[]`);
add('fn_categories_reorder', `CREATE OR REPLACE FUNCTION cobo_categories_reorder() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pos INTEGER;
BEGIN
    IF NEW.reorder_ids IS NULL THEN RETURN NEW; END IF;
    pos := array_position(NEW.reorder_ids, NEW.id);
    IF pos IS NULL THEN
        RAISE EXCEPTION 'COBO_CATEGORY_ORDER_STALE' USING ERRCODE = 'check_violation';
    END IF;
    NEW.sort_order := pos - 1;
    NEW.reorder_ids := NULL;
    RETURN NEW;
END;
$$`);
add('trg_categories_reorder', `CREATE OR REPLACE TRIGGER categories_reorder BEFORE UPDATE ON categories FOR EACH ROW EXECUTE FUNCTION cobo_categories_reorder()`);
// v0.8 hidden products: still inventory (editable, restorable), not shown by Caja's browse lists.
// Distinct from archived_at (the soft delete). Carts that already hold a hidden product may still be charged.
add('products_hidden_at', `ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ`);

// Existing-charge sharing: service-only bearer lookup and bounded rate budget.
add('payment_shares', `CREATE TABLE IF NOT EXISTS payment_shares (
  sale_id UUID PRIMARY KEY REFERENCES sales(id),
  charge_id UUID NOT NULL UNIQUE REFERENCES charges(id),
  user_id UUID NOT NULL,
  merchant_id UUID NOT NULL REFERENCES merchants(id),
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  recipient_id TEXT NOT NULL,
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  qr_hash TEXT NOT NULL CHECK (qr_hash ~ '^[a-f0-9]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`);
add('payment_shares_rls', `ALTER TABLE payment_shares ENABLE ROW LEVEL SECURITY`);
add('payment_share_budget', `CREATE TABLE IF NOT EXISTS payment_share_budget (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  window_start BIGINT NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used BETWEEN 0 AND 600)
)`);
add('payment_share_budget_rls', `ALTER TABLE payment_share_budget ENABLE ROW LEVEL SECURITY`);
add('payment_share_budget_seed', `INSERT INTO payment_share_budget(id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
add('payment_share_snapshot', `-- One MVCC snapshot for binding and status. Clients see nothing because shares has no RLS policies.
CREATE OR REPLACE VIEW payment_share_snapshot WITH (security_invoker = true, security_barrier = true) AS
SELECT p.sale_id, p.charge_id, p.user_id, p.merchant_id, p.token_hash,
 p.recipient_id, p.total_cents, p.qr_hash, p.expires_at, p.revoked_at,
 s.status AS sale_status, s.is_demo AS sale_demo, s.recipient_disputed,
 s.paid_at, s.winning_payment_id, s.total_cents AS sale_total,
 s.pey_bank_account_id AS sale_recipient, s.user_id AS sale_user,
 s.merchant_id AS sale_merchant,
 c.status AS charge_status, c.is_demo AS charge_demo, c.amount_cents,
 c.pey_bank_account_id AS charge_recipient, c.user_id AS charge_user,
 c.sale_id AS charge_sale, c.qr_string, c.expires_at AS charge_expiry,
 m.business_name, m.user_id AS merchant_user,
 b.user_id AS bank_user, b.merchant_id AS bank_merchant, b.pey_bank_account_id AS bank_recipient,
 b.is_demo AS bank_demo, b.status AS bank_status
FROM payment_shares p JOIN sales s ON s.id = p.sale_id
JOIN charges c ON c.id = p.charge_id JOIN merchants m ON m.id = p.merchant_id
JOIN bank_accounts b ON b.id = s.bank_account_id`);

// ---------- v0.8 server-side stock summary (Caja inventory alerts) ----------
add('idx_products_low_stock', `CREATE INDEX IF NOT EXISTS products_low_stock_idx ON products(user_id, stock_quantity) WHERE archived_at IS NULL AND track_stock AND stock_quantity <= 2`);
add('product_stock_counts', `CREATE OR REPLACE VIEW product_stock_counts WITH (security_invoker = true, security_barrier = true) AS
    SELECT user_id,
           count(*) FILTER (WHERE stock_quantity > 0 AND stock_quantity <= 2)::INTEGER AS low_stock_count,
           count(*) FILTER (WHERE stock_quantity <= 0)::INTEGER AS out_of_stock_count
      FROM products
     WHERE archived_at IS NULL AND track_stock AND stock_quantity <= 2
     GROUP BY user_id`);

// ---------- v0.8 bulk CSV product import (atomic + idempotent) ----------
add('create_product_imports', `CREATE TABLE IF NOT EXISTS product_imports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    idempotency_key UUID NOT NULL,
    request_hash TEXT NOT NULL,
    to_create INTEGER NOT NULL CHECK (to_create >= 0),
    to_update INTEGER NOT NULL CHECK (to_update >= 0),
    operations JSONB NOT NULL,
    result_product_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, idempotency_key),
    CHECK (jsonb_typeof(operations->'ops') = 'array'),
    CHECK (jsonb_array_length(operations->'ops') BETWEEN 1 AND 200),
    CHECK (to_create + to_update = jsonb_array_length(operations->'ops'))
)`);
add('rls_product_imports_enable', `ALTER TABLE product_imports ENABLE ROW LEVEL SECURITY`);
add('fn_apply_product_import', `CREATE OR REPLACE FUNCTION cobo_apply_product_import() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    op JSONB;
    prod_id UUID;
    ids JSONB := '[]'::jsonb;
    action TEXT;
    has_cat BOOLEAN;
    cat_id UUID;
BEGIN
    IF jsonb_typeof(NEW.operations->'ops') <> 'array'
       OR jsonb_array_length(NEW.operations->'ops') NOT BETWEEN 1 AND 200 THEN
        RAISE EXCEPTION 'invalid product import operations'
            USING ERRCODE = 'check_violation';
    END IF;

    FOR op IN SELECT value FROM jsonb_array_elements(NEW.operations->'ops') LOOP
        action := op->>'action';
        has_cat := COALESCE((op->>'has_category_id')::BOOLEAN, FALSE);
        cat_id := CASE WHEN has_cat THEN NULLIF(op->>'category_id', '')::UUID ELSE NULL END;

        IF action = 'create' THEN
            INSERT INTO products (
                user_id, name, price_cents, icon, track_stock, stock_quantity,
                quick_access, sort_order, category_id
            )
            VALUES (
                NEW.user_id,
                op->>'name',
                (op->>'price_cents')::INTEGER,
                op->>'icon',
                (op->>'track_stock')::BOOLEAN,
                NULLIF(op->>'stock_quantity', '')::INTEGER,
                (op->>'quick_access')::BOOLEAN,
                (op->>'sort_order')::INTEGER,
                cat_id
            )
            RETURNING id INTO prod_id;
        ELSIF action = 'update' THEN
            UPDATE products
               SET name = op->>'name',
                   price_cents = (op->>'price_cents')::INTEGER,
                   icon = op->>'icon',
                   track_stock = (op->>'track_stock')::BOOLEAN,
                   stock_quantity = NULLIF(op->>'stock_quantity', '')::INTEGER,
                   quick_access = (op->>'quick_access')::BOOLEAN,
                   sort_order = (op->>'sort_order')::INTEGER,
                   category_id = CASE WHEN has_cat THEN cat_id ELSE category_id END
             WHERE id = (op->>'id')::UUID
               AND user_id = NEW.user_id
               AND archived_at IS NULL
            RETURNING id INTO prod_id;
            IF prod_id IS NULL THEN
                RAISE EXCEPTION 'COBO_IMPORT_PRODUCT_UNAVAILABLE'
                    USING ERRCODE = 'check_violation';
            END IF;
        ELSE
            RAISE EXCEPTION 'invalid product import action %', action
                USING ERRCODE = 'check_violation';
        END IF;

        ids := ids || to_jsonb(prod_id::TEXT);
    END LOOP;

    NEW.result_product_ids := ids;
    RETURN NEW;
END;
$$`);
add('trg_apply_product_import_drop', `DROP TRIGGER IF EXISTS apply_product_import ON product_imports`);
add('trg_apply_product_import_create', `CREATE TRIGGER apply_product_import BEFORE INSERT ON product_imports FOR EACH ROW EXECUTE FUNCTION cobo_apply_product_import()`);

// ---------- v0.8 orphan payment externalMetadata.saleId tracking (#23) ----------
add('payments_external_sale_id', `ALTER TABLE payments ADD COLUMN IF NOT EXISTS external_sale_id TEXT`);

// ---------- v0.8 Google Sheets incremental OAuth & sync (#27) ----------
add('create_sheets_connections', `CREATE TABLE IF NOT EXISTS sheets_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL UNIQUE,
    spreadsheet_id TEXT NOT NULL,
    spreadsheet_title TEXT,
    spreadsheet_url TEXT,
    refresh_token_encrypted TEXT NOT NULL,
    scope TEXT NOT NULL,
    last_synced_at TIMESTAMPTZ,
    last_sync_summary JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`);
add('rls_sheets_connections_enable', `ALTER TABLE sheets_connections ENABLE ROW LEVEL SECURITY`);

// v0.9 controlled live multi-charge. Defaults keep the original single-sale grant.
// A grant allows more only when an operator raises these AND the deployment sets
// COBO_LIVE_MULTI_CHARGE_ENABLED=true (checked by sales-create, fail closed).
add('live_pilots_max_sales', `ALTER TABLE live_payment_pilots ADD COLUMN IF NOT EXISTS max_sales INTEGER NOT NULL DEFAULT 1 CHECK (max_sales BETWEEN 1 AND 50)`);
add('live_pilots_max_open_sales', `ALTER TABLE live_payment_pilots ADD COLUMN IF NOT EXISTS max_open_sales INTEGER NOT NULL DEFAULT 1 CHECK (max_open_sales BETWEEN 1 AND 10)`);
add('live_pilots_amount_policy', `ALTER TABLE live_payment_pilots ADD COLUMN IF NOT EXISTS amount_policy TEXT NOT NULL DEFAULT 'exact' CHECK (amount_policy IN ('exact', 'max'))`);
add('sales_live_pilot_seq', `ALTER TABLE sales ADD COLUMN IF NOT EXISTS live_pilot_seq INTEGER CHECK (live_pilot_seq IS NULL OR live_pilot_seq >= 1)`);
// Legacy grant sales have a NULL seq and count as slot 1. Built before the old constraint is dropped.
add('idx_sales_live_pilot_seq', `CREATE UNIQUE INDEX IF NOT EXISTS sales_live_pilot_seq_idx ON sales(live_pilot_id, (COALESCE(live_pilot_seq, 1))) WHERE live_pilot_id IS NOT NULL`);
add('drop_sales_live_pilot_unique', `ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_live_pilot_id_key`);
// Allocates a slot under the grant row lock: concurrent inserts with different
// keys serialize here, so neither limit can be exceeded. A refusal surfaces as a
// unique violation, which sales-create already maps to live_pilot_consumed.
add('fn_sales_pilot_slot', `
CREATE OR REPLACE FUNCTION cobo_sales_pilot_slot() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    cap_total INTEGER;
    cap_open INTEGER;
    used INTEGER;
    open_now INTEGER;
BEGIN
    IF NEW.live_pilot_id IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT max_sales, max_open_sales INTO cap_total, cap_open
      FROM live_payment_pilots WHERE id = NEW.live_pilot_id FOR UPDATE;
    IF cap_total IS NULL THEN
        RAISE EXCEPTION 'live pilot grant % not found', NEW.live_pilot_id USING ERRCODE = 'foreign_key_violation';
    END IF;
    SELECT count(*)::INTEGER,
           (count(*) FILTER (WHERE status IN ('creating', 'awaiting_payment', 'creation_unknown')))::INTEGER
      INTO used, open_now
      FROM sales WHERE live_pilot_id = NEW.live_pilot_id;
    IF used >= cap_total OR open_now >= cap_open THEN
        RAISE EXCEPTION 'live pilot grant % exhausted', NEW.live_pilot_id USING ERRCODE = 'unique_violation';
    END IF;
    NEW.live_pilot_seq := used + 1;
    RETURN NEW;
END;
$$`);
add('trg_sales_pilot_slot_drop', `DROP TRIGGER IF EXISTS sales_pilot_slot ON sales`);
add('trg_sales_pilot_slot_create', `CREATE TRIGGER sales_pilot_slot BEFORE INSERT ON sales FOR EACH ROW EXECUTE FUNCTION cobo_sales_pilot_slot()`);

// v0.9 APNs delivery: terminal per-device outcomes, so a retried event never
// re-sends to a device APNs already accepted. Service only (RLS, no policies).
add('devices_invalidated_at', `ALTER TABLE devices ADD COLUMN IF NOT EXISTS invalidated_at TIMESTAMPTZ`);
add('devices_invalid_reason', `ALTER TABLE devices ADD COLUMN IF NOT EXISTS invalid_reason TEXT CHECK (invalid_reason IS NULL OR char_length(invalid_reason) <= 64)`);
add('create_notification_deliveries', `
CREATE TABLE IF NOT EXISTS notification_deliveries (
    outbox_id UUID NOT NULL REFERENCES notification_outbox(id),
    device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('sent', 'invalid_token', 'failed')),
    environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
    http_status INTEGER,
    reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 64),
    apns_id TEXT CHECK (apns_id IS NULL OR char_length(apns_id) <= 64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (outbox_id, device_id)
)`);
add('rls_notification_deliveries_enable', `ALTER TABLE notification_deliveries ENABLE ROW LEVEL SECURITY`);

// v0.9.1 local cancellation (docs/contracts/pending-payments.md §3a). CoBo-only:
// the Pey QR is NOT revoked, so a verified late payment still moves
// cancelled → paid (stock once, cancelled_at kept as history).
add('sales_cancelled_at', `ALTER TABLE sales ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`);
add('sales_status_check_drop', `ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_status_check`);
add('sales_status_check_create', `ALTER TABLE sales ADD CONSTRAINT sales_status_check CHECK (status IN ('creating', 'awaiting_payment', 'paid', 'expired', 'creation_failed', 'creation_unknown', 'cancelled'))`);
add('fn_sales_guard_transition_cancel', `
CREATE OR REPLACE FUNCTION cobo_sales_guard_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.merchant_id IS DISTINCT FROM OLD.merchant_id
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.total_cents IS DISTINCT FROM OLD.total_cents
       OR NEW.number IS DISTINCT FROM OLD.number
       OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
       OR NEW.pey_bank_account_id IS DISTINCT FROM OLD.pey_bank_account_id
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
       OR NEW.is_demo IS DISTINCT FROM OLD.is_demo THEN
        RAISE EXCEPTION 'immutable sale field changed for sale %', OLD.id
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.stock_applied_at IS DISTINCT FROM OLD.stock_applied_at THEN
        RAISE EXCEPTION 'stock_applied_at is managed by trigger'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Cancellation history is written once, only by the cancel transition.
    IF NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
       AND NOT (OLD.cancelled_at IS NULL AND OLD.status = 'awaiting_payment' AND NEW.status = 'cancelled') THEN
        RAISE EXCEPTION 'cancelled_at is write-once history for sale %', OLD.id
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF NOT (
               (OLD.status = 'creating' AND NEW.status IN ('awaiting_payment', 'creation_failed', 'creation_unknown'))
            OR (OLD.status = 'awaiting_payment' AND NEW.status IN ('paid', 'expired', 'cancelled'))
            OR (OLD.status = 'expired' AND NEW.status = 'paid')
            OR (OLD.status = 'cancelled' AND NEW.status = 'paid')
        ) THEN
            RAISE EXCEPTION 'invalid sale transition % -> % for sale %', OLD.status, NEW.status, OLD.id
                USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.status = 'cancelled' THEN
            NEW.cancelled_at := COALESCE(NEW.cancelled_at, NOW());
        END IF;

        IF NEW.status = 'paid' THEN
            NEW.paid_at := COALESCE(NEW.paid_at, NOW());
            IF OLD.stock_applied_at IS NULL THEN
                UPDATE products p
                   SET stock_quantity = p.stock_quantity - agg.qty
                  FROM (
                        SELECT si.product_id, SUM(si.quantity)::INTEGER AS qty
                          FROM sale_items si
                         WHERE si.sale_id = NEW.id
                         GROUP BY si.product_id
                       ) agg
                 WHERE p.id = agg.product_id
                   AND p.user_id = NEW.user_id
                   AND p.track_stock;
                NEW.stock_applied_at := NOW();
            END IF;
            INSERT INTO notification_outbox (user_id, kind, dedupe_key, payload)
            VALUES (
                NEW.user_id,
                'payment_received',
                'payment_received:' || NEW.id::TEXT,
                jsonb_build_object('saleId', NEW.id, 'number', NEW.number, 'totalCents', NEW.total_cents)
            )
            ON CONFLICT (dedupe_key) DO NOTHING;
        END IF;
    END IF;
    RETURN NEW;
END;
$$`);
// A cancelled sale's QR stays payable at Pey until its original expiry, so it
// still occupies an open pilot slot until then.
add('fn_sales_pilot_slot_cancel', `
CREATE OR REPLACE FUNCTION cobo_sales_pilot_slot() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    cap_total INTEGER;
    cap_open INTEGER;
    used INTEGER;
    open_now INTEGER;
BEGIN
    IF NEW.live_pilot_id IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT max_sales, max_open_sales INTO cap_total, cap_open
      FROM live_payment_pilots WHERE id = NEW.live_pilot_id FOR UPDATE;
    IF cap_total IS NULL THEN
        RAISE EXCEPTION 'live pilot grant % not found', NEW.live_pilot_id USING ERRCODE = 'foreign_key_violation';
    END IF;
    SELECT count(*)::INTEGER,
           (count(*) FILTER (WHERE s.status IN ('creating', 'awaiting_payment', 'creation_unknown')
                               OR (s.status = 'cancelled' AND (c.expires_at IS NULL OR c.expires_at > NOW()))))::INTEGER
      INTO used, open_now
      FROM sales s LEFT JOIN charges c ON c.sale_id = s.id
     WHERE s.live_pilot_id = NEW.live_pilot_id;
    IF used >= cap_total OR open_now >= cap_open THEN
        RAISE EXCEPTION 'live pilot grant % exhausted', NEW.live_pilot_id USING ERRCODE = 'unique_violation';
    END IF;
    NEW.live_pilot_seq := used + 1;
    RETURN NEW;
END;
$$`);

require('./shopify-migrations')(add, M);
require('./product-attribute-migrations')(add, M);
// Connector reports the highest pre-adjustment snapshot revision, including
// imports whose callbacks have not yet arrived at CoBo.
add('shopify_projection_revision_floor', M.find(([name]) => name === 'shopify_projection')[1]
  .replace('projection_revision=c.catalog_revision', "projection_revision=GREATEST(projection_revision,c.catalog_revision,COALESCE((NEW.payload->>'catalogRevision')::BIGINT,0))"));

require('./woocommerce-migrations')(add, M);
fs.mkdirSync(out, { recursive: true });
M.forEach(([name, sql], i) => {
  const n = String(i + 1).padStart(3, '0');
  const body = sql;
  // Guard: one statement per file (no top-level ';' outside $$ bodies).
  const outside = body.replace(/\$\$[\s\S]*?\$\$/g, '');
  if (/;/.test(outside)) throw new Error(`multiple statements in ${name}`);
  fs.writeFileSync(path.join(out, `${n}_${name}.sql`), `-- ${n}_${name}.sql (generated by volcano/scripts/gen-migrations.js)\n${body}`);
});
console.log(`wrote ${M.length} migrations`);
