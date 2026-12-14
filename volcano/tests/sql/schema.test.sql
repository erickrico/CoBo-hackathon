-- Behavioral tests for the CoBo schema. Runs in a throwaway Postgres 16 with
-- tests/sql/auth-shim.sql standing in for Volcano's auth helpers.
-- Every block raises on failure; psql runs with ON_ERROR_STOP.
\set ON_ERROR_STOP 1

-- ---------- fixtures: two tenants ----------
INSERT INTO merchants (id, user_id, full_name, business_name, phone_e164, email) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Ana López', 'Tacos Ana', '+525512345678', 'ana@example.com'),
  ('b0000000-0000-0000-0000-00000000000b', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Beto Ruiz', 'Café Beto', '+525587654321', 'beto@example.com');

INSERT INTO bank_accounts (id, user_id, merchant_id, holder_name, entity, clabe, alias, status, pey_bank_account_id, idempotency_key, request_hash, ownership_confirmed_at) VALUES
  ('a1000000-0000-0000-0000-00000000000a', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-00000000000a', 'Ana López', 'PERSON', '002010077777777771', 'Tacos Ana', 'PENDING', 'PEYBA_A', gen_random_uuid(), 'h', NOW()),
  ('b1000000-0000-0000-0000-00000000000b', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b0000000-0000-0000-0000-00000000000b', 'Beto Ruiz', 'PERSON', '002010077777777784', 'Café Beto', 'ACTIVE', 'PEYBA_B', gen_random_uuid(), 'h', NOW());

INSERT INTO products (id, user_id, name, price_cents, track_stock, stock_quantity) VALUES
  ('a2000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Taco', 2500, TRUE, 10),
  ('a2000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Agua', 1500, FALSE, NULL),
  ('b2000000-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Café', 3000, TRUE, 5);

-- ---------- 1. sale numbers are sequential per merchant ----------
INSERT INTO sales (id, user_id, merchant_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id) VALUES
  ('a3000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-00000000000a', 'itemized', 9000, 'Tacos Ana', gen_random_uuid(), 'h', 'a1000000-0000-0000-0000-00000000000a', 'PEYBA_A'),
  ('a3000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-00000000000a', 'quick', 100, 'Tacos Ana', gen_random_uuid(), 'h', 'a1000000-0000-0000-0000-00000000000a', 'PEYBA_A'),
  ('b3000000-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b0000000-0000-0000-0000-00000000000b', 'itemized', 6000, 'Café Beto', gen_random_uuid(), 'h', 'b1000000-0000-0000-0000-00000000000b', 'PEYBA_B');

DO $$ BEGIN
  IF (SELECT number FROM sales WHERE id = 'a3000000-0000-0000-0000-000000000001') <> 1
     OR (SELECT number FROM sales WHERE id = 'a3000000-0000-0000-0000-000000000002') <> 2
     OR (SELECT number FROM sales WHERE id = 'b3000000-0000-0000-0000-000000000001') <> 1 THEN
    RAISE EXCEPTION 'FAIL 1: sale numbers not sequential per merchant';
  END IF;
  RAISE NOTICE 'PASS 1 sale numbers sequential per merchant';
END $$;

-- a sale cannot be attached to another tenant's merchant
DO $$ BEGIN
  BEGIN
    INSERT INTO sales (user_id, merchant_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'b0000000-0000-0000-0000-00000000000b', 'quick', 100, 'x', gen_random_uuid(), 'h', 'b1000000-0000-0000-0000-00000000000b', 'PEYBA_B');
    RAISE EXCEPTION 'FAIL 1b: cross-tenant sale insert allowed';
  EXCEPTION WHEN foreign_key_violation THEN RAISE NOTICE 'PASS 1b cross-tenant merchant rejected';
  END;
END $$;

-- idempotency key unique per user
DO $$ DECLARE k uuid := gen_random_uuid(); BEGIN
  INSERT INTO sales (user_id, merchant_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id)
  VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-00000000000a', 'quick', 100, 'x', k, 'h', 'a1000000-0000-0000-0000-00000000000a', 'PEYBA_A');
  BEGIN
    INSERT INTO sales (user_id, merchant_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-00000000000a', 'quick', 100, 'x', k, 'h', 'a1000000-0000-0000-0000-00000000000a', 'PEYBA_A');
    RAISE EXCEPTION 'FAIL 1c: duplicate idempotency key accepted';
  EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'PASS 1c idempotency key unique per user';
  END;
END $$;

INSERT INTO sale_items (sale_id, user_id, line_no, product_id, name_snapshot, icon_snapshot, unit_price_cents, quantity, line_total_cents) VALUES
  ('a3000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 1, 'a2000000-0000-0000-0000-000000000001', 'Taco', 'taco', 2500, 3, 7500),
  ('a3000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 2, 'a2000000-0000-0000-0000-000000000002', 'Agua', 'drink', 1500, 1, 1500),
  ('b3000000-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 1, 'b2000000-0000-0000-0000-000000000001', 'Café', 'mug', 3000, 2, 6000);

-- ---------- 2. invalid transitions are rejected ----------
DO $$ BEGIN
  BEGIN
    UPDATE sales SET status = 'paid' WHERE id = 'a3000000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'FAIL 2: creating -> paid allowed';
  EXCEPTION WHEN check_violation THEN RAISE NOTICE 'PASS 2 creating -> paid rejected';
  END;
END $$;

UPDATE sales SET status = 'awaiting_payment' WHERE id IN ('a3000000-0000-0000-0000-000000000001', 'b3000000-0000-0000-0000-000000000001');

DO $$ BEGIN
  BEGIN
    UPDATE sales SET total_cents = 1 WHERE id = 'a3000000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'FAIL 2b: total changed';
  EXCEPTION WHEN check_violation THEN RAISE NOTICE 'PASS 2b total_cents immutable';
  END;
  BEGIN
    UPDATE sale_items SET unit_price_cents = 1 WHERE sale_id = 'a3000000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'FAIL 2c: snapshot changed';
  EXCEPTION WHEN check_violation THEN RAISE NOTICE 'PASS 2c sale_items immutable';
  END;
  BEGIN
    UPDATE sales SET stock_applied_at = NOW() WHERE id = 'a3000000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'FAIL 2d: stock_applied_at forged';
  EXCEPTION WHEN check_violation THEN RAISE NOTICE 'PASS 2d stock_applied_at trigger-managed';
  END;
END $$;

-- product price edit after sale does not affect snapshot
UPDATE products SET price_cents = 9999 WHERE id = 'a2000000-0000-0000-0000-000000000001';

-- ---------- 3. paid decrements tracked stock exactly once ----------
DO $$ DECLARE n int; BEGIN
  UPDATE sales SET status = 'paid' WHERE id = 'a3000000-0000-0000-0000-000000000001' AND status IN ('awaiting_payment', 'expired');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL 3: first paid update affected % rows', n; END IF;
  UPDATE sales SET status = 'paid' WHERE id = 'a3000000-0000-0000-0000-000000000001' AND status IN ('awaiting_payment', 'expired');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 3: second conditional paid update affected % rows', n; END IF;
  -- an unconditional same-status write must not re-apply either
  UPDATE sales SET status = 'paid' WHERE id = 'a3000000-0000-0000-0000-000000000001';
  IF (SELECT stock_quantity FROM products WHERE id = 'a2000000-0000-0000-0000-000000000001') <> 7 THEN
    RAISE EXCEPTION 'FAIL 3: tracked stock is %, expected 7', (SELECT stock_quantity FROM products WHERE id = 'a2000000-0000-0000-0000-000000000001');
  END IF;
  IF (SELECT stock_quantity FROM products WHERE id = 'a2000000-0000-0000-0000-000000000002') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL 3: untracked product stock changed';
  END IF;
  IF (SELECT stock_quantity FROM products WHERE id = 'b2000000-0000-0000-0000-000000000001') <> 5 THEN
    RAISE EXCEPTION 'FAIL 3: other tenant stock changed';
  END IF;
  IF (SELECT count(*) FROM notification_outbox WHERE dedupe_key = 'payment_received:a3000000-0000-0000-0000-000000000001') <> 1 THEN
    RAISE EXCEPTION 'FAIL 3: payment_received outbox not exactly once';
  END IF;
  IF (SELECT paid_at IS NULL OR stock_applied_at IS NULL FROM sales WHERE id = 'a3000000-0000-0000-0000-000000000001') THEN
    RAISE EXCEPTION 'FAIL 3: paid_at/stock_applied_at not set';
  END IF;
  IF (SELECT unit_price_cents FROM sale_items WHERE sale_id = 'a3000000-0000-0000-0000-000000000001' AND line_no = 1) <> 2500 THEN
    RAISE EXCEPTION 'FAIL 3: price snapshot changed';
  END IF;
  RAISE NOTICE 'PASS 3 paid applies stock once, snapshot kept, one notification';
END $$;

DO $$ BEGIN
  BEGIN
    UPDATE sales SET status = 'expired' WHERE id = 'a3000000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'FAIL 3b: paid -> expired allowed';
  EXCEPTION WHEN check_violation THEN RAISE NOTICE 'PASS 3b paid is terminal';
  END;
END $$;

-- ---------- 4. late payment: expired -> paid still decrements once ----------
UPDATE sales SET status = 'expired' WHERE id = 'b3000000-0000-0000-0000-000000000001';
UPDATE sales SET status = 'paid' WHERE id = 'b3000000-0000-0000-0000-000000000001' AND status IN ('awaiting_payment', 'expired');
DO $$ BEGIN
  IF (SELECT stock_quantity FROM products WHERE id = 'b2000000-0000-0000-0000-000000000001') <> 3 THEN
    RAISE EXCEPTION 'FAIL 4: late payment stock wrong';
  END IF;
  RAISE NOTICE 'PASS 4 late payment expired -> paid applies stock once';
END $$;

-- ---------- 5. oversell goes negative rather than rejecting a confirmed payment ----------
INSERT INTO sales (id, user_id, merchant_id, kind, total_cents, concept, idempotency_key, request_hash, bank_account_id, pey_bank_account_id) VALUES
  ('b3000000-0000-0000-0000-000000000002', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b0000000-0000-0000-0000-00000000000b', 'itemized', 15000, 'Café Beto', gen_random_uuid(), 'h', 'b1000000-0000-0000-0000-00000000000b', 'PEYBA_B');
INSERT INTO sale_items (sale_id, user_id, line_no, product_id, name_snapshot, icon_snapshot, unit_price_cents, quantity, line_total_cents) VALUES
  ('b3000000-0000-0000-0000-000000000002', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 1, 'b2000000-0000-0000-0000-000000000001', 'Café', 'mug', 3000, 5, 15000);
UPDATE sales SET status = 'awaiting_payment' WHERE id = 'b3000000-0000-0000-0000-000000000002';
UPDATE sales SET status = 'paid' WHERE id = 'b3000000-0000-0000-0000-000000000002';
DO $$ BEGIN
  IF (SELECT stock_quantity FROM products WHERE id = 'b2000000-0000-0000-0000-000000000001') <> -2 THEN
    RAISE EXCEPTION 'FAIL 5: oversell stock wrong';
  END IF;
  RAISE NOTICE 'PASS 5 confirmed oversell recorded as negative stock';
END $$;

-- ---------- 6. bank account activation ----------
UPDATE bank_accounts SET status = 'PROCESSING' WHERE id = 'a1000000-0000-0000-0000-00000000000a';
UPDATE bank_accounts SET status = 'ACTIVE' WHERE id = 'a1000000-0000-0000-0000-00000000000a';
DO $$ BEGIN
  IF (SELECT count(*) FROM notification_outbox WHERE kind = 'activation_active' AND user_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') <> 1 THEN
    RAISE EXCEPTION 'FAIL 6: activation notification count';
  END IF;
  IF (SELECT activated_at IS NULL FROM bank_accounts WHERE id = 'a1000000-0000-0000-0000-00000000000a') THEN
    RAISE EXCEPTION 'FAIL 6: activated_at not set';
  END IF;
  BEGIN
    UPDATE bank_accounts SET status = 'ERROR' WHERE id = 'a1000000-0000-0000-0000-00000000000a';
    RAISE EXCEPTION 'FAIL 6b: ACTIVE -> ERROR allowed';
  EXCEPTION WHEN check_violation THEN RAISE NOTICE 'PASS 6 activation notifies once; ACTIVE locked';
  END;
  BEGIN
    INSERT INTO bank_accounts (user_id, merchant_id, holder_name, entity, clabe, alias, status, idempotency_key, request_hash, ownership_confirmed_at)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-00000000000a', 'Ana', 'PERSON', '002010077777777797', 'x', 'SUBMITTING', gen_random_uuid(), 'h', NOW());
    RAISE EXCEPTION 'FAIL 6c: second current bank account allowed';
  EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'PASS 6c one current bank account per user';
  END;
END $$;

-- ---------- 7. payments: transaction id unique, orphan requires no sale ----------
INSERT INTO charges (id, sale_id, user_id, status, amount_cents, pey_bank_account_id, pey_qr_id, num_ref, expiration_seconds)
VALUES ('a4000000-0000-0000-0000-000000000001', 'a3000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'paid', 9000, 'PEYBA_A', 'QR_A1', '1', 600);
INSERT INTO payments (pey_transaction_id, charge_id, sale_id, user_id, bank_account_id, provider_status, amount_cents, base_amount_cents, disposition, source)
VALUES ('TX1', 'a4000000-0000-0000-0000-000000000001', 'a3000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-00000000000a', 'PAID', 9000, 9000, 'applied', 'poll');
DO $$ BEGIN
  BEGIN
    INSERT INTO payments (pey_transaction_id, charge_id, sale_id, user_id, bank_account_id, provider_status, amount_cents, base_amount_cents, disposition, source)
    VALUES ('TX1', 'a4000000-0000-0000-0000-000000000001', 'a3000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-00000000000a', 'PAID', 9000, 9000, 'applied', 'webhook');
    RAISE EXCEPTION 'FAIL 7: duplicate transaction id accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO payments (pey_transaction_id, user_id, bank_account_id, provider_status, amount_cents, base_amount_cents, disposition, source)
    VALUES ('TX2', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-00000000000a', 'PAID', 100, 100, 'applied', 'reconciliation');
    RAISE EXCEPTION 'FAIL 7b: applied payment without sale accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO payments (pey_transaction_id, user_id, bank_account_id, provider_status, amount_cents, base_amount_cents, disposition, source)
  VALUES ('TX3', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-00000000000a', 'PAID', 100, 100, 'orphan', 'reconciliation');
  RAISE NOTICE 'PASS 7 transaction ids unique; orphan payments recorded without sale';
END $$;

INSERT INTO webhook_events (event_id, event_type, payload) VALUES ('msg_1', 'codi.qr.payment_received', '{}');
DO $$ BEGIN
  BEGIN
    INSERT INTO webhook_events (event_id, event_type, payload) VALUES ('msg_1', 'codi.qr.payment_received', '{}');
    RAISE EXCEPTION 'FAIL 7c: duplicate webhook id accepted';
  EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'PASS 7c webhook event id unique';
  END;
END $$;

-- ---------- 8. RLS tenant isolation for direct client reads/writes ----------
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
SET ROLE app_user;
SELECT set_config('request.jwt_sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false);
DO $$ DECLARE n int; BEGIN
  IF EXISTS (SELECT 1 FROM sales WHERE user_id <> 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
     OR EXISTS (SELECT 1 FROM products WHERE user_id <> 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
     OR EXISTS (SELECT 1 FROM bank_accounts WHERE user_id <> 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
     OR EXISTS (SELECT 1 FROM sale_items WHERE user_id <> 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') THEN
    RAISE EXCEPTION 'FAIL 8: cross-tenant rows visible';
  END IF;
  IF (SELECT count(*) FROM sales) = 0 THEN RAISE EXCEPTION 'FAIL 8: own rows not visible'; END IF;
  IF (SELECT count(*) FROM webhook_events) <> 0 OR (SELECT count(*) FROM notification_outbox) <> 0 THEN
    RAISE EXCEPTION 'FAIL 8: service-only tables visible to users';
  END IF;
  BEGIN
    INSERT INTO live_payment_pilots(user_id, clabe_sha256, amount_cents, enabled, charge_enabled)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', repeat('0', 64), 1, TRUE, TRUE);
    RAISE EXCEPTION 'FAIL 8: user minted own live pilot grant';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- no write policies: client cannot self-mark a sale paid or edit stock
  UPDATE sales SET status = 'paid' WHERE id = 'a3000000-0000-0000-0000-000000000002';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 8: client updated a sale'; END IF;
  UPDATE products SET stock_quantity = 999 WHERE user_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 8: client updated products'; END IF;
  BEGIN
    INSERT INTO products (user_id, name, price_cents) VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'x', 1);
    RAISE EXCEPTION 'FAIL 8: client insert allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RAISE NOTICE 'PASS 8 RLS: own-row reads only, no client writes, service tables hidden';
END $$;
SELECT set_config('request.jwt_sub', '', false);
DO $$ BEGIN
  IF (SELECT count(*) FROM sales) <> 0 THEN RAISE EXCEPTION 'FAIL 8b: anonymous sees sales'; END IF;
  RAISE NOTICE 'PASS 8b no session sees nothing';
END $$;
RESET ROLE;

-- ---------- 10. merchant phone is optional (v0.5); full_name still required ----------
DO $$ BEGIN
  INSERT INTO merchants (user_id, full_name, business_name, phone_e164, email)
  VALUES ('dddddddd-dddd-dddd-dddd-dddddddddd10', 'Sin Teléfono', 'Bazar Luna', NULL, 'nophone@example.com');
  BEGIN
    INSERT INTO merchants (user_id, full_name, business_name, phone_e164, email)
    VALUES ('dddddddd-dddd-dddd-dddd-dddddddddd11', 'Mal Teléfono', 'Bazar Luna', '5512345678', 'badphone@example.com');
    RAISE EXCEPTION 'FAIL 10: malformed phone accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO merchants (user_id, full_name, business_name, email)
    VALUES ('dddddddd-dddd-dddd-dddd-dddddddddd12', NULL, 'Bazar Luna', 'noname@example.com');
    RAISE EXCEPTION 'FAIL 10: NULL full_name accepted';
  EXCEPTION WHEN not_null_violation THEN NULL;
  END;
  RAISE NOTICE 'PASS 10 phone optional (NULL ok, format still checked); full_name required';
END $$;

-- ---------- 11. one live Pey registration attempt per CLABE (v0.5, migration 090) ----------
-- Tenant B (live, ACTIVE) holds 002010077777777784. Every live attempt reached
-- Pey, so any status (REJECTED included) reserves the CLABE; demo rows are exempt.
DO $$
DECLARE s TEXT;
BEGIN
  FOREACH s IN ARRAY ARRAY['ERROR', 'REJECTED', 'SUBMISSION_UNKNOWN'] LOOP
    BEGIN
      INSERT INTO bank_accounts (user_id, merchant_id, holder_name, entity, clabe, alias, status, is_current, idempotency_key, request_hash, ownership_confirmed_at)
      VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-00000000000a', 'Ana', 'PERSON', '002010077777777784', 'x', s, FALSE, gen_random_uuid(), 'h', NOW());
      RAISE EXCEPTION 'FAIL 11: duplicate live CLABE registration allowed (%)', s;
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
  END LOOP;
  INSERT INTO bank_accounts (user_id, merchant_id, holder_name, entity, clabe, alias, status, is_current, is_demo, idempotency_key, request_hash, ownership_confirmed_at)
  VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-00000000000a', 'Ana', 'PERSON', '002010077777777784', 'x', 'ERROR', FALSE, TRUE, gen_random_uuid(), 'h', NOW());
  RAISE NOTICE 'PASS 11 one live registration attempt per CLABE, any status (demo rows exempt)';
END $$;
