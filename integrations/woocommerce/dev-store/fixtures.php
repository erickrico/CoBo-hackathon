<?php
// Local synthetic setup only. Secrets are persisted directly, never echoed.
if (wp_get_environment_type() !== 'local' || home_url() !== 'http://127.0.0.1:18888') {
    throw new Exception('Refusing fixture setup outside the isolated local store');
}
update_option('woocommerce_currency', 'MXN');
update_option('woocommerce_manage_stock', 'yes');
update_option('woocommerce_calc_taxes', 'no');
update_option('woocommerce_enable_coupons', 'no');
update_option('woocommerce_allow_tracking', 'no');
update_option('blog_public', '0');
update_option('timezone_string', 'America/Mexico_City');
foreach (WC()->payment_gateways()->payment_gateways() as $gateway) {
    $settings = get_option('woocommerce_' . $gateway->id . '_settings', []);
    $settings['enabled'] = 'no';
    update_option('woocommerce_' . $gateway->id . '_settings', $settings);
}
$reset = isset($args[0]) && $args[0] === 'reset';
$inventory = [];
foreach ([['COBO-TEST-CAFE', 'CoBo TEST Cafe', '45.00', 30], ['COBO-TEST-TAZA', 'CoBo TEST Taza', '120.00', 20]] as $row) {
    $id = wc_get_product_id_by_sku($row[0]);
    if (!$id || $reset) {
        $p = $id ? wc_get_product($id) : new WC_Product_Simple();
        $p->set_name($row[1]); $p->set_sku($row[0]); $p->set_status('publish');
        $p->set_regular_price($row[2]); $p->set_tax_status('none');
        $p->set_manage_stock(true); $p->set_stock_quantity($row[3]);
        $p->set_backorders('no'); $p->set_stock_status('instock'); $p->set_virtual(true);
        $id = $p->save();
    }
    $inventory[] = ['id' => $id, 'sku' => $row[0], 'initial_stock' => $row[3], 'price' => $row[2]];
}
$parent_id = wc_get_product_id_by_sku('COBO-TEST-CAMISETA');
if (!$parent_id) {
    $parent = new WC_Product_Variable();
    $parent->set_name('CoBo TEST Camiseta'); $parent->set_sku('COBO-TEST-CAMISETA');
    $parent->set_status('publish'); $parent->set_tax_status('none'); $parent->set_manage_stock(false);
    $attr = new WC_Product_Attribute(); $attr->set_name('Talla'); $attr->set_options(['M', 'L']);
    $attr->set_visible(true); $attr->set_variation(true); $parent->set_attributes([$attr]);
    $parent_id = $parent->save();
}
foreach (['M' => 12, 'L' => 14] as $size => $stock) {
    $sku = 'COBO-TEST-CAMISETA-' . $size; $id = wc_get_product_id_by_sku($sku);
    if (!$id || $reset) {
        $p = $id ? wc_get_product($id) : new WC_Product_Variation();
        $p->set_parent_id($parent_id); $p->set_sku($sku); $p->set_attributes(['talla' => $size]);
        $p->set_status('publish'); $p->set_regular_price('199.00'); $p->set_tax_status('none');
        $p->set_manage_stock(true); $p->set_stock_quantity($stock); $p->set_backorders('no');
        $p->set_stock_status('instock'); $p->set_virtual(true); $id = $p->save();
    }
    $inventory[] = ['id' => $id, 'parent_id' => $parent_id, 'sku' => $sku, 'initial_stock' => $stock, 'price' => '199.00'];
}
WC_Product_Variable::sync($parent_id);
file_put_contents('/secrets/fixtures.json', json_encode($inventory, JSON_PRETTY_PRINT));
chmod('/secrets/fixtures.json', 0600);
if (!file_exists('/secrets/credentials.json')) {
    global $wpdb;
    $consumer_key = 'ck_' . wc_rand_hash(); $consumer_secret = 'cs_' . wc_rand_hash();
    $admin = get_user_by('login', 'cobo_test_admin');
    $ok = $wpdb->insert($wpdb->prefix . 'woocommerce_api_keys', [
        'user_id' => $admin->ID, 'description' => 'CoBo local synthetic test only',
        'permissions' => 'read_write', 'consumer_key' => wc_api_hash($consumer_key),
        'consumer_secret' => $consumer_secret, 'truncated_key' => substr($consumer_key, -7),
    ]);
    if (!$ok) { throw new Exception('Local key creation failed'); }
    $destination = fopen('/secrets/credentials.json', 'x');
    if (!$destination) { throw new Exception('Secure credential destination unavailable'); }
    chmod('/secrets/credentials.json', 0600);
    fwrite($destination, json_encode(['store_url' => home_url(), 'consumer_key' => $consumer_key, 'consumer_secret' => $consumer_secret]));
    fclose($destination);
}
echo "Synthetic fixtures and secure credential destination ready.\n";
