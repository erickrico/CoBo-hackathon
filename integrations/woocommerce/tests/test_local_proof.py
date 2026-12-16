import pytest

from connector.service import Service
from connector.store import MemoryStore
from connector.woocommerce import WooCommerce
from local_proof import LOCAL_URL, LocalPolicy, LocalTransport, check_stock


def test_local_store_is_configured_for_its_single_fixture():
    policy = LocalPolicy()
    config = dict(bridge_secret="local", callback_secret="local", public_url=LOCAL_URL,
                  return_url=LOCAL_URL, callback_url=LOCAL_URL)
    service = Service(MemoryStore(), WooCommerce(LocalTransport({}), policy), None, config)
    assert service.public_connection("local-proof")["configured"] is True
    assert not policy.allow_public_stores and policy.allowed == {LOCAL_URL}


def test_preflight_transport_cannot_create_orders():
    with pytest.raises(ValueError, match='explicit_order_opt_in_required'):
        LocalTransport({}).request('POST', LOCAL_URL + '/wp-json/wc/v3/orders')


@pytest.mark.parametrize('url', [
    'https://chimchim.club/wp-json/wc/v3/orders',
    'http://localhost:18888/wp-json/wc/v3/orders',
    'http://127.0.0.1:18888/wp-json/wc/v3/products/10',
])
def test_order_opt_in_never_expands_local_destination_or_mutations(url):
    with pytest.raises(ValueError):
        LocalTransport({}, allow_orders=True).request('POST', url)


def test_stock_comparison_checks_every_fixture_including_sibling_and_parent():
    before = {'10': 12, '11': 14, 'parent-9': None, '20': 30}
    after = before | {'10': 11}
    check_stock(before, after, [{'id': 10}])
    for key in before:
        with pytest.raises(ValueError, match='unexpected_stock_delta'):
            check_stock(before, after | {key: 0}, [{'id': 10}])
