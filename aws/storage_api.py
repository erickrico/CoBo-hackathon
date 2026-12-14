from aws_cdk import Duration, aws_apigateway as apigw, aws_iam as iam


def add_storage(api, bucket, verifier):
    photo = api.root.resource_for_path("/storage/product-photos/{owner}/products/{product}/{file}")
    authorizer = apigw.RequestAuthorizer(api, "PhotoOwner", handler=verifier,
        identity_sources=[apigw.IdentitySource.header("Authorization")], results_cache_ttl=Duration.seconds(0))
    role = iam.Role(api, "PhotoTransfer", assumed_by=iam.ServicePrincipal("apigateway.amazonaws.com"))
    bucket.grant_put(role, "staging/*")
    bucket.grant_read(role, "photos/*")
    for verb, method, prefix in [("POST", "PUT", "staging"), ("GET", "GET", "photos")]:
        mapped = {f"integration.request.path.{p}": f"method.request.path.{p}" for p in ("owner", "product", "file")}
        required = {f"method.request.path.{p}": True for p in ("owner", "product", "file")}
        if verb == "POST":
            mapped["integration.request.header.Content-Type"] = "'application/octet-stream'"
            mapped["integration.request.header.x-amz-meta-form-type"] = "method.request.header.Content-Type"
            required["method.request.header.Content-Type"] = True
        response_headers = {"method.response.header.Cache-Control": "'private, no-store'"}
        if verb == "GET":
            response_headers["method.response.header.Content-Type"] = "integration.response.header.Content-Type"
        statuses = [("200", "2\\d{2}"), ("403", "403"), ("404", "404"), ("502", None)]
        integration = apigw.AwsIntegration(service="s3", integration_http_method=method,
            path=f"{bucket.bucket_name}/{prefix}/{{owner}}/products/{{product}}/{{file}}",
            options=apigw.IntegrationOptions(credentials_role=role, request_parameters=mapped,
                passthrough_behavior=apigw.PassthroughBehavior.WHEN_NO_TEMPLATES,
                integration_responses=[apigw.IntegrationResponse(status_code=status, selection_pattern=pattern,
                    response_parameters=response_headers if status == "200" else None) for status, pattern in statuses]))
        photo.add_method(verb, integration, authorizer=authorizer, authorization_type=apigw.AuthorizationType.CUSTOM,
            request_parameters=required, method_responses=[apigw.MethodResponse(status_code=status,
                response_parameters={k: True for k in response_headers} if status == "200" else None) for status, _ in statuses])
