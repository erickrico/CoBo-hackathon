from pathlib import Path
import sys

from aws_cdk import App, assertions

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from checkout_stack import CheckoutStack


def test_checkout_is_separate_and_scoped():
    stack = CheckoutStack(App(), "CoBo-mobile-checkout")
    template = assertions.Template.from_stack(stack)
    template.resource_count_is("AWS::Lambda::Function", 2)
    template.resource_count_is("AWS::DynamoDB::Table", 0)
    assert {route["Properties"]["RouteKey"] for route in template.find_resources("AWS::ApiGatewayV2::Route").values()} == {
        "POST /api/checkout", "GET /app", "GET /app/{path+}"}
    stage, = template.find_resources("AWS::ApiGatewayV2::Stage").values()
    assert set(template.find_resources("AWS::ApiGatewayV2::Route")) <= set(stage["DependsOn"])
    roles = template.find_resources("AWS::IAM::Role")
    for name, role in roles.items():
        policies = role["Properties"]["Policies"]
        statements = [s for p in policies for s in p["PolicyDocument"]["Statement"]]
        for statement in statements:
            assert statement["Resource"] != "*"
            actions = statement["Action"]
            if "dynamodb:GetItem" in actions:
                assert name.startswith("CheckoutRole")
                assert statement["Condition"]["Null"]["dynamodb:LeadingKeys"] == "false"
                assert "dynamodb:Scan" not in actions and "dynamodb:DeleteItem" not in actions
            if actions == "kms:Decrypt":
                assert name.startswith("CheckoutRole")
                assert statement["Condition"]["StringEquals"] == {
                    "kms:EncryptionContext:owner": {"Ref": "OwnerId"},
                    "kms:EncryptionContext:connection": {"Ref": "ConnectionId"},
                    "kms:EncryptionContext:purpose": "cobo-merchant-pey",
                    "kms:EncryptionContext:table": {"Ref": "ApplicationTable"}}
            if actions == "secretsmanager:GetSecretValue":
                assert name.startswith("RefreshRole")
                assert statement["Resource"] == [{"Ref": "BridgeKeyArn"}, {"Ref": "WooBridgeKeyArn"}]
    functions = template.find_resources("AWS::Lambda::Function")
    public = functions["Checkout"]["Properties"]["Environment"]["Variables"]
    private = functions["Refresh"]["Properties"]["Environment"]["Variables"]
    assert not any("REQUEST_KEY" in key or "ORIGIN" in key for key in public)
    assert private["WOOCOMMERCE_REQUEST_KEY_ARN"] == {"Ref": "WooBridgeKeyArn"}
    for env in (public, private):
        assert env["CHECKOUT_WOO_SITE"] == {"Ref": "WooStore"}
        assert env["CHECKOUT_WOO_VERSION"] == {"Ref": "WooVersion"}
    invoke, = template.find_resources("AWS::Lambda::Permission").values()
    assert invoke["Properties"]["FunctionName"] == {"Ref": "Checkout"}
    assert invoke["Properties"]["Principal"] == "apigateway.amazonaws.com"
    assert "SourceArn" in invoke["Properties"]
