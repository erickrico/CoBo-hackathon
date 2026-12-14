from pathlib import Path
import sys

from aws_cdk import (
    App, CfnOutput, CfnParameter, Duration, RemovalPolicy, Stack, Tags,
    aws_apigateway as gateway, aws_s3 as s3, aws_events as events, aws_events_targets as targets,
    aws_cloudwatch as cw, aws_dynamodb as db, aws_lambda as functions, aws_logs as logs, aws_iam as iam,
)
from constructs import Construct
from traffic import enable_traffic_control
from storage_api import add_storage
from pey_api import add_sharing, add_webhook
from web_site import WebStack
import commerce_infra
from sheets_api import add_sheets
from push_api import add_push

RUNTIME = Path(__file__).resolve().parent / "runtime"
sys.path.insert(0, str(RUNTIME))
import routes


class CoboStack(Stack):
    def __init__(self, scope: Construct, name: str, *, store_connectors=None, **kwargs):
        super().__init__(scope, name, **kwargs)
        project = CfnParameter(self, "VolcanoProjectId", type="String",
                               allowed_pattern="[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
                               description="Volcano Auth project whose merchant sessions this stack accepts")
        table = db.Table(self, "ApplicationData", partition_key=db.Attribute(name="pk", type=db.AttributeType.STRING),
                         sort_key=db.Attribute(name="sk", type=db.AttributeType.STRING),
                         billing_mode=db.BillingMode.PAY_PER_REQUEST, time_to_live_attribute="expires",
                         point_in_time_recovery_specification=db.PointInTimeRecoverySpecification(
                             point_in_time_recovery_enabled=True),
                         removal_policy=RemovalPolicy.RETAIN)
        table.add_global_secondary_index(index_name="DuePayments",
            partition_key=db.Attribute(name="dueGroup", type=db.AttributeType.STRING),
            sort_key=db.Attribute(name="dueAt", type=db.AttributeType.STRING), projection_type=db.ProjectionType.KEYS_ONLY)
        restore_name = self.node.try_get_context("restored-application-table")
        if restore_name:
            table = db.Table.from_table_attributes(self, "RestoredApplicationData", table_name=restore_name,
                                                   global_indexes=["DuePayments"])
        mode = "demo" if name == "CoBo-demo" else "unconfigured"
        email_flags = {key: CfnParameter(self, flag, type="String", allowed_values=["true", "false"], default="false",
                                         description="Enable after verifying the Volcano Auth project configuration").value_as_string
                       for flag, key in (("EmailDelivery", "EMAIL_DELIVERY"), ("RecoveryEmailEnabled", "PASSWORD_RESET"), ("EmailChange", "EMAIL_CHANGE"))}
        bucket = s3.Bucket(self, "PrivatePhotos", block_public_access=s3.BlockPublicAccess.BLOCK_ALL,
                           enforce_ssl=True, encryption=s3.BucketEncryption.S3_MANAGED, versioned=True,
                           removal_policy=RemovalPolicy.RETAIN, lifecycle_rules=[
                               s3.LifecycleRule(prefix="staging/", expiration=Duration.days(1),
                                                noncurrent_version_expiration=Duration.days(1)),
                               s3.LifecycleRule(prefix="photos/", noncurrent_version_expiration=Duration.days(30))])
        api = gateway.RestApi(self, "MerchantApi", binary_media_types=["*/*"], cloud_watch_role=False,
                              endpoint_types=[gateway.EndpointType.REGIONAL],
                              deploy_options=gateway.StageOptions(stage_name="api", tracing_enabled=False))

        log_group = logs.LogGroup(self, "MerchantLogs", retention=logs.RetentionDays.ONE_MONTH)
        fn = functions.Function(self, "MerchantHandler", runtime=functions.Runtime.PYTHON_3_12,
                                code=functions.Code.from_asset(str(RUNTIME), exclude=["__pycache__", "*.pyc"]),
                                handler="api.handler", memory_size=512, timeout=Duration.seconds(28),
                                log_group=log_group, environment={"TABLE_NAME": table.table_name,
                                                                 "VOLCANO_PROJECT_ID": project.value_as_string,
                                                                 "PHOTOS_BUCKET": bucket.bucket_name, "PAYMENT_MODE": mode,
                                                                 "LEDGER_MODE": "demo" if mode == "demo" else "live", **email_flags})
        table.grant(fn, "dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:PutItem", "dynamodb:UpdateItem",
                    "dynamodb:BatchWriteItem", "dynamodb:ConditionCheckItem")
        table.grant(fn, "dynamodb:DeleteItem", "dynamodb:Query")
        cleanup = functions.Function(self, "ResumeAccountCleanup", runtime=functions.Runtime.PYTHON_3_12,
            handler="account_cleanup.scheduled", code=functions.Code.from_asset(str(RUNTIME), exclude=["__pycache__", "*.pyc"]),
            memory_size=512, timeout=Duration.seconds(50), log_group=log_group,
            environment={"TABLE_NAME": table.table_name, "PHOTOS_BUCKET": bucket.bucket_name})
        table.grant(cleanup, "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem",
                    "dynamodb:ConditionCheckItem", "dynamodb:Query", "dynamodb:BatchWriteItem", "dynamodb:BatchGetItem")
        events.Rule(self, "CleanupEveryMinute", schedule=events.Schedule.rate(Duration.minutes(1)),
                    targets=[targets.LambdaFunction(cleanup)])
        for principal in (fn, cleanup):
            principal.add_to_role_policy(iam.PolicyStatement(actions=["s3:ListBucketVersions"], resources=[bucket.bucket_arn],
                conditions={"StringLike": {"s3:prefix": ["photos/*", "staging/*"]}}))
            principal.add_to_role_policy(iam.PolicyStatement(actions=["s3:DeleteObjectVersion", "s3:DeleteObject"],
                resources=[bucket.arn_for_objects("photos/*"), bucket.arn_for_objects("staging/*")]))
        bucket.grant_read(fn, "staging/*")
        bucket.grant_put(fn, "photos/*")
        bucket.grant_delete(fn, "photos/*")
        integration = gateway.LambdaIntegration(fn, scope_permission_to_method=False)
        for route in routes.MERCHANT + routes.CATALOG + routes.PHOTOS + routes.PAYMENTS:
            api.root.resource_for_path(f"/functions/{route}/invoke").add_method("POST", integration)
        verifier = functions.Function(self, "PhotoVerifier", runtime=functions.Runtime.PYTHON_3_12,
                                      code=functions.Code.from_asset(str(RUNTIME), exclude=["__pycache__", "*.pyc"]),
                                      handler="photos.authorize_storage", timeout=Duration.seconds(20), memory_size=256,
                                      log_group=log_group, environment={"TABLE_NAME": table.table_name,
                                                                        "VOLCANO_PROJECT_ID": project.value_as_string})
        table.grant(verifier, "dynamodb:GetItem", "dynamodb:BatchGetItem")
        add_storage(api, bucket, verifier)
        add_push(self, table, log_group, RUNTIME, fn)
        add_sheets(self, api, table, log_group, RUNTIME, project.value_as_string, mode)
        commerce_infra.add_routes(self, api, table, log_group, RUNTIME, project.value_as_string, store_connectors or {}, fn)
        if name == "CoBo-pilot":
            add_webhook(self, api, table, log_group, RUNTIME, project.value_as_string, fn)
        if mode == "demo":
            activation_delay = CfnParameter(self, "DemoAutoActivateSeconds", type="Number", default=0, min_value=0,
                                            description="Delay for simulated bank activation. Zero leaves activation to demo controls.")
            fn.add_environment("DEMO_AUTO_ACTIVATE_SECONDS", activation_delay.value_as_string)
            add_sharing(self, api, table, log_group, RUNTIME, project.value_as_string, "demo", demo=True)
            worker = functions.Function(self, "ReconcileDemoPayments", runtime=functions.Runtime.PYTHON_3_12,
                                        code=functions.Code.from_asset(str(RUNTIME), exclude=["__pycache__", "*.pyc"]),
                                        handler="scheduled.reconcile_due", timeout=Duration.seconds(50), memory_size=512,
                                        log_group=log_group, environment={"TABLE_NAME": table.table_name, "PAYMENT_MODE": mode})
            table.grant(worker, "dynamodb:GetItem", "dynamodb:Query", "dynamodb:BatchGetItem", "dynamodb:PutItem",
                        "dynamodb:BatchWriteItem", "dynamodb:ConditionCheckItem")
            events.Rule(self, "ReconcileEveryMinute", schedule=events.Schedule.rate(Duration.minutes(1)),
                        targets=[targets.LambdaFunction(worker)])
        cw.Alarm(self, "ServerErrors", metric=api.metric_server_error(period=Duration.minutes(5)),
                 evaluation_periods=1, threshold=1, treat_missing_data=cw.TreatMissingData.NOT_BREACHING)
        enable_traffic_control(self)
        CfnOutput(self, "PrivatePhotoBucket", value=bucket.bucket_name)
        self.application_origin = api.url
        CfnOutput(self, "ApplicationOrigin", value=self.application_origin)
        CfnOutput(self, "ApplicationTable", value=table.table_name)


if __name__ == "__main__":
    app = App()
    stage = app.node.try_get_context("stage") or "demo"
    if stage not in {"demo", "pilot"}:
        raise ValueError("stage must be demo or pilot")
    stack = CoboStack(app, "CoBo-" + stage, store_connectors=commerce_infra.connectors(app, stage))
    WebStack(app, "CoBo-web-" + stage, stack.application_origin)
    Tags.of(app).add("Application", "CoBo")
    Tags.of(app).add("Environment", stage)
    app.synth()
