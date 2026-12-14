import copy
import pytest

from acceptance import Acceptance
from connector.common import Fault
from connector.service import Service
from test_connector import (LOCATION, VARIANT, ScriptedTransport, identity,
                            order_from_input, payload)


def runner(transport=None):
    return Acceptance('https://connector.example', 'fixture-signing-key',
                      'fixture.myshopify.com', 'fixture-observer-token', transport or ScriptedTransport())


def test_observer_refuses_non_development_store_before_bridge_request():
    transport = ScriptedTransport()
    result = identity()
    result['data']['shop'].update(myshopifyDomain='fixture.myshopify.com', plan={'partnerDevelopment': False})
    transport.add('query AcceptanceIdentity', result)
    with pytest.raises(Fault, match='development_store_required'):
        runner(transport).preflight('merchant')
    assert len(transport.calls) == 1


def test_acceptance_refuses_live_intent_before_any_request(tmp_path):
    transport = ScriptedTransport()
    with pytest.raises(Fault, match='only_demo_paid_intents_allowed'):
        runner(transport).run(payload(isDemo=False), tmp_path / 'evidence.json')
    assert not transport.calls


def test_acceptance_resumes_original_baseline_and_replays_same_intent(tmp_path, monkeypatch):
    import json
    import acceptance
    client, p = runner(), payload()
    conn = {'shopDomain': p['shopDomain'], 'connectionVersion': 1, 'defaultLocation': {'id': LOCATION}}
    monkeypatch.setattr(client, 'preflight', lambda _: (conn, [{'id': VARIANT}]))
    monkeypatch.setattr(client, 'stock', lambda _: {VARIANT: {LOCATION: 8}})
    from connector.common import digest
    evidence = tmp_path / 'evidence.json'
    evidence.write_text(json.dumps({'payloadHash': digest(p), 'connectorOrigin': client.base,
                                   'before': {VARIANT: {LOCATION: 10}}}))
    calls = []
    def submit(operation, intent):
        calls.append((operation, intent))
        assert json.loads(evidence.read_text())['before'][VARIANT][LOCATION] == 10
        return {'state': 'synced', 'orderId': 'gid://shopify/Order/5'}
    monkeypatch.setattr(client, 'bridge', submit)
    order = order_from_input({'variables': Service(None, None, None, {}).build_order(p, digest(p))})
    monkeypatch.setattr(client, 'orders', lambda _: [order])
    monkeypatch.setattr(acceptance.time, 'sleep', lambda _: None)
    report = client.run(p, evidence)
    assert report['phase'] == 'passed'
    assert report['before'][VARIANT][LOCATION] == 10
    assert report['after'][VARIANT][LOCATION] == 8
    assert calls == [('sales', p), ('sales', p)]


def test_acceptance_checks_all_locations_and_duplicate_orders(monkeypatch):
    client = runner()
    p = payload()
    validator = Service(None, None, None, {})
    order = order_from_input({'variables': validator.build_order(p, 'fingerprint')})
    from connector.common import digest
    order['sourceIdentifier'] = 'cobo-' + digest(p)
    order['customAttributes'][0]['value'] = digest(p)
    report = {'before': {VARIANT: {LOCATION: 10, 'other': 9}}, 'saleResult': {'orderId': order['id']}}
    monkeypatch.setattr(client, 'orders', lambda _: [order])
    monkeypatch.setattr(client, 'stock', lambda _: {VARIANT: {LOCATION: 8, 'other': 9}})
    client.verify(p, report, validator)
    monkeypatch.setattr(client, 'stock', lambda _: {VARIANT: {LOCATION: 6, 'other': 9}})
    with pytest.raises(Fault, match='inventory_not_exactly_one'):
        client.verify(p, report, validator)
    monkeypatch.setattr(client, 'stock', lambda _: {VARIANT: {LOCATION: 8, 'other': 8}})
    with pytest.raises(Fault, match='other_location_changed'):
        client.verify(p, report, validator)
    monkeypatch.setattr(client, 'orders', lambda _: [order, copy.deepcopy(order)])
    with pytest.raises(Fault, match='expected_exactly_one_shopify_order'):
        client.verify(p, report, validator)


@pytest.mark.parametrize('base', ['http://connector.example', 'https://user@connector.example', 'https://connector.example/api'])
def test_acceptance_rejects_unsafe_or_ambiguous_origin(base):
    with pytest.raises(Fault, match='connector_https_origin_required'):
        Acceptance(base, 'secret', 'fixture.myshopify.com', 'token')


def trial_fixture(monkeypatch):
    import json
    import acceptance
    from connector.common import digest
    monkeypatch.setattr(acceptance.time, 'time', lambda: 1000)
    mapping = json.loads(acceptance.TRIAL_CATALOG.read_text())
    variants = mapping['products'][0]['variants'][:2]
    p = payload(shopDomain=acceptance.TRIAL_SHOP, locationId=acceptance.TRIAL_LOCATION)
    p['lines'] = [dict(variantId=v['variantId'], inventoryItemId=f'gid://shopify/InventoryItem/{i+1}',
                       quantity=1, unitPriceMinor=v['priceMinor']) for i, v in enumerate(variants)]
    p['subtotalMinor'] = p['paidTotalMinor'] = sum(v['priceMinor'] for v in variants)
    approval = dict(shopDomain=acceptance.TRIAL_SHOP, shopId='gid://shopify/Shop/123',
                    locationId=acceptance.TRIAL_LOCATION, issuedAt=900, expiresAt=1500,
                    isolatedPasswordProtectedTrialVerified=True, payloadHash=digest(p),
                    variantIds=[v['variantId'] for a in mapping['products'] for v in a['variants']])
    ident = identity(acceptance.TRIAL_LOCATION)['data']
    ident['shop'].update(id=approval['shopId'], myshopifyDomain=acceptance.TRIAL_SHOP,
                         plan={'partnerDevelopment': False, 'publicDisplayName': 'Trial'})
    return p, approval, ident


@pytest.mark.parametrize('field,value,error', [
    ('shopDomain', 'other.myshopify.com', 'trial_shop_not_allowed'),
    ('shopId', '', 'verified_trial_shop_gid_required'),
    ('expiresAt', 999, 'trial_authorization_expired'),
    ('issuedAt', 1001, 'trial_authorization_expired'),
    ('expiresAt', 5000, 'trial_authorization_expired'),
    ('variantIds', [], 'trial_exact_allowlist_required'),
    ('isolatedPasswordProtectedTrialVerified', False, 'fresh_isolated_trial'),
])
def test_trial_approval_fail_closed(monkeypatch, field, value, error):
    from acceptance import TrialAuthorization, TRIAL_SHOP
    _, approval, _ = trial_fixture(monkeypatch)
    approval[field] = value
    with pytest.raises(Fault, match=error):
        TrialAuthorization(approval, TRIAL_SHOP)


@pytest.mark.parametrize('field,value,error', [
    ('id', 'gid://shopify/Shop/999', 'trial_shop_identity_mismatch'),
    ('myshopifyDomain', 'other.myshopify.com', 'trial_shop_identity_mismatch'),
    ('currencyCode', 'USD', 'trial_currency_or_location_mismatch'),
    ('plan', {'partnerDevelopment': False, 'publicDisplayName': 'Basic'}, 'verified_trial_plan_required'),
    ('plan', {'partnerDevelopment': False}, 'verified_trial_plan_required'),
])
def test_trial_observer_identity_rejected(monkeypatch, field, value, error):
    from acceptance import TrialAuthorization, TRIAL_SHOP
    _, approval, ident = trial_fixture(monkeypatch)
    ident['shop'][field] = value
    with pytest.raises(Fault, match=error):
        TrialAuthorization(approval, TRIAL_SHOP).identity(ident)


@pytest.mark.parametrize('field,value,error', [
    ('variantId', 'gid://shopify/ProductVariant/999', 'trial_variant_not_allowed'),
    ('quantity', 3, 'trial_quantity_limit'),
    ('quantity', True, 'trial_quantity_limit'),
    ('unitPriceMinor', 1, 'trial_fixture_price_mismatch'),
])
def test_trial_payload_bounded(monkeypatch, field, value, error):
    from acceptance import TrialAuthorization, TRIAL_SHOP
    p, approval, _ = trial_fixture(monkeypatch)
    p['lines'][0][field] = value
    with pytest.raises(Fault, match=error):
        TrialAuthorization(approval, TRIAL_SHOP).payload(p)


def test_trial_expiry_checked_again_before_submission(monkeypatch):
    import acceptance
    p, approval, _ = trial_fixture(monkeypatch)
    transport = ScriptedTransport()
    client = Acceptance('https://connector.example', 'secret', acceptance.TRIAL_SHOP, 'token',
                        transport, trial_authorization=approval)
    monkeypatch.setattr(acceptance.time, 'time', lambda: 1500)
    with pytest.raises(Fault, match='trial_authorization_expired'):
        client.bridge('sales', p)
    assert not transport.calls


def test_trial_valid_opt_in_still_verifies_deduction_and_replay(monkeypatch, tmp_path):
    import acceptance
    from connector.common import digest
    p, approval, ident = trial_fixture(monkeypatch)
    client = Acceptance('https://connector.example', 'secret', acceptance.TRIAL_SHOP, 'token',
                        ScriptedTransport(), trial_authorization=approval)
    conn = dict(state='connected', verifiedBinding=True, shopDomain=acceptance.TRIAL_SHOP,
                shopId=approval['shopId'], currency='MXN', connectionVersion=p['connectionVersion'],
                defaultLocation={'id': acceptance.TRIAL_LOCATION})
    monkeypatch.setattr(client, 'gql', lambda query, variables=None: ident if query == acceptance.IDENTITY else
                        {'productVariants': {'nodes': [{'id': l['variantId']} for l in p['lines']],
                                             'pageInfo': {'hasNextPage': False}}})
    calls = []
    order = order_from_input({'variables': Service(None, None, None, {}).build_order(p, digest(p))})
    original_bridge = client.bridge
    def bridge(operation, intent):
        if operation == 'status':
            return conn
        return original_bridge(operation, intent)
    monkeypatch.setattr(client, 'bridge', bridge)
    def post(url, body, headers):
        calls.append(body)
        return {'state': 'synced', 'orderId': order['id']}
    monkeypatch.setattr(client.transport, 'post', post)
    monkeypatch.setattr(client, 'stock', lambda _: {l['variantId']: {acceptance.TRIAL_LOCATION: 3 if calls else 4}
                                                 for l in p['lines']})
    monkeypatch.setattr(client, 'orders', lambda _: [order] if calls else [])
    monkeypatch.setattr(acceptance.time, 'sleep', lambda _: None)
    report = client.run(p, tmp_path / 'evidence.json')
    assert report['phase'] == 'passed' and len(calls) == 2 and calls[0] == calls[1]
    assert report['authorizationScope'] == {'mode': 'isolated-trial', 'shopId': approval['shopId']}
    for l in p['lines']:
        assert report['before'][l['variantId']][acceptance.TRIAL_LOCATION] == 4
        assert report['after'][l['variantId']][acceptance.TRIAL_LOCATION] == 3


@pytest.mark.parametrize('field,value', [('isDemo', False), ('currency', 'USD'), ('taxMinor', 1), ('tipMinor', 1)])
def test_trial_rejects_non_demo_or_nonzero_tax_tip(monkeypatch, field, value):
    from acceptance import TrialAuthorization, TRIAL_SHOP
    p, approval, _ = trial_fixture(monkeypatch)
    p[field] = value
    with pytest.raises(Fault, match='trial_demo_mxn_zero_tax_tip_required'):
        TrialAuthorization(approval, TRIAL_SHOP).payload(p)


def test_trial_authorizes_one_immutable_intent_only(monkeypatch):
    from acceptance import TrialAuthorization, TRIAL_SHOP
    p, approval, _ = trial_fixture(monkeypatch)
    p['saleId'] = 'another-sale'
    with pytest.raises(Fault, match='trial_intent_not_authorized'):
        TrialAuthorization(approval, TRIAL_SHOP).payload(p)


def test_trial_wrong_gid_stops_preflight_before_bridge(monkeypatch):
    import acceptance
    _, approval, ident = trial_fixture(monkeypatch)
    client = Acceptance('https://connector.example', 'secret', acceptance.TRIAL_SHOP, 'token',
                        trial_authorization=approval)
    ident['shop']['id'] = 'gid://shopify/Shop/999'
    monkeypatch.setattr(client, 'gql', lambda *_: ident)
    monkeypatch.setattr(client, 'bridge', lambda *_: pytest.fail('bridge called before verified identity'))
    with pytest.raises(Fault, match='trial_shop_identity_mismatch'):
        client.preflight('merchant')


def test_trial_resume_cannot_reuse_development_scope(monkeypatch, tmp_path):
    import acceptance
    import json
    from connector.common import digest
    p, approval, _ = trial_fixture(monkeypatch)
    client = Acceptance('https://connector.example', 'secret', acceptance.TRIAL_SHOP, 'token',
                        trial_authorization=approval)
    conn = dict(shopDomain=p['shopDomain'], connectionVersion=p['connectionVersion'],
                defaultLocation={'id': p['locationId']})
    monkeypatch.setattr(client, 'preflight', lambda _: (conn, [{'id': l['variantId']} for l in p['lines']]))
    monkeypatch.setattr(client, 'stock', lambda _: {})
    evidence = tmp_path / 'evidence.json'
    evidence.write_text(json.dumps(dict(payloadHash=digest(p), connectorOrigin=client.base,
                                       authorizationScope={'mode': 'development'})))
    with pytest.raises(Fault, match='evidence_authorization_scope_mismatch'):
        client.run(p, evidence)
