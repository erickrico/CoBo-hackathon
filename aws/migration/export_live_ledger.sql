-- Run inside the same REPEATABLE READ, READ ONLY transaction as export_catalog.sql.
-- The banking export contains only CLABE hashes and last-four digits.
SELECT jsonb_build_object(
  'pilots', (SELECT coalesce(jsonb_agg(to_jsonb(g)), '[]') FROM live_payment_pilots g),
  'banks', (SELECT coalesce(jsonb_agg((to_jsonb(b) - 'clabe') || jsonb_build_object(
    'clabe_digest', encode(sha256(convert_to(b.clabe, 'UTF8')), 'hex'), 'last_four', right(b.clabe, 4))), '[]')
    FROM bank_accounts b WHERE NOT b.is_demo),
  'sales', (SELECT coalesce(jsonb_agg(to_jsonb(s)), '[]') FROM sales s WHERE NOT s.is_demo),
  'items', (SELECT coalesce(jsonb_agg(to_jsonb(i)), '[]') FROM sale_items i JOIN sales s ON s.id = i.sale_id WHERE NOT s.is_demo),
  'charges', (SELECT coalesce(jsonb_agg(to_jsonb(c) - 'provider_error' || jsonb_build_object(
     'failure_reason', CASE WHEN c.status = 'unknown' THEN 'unknown_outcome' WHEN c.status = 'failed' THEN
     CASE WHEN c.provider_error->>'retry' = 'safe' THEN 'provider_unavailable' ELSE 'provider_rejected' END END)), '[]')
     FROM charges c WHERE NOT c.is_demo),
  'payments', (SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]') FROM payments p WHERE NOT p.is_demo),
  'shares', (SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]') FROM payment_shares p JOIN sales s ON s.id = p.sale_id WHERE NOT s.is_demo)
);
