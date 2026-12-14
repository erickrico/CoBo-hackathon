"""CloudFormation switch for quiescing an application's ingress and background writers."""
from aws_cdk import Aws, CfnCondition, CfnParameter, Fn, aws_events as events, aws_lambda as functions


def enable_traffic_control(stack):
    control = CfnParameter(stack, "ApplicationActive", type="String", allowed_values=["true", "false"], default="true",
                           description="Set false to stop application invocations and scheduled or queue-driven work during offline migration")
    enabled = CfnCondition(stack, "ServeApplication", expression=Fn.condition_equals(control.value_as_string, "true"))
    for resource in stack.node.find_all():
        if isinstance(resource, functions.CfnFunction) and (resource.package_type == "Image" or str(resource.runtime).startswith("python")):
            resource.add_property_override("ReservedConcurrentExecutions", Fn.condition_if(enabled.logical_id,
                resource.reserved_concurrent_executions if resource.reserved_concurrent_executions is not None else Aws.NO_VALUE, 0))
        elif isinstance(resource, events.CfnRule):
            resource.add_property_override("State", Fn.condition_if(enabled.logical_id, resource.state or "ENABLED", "DISABLED"))
        elif isinstance(resource, functions.CfnEventSourceMapping):
            resource.add_property_override("Enabled", Fn.condition_if(enabled.logical_id,
                resource.enabled if resource.enabled is not None else True, False))
            if resource.scaling_config is not None:
                # Lambda checks the SQS limit even when the mapping is disabled.
                resource.add_property_override("ScalingConfig", Fn.condition_if(enabled.logical_id,
                    {"MaximumConcurrency": resource.scaling_config.maximum_concurrency}, {}))
