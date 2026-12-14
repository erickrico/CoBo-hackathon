"""Wire each existing Python store connector to its stage's merchant application."""
from pathlib import Path
from traffic import enable_traffic_control
import sys

from aws_cdk import CfnParameter, Duration, RemovalPolicy, aws_apigateway as gateway, aws_lambda as fn, aws_secretsmanager as sm, aws_ssm as ssm, aws_events as events, aws_events_targets as targets

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from integrations.shopify.infra import ShopifyConnectorStack
from integrations.woocommerce.infra import WooCommerceConnectorStack


def connectors(app, stage):
    result = {}
    for provider, stack_type in (("shopify", ShopifyConnectorStack), ("woocommerce", WooCommerceConnectorStack)):
        stack = stack_type(app, f"CoBo-{provider}-{stage}")
        parameter = f"/cobo/{stage}/commerce/{provider}/callback"
        callback = ssm.StringParameter.from_string_parameter_name(stack, "MerchantCallback", parameter)
        keys = {}
        for direction in ("request", "callback"):
            keys[direction] = sm.Secret(stack, direction.title() + "SigningKey", removal_policy=RemovalPolicy.RETAIN,
                generate_secret_string=sm.SecretStringGenerator(exclude_punctuation=True, password_length=64))
        for function in stack.connector_functions.values():
            callback.grant_read(function)
            function.add_environment("MERCHANT_CALLBACK_PARAMETER", parameter)
            for direction, signing_key in keys.items():
                signing_key.grant_read(function)
                function.add_environment(direction.upper() + "_KEY_ARN", signing_key.secret_arn)
        enable_traffic_control(stack)
        result[provider] = (stack.connector_origin, keys, parameter)
    return result


def add_routes(stack, api, table, logs, runtime, project, entries, merchant_api):
    for provider, (origin, keys, callback_parameter) in entries.items():
        enabled = CfnParameter(stack, provider.title() + "Enabled", type="String", default="false", allowed_values=["true", "false"])
        prefix = "/functions/" + provider + "-"
        bridge_path = prefix + "bridge/invoke"
        ssm.StringParameter(stack, provider + "CallbackAddress", parameter_name=callback_parameter,
                            string_value=api.url_for_path(bridge_path))
        base_env = {"TABLE_NAME": table.table_name, "STORE_PROVIDER": provider, "CONNECTOR_ENABLED": enabled.value_as_string}
        merchant_api.add_environment(provider.upper() + "_ENABLED", enabled.value_as_string)
        merchant_api.add_environment(provider.upper() + "_ORIGIN", origin)
        # Shopify uses the replicated inventory; WooCommerce also requires pre-charge validation.
        if provider == "woocommerce":
            merchant_api.add_environment("WOOCOMMERCE_REQUEST_KEY_ARN", keys["request"].secret_arn)
            keys["request"].grant_read(merchant_api)
        worker = fn.Function(stack, provider + "Dispatch", runtime=fn.Runtime.PYTHON_3_12,
            handler="commerce_sales.scheduled", memory_size=256, timeout=Duration.seconds(50), log_group=logs,
            environment={**base_env, "CONNECTOR_ORIGIN": origin, "REQUEST_KEY_ARN": keys["request"].secret_arn},
            code=fn.Code.from_asset(str(runtime), exclude=["__pycache__", "*.pyc"]))
        table.grant(worker, "dynamodb:Query", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:ConditionCheckItem")
        keys["request"].grant_read(worker)
        events.Rule(stack, provider + "DispatchMinute", schedule=events.Schedule.rate(Duration.minutes(1)),
                    targets=[targets.LambdaFunction(worker)])
        for public in (False, True):
            variables = dict(base_env)
            if public:
                variables.update(CALLBACK_PATH="/api" + bridge_path, CALLBACK_KEY_ARN=keys["callback"].secret_arn)
            else:
                variables.update(CONNECTOR_ORIGIN=origin, VOLCANO_PROJECT_ID=project, REQUEST_KEY_ARN=keys["request"].secret_arn)
            function = fn.Function(stack, provider + ("Bridge" if public else "Merchant"), runtime=fn.Runtime.PYTHON_3_12,
                handler="commerce.callback" if public else "commerce.merchant", memory_size=512, timeout=Duration.seconds(28),
                environment=variables, code=fn.Code.from_asset(str(runtime), exclude=["__pycache__", "*.pyc"]), log_group=logs)
            table.grant(function, "dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:ConditionCheckItem",
                        "dynamodb:BatchGetItem", "dynamodb:BatchWriteItem")
            keys["callback" if public else "request"].grant_read(function)
            integration = gateway.LambdaIntegration(function, scope_permission_to_method=False)
            for suffix in (("bridge",) if public else ("connect", "status", "refresh", "disconnect")):
                api.root.resource_for_path(prefix + suffix + "/invoke").add_method("POST", integration)
