import aws_cdk as cdk
from aws_cdk.assertions import Match, Template

from infra import ShopifyConnectorStack


def test_synth_retained_ledger_kms_jobs_and_real_routes(tmp_path):
    app = cdk.App(outdir=str(tmp_path / 'cdk.out'))
    stack = ShopifyConnectorStack(app, 'TestConnector')
    template = Template.from_stack(stack)
    template.resource_count_is('AWS::Lambda::Function', 3)
    template.resource_count_is('AWS::DynamoDB::Table', 1)
    template.resource_count_is('AWS::ApiGatewayV2::Route', 9)
    template.has_resource_properties('AWS::DynamoDB::Table', {
        'BillingMode': 'PAY_PER_REQUEST', 'PointInTimeRecoverySpecification': {'PointInTimeRecoveryEnabled': True}})
    template.has_resource('AWS::DynamoDB::Table', {'DeletionPolicy': 'Retain'})
    template.has_resource_properties('AWS::KMS::Key', {'EnableKeyRotation': True})
    template.has_resource_properties('AWS::Lambda::EventSourceMapping', {
        'BatchSize': 1, 'FunctionResponseTypes': ['ReportBatchItemFailures']})
    template.has_resource_properties('AWS::Events::Rule', {'ScheduleExpression': 'rate(1 minute)'})
    for route in ('GET /oauth/callback', 'POST /webhooks/shopify', 'POST /v1/sales/retry', 'POST /v1/import'):
        template.has_resource_properties('AWS::ApiGatewayV2::Route', {'RouteKey': route})
    template.has_resource_properties('AWS::Lambda::Function', {
        'Runtime': 'python3.13', 'Environment': {'Variables': Match.object_like({'CONFIG_SECRET_ARN': Match.any_value()})}})
    app.synth()
