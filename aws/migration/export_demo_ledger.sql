-- Non-payable demo ledger and simulated provider records.
SELECT jsonb_build_object(
  'pilots', '[]'::jsonb,
  'banks', (SELECT coalesce(jsonb_agg((to_jsonb(b) - 'clabe') || jsonb_build_object(
    'clabe_digest', encode(sha256(convert_to(b.clabe, 'UTF8')), 'hex'), 'last_four', right(b.clabe, 4), 'demo_clabe_digest', encode(sha256(convert_to(to_json(b.clabe)::text, 'UTF8')), 'hex'))), '[]')
    FROM bank_accounts b WHERE b.is_demo),
  'sales', (SELECT coalesce(jsonb_agg(to_jsonb(s)), '[]') FROM sales s WHERE s.is_demo),
  'items', (SELECT coalesce(jsonb_agg(to_jsonb(i)), '[]') FROM sale_items i JOIN sales s ON s.id = i.sale_id WHERE s.is_demo),
  'charges', (SELECT coalesce(jsonb_agg(to_jsonb(c) - 'provider_error' || jsonb_build_object(
     'failure_reason', CASE WHEN c.status = 'unknown' THEN 'unknown_outcome' WHEN c.status = 'failed' THEN
     CASE WHEN c.provider_error->>'retry' = 'safe' THEN 'provider_unavailable' ELSE 'provider_rejected' END END)), '[]')
     FROM charges c WHERE c.is_demo),
  'payments', (SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]') FROM payments p WHERE p.is_demo),
  'shares', (SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]') FROM payment_shares p JOIN sales s ON s.id = p.sale_id WHERE s.is_demo),
  'provider_banks', (SELECT coalesce(jsonb_agg(to_jsonb(r) - 'clabe'), '[]') FROM demo_pey_bank_accounts r),
  'provider_qrs', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM demo_pey_qrs r),
  'provider_transactions', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM demo_pey_transactions r)
);
