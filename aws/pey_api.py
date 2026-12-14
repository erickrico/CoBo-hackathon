from pathlib import Path

from aws_cdk import CfnOutput, CfnParameter, Duration, aws_apigateway as gateway, aws_lambda as functions, aws_secretsmanager as secrets


def add_webhook(stack, api, table, log_group, runtime: Path, project, merchant):
    environment = CfnParameter(stack, "PeyEnvironment", type="String", allowed_values=["sandbox", "production"],
                               default="sandbox", description="Environment of both referenced Pey secrets")
    writer = CfnParameter(stack, "PeyWriterEnabled", type="String", default="false", allowed_values=["true", "false"],
                          description="Enable settlement after the ledger writer handoff")
    variables = {"TABLE_NAME": table.table_name, "PEY_ENVIRONMENT": environment.value_as_string,
                 "PEY_WRITER_ENABLED": writer.value_as_string}
    references = []
    for parameter, variable in (("PeySigningSecretArn", "PEY_SIGNING_SECRET_ARN"), ("PeyApiSecretArn", "PEY_API_SECRET_ARN")):
        arn = CfnParameter(stack, parameter, type="String", no_echo=True, description="Full ARN of the stage-specific Secrets Manager secret")
        references.append(secrets.Secret.from_secret_complete_arn(stack, parameter + "Ref", arn.value_as_string))
        variables[variable] = arn.value_as_string
    create_enabled = CfnParameter(stack, "PeyNewChargesEnabled", type="String", default="false", allowed_values=["true", "false"])
    multi_charge = CfnParameter(stack, "PeyMultiChargeEnabled", type="String", default="false", allowed_values=["true", "false"])
    for field in ("PEY_ENVIRONMENT", "PEY_WRITER_ENABLED", "PEY_API_SECRET_ARN"):
        merchant.add_environment(field, variables[field])
    merchant.add_environment("PEY_NEW_CHARGES", create_enabled.value_as_string)
    merchant.add_environment("PEY_MULTI_CHARGE", multi_charge.value_as_string)
    references[1].grant_read(merchant)
    fn = functions.Function(stack, "PeyWebhook", runtime=functions.Runtime.PYTHON_3_12,
                            code=functions.Code.from_asset(str(runtime), exclude=["__pycache__", "*.pyc"]),
                            handler="pey_webhook.handler", log_group=log_group, environment=variables,
                            memory_size=512, timeout=Duration.seconds(28))
    table.grant(fn, "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem",
                "dynamodb:BatchGetItem", "dynamodb:BatchWriteItem")
    for ref in references:
        ref.grant_read(fn)
    from aws_cdk import CfnCondition, Fn, aws_events as events, aws_events_targets as targets
    reconcile = functions.Function(stack, "ReconcileLivePayments", runtime=functions.Runtime.PYTHON_3_12,
        code=functions.Code.from_asset(str(runtime), exclude=["__pycache__", "*.pyc"]), handler="live_reconcile.handler",
        log_group=log_group, environment={k: v for k, v in variables.items() if k != "PEY_SIGNING_SECRET_ARN"},
        memory_size=512, timeout=Duration.seconds(55))
    from aws_cdk import aws_kms as kms
    merchant_mode = CfnParameter(stack, "MerchantPeyMode", type="String", default="off", allowed_values=["off", "connect", "charge"])
    key = kms.Key(stack, "MerchantPeyKey", enable_key_rotation=True, description="Merchant-owned Pey credentials")
    merchant.add_environment("MERCHANT_PEY_MODE", merchant_mode.value_as_string)
    merchant.add_environment("MERCHANT_PEY_KMS_KEY", key.key_arn)
    reconcile.add_environment("MERCHANT_PEY_MODE", merchant_mode.value_as_string)
    reconcile.add_environment("MERCHANT_PEY_KMS_KEY", key.key_arn)
    key.grant(merchant, "kms:Encrypt", "kms:Decrypt")
    key.grant(reconcile, "kms:Decrypt")
    references[1].grant_read(reconcile)
    table.grant(reconcile, "dynamodb:Query", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem",
                "dynamodb:ConditionCheckItem", "dynamodb:BatchGetItem", "dynamodb:BatchWriteItem")
    rule = events.Rule(stack, "ReconcileLiveEveryMinute", schedule=events.Schedule.rate(Duration.minutes(1)),
                       targets=[targets.LambdaFunction(reconcile)])
    rule.node.default_child.state = Fn.condition_if(CfnCondition(stack, "LiveWriterActive",
        expression=Fn.condition_or(Fn.condition_equals(writer.value_as_string, "true"),
                                   Fn.condition_not(Fn.condition_equals(merchant_mode.value_as_string, "off")))).logical_id, "ENABLED", "DISABLED").to_string()
    route = api.root.resource_for_path("/functions/pey-webhook/invoke")
    route.add_method("POST", gateway.LambdaIntegration(fn))
    CfnOutput(stack, "PeyWebhookUrl", value=api.url_for_path(route.path))
    add_sharing(stack, api, table, log_group, runtime, project, environment.value_as_string)


def add_sharing(stack, api, table, log_group, runtime, project, provider_env, demo=False):
    signing = None
    enabled = "true" if demo else CfnParameter(stack, "SharingEnabled", type="String", default="false",
                                                allowed_values=["true", "false"]).value_as_string
    if not demo:
        share_arn = CfnParameter(stack, "PaymentLinkKeyArn", type="String", description="ARN of the existing ledger sharing key")
        signing = secrets.Secret.from_secret_complete_arn(stack, "PaymentLinkKey", share_arn.value_as_string)
    for route, handler in (("sales-share", "issue"), ("payment-share-resolve", "resolve")):
        variables = {"SHARING_ENABLED": enabled, "SHARE_DEMO_ONLY": "true" if demo else "false", "TABLE_NAME": table.table_name, "PEY_ENVIRONMENT": provider_env}
        if handler == "issue":
            variables["VOLCANO_PROJECT_ID"] = project
            if signing:
                variables["SHARE_SECRET_ARN"] = signing.secret_arn
        fn = functions.Function(stack, "PaymentLink" + handler.title(), runtime=functions.Runtime.PYTHON_3_12,
                                code=functions.Code.from_asset(str(runtime), exclude=["__pycache__", "*.pyc"]),
                                handler="sharing." + handler + "_handler", log_group=log_group,
                                timeout=Duration.seconds(15), memory_size=256, environment=variables)
        table.grant(fn, "dynamodb:GetItem")
        if handler == "issue":
            if signing:
                table.grant(fn, "dynamodb:PutItem", "dynamodb:ConditionCheckItem")
                signing.grant_read(fn)
        else:
            # This public Lambda can increment only its fixed rate counter.
            from aws_cdk import aws_iam as iam
            fn.add_to_role_policy(iam.PolicyStatement(actions=["dynamodb:UpdateItem"], resources=[table.table_arn],
                conditions={"ForAllValues:StringEquals": {"dynamodb:LeadingKeys": ["PEY#" + provider_env + "#BUDGET#share"]}}))
        endpoint = api.root.resource_for_path(f"/functions/{route}/invoke")
        endpoint.add_method("POST", gateway.LambdaIntegration(fn))
        if handler == "resolve":
            CfnOutput(stack, "PaymentShareResolver", value=api.url_for_path(endpoint.path))
