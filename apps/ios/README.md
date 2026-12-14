# CoBo (Cobro Bonito) — iOS

Native SwiftUI app (iOS 17+, iPhone, light mode). Android is deferred. Design source:
Paper file `01M7TW6R9GG27XM880AC2XFJ39`: **onboarding v2 `p-7-2`** (current; UI contract
`docs/design/onboarding-v2.md`), earlier onboarding `p-5-2`, core `p-4-2`. The spec is in
`design/ios-spec.md`. The backend contract is `contracts/cobo-api.md` (v0.5).

## Onboarding v2 (Paper p-7-2)

- **01 Bienvenida:** Google / Apple / "Continuar con correo". With no usable provider it is 01d (email only:
  "Crear cuenta con correo" + "Ya tengo cuenta · Iniciar sesión"). Providers are **removed, never disabled**.
- **Social sign-in is gated** (`CoBo/Services/SocialAuth.swift`). A provider is shown only when the build sets
  `COBO_OAUTH_PROVIDERS` (e.g. `google`) **and** an https `COBO_OAUTH_CALLBACK_URL`, iOS is 17.4+ (the
  `ASWebAuthenticationSession` `.https` callback), and a live `GET /auth/oauth/{p}/authorize` preflight answers 3xx.
  Flow: ephemeral web session, 256-bit `client_state` checked in constant time and used once, then
  `POST /auth/oauth/exchange` with the anon key. Custom URL schemes are refused (no PKCE). Cancel → back to 01 with
  nothing created. 409 → 01c "Ya tienes una cuenta" (never merged by email). Both settings are empty in this repo, so
  every current build is email only. **Blocked upstream:** CoBo-App has no OAuth provider, no CoBo https callback
  domain + AASA/associated-domains entitlement exists, Volcano requires SMTP + confirmation before SSO alongside
  passwords, and Apple's `form_post` callback gets 405 (`docs/backend/native-auth.md`).
- **Same button signs up and in.** Returning users restore from `merchant-me` straight into Caja. A new user's
  profile is saved automatically (Paper R4, comments c-qw08a4 / c-z630ve): full name = typed/identity name, business
  display name defaulted to "Tienda de {nombre}" (else from the email, else "Tienda"), editable in Tu perfil. Only
  when the identity gave no name does **02a** ask "Tu nombre" (`fullName` is required and never derived from the
  email). The display name is never used as the bank holder.
- **05 is the first screen after sign-up** (no "Tu negocio", no "Activar cobros" interstitial): no back, progress 1/2,
  Persona/Empresa segmented control, demo-only one-line "CLABE de prueba", and "Lo haré después" → Caja with products
  enabled and charging locked. Activation stays optional (`bankAccountOptional`). 06 shows the dithering shader and an
  account card whose CLABE is masked 4-4-4-4-2 with a "Mostrar" reveal of all 18 digits.
- **No merchant phone.** PEY needs only alias, holder, CLABE and entity. `merchant-profile-upsert` omits
  `phoneE164` entirely. Legacy accounts keep and display their stored number.
- **Caja banners** (from server state + `activation.recovery`): 04 not started ("Activar cobros →"), 08 pending/processing
  (no button), 08a error ("Corregir datos →" only with `recovery.canCorrect`; 05c keeps holder/type, empty CLABE,
  new key, "usa otra cuenta" when `sameClabeAllowed` is false), 08b unconfirmed (no retry, no edit, no promise of
  automatic resolution). A failed status read keeps the cached banner and swaps its last line for
  "No pudimos actualizar el estado · Reintentar" (GET only).
- **Submit outcomes:** unknown (timeout/5xx/network) → 07a, never re-sent (local flag + server `submission_unknown`).
  Known refusal (502 `PROVIDER_REJECTED`, 409 `clabe_already_registered` / `clabe_unavailable`) → back to 05 with a
  field error. That CLABE is never re-sent as-is.
- **Email confirmation (09–09d):** sign-in "confirmation required" → 09a. Resend is `POST /auth/resend-confirmation`
  with the anon key and the **entered** email (works without a session), generic copy, 60 s cooldown. Every
  "sent" claim and the resend are gated on `capabilities.emailDelivery` (off today: honest no-delivery copy).
- **No support links:** no support channel is configured yet (release gap).
- DEBUG-only QA switches: `-cobo-demo-social` (simulated providers in the local fixture), `-cobo-demo-email`
  (simulated delivery), scenario names in `ScreenshotScenario.swift` (suffix `-keyboard` focuses the key field).
  Captures: `design-qa/onboarding-v2/`.

## Build

Xcode 26.6 is installed, but `xcode-select` points at the Command Line Tools, so pass `DEVELOPER_DIR`:

```sh
cd apps/ios
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
xcodegen generate                       # project.yml -> CoBo.xcodeproj
xcodebuild -project CoBo.xcodeproj -scheme CoBo \
  -destination 'platform=iOS Simulator,name=iPhone 17e' -derivedDataPath build/DerivedData test
```

Device (Debug, automatic signing, uses the team already configured in Xcode):

```sh
xcodebuild -project CoBo.xcodeproj -scheme CoBo -configuration Debug \
  -destination 'id=<xcodebuild device id>' -derivedDataPath build/DerivedData \
  -allowProvisioningUpdates DEVELOPMENT_TEAM=<team id> build
xcrun devicectl device install app --device <devicectl id> build/DerivedData/Build/Products/Debug-iphoneos/CoBo.app
```

## Service modes (explicit, never silent)

| `COBO_SERVICE_MODE` | Behavior |
|---|---|
| `demo` (project default) | `DemoService`: deterministic local fixture. A **DEMO** tag is shown on every screen. Accounts are on-device fixtures (email + password digest); nothing is sent. QR payloads are `COBO-DEMO|NO-ES-CODI|…`, so no bank app can pay them. "Simular pago (demo)" marks a sale paid, and the paid screen then says "Pago simulado (demo)". **No money moves.** |
| `live` | `LiveService`: `POST {COBO_API_BASE_URL}/functions/{name}/invoke` with body `{"payload": …}` and the Volcano user JWT. It also needs `COBO_VOLCANO_ANON_KEY` (public). If either is missing, the app shows a configuration error screen. It does not fall back to demo. |
| empty or other | Configuration error screen. |

**Auth: Volcano email + password** (plus gated social, above). Phone/SMS OTP does not exist in Volcano and the
phone flow was removed from the app, including the local demo, which now uses on-device fixture accounts
(`EmailPasswordAuthenticating`, implemented by `LiveService` and `DemoService`). Only the public anon key is used;
no service key (`sk-…` is refused at startup).

- **Sign up ("Crea tu cuenta"):** name, email, password. The password is checked against `GET /auth/password-policy`
  (CoBo-App: 15–128 Unicode characters after NFC; breached passwords are rejected by the server and shown in Spanish).
  `POST /auth/signup` (201, same answer for existing emails) → `POST /auth/signin` → `merchant-me`: an existing
  profile is resumed, never overwritten; otherwise 02 Tu negocio writes `merchant-profile-upsert` with the account email.
- **Sign in:** `POST /auth/signin`, then routing comes only from `merchant-me` (`needs_profile` → 02 with the account
  email; any profile → Caja with its activation banner).
- **Session:** Keychain (`AfterFirstUnlockThisDeviceOnly`). Refreshed before expiry and once on 401; the newest
  refresh token is always kept; 401/403 on refresh signs out, 5xx keeps the session. Logout is
  `POST /auth/logout` with the anon key and `{refresh_token}`, and the Keychain is cleared whatever the answer.
- **Account isolation:** sign-out and every sign-in reset all account state (form, cart, photos, polls). The
  profile draft (never the password) is saved per account (user id; email only before a session exists) and
  restored only for that account. Async results from a previous session are dropped.
- **Email honesty:** CoBo-App has no email delivery. Server `capabilities.emailDelivery/emailVerification/
  passwordReset/emailChange` decide (build flag `COBO_AUTH_EMAIL_DELIVERY` only before sign-in). While off, the app
  never says an email was sent: no verification card, no resend, no email change, and "Recupera tu acceso" explains
  that recovery is not available yet (no `forgot-password` call).
- **Cloud demo:** "DEMO NUBE" uses `COBO_BACKEND_ENV=demo` before the server reports its current payment mode.
  The app labels demo receiving accounts, QR codes and sales individually. The activation and simulation controls
  require the current server to report both `paymentMode: "demo"` and `demoControls: true`. Charging requires server
  `paymentsEnabled` and a supported payment mode. A cloud-demo build also checks `merchant-me` immediately before
  submitting a receiving account or creating a sale and requires `paymentMode: "demo"` for those writes.
- **Password autofill:** the fields use iOS username and password content types. Website credential sharing needs an
  associated `webcredentials:` domain, which this build does not configure.

Run against the cloud demo (simulator; the anon key is fetched from the CLI at launch, never committed):

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
export SIMCTL_CHILD_COBO_SERVICE_MODE=live SIMCTL_CHILD_COBO_API_BASE_URL=https://api.volcano.dev
export SIMCTL_CHILD_COBO_BACKEND_ENV=demo SIMCTL_CHILD_COBO_AUTH_EMAIL_DELIVERY=off
export SIMCTL_CHILD_COBO_VOLCANO_ANON_KEY=$(volcano projects keys anon list <project-id> | grep -o 'ak-[A-Za-z0-9._-]*' | head -1)
xcrun simctl launch booted mx.cobo.app [-cobo-scenario live-signup|live-signup-errors|live-login|live-login-error|live-forgot|live-confirm-email]
```

In DEBUG builds only, an existing session can be injected with `COBO_DEV_ACCESS_TOKEN` / `COBO_DEV_REFRESH_TOKEN`
(stored in the Keychain). Rendered auth screens for design review: `design-qa/auth/`.

### Signed cloud-demo candidate

Use the `CoBo` scheme's Release build and a local xcconfig. Keep the default scheme's Run environment set to the
local fixture. The candidate uses bundle ID `mx.cobo.app`, iOS 17+, the CoBo-App project
`610bb980-0404-4082-95c3-cbde63dd8147`, and Apple Development signing.
Set these build values in an ignored xcconfig file with mode 0600:

```xcconfig
COBO_SERVICE_MODE = live
COBO_API_BASE_URL = https:/$()/api.volcano.dev
COBO_BACKEND_ENV = demo
COBO_AUTH_EMAIL_DELIVERY = off
COBO_VOLCANO_ANON_KEY = <CoBo-App publishable anon key>
```

```sh
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcodebuild \
  -project CoBo.xcodeproj -scheme CoBo -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath build/cloud-demo-candidate/DerivedData \
  -xcconfig build/cloud-demo.xcconfig DEVELOPMENT_TEAM=<team-id> clean build
```

The Release binary excludes debug session injection. Users establish their own sessions with email and password.
The project enables email/password and demo controls. Email delivery, email verification, password reset, email change,
account deletion, phone OTP, push delivery, webhooks and charge cancellation are unavailable in this candidate.

The signed candidate is at `build/cloud-demo-candidate/DerivedData/Build/Products/Release-iphoneos/CoBo.app`.
The built version is 1.0 (1), signed by team `8V8Z9ZQ725` with a development profile that includes the paired iPhone.
Strict signature verification passed. The candidate has no push, Apple sign-in, or associated-domain entitlement.

## Architecture

- `CoBo/Core`: models (centavos, sale statuses with no `cancelled`, activation state), CLABE/phone/email
  validation, the keypad `AmountEntry`, and the `Cart`.
- `CoBo/Services`: the `CoBoService` protocol, `DemoService` (an actor that persists to Application Support),
  `LiveService` (HTTP), the Keychain `SessionStore` (refreshes once on 401 through `/auth/refresh`, then retries
  with the same body and idempotency key), haptics, push permission, CoreImage QR rendering, and product photos (`ProductPhotos.swift`, below).
- `CoBo/App/AppModel.swift`: the single `@Observable` state. Routing comes from server activation state only.
- `CoBo/Features`: Onboarding (00–08, login, recovery, email), Main (Caja, Cobro rápido, QR/paid,
  Ventas, sheets), and Products (Acceso rápido, editor, icon/photo picker).
- `CoBo/Resources`: Inter 4.1 (OFL), and an asset catalog of the exact Paper SVG glyphs from `design/assets/icons`.

## Product photos (contract §4.1)

- **Flow:** save the product (`products-upsert` never sends `photoPath`: it is read-only in v0.3), then
  `product-photo-prepare` → multipart `POST upload.url` (field `file`) with the merchant's **own** access token →
  `product-photo-attach`. Removing uses `product-photo-remove`. The app holds no service key or Pey key.
- **Before upload:** `PhotoEncoder` re-encodes every pick (gallery or camera) to JPEG, long edge ≤ 1600 px, ≤ 5 MiB
  (5 242 880 B), with orientation applied and EXIF/GPS dropped. The declared `contentType` must match the real bytes
  (magic-byte sniff for jpeg/png/heic) before anything is sent.
- **Token safety:** the user token is only sent to an upload ticket on the API host, bucket `product-photos`, with a path
  `{uid}/products/{productId}/{uploadId}.{ext}` for that product and the declared type. Downloads use the same path check.
- **Retry:** `ProductPhotoUploader` remembers how far a failed attempt got. After an attach failure, "Reintentar foto" only
  re-attaches. After a dropped upload, it tries the attach first and re-uploads to a fresh path only if the object is
  missing. After a rejected file, it starts over. A 401 refreshes once and replays the same request.
- **Editor UX:** the product is saved first. The upload shows "Subiendo foto… n%" and then "Verificando foto…". If the photo
  step fails, the product stays saved and the editor offers "Reintentar foto" or "Salir sin cambiar la foto". A retry
  never creates a second product.
- **Display:** photos are private. There is no public or signed URL, so `ProductImage` loads through an authenticated
  `URLSession` (ephemeral, no `URLCache`), not `AsyncImage`. While loading it shows the neutral surface; on failure or a
  404 it falls back to the icon.
- **Cache:** `ProductPhotoCache` is keyed by the immutable `photoPath` and scoped to the signed-in merchant. It is in
  memory, plus (live only) `Caches/cobo-product-photos/{sha256(scope)}/{sha256(path)}`. It is cleared on sign-out, on
  launch without a session, and when a different user signs in. Loads that finish after a clear are discarded.
- **Demo:** the same calls run against `DemoService`, but the bytes stay on the device (Application Support). Nothing is
  uploaded.
- **Picker privacy:** gallery picks use `PhotosPicker` (out of process, no library permission). The camera permission is
  requested only when "Tomar foto" is tapped.

## Payment rules implemented

- A QR is created only through the backend. Each tap generates one idempotency key, and the same key is reused on retries.
- "Pago recibido" and the **success haptic** happen only when the service reports `paid`, and only once per sale.
- "Cancelar cobro" opens "¿Salir de este cobro?". The sheet says the code stays valid until HH:MM, and the action is
  "Salir del cobro". There is no cancelled state, no toast and no haptic. The sale stays Pendiente in Ventas.
- Expired QR: dimmed, with "Crear nuevo código" (which uses a new key). A late payment can still flip the sale to Pagado.
- Charging is blocked in the UI while activation is not `active`, and the server enforces it too.
- Stock is decremented only server-side (or by the demo service) on confirmed payment, exactly once.

## Haptics

`HapticsPerforming` has two implementations: `SystemHaptics` (UIKit, with throttled selection ticks) and
`RecordingHaptics` (tests). Events: selection (tile +1, keypad, segmented, chips), `paymentConfirmed` (success,
paid only), warning (blocked/invalid), and error (failed request). Tests verify that these are called. How they
actually feel can only be checked on a physical device.

## Design QA screenshots

DEBUG launch arguments put the demo into known states:
`-cobo-demo -cobo-scenario welcome|bank|pending-empty|caja-cart|quick|qr|paid|ventas|editor|picker`.

The latest [auth and cloud DEMO captures](design-qa/auth/) are numbered 11–21. A disposable iPhone 17e simulator
rendered the bank form, review and activation confirmation with steps 2/3/4, the pending-status sheet, and a
$185 MXN QR and paid view backed by the cloud DEMO provider. UI automation checked that both auth actions and
password inputs were hittable above the keyboard, that Mostrar/Ocultar retained keyboard focus, and that an
invalid signup moved typing focus to the first field. The signup and login captures include xxxLarge text.

The final simulator suite passed 83 tests, with three opt-in cloud tests skipped in that run. Physical-device
installation and launch, spoken VoiceOver rotor behavior, and haptic feel are pending device checks.

### TestFlight candidate (0.1.0 build 2)

The receiving-account screen shows fixture CLABE `012180015826225713` and a tap-to-fill action only in local/cloud demo mode. A 1024px opaque app icon uses the existing CoBo lightning mark. Version fields now read the Xcode build settings.

Release cloud-demo archive and simulator build succeeded. Archive: `build/testflight/CoBo.xcarchive` (ignored). After the account holder accepted Apple's updated agreement, `mx.cobo.app` was registered and the CoBo app record created (Apple ID `6837888421`). Xcode uploaded version `0.1.0` build `2` successfully on 2026-11-21; TestFlight processing and encryption declaration are complete. Build `0.1.0 (2)` is **Testing** in the internal `CoBo Demo` group, and the account holder is **Invited**. Automatic distribution is disabled; future builds must be assigned explicitly. Open the Apple TestFlight invitation on the test iPhone to install. Payments remain simulated; no external beta or App Store release was submitted.

App Store Connect: https://appstoreconnect.apple.com/apps/6837888421/testflight

Apple accepted the current SDK but warns that uploads starting April 2027 require the iOS 27 SDK / Xcode 27 or newer.
