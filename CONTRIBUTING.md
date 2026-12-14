# Contributing to CoBo

Use focused branches and pull requests against `main`. Describe the user-visible change, validation performed, and any remaining limitations. Link the relevant GitHub issue.

## Ownership and contracts

- iOS: `apps/ios/`
- Backend: `volcano/`, excluding the separately maintained Pey adapter
- Pey integration: `volcano/functions/_shared/pey/` and its tests
- Design: `design/` and `docs/design/`

Coordinate API changes through `contracts/cobo-api.md`. Read local AGENTS.md instructions before modifying a directory. The old `mobile/` experiment is separate from the native app.

## Validation

Run the checks relevant to the changed component using the root and component READMEs. For UI changes, compare simulator screenshots with Paper, including large text and loading/error states. Verify haptics on a physical device. Build artifacts and screenshots under `apps/ios/build/` remain ignored.

Pey fixture tests must not create live bank accounts or payments. Preserve integer-centavo arithmetic, merchant ownership checks, webhook verification, idempotency, and explicit handling of uncertain provider responses. Never equate QR creation with receipt of money.

## Credentials and deployment

Do not commit secrets, personal signing material, or populated environment files. Do not enable auto-deployment until the tracked cloud-readiness work is complete. Keep backend deployment and iOS distribution separate; a successful simulator build is not a signed device release.
