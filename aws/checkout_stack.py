"""Standalone public checkout. Synthesize without changing any of the pilot stacks."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from aws_cdk import (
    App, CfnOutput, CfnParameter, Stack, BootstraplessSynthesizer,
    aws_apigatewayv2 as http, aws_iam as iam, aws_lambda as functions, aws_logs as logs,
)


class CheckoutStack(Stack):
    def __init__(self, app, name, **kwargs):
        super().__init__(app, name, synthesizer=BootstraplessSynthesizer(), **kwargs)
        self.template_options.metadata = {"AWSToolsMetrics": {"AWSAgentToolkit": "aws-cloudformation@3"}}

        def parameter(name, private=False, pattern=None):
            return CfnParameter(self, name, type="String", no_echo=private, min_length=1,
                                allowed_pattern=pattern).value_as_string

        table = parameter("ApplicationTable", pattern=r"[A-Za-z0-9._-]+")
        account_id = parameter("OwnerId", True, r"[0-9a-f-]{36}")
        connection = parameter("ConnectionId", True, r"[0-9a-f-]{36}")
        shop_version = parameter("ShopVersion", pattern=r"[1-9][0-9]*")
        kms = parameter("MerchantKeyArn")
        origin = parameter("ShopifyOrigin", pattern=r"https://[a-z0-9]+\.execute-api\.[\w-]+\.amazonaws\.com")
        bridge_key = parameter("BridgeKeyArn", True)
        woo_origin = parameter("WooOrigin", pattern=r"https://[a-z0-9]+\.execute-api\.[\w-]+\.amazonaws\.com")
        woo_key = parameter("WooBridgeKeyArn", True)
        woo = {"WOOCOMMERCE_ENABLED": "true",
               "CHECKOUT_WOO_SITE": parameter("WooStore", pattern=r"https://[a-z0-9-]+(?:\.[a-z0-9-]+)+"),
               "CHECKOUT_WOO_VERSION": parameter("WooVersion", pattern=r"[1-9][0-9]*")}
        code = functions.CfnFunction.CodeProperty(s3_bucket=parameter("AssetBucket"), s3_key=parameter("AssetKey"))
        group = logs.LogGroup(self, "Logs", retention=logs.RetentionDays.ONE_WEEK)

        def handler(label, entry, environment, policies):
            role = iam.Role(self, label + "Role", assumed_by=iam.ServicePrincipal("lambda.amazonaws.com"),
                inline_policies={"Runtime": iam.PolicyDocument(statements=[
                    iam.PolicyStatement(actions=["logs:CreateLogStream", "logs:PutLogEvents"], resources=[group.log_group_arn]),
                    *policies])})
            return functions.CfnFunction(self, label, runtime="python3.12", handler="public_checkout." + entry,
                role=role.role_arn, code=code, memory_size=512, timeout=24,
                logging_config=functions.CfnFunction.LoggingConfigProperty(log_group=group.log_group_name),
                environment=functions.CfnFunction.EnvironmentProperty(variables={"CHECKOUT_OWNER": account_id, **environment}))

        refresh = handler("Refresh", "refresh_handler",
            {"CONNECTOR_ENABLED": "true", "STORE_PROVIDER": "shopify", "CONNECTOR_ORIGIN": origin,
             "REQUEST_KEY_ARN": bridge_key, **woo, "WOOCOMMERCE_ORIGIN": woo_origin,
             "WOOCOMMERCE_REQUEST_KEY_ARN": woo_key},
            [iam.PolicyStatement(actions=["secretsmanager:GetSecretValue"], resources=[bridge_key, woo_key])])
        ledger = self.format_arn(service="dynamodb", resource="table", resource_name=table)
        fn = handler("Checkout", "handler",
            {"CHECKOUT_CONNECTION": connection, "CHECKOUT_SHOP_VERSION": shop_version, "TABLE_NAME": table,
             "PAYMENT_MODE": "unconfigured", "LEDGER_MODE": "live", "MERCHANT_PEY_MODE": "charge",
             "PEY_ENVIRONMENT": "production", "MERCHANT_PEY_KMS_KEY": kms, "SHOPIFY_ENABLED": "true",
             "REFRESH_FUNCTION": refresh.ref, **woo}, [
            iam.PolicyStatement(actions=["lambda:InvokeFunction"], resources=[refresh.attr_arn]),
            iam.PolicyStatement(actions=["kms:Decrypt"], resources=[kms], conditions={"StringEquals": {
                "kms:EncryptionContext:owner": account_id, "kms:EncryptionContext:connection": connection,
                "kms:EncryptionContext:table": table, "kms:EncryptionContext:purpose": "cobo-merchant-pey"}}),
            iam.PolicyStatement(actions=["dynamodb:GetItem", "dynamodb:Query", "dynamodb:BatchGetItem",
                "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem"], resources=[ledger],
                conditions={"ForAllValues:StringEquals": {"dynamodb:LeadingKeys": ["USER#" + account_id]},
                            "Null": {"dynamodb:LeadingKeys": "false"}}),
            iam.PolicyStatement(actions=["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem",
                "dynamodb:ConditionCheckItem"], resources=[ledger], conditions={
                    "ForAllValues:StringLike": {"dynamodb:LeadingKeys":
                        ["PEY#production#" + kind + "#*" for kind in ("QR", "POLL", "TRANSACTION")]},
                    "Null": {"dynamodb:LeadingKeys": "false"}})])
        fn.cfn_options.metadata = {"com.aws.cloudformation.Context": {
            "why": "Ship a merchant-pinned mobile checkout independently of the authenticated merchant API.",
            "must": ["Bind Shopify, WooCommerce and Pey server-side", "Never accept a destination or exceed 3000 MXN centavos",
                     "Do not log request bodies, buyer QR codes or credentials"]}}
        api = http.CfnApi(self, "Gateway", name=self.stack_name, protocol_type="HTTP",
            cors_configuration=http.CfnApi.CorsProperty(allow_methods=["POST"], allow_headers=["content-type"],
                allow_origins=["https://www.cobo.run"], max_age=300))
        integration = http.CfnIntegration(self, "Backend", api_id=api.ref, integration_type="AWS_PROXY",
            integration_uri=fn.attr_arn, payload_format_version="2.0", timeout_in_millis=26000)
        routes = []
        for label, route in (("Api", "POST /api/checkout"), ("App", "GET /app"), ("Files", "GET /app/{path+}")):
            routes.append(http.CfnRoute(self, label + "Route", api_id=api.ref, route_key=route, target="integrations/" + integration.ref))
        stage = http.CfnStage(self, "Stage", api_id=api.ref, stage_name="$default", auto_deploy=True,
            default_route_settings=http.CfnStage.RouteSettingsProperty(throttling_rate_limit=50, throttling_burst_limit=90),
            route_settings={"POST /api/checkout": {"ThrottlingRateLimit": 15, "ThrottlingBurstLimit": 30}})
        for route in routes:
            stage.add_resource_dependency(route)
        functions.CfnPermission(self, "Invoke", action="lambda:InvokeFunction", function_name=fn.ref,
            principal="apigateway.amazonaws.com", source_account=self.account,
            source_arn=self.format_arn(service="execute-api", resource=api.ref, resource_name="*/*/*"))
        CfnOutput(self, "Endpoint", value=api.attr_api_endpoint)


if __name__ == "__main__":
    with TemporaryDirectory() as out:
        app = App(outdir=out, analytics_reporting=False)
        stack = CheckoutStack(app, "CoBo-mobile-checkout")
        result = app.synth().get_stack_by_name(stack.stack_name)
        Path(sys.argv[1]).write_text(json.dumps(result.template, separators=(",", ":")))
