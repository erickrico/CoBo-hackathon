-- Same read-only snapshot as catalog and payment exports. Credentials remain encrypted.
SELECT jsonb_build_object(
 'devices', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM devices r),
 'outbox', (SELECT coalesce(jsonb_agg(to_jsonb(r) - 'last_error'), '[]') FROM notification_outbox r),
 'deliveries', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM notification_deliveries r),
 'sheets', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM sheets_connections r),
 'bindings', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM commerce_bindings r),
 'attempts', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM commerce_setup_attempts r),
 'requests', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM commerce_setup_requests r),
 'shopify', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM shopify_connections r),
 'woocommerce', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM woocommerce_connections r),
 'shopify_outbox', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM shopify_outbox r),
 'woocommerce_outbox', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM woocommerce_outbox r),
 'shopify_events', (SELECT coalesce(jsonb_agg(to_jsonb(r) - 'payload'), '[]') FROM shopify_events r),
 'woocommerce_events', (SELECT coalesce(jsonb_agg(to_jsonb(r) - 'payload'), '[]') FROM woocommerce_events r),
 'webhooks', (SELECT coalesce(jsonb_agg((to_jsonb(r) - 'last_error' - 'payload') || jsonb_build_object('identity', jsonb_strip_nulls(jsonb_build_object('transactionId',r.payload->'transactionId','qr',r.payload->'qrId','recipient',r.payload->'bankAccountId','amountCents',r.payload->'amountCents')))), '[]') FROM webhook_events r),
 'budget', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM payment_share_budget r)
);
