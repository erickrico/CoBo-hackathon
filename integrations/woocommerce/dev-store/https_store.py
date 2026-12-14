#!/usr/bin/env python3
"""Reversible canonical URL configuration for the authorized isolated Woo tunnel.

Does not launch tunnels, modify products/orders/keys, or change production policy.
Uses the existing Docker image's X-Forwarded-Proto HTTPS support.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

LOCAL = 'http://127.0.0.1:18888'


def main(args):
    compose = ['docker', 'compose', '-f', str(args.compose)]

    def wp(*arguments):
        result = subprocess.run(compose + ['run', '--rm', '-T', 'cli', 'wp', *arguments],
                                capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError('wp_command_failed_output_suppressed')
        return result.stdout.strip()

    def snapshot():
        # These hashes cover stored catalog and order rows, not dynamic REST links.
        code = '''global $wpdb;
        $posts = $wpdb->get_results("SELECT * FROM {$wpdb->posts} WHERE post_type IN ('product','product_variation','shop_order','shop_order_refund') ORDER BY ID", ARRAY_A);
        $meta = $wpdb->get_results("SELECT m.* FROM {$wpdb->postmeta} m JOIN {$wpdb->posts} p ON m.post_id=p.ID WHERE p.post_type IN ('product','product_variation','shop_order','shop_order_refund') ORDER BY m.meta_id", ARRAY_A);
        $orders = wc_get_orders(['limit'=>-1, 'orderby'=>'ID', 'order'=>'ASC']);
        $data = array_map(function($o) { return $o->get_data(); }, $orders);
        echo json_encode(['postsHash'=>hash('sha256',wp_json_encode($posts)), 'metaHash'=>hash('sha256',wp_json_encode($meta)), 'ordersHash'=>hash('sha256',wp_json_encode($data)), 'ordersCount'=>count($orders), 'productPosts'=>count($posts)]);'''
        return json.loads(wp('eval', code))

    if args.action == 'activate':
        if not re.fullmatch(r'https://[a-z0-9-]+\.trycloudflare\.com', args.url or ''):
            raise ValueError('exact_quick_tunnel_https_origin_required')
        if args.state.exists():
            raise ValueError('restore_existing_state_before_new_tunnel')
        current = {k: wp('option', 'get', k) for k in ('home', 'siteurl')}
        if any(v != LOCAL for v in current.values()):
            raise ValueError('expected_isolated_local_canonical_urls')
        saved = dict(original=current, publicUrl=args.url, before=snapshot())
        args.state.parent.mkdir(parents=True, exist_ok=True)
        with args.state.open('x') as stream:
            os.chmod(args.state, 0o600)
            json.dump(saved, stream, indent=2)
        try:
            for key in ('home', 'siteurl'):
                wp('option', 'update', key, args.url)
            if snapshot() != saved['before']:
                raise ValueError('catalog_or_orders_changed')
        except Exception:
            for key, value in saved['original'].items():
                wp('option', 'update', key, value)
            raise
        print(json.dumps(dict(result='configured', publicUrl=args.url, preserved=saved['before'])))
    elif args.action == 'restore':
        saved = json.loads(args.state.read_text())
        if saved['original'] != {'home': LOCAL, 'siteurl': LOCAL}:
            raise ValueError('invalid_restore_destination')
        before = snapshot()
        for key, value in saved['original'].items():
            wp('option', 'update', key, value)
        if snapshot() != before:
            raise ValueError('catalog_or_orders_changed')
        args.state.rename(args.state.with_suffix('.restored.json'))
        print(json.dumps(dict(result='restored', home=LOCAL, catalogAndOrdersUnchanged=True)))
    else:
        print(json.dumps({k: wp('option', 'get', k) for k in ('home', 'siteurl')} | snapshot()))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['activate', 'restore', 'status'])
    parser.add_argument('--compose', type=Path, required=True)
    parser.add_argument('--state', type=Path, required=True, help='Private rollback JSON outside git')
    parser.add_argument('--url')
    args = parser.parse_args()
    try:
        main(args)
    except Exception as error:
        print('HTTPS configuration failed: ' + type(error).__name__)
        raise SystemExit(1)
