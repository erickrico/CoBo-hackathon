# Public submission snapshot

This repository contains a source snapshot of CoBo prepared for hackathon review. The original development repository and its Git history remain private. This snapshot uses neutral commit metadata and does not include developer credentials, device provisioning, personal account exports, operational handoffs, or historical QA screenshots and logs.

Included: native iOS source, tests and required resources; AWS runtime and infrastructure; Shopify and WooCommerce connectors; website source and approved demonstration video; legacy backend source/migrations/tests for reference; API contracts and judge instructions; existing font/shader license and attribution files.

The media in the website uses demonstration screens; the review video has been redacted before publication. Local source paths in asset provenance have been generalized. Historical design/QA documents referenced by older source notes may be absent; they are not prerequisites to build the application.

The repository does not carry a new blanket open-source license. Existing third-party licenses and notices remain with their assets. Public visibility is not a grant of additional rights to third-party assets.

## Configuration

The native project defaults to an offline demo. Live builds require the operator's own configuration, Apple signing team, and backend deployment. Copy and fill the relevant `.env.example` files locally. Never commit populated secrets. The tracked live-pilot configuration describes the submitted deployment; it does not supply its private credentials or authorize deployment to the operator's accounts.

For a separate native deployment, create an ignored `apps/ios/build/pilot/cloud.xcconfig` with your own public Auth endpoint and publishable anonymous client key, then configure the application API URL, callback URL, associated domains, and Apple development team for your deployment. A template is available at `apps/ios/Config/cloud.example.xcconfig`.

Use [the judge guide](docs/testing/judge-guide.md) for access status and acceptance checks. Public source access does not mean that TestFlight review, payment activation, or Shopify distribution has been approved.
