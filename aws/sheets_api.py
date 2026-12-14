from aws_cdk import CfnOutput, Duration, RemovalPolicy, aws_apigateway as gateway, aws_lambda as fn, aws_kms as kms, aws_secretsmanager as sm


def add_sheets(stack, api, table, logs, runtime, project, mode):
    credentials = sm.Secret(stack, "GoogleOAuthClient", generate_secret_string=sm.SecretStringGenerator(
        secret_string_template='{"clientId":"","clientSecret":""}', generate_string_key="bootstrap"),
        removal_policy=RemovalPolicy.RETAIN)
    key = kms.Key(stack, "SheetTokens", enable_key_rotation=True, removal_policy=RemovalPolicy.RETAIN)
    function = fn.Function(stack, "MerchantSheets", runtime=fn.Runtime.PYTHON_3_12, handler="sheets.handler",
        memory_size=512, timeout=Duration.seconds(28), log_group=logs,
        code=fn.Code.from_asset(str(runtime), exclude=["__pycache__", "*.pyc"]),
        environment={"VOLCANO_PROJECT_ID": project, "TABLE_NAME": table.table_name, "SHEETS_CLIENT_ARN": credentials.secret_arn,
                     "SHEETS_KEY": key.key_arn, "LEDGER_MODE": "live" if mode != "demo" else "demo", "PAYMENT_MODE": mode})
    table.grant(function, "dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:DeleteItem",
                "dynamodb:UpdateItem", "dynamodb:BatchGetItem", "dynamodb:BatchWriteItem", "dynamodb:ConditionCheckItem")
    credentials.grant_read(function)
    key.grant_encrypt_decrypt(function)
    integration = gateway.LambdaIntegration(function, scope_permission_to_method=False)
    for action in ("connect", "sync", "disconnect"):
        api.root.resource_for_path("/functions/sheets-" + action + "/invoke").add_method("POST", integration)
    CfnOutput(stack, "SheetTokenKeyArn", value=key.key_arn)
    CfnOutput(stack, "GoogleOAuthConfiguration", value=credentials.secret_arn)
