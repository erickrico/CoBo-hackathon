#!/usr/bin/env python3
"""Isolated local synthetic store. Never prints credentials or subprocess output."""
import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
import urllib.request

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
STATE = ROOT / '.local/woocommerce-test-store'
URL = 'http://127.0.0.1:18888'
COMPOSE = ['docker', 'compose', '-f', str(HERE / 'compose.yaml')]


def run(args, data=None, check=True):
    result = subprocess.run(args, input=data, text=True, capture_output=True)
    if check and result.returncode:
        raise RuntimeError('Command failed (output suppressed to protect credentials): ' + args[0])
    return result


def write_private(name, value):
    path = STATE / name
    with path.open('x') as target:
        os.chmod(path, 0o600)
        target.write(value)


def wp(*args, data=None, check=True):
    return run(COMPOSE + ['run', '--rm', '-T', 'cli', 'wp', *args], data, check)


def start():
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(STATE, 0o700)
    if not (STATE / 'database.env').exists():
        password = secrets.token_hex(32)
        write_private('database.env', 'MARIADB_DATABASE=wordpress\nMARIADB_USER=wordpress\nMARIADB_PASSWORD=' + password + '\nMARIADB_ROOT_PASSWORD=' + secrets.token_hex(32) + '\n')
        write_private('wordpress.env', 'WORDPRESS_DB_HOST=db\nWORDPRESS_DB_NAME=wordpress\nWORDPRESS_DB_USER=wordpress\nWORDPRESS_DB_PASSWORD=' + password + '\nWORDPRESS_CONFIG_EXTRA=define("WP_ENVIRONMENT_TYPE", "local"); define("DISABLE_WP_CRON", true);\n')
        write_private('admin.json', json.dumps({'username': 'cobo_test_admin', 'password': secrets.token_urlsafe(36)}))
    print('Starting isolated local store...', flush=True)
    run(COMPOSE + ['up', '-d', '--wait', '--wait-timeout', '180', 'db', 'wordpress'])
    for _ in range(60):
        try:
            urllib.request.urlopen(URL, timeout=3).close()
            break
        except Exception:
            time.sleep(1)
    else:
        raise RuntimeError('Local HTTP server did not become ready')
    if wp('core', 'is-installed', check=False).returncode:
        admin = json.loads((STATE / 'admin.json').read_text())
        wp('core', 'install', '--url=' + URL, '--title=CoBo LOCAL TEST ONLY',
           '--admin_user=' + admin['username'], '--admin_email=cobo-test@example.invalid',
           '--skip-email', '--prompt=admin_password', data=admin['password'] + '\n')
    print('Installing pinned WooCommerce 11.3.1 and synthetic fixtures...', flush=True)
    if wp('plugin', 'is-active', 'woocommerce', check=False).returncode:
        wp('plugin', 'install', 'woocommerce', '--version=11.3.1', '--activate')
    wp('eval-file', '/setup/fixtures.php')
    wp('rewrite', 'structure', '/%postname%/', '--hard')
    for path in STATE.iterdir():
        if path.is_file():
            os.chmod(path, 0o600)
    print('Ready: ' + URL)
    print('Credentials: .local/woocommerce-test-store/credentials.json (0600)')
    print('Fixture inventory: .local/woocommerce-test-store/fixtures.json')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['start', 'stop', 'status', 'reset-fixtures'])
    action = parser.parse_args().action
    if action == 'start':
        start()
    elif action == 'stop':
        run(COMPOSE + ['stop'])
        print('Stopped only cobo-woo-pipefish-test; data retained.')
    elif action == 'reset-fixtures':
        wp('eval-file', '/setup/fixtures.php', 'reset')
        print('Synthetic fixture quantities restored; orders and credentials retained.')
    else:
        result = run(COMPOSE + ['ps', '--format', 'json'])
        print(result.stdout)
