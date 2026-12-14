-- Run with psql -XAt -v ON_ERROR_STOP=1. One consistent application snapshot.
SELECT jsonb_build_object(
    'merchants', (SELECT coalesce(jsonb_agg(to_jsonb(m)), '[]') FROM merchants m),
    'categories', (SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]') FROM categories c),
    'products', (SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]') FROM products p),
    'product_imports', (SELECT coalesce(jsonb_agg(to_jsonb(i) - 'operations'), '[]') FROM product_imports i)
);
