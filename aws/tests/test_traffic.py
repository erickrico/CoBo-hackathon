from pathlib import Path
import sys

from aws_cdk import App, Stack, assertions, aws_lambda as functions

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from traffic import enable_traffic_control


def test_paused_sqs_worker_clears_mapping_concurrency():
    stack = Stack(App(), "Connector")
    functions.CfnEventSourceMapping(
        stack, "Consumer", function_name="worker",
        event_source_arn="arn:aws:sqs:us-east-2:123456789012:work",
        scaling_config=functions.CfnEventSourceMapping.ScalingConfigProperty(maximum_concurrency=4),
    )

    enable_traffic_control(stack)

    assertions.Template.from_stack(stack).has_resource_properties("AWS::Lambda::EventSourceMapping", {
        "Enabled": {"Fn::If": ["ServeApplication", True, False]},
        "ScalingConfig": {"Fn::If": ["ServeApplication", {"MaximumConcurrency": 4}, {}]},
    })
