#!/usr/bin/env python3
import aws_cdk as cdk
from infra import ShopifyConnectorStack

app = cdk.App()
ShopifyConnectorStack(app, 'CoBoShopifyConnector')
app.synth()
