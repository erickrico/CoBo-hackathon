from aws_cdk import App
from aws_cdk.assertions import Template

from infra import WooCommerceConnectorStack


def test_infrastructure_keeps_auth_boundaries_and_durable_ledgers():
    template = Template.from_stack(WooCommerceConnectorStack(App(), 'TestWoo'))
    template.resource_count_is('AWS::Lambda::Function', 3)
    template.resource_count_is('AWS::DynamoDB::Table', 1)
    template.has_resource_properties('AWS::DynamoDB::Table', {
        'PointInTimeRecoverySpecification': {'PointInTimeRecoveryEnabled': True}, 'BillingMode': 'PAY_PER_REQUEST'})
    template.has_resource_properties('AWS::KMS::Key', {'EnableKeyRotation': True})
    routes = {r['Properties']['RouteKey'] for r in template.find_resources('AWS::ApiGatewayV2::Route').values()}
    assert {'POST /auth/keys', 'GET /auth/return', 'POST /v1/auth/start', 'POST /v1/validate', 'POST /v1/sales'} <= routes
    assert not any('webhook' in r or 'shopify' in r for r in routes)
    for resource in template.find_resources('AWS::Lambda::Function').values():
        env = resource['Properties']['Environment']['Variables']
        assert env['ALLOW_PUBLIC_STORES'] == {'Ref': 'AllowPublicStores'}
        assert 'ALLOWED_STORE_URLS' in env and 'CONFIG_SECRET_ARN' in env
        assert 'consumer_secret' not in str(env)
    ledger = next(iter(template.find_resources('AWS::DynamoDB::Table').values()))
    assert ledger['DeletionPolicy'] == 'Retain'
