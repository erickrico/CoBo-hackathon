from pathlib import Path

from aws_cdk import (CfnOutput, CfnParameter, Duration, RemovalPolicy, Stack,
                     aws_apigatewayv2 as apigw, aws_apigatewayv2_integrations as integrations,
                     aws_cloudwatch as cloudwatch, aws_dynamodb as dynamodb, aws_events as events,
                     aws_events_targets as targets, aws_kms as kms, aws_lambda as lambda_,
                     aws_lambda_event_sources as sources, aws_logs as logs,
                     aws_secretsmanager as secretsmanager, aws_sqs as sqs)
from constructs import Construct


class WooCommerceConnectorStack(Stack):
    def __init__(self, scope: Construct, construct_id: str, **kwargs):
        super().__init__(scope, construct_id, **kwargs)
        return_url = CfnParameter(self, 'NativeReturnUrl', type='String', default='',
                                 description='Fixed HTTPS frontend /woocommerce/callback associated-domain return URL')
        callback_url = CfnParameter(self, 'VolcanoCallbackUrl', type='String', default='',
                                   description='Fixed HTTPS Volcano woocommerce-bridge endpoint')
        allow_demo = CfnParameter(self, 'AllowDemoSales', type='String', default='false', allowed_values=['true', 'false'])
        allowed_stores = CfnParameter(self, "AllowedStoreUrls", type="String", default="", description="Comma-separated exact controlled HTTPS store bases, preserving installation subpaths")
        public_stores = CfnParameter(self, "AllowPublicStores", type="String", default="false", allowed_values=["true", "false"],
                                     description="Accept merchant-supplied public HTTPS WooCommerce store URLs")
        variations = CfnParameter(self, "AllowOwnStockVariations", type="String", default="false", allowed_values=["true", "false"])
        config_secret = secretsmanager.Secret(self, 'Configuration',
            description='Populate JSON requestSecret, callbackSecret before use',
            generate_secret_string=secretsmanager.SecretStringGenerator(
                secret_string_template='{"requestSecret":"","callbackSecret":""}',
                generate_string_key='unusedBootstrapNonce'))
        config_secret.apply_removal_policy(RemovalPolicy.RETAIN)
        key = kms.Key(self, 'TokenKey', enable_key_rotation=True, removal_policy=RemovalPolicy.RETAIN)
        table = dynamodb.Table(self, 'Ledger', partition_key=dynamodb.Attribute(name='pk', type=dynamodb.AttributeType.STRING),
            billing_mode=dynamodb.BillingMode.PAY_PER_REQUEST, encryption=dynamodb.TableEncryption.AWS_MANAGED,
            point_in_time_recovery_specification=dynamodb.PointInTimeRecoverySpecification(point_in_time_recovery_enabled=True),
            removal_policy=RemovalPolicy.RETAIN)
        retained_table = self.node.try_get_context('retained-woocommerce-table')
        retained_key = self.node.try_get_context('retained-woocommerce-token-key-arn')
        if bool(retained_table) != bool(retained_key):
            raise ValueError('Existing woocommerce installations require both their table and original token key')
        if retained_table:
            table = dynamodb.Table.from_table_name(self, 'RetainedLedger', retained_table)
            key = kms.Key.from_key_arn(self, 'RetainedTokenKey', retained_key)
        dead = sqs.Queue(self, 'DeadLetters', encryption=sqs.QueueEncryption.SQS_MANAGED,
                         retention_period=Duration.days(14), enforce_ssl=True)
        queue = sqs.Queue(self, 'Work', encryption=sqs.QueueEncryption.SQS_MANAGED, enforce_ssl=True,
            visibility_timeout=Duration.minutes(15), retention_period=Duration.days(14),
            dead_letter_queue=sqs.DeadLetterQueue(queue=dead, max_receive_count=5))
        api = apigw.HttpApi(self, 'Api', api_name='cobo-woocommerce-connector')
        environment = {'TABLE_NAME': table.table_name, 'TOKEN_KEY_ID': key.key_id,
            'CONFIG_SECRET_ARN': config_secret.secret_arn, 'QUEUE_URL': queue.queue_url,
            'ALLOW_PUBLIC_STORES': public_stores.value_as_string,
            'ALLOWED_STORE_URLS': allowed_stores.value_as_string, 'ALLOW_OWN_STOCK_VARIATIONS': variations.value_as_string, 'PUBLIC_URL': api.api_endpoint,
            'RETURN_URL': return_url.value_as_string, 'COBO_WOOCOMMERCE_CALLBACK_URL': callback_url.value_as_string,
            'ALLOW_DEMO_SALES': allow_demo.value_as_string}
        code = lambda_.Code.from_asset(str(Path(__file__).parent / 'runtime'), exclude=['__pycache__', '*.pyc'])
        functions = {}
        for name, timeout in (('Http', 28), ('Worker', 120), ('Sweep', 120)):
            log_group = logs.LogGroup(self, name + 'Logs', retention=logs.RetentionDays.ONE_WEEK,
                                      removal_policy=RemovalPolicy.DESTROY)
            fn = lambda_.Function(self, name, runtime=lambda_.Runtime.PYTHON_3_13,
                handler='connector.handler.handler', code=code, environment=environment,
                timeout=Duration.seconds(timeout), memory_size=256, log_group=log_group)
            table.grant_read_write_data(fn)
            config_secret.grant_read(fn)
            key.grant_encrypt_decrypt(fn)
            queue.grant_send_messages(fn)
            functions[name] = fn
        self.connector_functions = functions
        self.connector_origin = api.api_endpoint
        functions['Worker'].add_event_source(sources.SqsEventSource(queue, batch_size=1, report_batch_item_failures=True,
                                                                   max_concurrency=4))
        events.Rule(self, 'Recovery', schedule=events.Schedule.rate(Duration.minutes(1)),
                    targets=[targets.LambdaFunction(functions['Sweep'])])
        integration = integrations.HttpLambdaIntegration('Handler', functions['Http'])
        for path in ('/v1/auth/start', '/v1/status', '/v1/import', '/v1/disconnect', '/v1/sales', '/v1/sales/retry', '/auth/keys', '/v1/validate'):
            api.add_routes(path=path, methods=[apigw.HttpMethod.POST], integration=integration)
        for path in ('/health', '/auth/return'):
            api.add_routes(path=path, methods=[apigw.HttpMethod.GET], integration=integration)
        cloudwatch.Alarm(self, 'DeadLetterAlarm', metric=dead.metric_approximate_number_of_messages_visible(),
                         threshold=1, evaluation_periods=1)
        for name, value in {'BaseUrl': api.api_endpoint, 'OAuthCallbackUrl': api.api_endpoint + '/auth/return',
                            'KeyCallbackUrl': api.api_endpoint + '/auth/keys', 'ConfigurationSecretArn': config_secret.secret_arn,
                            'LedgerTableName': table.table_name, 'TokenKeyArn': key.key_arn, 'WorkQueueUrl': queue.queue_url, 'DeadLetterQueueUrl': dead.queue_url}.items():
            CfnOutput(self, name, value=value)
