import importlib.util
from pathlib import Path

import pytest

from connector.common import encoded

spec = importlib.util.spec_from_file_location('seed_chimchim', Path(__file__).parents[1] / 'dev-store/seed_chimchim.py')
seed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seed)


@pytest.mark.parametrize('method,url', [
    ('POST', 'https://chimchim.club/wp-json/wc/v3/products'),
    ('POST', seed.LOCAL_URL + '/wp-json/wc/v3/orders'),
    ('PUT', seed.LOCAL_URL + '/wp-json/wc/v3/products/10'),
    ('DELETE', seed.LOCAL_URL + '/wp-json/wc/v3/products/10'),
])
def test_seed_cannot_mutate_outside_local_catalog_creation(method, url):
    with pytest.raises(ValueError):
        seed.CatalogTransport({}, True).request(method, url, body=encoded({}))


def test_creation_requires_opt_in_and_demo_identity():
    url = seed.LOCAL_URL + '/wp-json/wc/v3/products'
    with pytest.raises(ValueError, match='catalog_only'):
        seed.CatalogTransport({}, False).request('POST', url, body=encoded({}))
    with pytest.raises(ValueError, match='demo_marker_required'):
        seed.CatalogTransport({}, True).request('POST', url, body=encoded({'sku': 'COBO-TEST-CAFE'}))
