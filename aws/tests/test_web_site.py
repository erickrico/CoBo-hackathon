from pathlib import Path
import sys

from aws_cdk import App, assertions

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from web_site import WebStack


def test_express_service_waits_for_public_subnet_routes():
    stack = WebStack(App(), "CoBo-web-demo", "https://example.test/api/")
    template = assertions.Template.from_stack(stack)
    service, = template.find_resources("AWS::ECS::ExpressGatewayService").values()
    dependencies = set(service["DependsOn"])

    for resource_type in ("AWS::EC2::Route", "AWS::EC2::SubnetRouteTableAssociation"):
        routes = template.find_resources(resource_type)
        assert len(routes) == 2
        assert set(routes) <= dependencies
