#!/usr/bin/env python3
import aws_cdk as cdk
from infra import WooCommerceConnectorStack

app = cdk.App()
WooCommerceConnectorStack(app, 'CoBoWooCommerceConnector')
app.synth()
