"""Host the existing Next.js presentation tier and its same-origin dashboard."""
from pathlib import Path

from aws_cdk import CfnOutput, CfnParameter, IgnoreMode, Stack, aws_ec2 as ec2, aws_ecs as ecs, aws_ecr_assets as assets, aws_iam as iam
from constructs import Construct


class WebStack(Stack):
    def __init__(self, scope: Construct, name: str, application_origin: str, **kwargs):
        super().__init__(scope, name, **kwargs)
        anon_key = CfnParameter(self, "VolcanoAnonKey", type="String", no_echo=True, min_length=1,
                               allowed_pattern=r"(?!sk-)[^\s]+", description="Public client key of the matching Volcano Auth project")
        resolver = CfnParameter(self, "PaymentShareResolverUrl", type="String", default="",
                                description="Approved HTTPS read-only resolver for the originating payment ledger")
        network = ec2.Vpc(self, "Network", max_azs=2, nat_gateways=0, subnet_configuration=[
            ec2.SubnetConfiguration(name="Public", subnet_type=ec2.SubnetType.PUBLIC, cidr_mask=24)])
        cluster = ecs.Cluster(self, "Cluster", vpc=network)
        infra_role = iam.Role(self, "EcsInfrastructure", assumed_by=iam.ServicePrincipal("ecs.amazonaws.com"),
            managed_policies=[iam.ManagedPolicy.from_aws_managed_policy_name("service-role/AmazonECSInfrastructureRoleforExpressGatewayServices")])
        execution = iam.Role(self, "TaskExecution", assumed_by=iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
            managed_policies=[iam.ManagedPolicy.from_aws_managed_policy_name("service-role/AmazonECSTaskExecutionRolePolicy")])
        image = assets.DockerImageAsset(self, "WebImage", directory=str(Path(__file__).resolve().parents[1] / "apps"),
                                        file="landing/Dockerfile", ignore_mode=IgnoreMode.DOCKER, platform=assets.Platform.LINUX_AMD64)
        settings = {"COBO_AUTH_ANON_KEY": anon_key.value_as_string, "VOLCANO_API_URL": "https://api.volcano.dev",
                    "COBO_APPLICATION_BASE_URL": application_origin, "COBO_WEB_DASHBOARD_PATH": "/dashboard/index.html",
                    "COBO_PAYMENT_SHARE_RESOLVER_URL": resolver.value_as_string}
        service = ecs.CfnExpressGatewayService(self, "Web", cluster=cluster.cluster_arn, cpu="512", memory="1024",
            infrastructure_role_arn=infra_role.role_arn, execution_role_arn=execution.role_arn, health_check_path="/",
            network_configuration=ecs.CfnExpressGatewayService.ExpressGatewayServiceNetworkConfigurationProperty(
                subnets=[subnet.subnet_id for subnet in network.public_subnets]),
            primary_container=ecs.CfnExpressGatewayService.ExpressGatewayContainerProperty(image=image.image_uri, container_port=3000,
                environment=[ecs.CfnExpressGatewayService.KeyValuePairProperty(name=k, value=v) for k, v in settings.items()]),
            scaling_target=ecs.CfnExpressGatewayService.ExpressGatewayScalingTargetProperty(min_task_count=1, max_task_count=2))
        # Express Mode selects public or private ingress from the subnet routes at creation.
        service.node.add_dependency(network)
        CfnOutput(self, "WebEndpoint", value=service.attr_endpoint)
