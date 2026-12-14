from aws_cdk import (CfnCondition, CfnOutput, CfnParameter, Duration, Fn, IgnoreMode, RemovalPolicy,
                     aws_cloudwatch as cw, aws_events as events, aws_events_targets as targets,
                     aws_lambda as functions, aws_secretsmanager as secrets)


def add_push(stack, table, logs, runtime, merchant):
    enabled = CfnParameter(stack, "PushEnabled", type="String", default="false", allowed_values=["true", "false"])
    environments = CfnParameter(stack, "PushEnvironments", type="String", default="sandbox",
                                allowed_values=["sandbox", "production", "sandbox,production"])
    config = secrets.Secret(stack, "ApplePushConfiguration", removal_policy=RemovalPolicy.RETAIN,
                            generate_secret_string=secrets.SecretStringGenerator(
                                secret_string_template='{"teamId":"","keyId":"","topic":"","privateKey":""}', generate_string_key="bootstrap"))
    settings = {"PUSH_ENABLED": enabled.value_as_string, "PUSH_ENVIRONMENTS": environments.value_as_string}
    for name, value in settings.items():
        merchant.add_environment(name, value)
    worker = functions.DockerImageFunction(stack, "DispatchPush", memory_size=256, timeout=Duration.seconds(50),
        architecture=functions.Architecture.X86_64,
        log_group=logs, environment={**settings, "TABLE_NAME": table.table_name, "APNS_SECRET_ARN": config.secret_arn},
        code=functions.DockerImageCode.from_image_asset(str(runtime.parent), file="push/Dockerfile",
            ignore_mode=IgnoreMode.DOCKER, exclude=["cdk.out", ".venv"]))
    table.grant(worker, "dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem")
    config.grant_read(worker)
    rule = events.Rule(stack, "PushEveryMinute", schedule=events.Schedule.rate(Duration.minutes(1)), targets=[targets.LambdaFunction(worker)])
    scheduled = CfnCondition(stack, "PushScheduled", expression=Fn.condition_equals(enabled.value_as_string, "true"))
    rule.node.default_child.state = Fn.condition_if(scheduled.logical_id, "ENABLED", "DISABLED").to_string()
    cw.Alarm(stack, "PushErrors", metric=worker.metric_errors(period=Duration.minutes(5)), threshold=1,
             evaluation_periods=1, treat_missing_data=cw.TreatMissingData.NOT_BREACHING)
    CfnOutput(stack, "ApplePushConfigurationArn", value=config.secret_arn)
