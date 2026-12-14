import XCTest
import AuthenticationServices
@testable import CoBo

// Email + password auth against the Volcano wire contract (contracts/cobo-api.md v0.4 §2, SDK 2.3.0 OpenAPI,
// live probes of CoBo-App 2026-11-21). Uses the shared StubURLProtocol from PhotoTests.swift.

private let api = URL(string: "https://api.volcano.dev")!
private let anon = "ak-public-anon"
private let strong = "una frase larga y segura de verdad"

private func live(_ store: InMemorySessionStore = InMemorySessionStore(), delivery: Bool = false, paymentMode: PaymentMode? = .demo,
                  intent: PaymentIntent? = nil, applicationURL: URL? = nil, now: @escaping @Sendable () -> Date = { Date() }) -> LiveService {
    let c = URLSessionConfiguration.ephemeral
    c.protocolClasses = [StubURLProtocol.self]
    let s = URLSession(configuration: c)
    return LiveService(baseURL: api, applicationURL: applicationURL, anonKey: anon, session: store, http: s, photoHTTP: s,
                       authEmailDelivery: delivery, paymentMode: paymentMode, paymentIntent: intent, now: now, env: [:])
}

private func tokens(_ access: String = "access-1", refresh: String = "refresh-1", userId: String = "user-a",
                    email: String = "ana@example.com") -> String {
    #"{"access_token":"\#(access)","token_type":"bearer","expires_in":3600,"refresh_token":"\#(refresh)","user":{"id":"\#(userId)","email":"\#(email)","email_confirmed":false,"status":"active"}}"#
}

/// `providerEnvironment`: `.some(nil)` omits the field (deployed v0.5). By default a live server is production and
/// a demo server omits it, matching the deployed demo backend.
private func me(merchant: Bool, state: String = "needs_profile", email: String = "ana@example.com", bankDemo: Bool? = nil,
                paymentMode: String? = "demo", providerEnvironment: String?? = .none) -> String {
    let environment: String? = providerEnvironment ?? (paymentMode == "live" ? "production" : nil)
    let m = merchant
        ? #"{"id":"m-1","fullName":"Ana López","businessName":"Tacos Ana","phoneE164":"+525512345678","phoneVerified":false,"email":"\#(email)","emailVerified":false}"#
        : "null"
    let bank = bankDemo.map { #"{"id":"b-1","holderName":"Ana López","entity":"PERSON","clabeMasked":"•••• 7771","alias":"Tacos Ana","status":"PENDING","errorMessage":null,"demo":\#($0)}"# } ?? "null"
    let mode = (paymentMode.map { #""paymentMode":"\#($0)","demoControls":\#($0 == "demo"),"#  } ?? "")
        + (environment.map { #""providerEnvironment":"\#($0)","# } ?? "")
    return #"{"merchant":\#(m),"bankAccount":\#(bank),"activation":{"state":"\#(state)","paymentsEnabled":false,"errorMessage":null},"capabilities":{\#(mode)"phoneOtp":false,"emailPasswordAuth":true,"emailDelivery":false,"emailVerification":false,"passwordReset":false,"emailChange":false,"accountDeletion":false,"webhooks":false,"pushDelivery":false,"cancelCharge":false}}"#
}

private func catalogOK(_ call: StubURLProtocol.Call) -> StubURLProtocol.Reply? {
    if call.path.hasSuffix("/products-list/invoke") { return .http(200, #"{"products":[]}"#) }
    if call.path.hasSuffix("/sales-list/invoke") { return .http(200, #"{"sales":[],"nextCursor":null}"#) }
    return nil
}

private final class NoPush: PushPermissionRequesting {
    func currentStatus() async -> UNAuthorizationStatus { .denied }
    func request() async -> Bool { false }
}

private func freshDefaults() -> UserDefaults {
    let name = "cobo.auth.tests.\(UUID().uuidString)"
    let d = UserDefaults(suiteName: name)!
    d.removePersistentDomain(forName: name)
    return d
}

// MARK: - Password policy (client mirror of GET /auth/password-policy)

final class PasswordPolicyTests: XCTestCase {
    func testDecodesLiveCoBoAppPolicy() throws {
        let json = #"{"compromised_passwords_rejected":true,"effective_min_length":15,"max_length":128,"min_configurable_length":15,"require_lowercase":false,"require_numbers":false,"require_special_chars":false,"require_uppercase":false}"#
        let p = try JSONDecoder().decode(PasswordPolicy.self, from: Data(json.utf8))
        XCTAssertEqual(p, .volcanoDefault)
        XCTAssertEqual(p.problem("corta"), "Usa al menos 15 caracteres.")
        XCTAssertNil(p.problem(strong))
        XCTAssertEqual(p.problem(String(repeating: "a", count: 129)), "Usa como máximo 128 caracteres.")
        XCTAssertTrue(p.hint.contains("Mínimo 15"))
        XCTAssertTrue(p.hint.contains("filtradas"))
    }

    func testCountsUnicodeScalarsAfterNFC() {
        // "é" decomposed (e + U+0301) normalizes to ONE scalar, so 14 of them are still too short.
        let decomposed = String(repeating: "e\u{301}", count: 14)
        XCTAssertEqual(PasswordPolicy.length(decomposed), 14)
        XCTAssertNotNil(PasswordPolicy.volcanoDefault.problem(decomposed))
        XCTAssertNil(PasswordPolicy.volcanoDefault.problem(decomposed + "x"))
    }

    func testCharacterClassRulesWhenTheProjectEnablesThem() {
        let p = PasswordPolicy(minLength: 8, maxLength: 64, requireUppercase: true, requireNumbers: true, requireSpecialChars: true)
        XCTAssertEqual(p.problem("abcdefgh"), "Incluye una letra mayúscula (A-Z).")
        XCTAssertEqual(p.problem("Abcdefgh"), "Incluye un número (0-9).")
        XCTAssertEqual(p.problem("Abcdefg1"), "Incluye un símbolo, como ! o #.")
        XCTAssertNil(p.problem("Abcdefg1!"))
    }

    func testPolicyFetchFallsBackToDocumentedFloor() async {
        StubURLProtocol.handle { _ in .fail(.notConnectedToInternet) }
        let p = await live().passwordPolicy()
        XCTAssertEqual(p, .volcanoDefault)
        StubURLProtocol.handle { _ in .http(200, #"{"effective_min_length":20,"max_length":64}"#) }
        let q = await live().passwordPolicy()
        XCTAssertEqual(q.minLength, 20)
        let call = try? XCTUnwrap(StubURLProtocol.calls.first)
        XCTAssertEqual(call?.auth, "Bearer \(anon)", "policy uses the public anon key only")
    }
}

// MARK: - LiveService wire format

final class EmailAuthWireTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testSignUpThenSignInStoresKeychainSession() async throws {
        let store = InMemorySessionStore()
        let fixed = Date(timeIntervalSince1970: 1_800_000_000)
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signup": return .http(201, #"{"confirmation_required":false,"message":"If the account was created, you can now sign in."}"#)
            case "/auth/signin": return .http(200, tokens())
            default: return .http(404, "{}")
            }
        }
        let outcome = try await live(store, now: { fixed }).signUp(email: "  Ana@Example.COM ", password: strong)
        XCTAssertEqual(outcome, .signedIn(AuthUser(id: "user-a", email: "ana@example.com", emailConfirmed: false)))

        let signup = try XCTUnwrap(StubURLProtocol.calls(to: "/auth/signup").first)
        XCTAssertEqual(signup.auth, "Bearer \(anon)")
        XCTAssertEqual(signup.request.httpMethod, "POST")
        XCTAssertEqual(signup.json?["email"] as? String, "ana@example.com", "trimmed + lowercased")
        XCTAssertEqual(signup.json?["password"] as? String, strong)
        XCTAssertNil(signup.json?["user_metadata"], "no profile/PII in auth metadata; the profile goes to merchant-profile-upsert")
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/signin").first?.auth, "Bearer \(anon)")

        let s = try XCTUnwrap(store.load())
        XCTAssertEqual(s.accessToken, "access-1")
        XCTAssertEqual(s.refreshToken, "refresh-1")
        XCTAssertEqual(s.expiresAt, fixed.addingTimeInterval(3600))
    }

    func testConfirmationRequiredDoesNotSignIn() async throws {
        let store = InMemorySessionStore()
        StubURLProtocol.handle { _ in .http(201, #"{"confirmation_required":true,"message":"x"}"#) }
        let outcome = try await live(store).signUp(email: "ana@example.com", password: strong)
        XCTAssertEqual(outcome, .confirmationRequired)
        XCTAssertTrue(StubURLProtocol.calls(to: "/auth/signin").isEmpty)
        XCTAssertNil(store.load())
    }

    func testServerPasswordAndInputErrorsMapToSpanish() async {
        let cases: [(Int, String, ServiceError)] = [
            (400, #"{"error":"password must be at least 15 characters"}"#, .passwordRejected("Usa al menos 15 caracteres.")),
            (400, #"{"error":"password appears in a known data breach; choose a different password"}"#,
             .passwordRejected("Esta contraseña aparece en filtraciones conocidas o es muy común. Elige otra.")),
            (400, #"{"error":"invalid email format"}"#, .validation("Revisa tu correo.")),
            (403, #"{"error":"signups are disabled"}"#, .authForbidden("El registro de cuentas está cerrado por ahora.")),
            (429, #"{"error":"rate limit"}"#, .rateLimited(retryAfter: nil)),
        ]
        for (status, body, expected) in cases {
            StubURLProtocol.handle { _ in .http(status, body) }
            do { _ = try await live().signUp(email: "ana@example.com", password: "x"); XCTFail("\(status) must throw") }
            catch { XCTAssertEqual(error as? ServiceError, expected, body) }
        }
    }

    func testWrongPasswordIsInvalidCredentialsAndStoresNothing() async {
        let store = InMemorySessionStore()
        StubURLProtocol.handle { _ in .http(401, #"{"error":"invalid email or password"}"#) }
        do { _ = try await live(store).signIn(email: "ana@example.com", password: "nope"); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .invalidCredentials) }
        XCTAssertNil(store.load())
        XCTAssertEqual(ServiceError.invalidCredentials.errorDescription, "Correo o contraseña incorrectos.")
    }

    func testOfflineSignInIsNetworkNotCredentials() async {
        StubURLProtocol.handle { _ in .fail(.notConnectedToInternet) }
        do { _ = try await live().signIn(email: "ana@example.com", password: strong); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .network) }
    }

    func testLogoutRevokesRefreshTokenWithAnonKeyAndAlwaysClears() async throws {
        let store = InMemorySessionStore(AuthSession(accessToken: "access-1", refreshToken: "refresh-1", expiresAt: nil))
        StubURLProtocol.handle { _ in .http(204, "") }
        await live(store).logout()
        let call = try XCTUnwrap(StubURLProtocol.calls(to: "/auth/logout").first)
        XCTAssertEqual(call.auth, "Bearer \(anon)", "SDK 2.3.0 authLogout: anon key, not the access token")
        XCTAssertEqual(call.json?["refresh_token"] as? String, "refresh-1")
        XCTAssertNil(store.load())

        let offline = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { _ in .fail(.notConnectedToInternet) }
        await live(offline).logout()
        XCTAssertNil(offline.load(), "a dead network never keeps the merchant signed in")
    }

    func testExpiredAccessTokenIsRefreshedBeforeTheCallAndRotated() async throws {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        let store = InMemorySessionStore(AuthSession(accessToken: "old", refreshToken: "refresh-1", expiresAt: t0.addingTimeInterval(30)))
        StubURLProtocol.handle { call in
            if call.path == "/auth/refresh" { return .http(200, tokens("new", refresh: "refresh-2")) }
            if call.path.hasSuffix("/merchant-me/invoke") {
                return call.auth == "Bearer new" ? .http(200, me(merchant: false)) : .http(401, #"{"error":"expired"}"#)
            }
            return .http(404, "{}")
        }
        let m = try await live(store, now: { t0 }).currentMerchant()
        XCTAssertNil(m)
        XCTAssertEqual(StubURLProtocol.calls.map(\.path), ["/auth/refresh", "/functions/merchant-me/invoke"],
                       "proactive refresh, then exactly one call with the new token")
        let refresh = try XCTUnwrap(StubURLProtocol.calls(to: "/auth/refresh").first)
        XCTAssertEqual(refresh.auth, "Bearer \(anon)")
        XCTAssertEqual(refresh.json?["refresh_token"] as? String, "refresh-1")
        XCTAssertEqual(store.load()?.refreshToken, "refresh-2", "always keep the newest refresh token")
    }

    func testApplicationUsesAWSWhileRefreshStaysOnVolcano() async throws {
        let store = InMemorySessionStore(AuthSession(accessToken: "expired", refreshToken: "refresh-1", expiresAt: .distantPast))
        StubURLProtocol.handle { call in
            if call.request.url?.host == "api.volcano.dev" && call.path == "/auth/refresh" {
                return .http(200, tokens("fresh"))
            }
            if call.request.url?.host == "demo.example.org" && call.path == "/api/functions/merchant-me/invoke"
                && call.auth == "Bearer fresh" {
                return .http(200, me(merchant: false))
            }
            return .http(404, "{}")
        }
        let service = live(store, applicationURL: URL(string: "https://demo.example.org/api")!)
        let merchant = try await service.currentMerchant()
        XCTAssertNil(merchant)
        XCTAssertEqual(StubURLProtocol.calls.count, 2)
    }

    func testRevokedRefreshSignsOutButTransientFailureKeepsSession() async {
        let store = InMemorySessionStore(AuthSession(accessToken: "old", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { call in
            call.path == "/auth/refresh" ? .http(401, #"{"error":"invalid refresh token"}"#) : .http(401, #"{"error":"jwt expired"}"#)
        }
        do { _ = try await live(store).currentMerchant(); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .unauthorized) }
        XCTAssertNil(store.load())

        let kept = InMemorySessionStore(AuthSession(accessToken: "old", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { call in
            call.path == "/auth/refresh" ? .http(502, "bad gateway") : .http(401, #"{"error":"jwt expired"}"#)
        }
        do { _ = try await live(kept).currentMerchant(); XCTFail() } catch {}
        XCTAssertNotNil(kept.load(), "a 5xx on refresh is transient: do not sign the merchant out")
    }

    func testRecoveryWireAndInvalidToken() async throws {
        StubURLProtocol.handle { _ in .http(200, #"{"message":"If the email exists, a password reset link has been sent"}"#) }
        try await live().requestPasswordReset(email: " Ana@Example.com")
        XCTAssertEqual(StubURLProtocol.calls.first?.json?["email"] as? String, "ana@example.com")
        XCTAssertEqual(StubURLProtocol.calls.first?.auth, "Bearer \(anon)")

        StubURLProtocol.handle { _ in .http(401, #"{"error":"invalid or expired recovery token"}"#) }
        do { try await live().resetPassword(token: " bogus ", newPassword: strong); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .recoveryTokenInvalid) }
        let call = try XCTUnwrap(StubURLProtocol.calls.first)
        XCTAssertEqual(call.json?["token"] as? String, "bogus")
        XCTAssertEqual(call.json?["new_password"] as? String, strong)
    }

    func testNoEmailIsRequestedWhenDeliveryIsOff() async {
        let store = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { _ in .http(200, "{}") }
        do { try await live(store, delivery: false).resendEmailVerification(); XCTFail() }
        catch { if case .notConfigured = error as? ServiceError {} else { XCTFail("\(error)") } }
        XCTAssertTrue(StubURLProtocol.calls.isEmpty, "never pretend a confirmation email went out")
    }

    func testAuthUserUnwrapsUserEnvelope() async throws {
        let store = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { _ in .http(200, #"{"user":{"id":"u1","email":"ana@example.com","email_confirmed":true,"status":"active"}}"#) }
        let u = try await live(store).authUser()
        XCTAssertEqual(u, AuthUser(id: "u1", email: "ana@example.com", emailConfirmed: true))
        XCTAssertEqual(StubURLProtocol.calls.first?.auth, "Bearer a")
    }

    func testCapabilitiesDecodeOldAndNewShapes() throws {
        let old = try JSONDecoder().decode(Capabilities.self, from: Data(#"{"phoneOtp":false,"webhooks":true,"pushDelivery":false,"cancelCharge":false}"#.utf8))
        XCTAssertTrue(old.webhooks); XCTAssertFalse(old.emailDelivery); XCTAssertNil(old.paymentMode)
        let new = try JSONDecoder().decode(Capabilities.self, from: Data(#"{"paymentMode":"DEMO","demoControls":true,"emailPasswordAuth":true,"passwordReset":false}"#.utf8))
        XCTAssertEqual(new.paymentMode, "demo"); XCTAssertTrue(new.demoControls); XCTAssertTrue(new.emailPasswordAuth)
    }

    func testFactoryRejectsServiceKeysAndReadsPublicFlags() {
        let sk = ServiceFactory.make(config: .init(mode: "live", baseURL: api, anonKey: "sk-secret"), demoStore: .memory)
        guard case .misconfigured = sk else { return XCTFail("a service key must never be accepted by the app") }
        let cfg = ServiceFactory.config(bundle: Bundle(for: Self.self), env: [
            "COBO_SERVICE_MODE": "live", "COBO_API_BASE_URL": "https://api.volcano.dev", "COBO_VOLCANO_ANON_KEY": anon,
            "COBO_AUTH_EMAIL_DELIVERY": "off", "COBO_BACKEND_ENV": "demo"])
        XCTAssertFalse(cfg.authEmailDelivery); XCTAssertTrue(cfg.paymentMode == .demo)
        guard case .live(let l) = ServiceFactory.make(config: cfg, demoStore: .memory) else { return XCTFail() }
        XCTAssertEqual(l.authMethod, .emailPassword)
        XCTAssertTrue(l.paymentMode == .demo)
        XCTAssertEqual(DemoService(store: .memory).authMethod, .emailPassword, "v2: no phone + code flow anywhere")
    }
}

// MARK: - AppModel live flow (routing is server-authoritative)

@MainActor
final class EmailAuthFlowTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    private func model(_ service: LiveService, defaults: UserDefaults = freshDefaults()) -> AppModel {
        AppModel(setup: .live(service), haptics: RecordingHaptics(), push: NoPush(), defaults: defaults,
                 photoCache: ProductPhotoCache(diskRoot: nil))
    }

    func testLiveSignupCreatesAccountThenBusinessThenOptionalActivation() async throws {
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/password-policy": return .http(200, #"{"effective_min_length":15,"max_length":128}"#)
            case "/auth/signup": return .http(201, #"{"confirmation_required":false,"message":"x"}"#)
            case "/auth/signin": return .http(200, tokens())
            case "/functions/merchant-me/invoke": return .http(200, me(merchant: false))
            case "/functions/merchant-profile-upsert/invoke": return .http(200, me(merchant: true, state: "needs_bank_account"))
            default: return catalogOK(call) ?? .http(404, "{}")
            }
        }
        let app = model(live(InMemorySessionStore()))
        app.beginSignup()
        XCTAssertEqual(app.route, .onboarding)
        XCTAssertEqual(app.onboardingPath, [.signupDetails])
        XCTAssertTrue(app.usesEmailPassword)
        app.signup = SignupForm(name: "Ana López", business: "", email: "Ana@Example.com")
        app.signupPassword = "corta"
        XCTAssertFalse(app.signupReady, "password policy gates the CTA")
        app.signupPassword = strong
        XCTAssertTrue(app.signupReady)

        try await app.createAccountWithEmail()
        XCTAssertTrue(app.signupPassword.isEmpty, "password never kept after use")
        // Paper c-qw08a4 / c-z630ve: no Tu negocio, no Activar cobros. Profile saved, then 05 with "Lo haré después".
        XCTAssertEqual(app.onboardingPath, [.bankAccount], "Unconfigured Shopify preserves standalone onboarding")
        XCTAssertTrue(app.activationFirstRun)
        XCTAssertFalse(app.profileOnly)
        XCTAssertEqual(app.merchant?.activation, .needsBankAccount)
        XCTAssertFalse(app.merchant?.emailVerified ?? true)
        let upsert = try XCTUnwrap(StubURLProtocol.calls(to: "/merchant-profile-upsert/invoke").first)
        XCTAssertEqual(upsert.auth, "Bearer access-1", "profile is saved with the merchant's own token")
        XCTAssertFalse(upsert.payload?.keys.contains("phoneE164") ?? true, "no phone key at all: never fabricated or empty")
        XCTAssertEqual(upsert.payload?["fullName"] as? String, "Ana López")
        XCTAssertEqual(upsert.payload?["businessName"] as? String, "Tienda de Ana", "default display name")
        XCTAssertTrue(app.bank.holder.isEmpty, "the legal holder is typed at 05, never the display or account name")
        XCTAssertEqual(upsert.payload?["email"] as? String, "ana@example.com", "the account email, never another")

        app.skipActivation()
        XCTAssertEqual(app.route, .main, "Lo haré después → Caja")
        XCTAssertEqual(app.activationBanner, .notStarted)
        XCTAssertFalse(app.paymentsEnabled, "products only; charging disabled")
        XCTAssertNil(upsert.payload?["phoneVerified"])
        XCTAssertTrue(StubURLProtocol.calls.allSatisfy { !$0.path.contains("otp") }, "no SMS/OTP call in live")
        XCTAssertNil(app.savedSignupDraft(), "draft removed once the server has the profile")
    }

    func testExistingEmailOnSignupSaysSignInWithoutRevealingMore() async {
        StubURLProtocol.handle { call in
            call.path == "/auth/signup" ? .http(201, #"{"confirmation_required":false,"message":"x"}"#)
                                        : .http(401, #"{"error":"invalid email or password"}"#)
        }
        let app = model(live(InMemorySessionStore()))
        app.beginSignup()
        app.signup = SignupForm(name: "Ana", business: "Tacos", email: "ana@example.com")
        app.signupPassword = strong
        do { try await app.createAccountWithEmail(); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .validation("Ya existe una cuenta con este correo. Inicia sesión.")) }
        XCTAssertEqual(app.onboardingPath, [.signupDetails], "never navigates forward without server confirmation")
    }

    func testRetryAfterProfileFailureDoesNotSignUpAgain() async throws {
        var upsertAttempts = 0
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signup": return .http(201, #"{"confirmation_required":false,"message":"x"}"#)
            case "/auth/signin": return .http(200, tokens())
            case "/functions/merchant-profile-upsert/invoke":
                upsertAttempts += 1
                return upsertAttempts == 1 ? .fail(.timedOut) : .http(200, me(merchant: true, state: "needs_bank_account"))
            case "/functions/merchant-me/invoke": return .http(200, me(merchant: false))
            default: return catalogOK(call) ?? .http(404, "{}")
            }
        }
        let app = model(live(InMemorySessionStore()))
        app.beginSignup()
        app.signup = SignupForm(name: "Ana", business: "Tacos Ana", email: "ana@example.com")
        app.signupPassword = strong
        do { try await app.createAccountWithEmail(); XCTFail() } catch { XCTAssertEqual(error as? ServiceError, .network) }
        XCTAssertTrue(app.profileOnly, "account exists now: a retry never asks for a password")
        try await app.createAccountWithEmail()
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/signup").count, 1, "the account is created once")
        XCTAssertEqual(app.onboardingPath.last, .bankAccount)
    }

    func testLoginResumesFromServerState() async throws {
        for (state, hasMerchant, expectRoute, expectPath) in [
            ("needs_profile", false, AppRoute.onboarding, [OnboardingStep.business]),
            ("needs_bank_account", true, .main, []),   // v2: activation is optional; Caja shows the 04 banner
            ("pending", true, .main, []),
        ] {
            StubURLProtocol.handle { call in
                switch call.path {
                case "/auth/signin": return .http(200, tokens())
                case "/auth/user": return .http(200, #"{"user":{"id":"user-a","email":"ana@example.com","email_confirmed":false,"status":"active"}}"#)
                case "/functions/merchant-me/invoke": return .http(200, me(merchant: hasMerchant, state: state, bankDemo: state == "pending" ? true : nil))
                default: return catalogOK(call) ?? .http(404, "{}")
                }
            }
            let app = model(live(InMemorySessionStore()))
            app.beginLogin()
            app.loginEmail = "ana@example.com"; app.loginPassword = strong
            try await app.logInWithEmail()
            XCTAssertEqual(app.route, expectRoute, state)
            XCTAssertEqual(app.onboardingPath, expectPath, state)
            XCTAssertTrue(app.loginPassword.isEmpty)
            if !hasMerchant {
                XCTAssertTrue(app.profileOnly, "signed in: only the profile is asked for")
                XCTAssertEqual(app.signup.email, "ana@example.com", "authoritative account email")
            }
        }
    }

    func testColdLaunchWithSessionAndNoProfileReadsAccountEmail() async {
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/user": return .http(200, #"{"user":{"id":"user-a","email":"ana@example.com","email_confirmed":false,"status":"active"}}"#)
            case "/functions/merchant-me/invoke": return .http(200, me(merchant: false))
            default: return .http(404, "{}")
            }
        }
        let app = model(live(InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))))
        await app.launch()
        XCTAssertEqual(app.onboardingPath, [.business])
        XCTAssertTrue(app.profileOnly)
        XCTAssertEqual(app.signup.email, "ana@example.com")
    }

    func testSignOutThenOtherAccountNeverSeesPreviousDraftOrForm() async throws {
        let defaults = freshDefaults()
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signup": return .http(201, #"{"confirmation_required":false,"message":"x"}"#)
            case "/auth/signin":
                let isB = (call.json?["email"] as? String) == "beto@example.com"
                return .http(200, isB ? tokens("access-b", userId: "user-b", email: "beto@example.com") : tokens())
            case "/auth/user":
                return .http(200, #"{"user":{"id":"user-b","email":"beto@example.com","email_confirmed":false,"status":"active"}}"#)
            case "/functions/merchant-profile-upsert/invoke": return .fail(.timedOut) // A is interrupted
            case "/functions/merchant-me/invoke": return .http(200, me(merchant: false))
            case "/auth/logout": return .http(204, "")
            default: return .http(404, "{}")
            }
        }
        let app = model(live(InMemorySessionStore()), defaults: defaults)
        app.beginSignup()
        app.signup = SignupForm(name: "Ana", business: "Tacos Ana", email: "ana@example.com")
        app.signupPassword = strong
        _ = try? await app.createAccountWithEmail()
        _ = try? await app.saveBusiness() // A is interrupted at 02
        XCTAssertEqual(app.savedSignupDraft()?.ownerId, "user-a")

        await app.signOut()
        XCTAssertTrue(app.signup.isEmpty, "sign-out wipes the form")
        XCTAssertEqual(app.route, .welcome)

        app.beginLogin()
        app.loginEmail = "beto@example.com"; app.loginPassword = strong
        try await app.logInWithEmail()
        XCTAssertEqual(app.signup.email, "beto@example.com")
        XCTAssertTrue(app.signup.business.isEmpty, "B never sees A's business")
        XCTAssertNil(app.savedSignupDraft())
    }

    func testForgotPasswordIsHonestWithoutEmailDelivery() async {
        StubURLProtocol.handle { _ in .http(200, #"{"message":"If the email exists, a password reset link has been sent"}"#) }
        let app = model(live(InMemorySessionStore(), delivery: false))
        XCTAssertFalse(app.passwordResetAvailable)
        do { try await app.requestPasswordReset(email: "ana@example.com"); XCTFail() }
        catch { if case .notConfigured = error as? ServiceError {} else { XCTFail("\(error)") } }
        XCTAssertTrue(StubURLProtocol.calls.isEmpty, "no forgot-password call when nothing would be delivered")
        XCTAssertFalse(app.emailVerificationAvailable)
        XCTAssertFalse(app.emailChangeAvailable)
    }

    func testCloudDemoIsLabelledAndSimulatesThroughDemoControls() async throws {
        let sale = #"{"sale":{"id":"s-1","number":1,"kind":"quick","status":"awaiting_payment","totalCents":18500,"concept":null,"items":[],"charge":{"qrString":"DEMO-NOT-PAYABLE:DEMOQR1","expiresAt":null,"failureReason":null},"paidAt":null,"paymentIssues":[],"createdAt":"2026-11-21T18:00:00Z","demo":true}}"#
        let paid = sale.replacingOccurrences(of: "awaiting_payment", with: "paid").replacingOccurrences(of: #""paidAt":null"#, with: #""paidAt":"2026-11-21T18:01:00Z""#)
        var simulated = false
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/user": return .http(200, #"{"user":{"id":"user-a","email":"ana@example.com","email_confirmed":false,"status":"active"}}"#)
            case "/functions/merchant-me/invoke": return .http(200, me(merchant: true, state: "active", bankDemo: true))
            case "/functions/demo-controls/invoke":
                simulated = true
                return .http(200, #"{"demo":true,"simulated":true,"amountCents":18500,"sale":\#(sale.dropFirst(8).dropLast())}"#)
            case "/functions/sales-get/invoke": return .http(200, simulated ? paid : sale)
            default: return catalogOK(call) ?? .http(404, "{}")
            }
        }
        let haptics = RecordingHaptics()
        let app = AppModel(setup: .live(live(InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil)))),
                           haptics: haptics, push: NoPush(), defaults: freshDefaults(), photoCache: ProductPhotoCache(diskRoot: nil))
        await app.refreshMerchant()
        XCTAssertFalse(app.isDemo, "not the local fixture")
        XCTAssertTrue(app.isCloudDemo, "paymentMode demo: real backend, not real money")
        XCTAssertTrue(app.cloudDemoControlsAvailable)

        let s = try JSONDecoder.cobo.decode([String: LiveService.SaleDTO].self, from: Data(sale.utf8))["sale"]!.domain
        app.charge = ActiveCharge(sale: s, origin: .quick)
        await app.demoSimulatePayment()
        let control = try XCTUnwrap(StubURLProtocol.calls(to: "/demo-controls/invoke").first)
        XCTAssertEqual(control.payload?["action"] as? String, "simulate_payment")
        XCTAssertEqual(control.payload?["saleId"] as? String, "s-1")
        XCTAssertEqual(app.charge?.sale.status, .paid, "paid only via the sales-get read-back")
        XCTAssertTrue(app.charge?.sale.isDemo ?? false, "the paid screen keeps the demo label")
        XCTAssertEqual(haptics.events.filter { $0 == .paymentConfirmed }.count, 1)
    }

    func testLiveModePaymentModeIsNotCloudDemo() async {
        StubURLProtocol.handle { call in
            switch call.path {
            case "/functions/merchant-me/invoke": return .http(200, me(merchant: true, state: "active", bankDemo: false, paymentMode: "live"))
            default: return catalogOK(call) ?? .http(404, "{}")
            }
        }
        let app = model(live(InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil)), paymentMode: .demo))
        await app.refreshMerchant()
        XCTAssertFalse(app.isCloudDemo, "the server's paymentMode outranks the build label")
        XCTAssertFalse(app.cloudDemoControlsAvailable)
    }

    func testCloudDemoBuildBlocksBankAndChargeWritesInLiveMode() async {
        StubURLProtocol.handle { call in
            if call.path.hasSuffix("/merchant-me/invoke") {
                return .http(200, me(merchant: true, state: "active", paymentMode: "live"))
            }
            return .http(404, "{}")
        }
        let service = live(InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil)), paymentMode: .demo)
        let reason = ServiceError.notConfigured("El modo de cobro del servidor no coincide con esta versión.")
        do {
            _ = try await service.submitBankAccount(holderName: "Ana López", clabe: "002010077777777771",
                                                    entity: .person, idempotencyKey: "bank", acknowledgeUnknownPrevious: false)
            XCTFail("A demo candidate cannot submit to the live provider")
        } catch { XCTAssertEqual(error as? ServiceError, reason) }
        do {
            _ = try await service.createSale(SaleRequest(idempotencyKey: "sale", items: [], amountCents: 100, concept: nil))
            XCTFail("A demo candidate cannot start a live charge")
        } catch { XCTAssertEqual(error as? ServiceError, reason) }
        XCTAssertTrue(StubURLProtocol.calls(to: "/bank-account-submit/invoke").isEmpty)
        XCTAssertTrue(StubURLProtocol.calls(to: "/sales-create/invoke").isEmpty)
    }

    // QA/design regressions (A1 review, coordinator 2026-11-21)

    func testSimulationFailsClosedWithoutCurrentBackendPermission() async {
        let sale = Sale(id: "s-1", number: 1, totalCents: 100, status: .awaitingPayment, source: .quick, concept: nil, items: [],
                        qr: ChargeQR(qrString: "DEMO-NOT-PAYABLE:DEMOQR1", expiresAt: nil), createdAt: Date(), paidAt: nil,
                        paymentIssues: [], isDemo: true)
        for (mode, label) in [(nil as String?, "deployed backend without capability fields"), ("live", "historical demo record, live mode now"),
                              ("unconfigured", "payments unconfigured")] {
            StubURLProtocol.handle { call in
                call.path.hasSuffix("/merchant-me/invoke")
                    ? .http(200, me(merchant: true, state: "active", bankDemo: true, paymentMode: mode)) : (catalogOK(call) ?? .http(404, "{}"))
            }
            let app = model(live(InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil)), paymentMode: .demo))
            await app.refreshMerchant()
            XCTAssertFalse(app.canSimulatePayment(sale), label)
            XCTAssertFalse(app.cloudDemoControlsAvailable, label)
            XCTAssertEqual(app.isCloudDemo, mode == nil, "\(label): the badge follows the current environment")
            app.charge = ActiveCharge(sale: sale, origin: .quick)
            await app.demoSimulatePayment()
            await app.demoSetBank(.active)
            XCTAssertTrue(StubURLProtocol.calls(to: "/demo-controls/invoke").isEmpty, "\(label): no demo-controls call")
        }
        // Local fixture keeps its own explicit allowance.
        let local = AppModel(setup: .demo(DemoService(store: .memory)), haptics: RecordingHaptics(), push: NoPush(),
                             defaults: freshDefaults(), photoCache: ProductPhotoCache(diskRoot: nil))
        XCTAssertTrue(local.canSimulatePayment(sale))
        XCTAssertFalse(local.canSimulatePayment(Sale(id: "x", number: 1, totalCents: 1, status: .awaitingPayment, source: .quick,
                                                     concept: nil, items: [], qr: nil, createdAt: Date(), paidAt: nil,
                                                     paymentIssues: [], isDemo: false)))
    }

    func testActivationNoticeOnlyNamesChannelsThatExist() async {
        StubURLProtocol.handle { call in
            call.path.hasSuffix("/merchant-me/invoke") ? .http(200, me(merchant: true, state: "pending", bankDemo: true)) : (catalogOK(call) ?? .http(404, "{}"))
        }
        let app = model(live(InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))))
        XCTAssertFalse(app.activationNoticeLine.contains("SMS"))
        await app.refreshMerchant()
        XCTAssertEqual(app.activationNoticeLine, "Verás el estado en Caja.")
        XCTAssertFalse(app.activationNoticeLine.contains("correo"))
        XCTAssertFalse(app.emailVerificationAvailable, "no verification prompt while delivery is off")
    }

    func testSignedInWithoutProfileNeverAsksForAPasswordAgain() async throws {
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signin": return .http(200, tokens())
            case "/auth/user": return .http(200, #"{"user":{"id":"user-a","email":"ana@example.com","email_confirmed":false,"status":"active"}}"#)
            case "/functions/merchant-me/invoke": return .http(200, me(merchant: false))
            default: return .http(404, "{}")
            }
        }
        let app = model(live(InMemorySessionStore()))
        app.loginEmail = "ana@example.com"; app.loginPassword = strong
        try await app.logInWithEmail()
        app.route = .welcome            // e.g. any path back to Welcome while the session is alive
        app.beginSignup()
        XCTAssertTrue(app.profileOnly, "Crear cuenta with a live session resumes the profile")
        XCTAssertEqual(app.signup.email, "ana@example.com")
        XCTAssertEqual(app.onboardingPath, [.business])
        XCTAssertEqual(app.progress(.bankAccount), 1, "v2 activation lane: 2 segments")
        XCTAssertEqual(app.progress(.review), 2)
    }

    func testSignupWithExistingAccountResumesStoredProfileWithoutOverwrite() async throws {
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signup": return .http(201, #"{"confirmation_required":false,"message":"x"}"#) // same for existing emails
            case "/auth/signin": return .http(200, tokens())
            case "/functions/merchant-me/invoke": return .http(200, me(merchant: true, state: "pending", bankDemo: true))
            default: return catalogOK(call) ?? .http(404, "{}")
            }
        }
        let app = model(live(InMemorySessionStore()))
        app.beginSignup()
        app.signup = SignupForm(name: "Otro Nombre", business: "Otro Negocio", email: "ana@example.com")
        app.signupPassword = strong
        try await app.createAccountWithEmail()
        XCTAssertTrue(StubURLProtocol.calls(to: "/merchant-profile-upsert/invoke").isEmpty, "stored profile is never overwritten")
        XCTAssertEqual(app.merchant?.businessName, "Tacos Ana")
        XCTAssertEqual(app.route, .main, "resumes at its server activation state, no bank re-onboarding")
        XCTAssertTrue(app.signup.isEmpty)
    }

    func testChargingNeedsAKnownPaymentMode() async {
        for (mode, expected) in [(nil as String?, false), ("unconfigured", false), ("demo", true), ("live", false)] {
            StubURLProtocol.handle { call in
                if call.path.hasSuffix("/merchant-me/invoke") {
                    let body = me(merchant: true, state: "active", bankDemo: true, paymentMode: mode)
                        .replacingOccurrences(of: #""paymentsEnabled":false"#, with: #""paymentsEnabled":true"#)
                    return .http(200, body)
                }
                return catalogOK(call) ?? .http(404, "{}")
            }
            let app = model(live(InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))))
            await app.refreshMerchant()
            XCTAssertEqual(app.paymentsEnabled, expected, "paymentMode \(mode ?? "missing")")
        }
    }
}

@MainActor
final class PaymentIntentTests: XCTestCase {
    private let sale = #"{"sale":{"id":"s-1","number":1,"kind":"itemized","status":"creation_unknown","totalCents":100,"items":[],"createdAt":"2026-11-21T18:00:00Z","demo":false}}"#
    private var directory: URL { FileManager.default.temporaryDirectory.appending(path: UUID().uuidString) }

    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    private func session() -> InMemorySessionStore {
        InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
    }

    func testOnlyMatchingExplicitModeWritesBankAndSale() async throws {
        for mode in [PaymentMode.demo, .live] {
            for server in ["demo", "live", "unconfigured"] {
                let service = live(session(), paymentMode: mode)
                let body = me(merchant: true, state: "active", paymentMode: server)
                let reply = sale.replacingOccurrences(of: #""demo":false"#, with: #""demo":\#(mode == .demo)"#)
                StubURLProtocol.handle { call in
                    if call.path.hasSuffix("/sales-create/invoke") { return .http(200, reply) }
                    return .http(200, body)
                }
                let bank = try? await service.submitBankAccount(holderName: "Fixture", clabe: "012180015826225713", entity: .person,
                                                                idempotencyKey: "original-bank", acknowledgeUnknownPrevious: false)
                let charge = try? await service.createSale(SaleRequest(idempotencyKey: "original-sale", items: [], amountCents: 100))
                let permitted = mode.rawValue == server
                XCTAssertEqual(bank != nil, permitted)
                XCTAssertEqual(charge != nil, permitted)
                XCTAssertEqual(StubURLProtocol.calls(to: "/merchant-me/invoke").count, 2)
                for path in ["/bank-account-submit/invoke", "/sales-create/invoke"] {
                    let writes = StubURLProtocol.calls(to: path)
                    XCTAssertEqual(writes.count, permitted ? 1 : 0)
                    if permitted { XCTAssertEqual(writes.first?.payload?["expectedPaymentMode"] as? String, mode.rawValue) }
                }
            }
        }
        StubURLProtocol.handle { _ in .http(500, "{}") }
        let unset = live(session(), paymentMode: nil)
        _ = try? await unset.createSale(SaleRequest(idempotencyKey: "unset", items: [], amountCents: 100))
        XCTAssertTrue(StubURLProtocol.calls.isEmpty)
    }

    func testChangedServerModeIsCheckedAgainBeforeEveryWrite() async throws {
        let service = live(session(), paymentMode: .live)
        var serverMode = "live"
        StubURLProtocol.handle { call in
            if call.path.hasSuffix("/merchant-me/invoke") {
                return .http(200, me(merchant: true, state: "active", paymentMode: serverMode))
            }
            return .http(500, "{}")
        }
        _ = try await service.currentMerchant()
        serverMode = "demo"
        _ = try? await service.submitBankAccount(holderName: "Fixture", clabe: "012180015826225713", entity: .person,
                                                 idempotencyKey: "bank", acknowledgeUnknownPrevious: false)
        _ = try? await service.createSale(SaleRequest(idempotencyKey: "sale", items: [], amountCents: 100))
        XCTAssertEqual(StubURLProtocol.calls.count, 3)
        XCTAssertTrue(StubURLProtocol.calls.allSatisfy { $0.path.hasSuffix("/merchant-me/invoke") })
    }

    func testCollectedTotalsSeparateDemoFromLiveHistory() throws {
        let dto = try JSONDecoder.cobo.decode([String: LiveService.SaleDTO].self, from: Data(sale.utf8))
        var real = try XCTUnwrap(dto["sale"]).domain
        real.status = .paid
        var demo = real
        demo.isDemo = true
        demo.totalCents = 9900
        var unresolved = real
        unresolved.status = .creationUnknown
        let history = [demo, unresolved, real]
        XCTAssertEqual(VentasView.collectedCents(history, demo: false) { _ in true }, 100)
        XCTAssertEqual(VentasView.collectedCents(history, demo: true) { _ in true }, 9900)
        XCTAssertEqual(VentasView.collectedCents(history, demo: false) { _ in false }, 0)
    }

    func testLostResponseAndRelaunchRecoverOriginalItemizedIntentOnly() async throws {
        let files = directory
        defer { try? FileManager.default.removeItem(at: files) }
        var loseResponse = true
        let unknown = sale
        var status = "creation_unknown"
        let active = me(merchant: true, state: "active", paymentMode: "live")
            .replacingOccurrences(of: #""paymentsEnabled":false"#, with: #""paymentsEnabled":true"#)
        StubURLProtocol.handle { call in
            switch call.path {
            case "/functions/merchant-me/invoke": return .http(200, active)
            case "/functions/sales-create/invoke": return loseResponse ? .fail(.timedOut) : .http(200, unknown)
            case "/functions/sales-get/invoke": return .http(200, unknown.replacingOccurrences(of: "creation_unknown", with: status))
            default: return catalogOK(call) ?? .http(404, "{}")
            }
        }
        func launch() async -> AppModel {
            let app = AppModel(setup: .live(live(session(), paymentMode: .live)), haptics: RecordingHaptics(),
                               defaults: freshDefaults(), photoCache: ProductPhotoCache(diskRoot: nil), chargeDirectory: files)
            await app.launch()
            return app
        }
        let first = await launch()
        let request = SaleRequest(idempotencyKey: "original", items: [SaleItem(productId: "p", name: "Fixture", unitPriceCents: 100, quantity: 1)])
        async let firstTap: Void? = try? first.startCharge(request, origin: .cart)
        async let doubleTap: Void? = try? first.startCharge(request, origin: .cart)
        _ = await (firstTap, doubleTap)
        XCTAssertEqual(StubURLProtocol.calls(to: "/sales-create/invoke").count, 1)
        XCTAssertNil(first.charge)
        loseResponse = false
        let restored = await launch()
        XCTAssertEqual(restored.pendingLiveCharge?.request, request)
        let different = SaleRequest(idempotencyKey: "different", items: [], amountCents: 9900)
        _ = try? await restored.startCharge(different, origin: .quick)
        XCTAssertEqual(StubURLProtocol.calls(to: "/sales-create/invoke").count, 1)
        try await restored.resumePendingCharge()
        let writes = StubURLProtocol.calls(to: "/sales-create/invoke")
        XCTAssertEqual(writes.count, 2)
        XCTAssertEqual(writes[0].payload as NSDictionary?, writes[1].payload as NSDictionary?)
        XCTAssertEqual(restored.charge?.sale.status, .creationUnknown)
        restored.leaveCharge()
        let known = await launch()
        XCTAssertEqual(known.pendingLiveCharge?.saleId, "s-1")
        try await known.resumePendingCharge()
        XCTAssertEqual(known.charge?.sale.status, .creationUnknown)
        status = "paid"
        await known.pollOnce(saleId: "s-1")
        XCTAssertNil(known.pendingLiveCharge)
        XCTAssertEqual(known.charge?.sale.status, .paid)
        XCTAssertEqual(StubURLProtocol.calls(to: "/sales-create/invoke").count, 2)
        XCTAssertEqual(StubURLProtocol.calls(to: "/sales-get/invoke").count, 2)
        known.leaveCharge()
    }
}


// MARK: - Provider environment (contract "Provider environment"): sandbox vs production share paymentMode "live".

final class ProviderEnvironmentDecodingTests: XCTestCase {
    private func caps(_ json: String) throws -> Capabilities {
        try JSONDecoder().decode(Capabilities.self, from: Data(json.utf8))
    }

    func testAbsentFieldIsUnknownNeverProduction() throws {
        let legacy = try caps(#"{"paymentMode":"demo","demoControls":true}"#)
        XCTAssertNil(legacy.providerEnvironment); XCTAssertNil(legacy.environment); XCTAssertFalse(legacy.isRealMoney)
        let liveNoEnv = try caps(#"{"paymentMode":"live"}"#)
        XCTAssertNil(liveNoEnv.environment)
        XCTAssertFalse(liveNoEnv.isRealMoney, "live without providerEnvironment is never treated as real money")
    }

    func testRecognizedUnknownAndMalformedValues() throws {
        XCTAssertEqual(try caps(#"{"providerEnvironment":"SANDBOX"}"#).environment, .sandbox)
        XCTAssertEqual(try caps(#"{"providerEnvironment":"production"}"#).environment, .production)
        XCTAssertEqual(try caps(#"{"providerEnvironment":"unconfigured"}"#).environment, .unconfigured)
        let staging = try caps(#"{"providerEnvironment":"staging"}"#)
        XCTAssertEqual(staging.providerEnvironment, "staging"); XCTAssertNil(staging.environment)
        for raw in [#"{"providerEnvironment":null}"#, #"{"providerEnvironment":5}"#, #"{"providerEnvironment":{"x":1}}"#] {
            let c = try caps(raw)
            XCTAssertNotNil(c.providerEnvironment, "present-but-malformed is unknown, not absent: \(raw)")
            XCTAssertNil(c.environment)
        }
        XCTAssertTrue(try caps(#"{"paymentMode":"live","providerEnvironment":"production"}"#).isRealMoney)
        XCTAssertFalse(try caps(#"{"paymentMode":"live","providerEnvironment":"sandbox"}"#).isRealMoney)
        XCTAssertFalse(try caps(#"{"paymentMode":"demo","providerEnvironment":"production"}"#).isRealMoney)
    }

    func testBuildIntentNeedsAnExplicitValue() {
        XCTAssertEqual(PaymentIntent(buildValue: "demo"), .demo)
        XCTAssertEqual(PaymentIntent(buildValue: " Sandbox "), .sandbox)
        XCTAssertEqual(PaymentIntent(buildValue: "live"), .production)
        XCTAssertEqual(PaymentIntent(buildValue: "production"), .production)
        for value in ["", "prod", "staging", "$(COBO_BACKEND_ENV)"] { XCTAssertNil(PaymentIntent(buildValue: value), value) }
        XCTAssertEqual(PaymentIntent.sandbox.paymentMode, .live)
        let bundle = Bundle(for: Self.self)
        let sandbox = ServiceFactory.config(bundle: bundle, env: ["COBO_BACKEND_ENV": "sandbox"])
        XCTAssertEqual(sandbox.paymentIntent, .sandbox); XCTAssertEqual(sandbox.paymentMode, .live)
        XCTAssertEqual(ServiceFactory.config(bundle: bundle, env: ["COBO_BACKEND_ENV": "live"]).paymentIntent, .production)
        XCTAssertNil(ServiceFactory.config(bundle: bundle, env: [:]).paymentIntent)
        let cfg = ServiceFactory.config(bundle: bundle, env: ["COBO_SERVICE_MODE": "live", "COBO_API_BASE_URL": api.absoluteString,
                                                              "COBO_VOLCANO_ANON_KEY": anon, "COBO_BACKEND_ENV": "sandbox"])
        guard case .live(let service) = ServiceFactory.make(config: cfg, demoStore: .memory) else { return XCTFail() }
        XCTAssertEqual(service.paymentIntent, .sandbox); XCTAssertEqual(service.paymentMode, .live)
    }
}

final class ProviderEnvironmentWriteGuardTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }
    private func session() -> InMemorySessionStore { InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil)) }
    private let saleReply = #"{"sale":{"id":"s-1","number":1,"kind":"quick","status":"awaiting_payment","totalCents":100,"items":[],"createdAt":"2026-11-21T18:00:00Z","demo":false}}"#

    /// Every build intent against every server shape. Writes happen only on an exact match; refusals send nothing.
    func testWritesOnlyWhenModeAndEnvironmentMatchTheBuild() async throws {
        let servers: [(mode: String, env: String??)] = [
            ("demo", .some(nil)), ("demo", "demo"), ("demo", "production"),
            ("live", "production"), ("live", "sandbox"), ("live", .some(nil)), ("live", "staging"), ("live", "unconfigured"),
            ("unconfigured", "unconfigured"),
        ]
        let allowed: [PaymentIntent: Set<String>] = [
            .demo: ["demo/-", "demo/demo"], .production: ["live/production"], .sandbox: ["live/sandbox"],
        ]
        for intent in [PaymentIntent.demo, .sandbox, .production] {
            for server in servers {
                let key = "\(server.mode)/\((server.env ?? nil) ?? "-")"
                let service = live(session(), paymentMode: nil, intent: intent)
                let body = me(merchant: true, state: "active", paymentMode: server.mode, providerEnvironment: server.env)
                let reply = saleReply.replacingOccurrences(of: #""demo":false"#, with: #""demo":\#(intent == .demo)"#)
                StubURLProtocol.handle { call in
                    if call.path.hasSuffix("/sales-create/invoke") { return .http(200, reply) }
                    if call.path.hasSuffix("/bank-account-submit/invoke") { return .http(200, body) }
                    return .http(200, body)
                }
                var bankError: Error?, saleError: Error?
                do { _ = try await service.submitBankAccount(holderName: "Fixture", clabe: "012180015826225713", entity: .person,
                                                              idempotencyKey: "bank", acknowledgeUnknownPrevious: false) }
                catch { bankError = error }
                do { _ = try await service.createSale(SaleRequest(idempotencyKey: "sale", items: [], amountCents: 100)) }
                catch { saleError = error }
                let permitted = allowed[intent]!.contains(key)
                let label = "\(intent) vs \(key)"
                XCTAssertEqual(StubURLProtocol.calls(to: "/bank-account-submit/invoke").count, permitted ? 1 : 0, label)
                XCTAssertEqual(StubURLProtocol.calls(to: "/sales-create/invoke").count, permitted ? 1 : 0, label)
                if permitted {
                    XCTAssertEqual(StubURLProtocol.calls(to: "/sales-create/invoke").first?.payload?["expectedPaymentMode"] as? String,
                                   intent.paymentMode.rawValue, label)
                } else {
                    XCTAssertNotNil(bankError, label); XCTAssertNotNil(saleError, label)
                    if server.mode == intent.paymentMode.rawValue {
                        XCTAssertEqual(saleError as? ServiceError, LiveService.environmentMismatch, label)
                    }
                }
            }
        }
    }

    func testEnvironmentChangeIsCheckedAgainBeforeEachWrite() async throws {
        let service = live(session(), paymentMode: nil, intent: .production)
        var env = "production"
        StubURLProtocol.handle { call in
            if call.path.hasSuffix("/merchant-me/invoke") {
                return .http(200, me(merchant: true, state: "active", paymentMode: "live", providerEnvironment: .some(env)))
            }
            return .http(500, "{}")
        }
        _ = try await service.currentMerchant()
        env = "sandbox" // the server was repointed after the last read
        do { _ = try await service.createSale(SaleRequest(idempotencyKey: "sale", items: [], amountCents: 100)); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, LiveService.environmentMismatch) }
        XCTAssertTrue(StubURLProtocol.calls(to: "/sales-create/invoke").isEmpty)
    }
}

@MainActor
final class ProviderEnvironmentAppTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    private func app(intent: PaymentIntent, mode: String, env: String??) async -> AppModel {
        let body = me(merchant: true, state: "active", bankDemo: intent == .demo, paymentMode: mode, providerEnvironment: env)
            .replacingOccurrences(of: #""paymentsEnabled":false"#, with: #""paymentsEnabled":true"#)
        StubURLProtocol.handle { call in
            if call.path.hasSuffix("/merchant-me/invoke") { return .http(200, body) }
            return catalogOK(call) ?? .http(404, "{}")
        }
        let service = live(InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil)), paymentMode: nil, intent: intent)
        let model = AppModel(setup: .live(service), haptics: RecordingHaptics(), push: NoPush(), defaults: freshDefaults(),
                             photoCache: ProductPhotoCache(diskRoot: nil))
        await model.launch()
        return model
    }

    func testLegacyDemoBackendWithoutFieldKeepsWorking() async {
        let a = await app(intent: .demo, mode: "demo", env: .some(nil))
        XCTAssertTrue(a.paymentsEnabled); XCTAssertTrue(a.isCloudDemo)
        XCTAssertFalse(a.isSandbox); XCTAssertFalse(a.isRealMoney); XCTAssertFalse(a.paymentEnvironmentMismatch)
    }

    func testSandboxBuildOnSandboxIsLabelledAndNeverRealMoney() async {
        let a = await app(intent: .sandbox, mode: "live", env: "sandbox")
        XCTAssertTrue(a.paymentsEnabled); XCTAssertTrue(a.isSandbox)
        XCTAssertFalse(a.isRealMoney); XCTAssertFalse(a.isCloudDemo); XCTAssertFalse(a.paymentEnvironmentMismatch)
    }

    func testProductionBuildRefusesSandboxAbsentAndUnknown() async {
        for env: String?? in ["sandbox", .some(nil), "staging", "unconfigured"] {
            let a = await app(intent: .production, mode: "live", env: env)
            XCTAssertFalse(a.paymentsEnabled, "\(String(describing: env))")
            XCTAssertTrue(a.paymentEnvironmentMismatch)
            XCTAssertFalse(a.isRealMoney)
            XCTAssertEqual(a.isSandbox, env == "sandbox", "a sandbox backend is labelled even when the build refuses it")
        }
    }

    func testSandboxBuildRefusesProduction() async {
        let a = await app(intent: .sandbox, mode: "live", env: "production")
        XCTAssertFalse(a.paymentsEnabled); XCTAssertTrue(a.paymentEnvironmentMismatch); XCTAssertFalse(a.isSandbox)
    }

    func testProductionBuildOnProductionIsTheOnlyRealMoney() async {
        let a = await app(intent: .production, mode: "live", env: "production")
        XCTAssertTrue(a.paymentsEnabled); XCTAssertTrue(a.isRealMoney); XCTAssertFalse(a.isSandbox)
    }
}


@MainActor
final class WebAuthAttemptTests: XCTestCase {
    private let callback = URL(string: "https://example.test/auth/callback")!

    func testNeverCompletingBrowserTimesOutCancelsAndAllowsAnotherAttempt() async throws {
        let attempt = WebAuthAttempt()
        var cancelled = 0
        var lateCompletion: ((Result<URL, Error>) -> Void)?
        do {
            _ = try await attempt.run(timeoutNanoseconds: 1_000_000, start: { completion in
                lateCompletion = completion
                return true
            }, cancel: { cancelled += 1 })
            XCTFail("Expected timeout")
        } catch let error as WebAuthBrowserError {
            XCTAssertEqual(error.stage, .browserTimedOut)
        }
        XCTAssertEqual(cancelled, 1)
        lateCompletion?(.success(callback)) // must not resume the timed-out continuation twice
        let next = WebAuthAttempt()
        let result = try await next.run(start: { completion in completion(.success(self.callback)); return true }, cancel: {})
        XCTAssertEqual(result, callback)
    }

    func testRejectedStartReturnsFailureAndLateCallbackIsIgnored() async {
        let attempt = WebAuthAttempt()
        var lateCompletion: ((Result<URL, Error>) -> Void)?
        var cancelled = false
        do {
            _ = try await attempt.run(start: { lateCompletion = $0; return false }, cancel: { cancelled = true })
            XCTFail("Expected rejected start")
        } catch let error as WebAuthBrowserError {
            XCTAssertEqual(error.stage, .browserStartFailed)
        } catch { XCTFail("Unexpected error") }
        XCTAssertTrue(cancelled)
        lateCompletion?(.failure(ServiceError.socialCancelled))
    }

    func testCancellationCompletesWithoutCancellingSuccessfulSessionAgain() async {
        let attempt = WebAuthAttempt()
        var cancelledAgain = false
        do {
            _ = try await attempt.run(start: { completion in
                completion(.failure(ServiceError.socialCancelled)); return true
            }, cancel: { cancelledAgain = true })
            XCTFail("Expected cancellation")
        } catch { XCTAssertEqual(error as? ServiceError, .socialCancelled) }
        XCTAssertFalse(cancelledAgain)
    }
}

private final class TimedOutBrowserPresenter: WebAuthPresenting, @unchecked Sendable {
    let supportsHTTPSCallback = true
    func authenticate(url: URL, callback: URL) async throws -> URL {
        throw WebAuthBrowserError(stage: .browserTimedOut)
    }
}

@MainActor
final class BrowserTimeoutRecoveryTests: XCTestCase {
    func testTimeoutRestoresWelcomeControlsAndDisplaysSafeReferenceWithoutSession() async {
        let store = InMemorySessionStore()
        let service = live(store)
        service.configureOAuth(providers: [.google], callback: URL(string: "https://example.test/auth/callback")!,
                               presenter: TimedOutBrowserPresenter(), appIdentifier: "8V8Z9ZQ725.mx.cobo.app")
        let app = AppModel(setup: .live(service), haptics: RecordingHaptics(), push: NoPush(),
                           defaults: freshDefaults(), photoCache: ProductPhotoCache(diskRoot: nil))
        app.route = .welcome
        app.socialProviders = [.google]
        await app.signIn(with: .google)
        XCTAssertNil(app.socialInFlight)
        XCTAssertEqual(app.route, .welcome)
        XCTAssertTrue(app.socialError?.hasSuffix("Referencia: G01T.") == true)
        XCTAssertNil(store.load())
        // Repeating the action is allowed after recovery; no frozen in-flight guard remains.
        await app.signIn(with: .google)
        XCTAssertNil(app.socialInFlight)
        XCTAssertEqual(service.socialDiagnostic?.reference, "G01T")
    }
}


final class WebAuthErrorClassifierTests: XCTestCase {
    private let domain = ASWebAuthenticationSessionError.errorDomain

    func testAssociationRejectionUnderCancellationCodeHasOnlySafeStage() {
        let raw = "Application with identifier mx.cobo.app is not associated with domain private.example. secret-code secret-token person@example.test"
        for key in [NSLocalizedDescriptionKey, NSLocalizedFailureReasonErrorKey, "NSDebugDescription"] {
            let error = NSError(domain: domain, code: ASWebAuthenticationSessionError.Code.canceledLogin.rawValue,
                                userInfo: [key: raw])
            let failure = WebAuthErrorClassifier.failure(error) as? WebAuthBrowserError
            XCTAssertEqual(failure?.stage, .browserAssociationRejected)
            XCTAssertEqual(failure.map { SocialAuthDiagnostic(stage: $0.stage, httpStatus: nil).reference }, "G01D")
            XCTAssertFalse(String(describing: failure).contains("secret-"))
            XCTAssertFalse(String(describing: failure).contains("person@"))
        }
    }

    func testKnownUnderlyingAssociationReasonIsRecognized() {
        let underlying = NSError(domain: "fixture", code: 0,
                                 userInfo: [NSLocalizedFailureReasonErrorKey: "Using HTTPS callbacks requires Associated Domains using the webcredentials service type."])
        let error = NSError(domain: domain, code: 1, userInfo: [NSUnderlyingErrorKey: underlying])
        XCTAssertEqual((WebAuthErrorClassifier.failure(error) as? WebAuthBrowserError)?.stage, .browserAssociationRejected)
    }

    func testOrdinaryCancellationStaysSilentAndForeignDomainsCannotClassify() {
        XCTAssertEqual(WebAuthErrorClassifier.failure(NSError(domain: domain, code: 1)) as? ServiceError, .socialCancelled)
        let foreign = NSError(domain: "fixture", code: 1, userInfo: [NSLocalizedDescriptionKey: "not associated with domain"])
        XCTAssertEqual(WebAuthErrorClassifier.failure(foreign) as? ServiceError, .socialFailed)
        XCTAssertEqual(WebAuthErrorClassifier.failure(nil) as? ServiceError, .socialFailed)
    }

    func testPresentationContextCodesRemainDistinct() {
        for (code, stage) in [(ASWebAuthenticationSessionError.Code.presentationContextNotProvided, SocialAuthDiagnostic.Stage.browserContextMissing),
                              (.presentationContextInvalid, .browserContextInvalid)] {
            let failure = WebAuthErrorClassifier.failure(NSError(domain: domain, code: code.rawValue)) as? WebAuthBrowserError
            XCTAssertEqual(failure?.stage, stage)
        }
    }
}


// MARK: - Pending payments: only an UNRESOLVED create blocks the next charge (contract pending-payments §1)

extension PaymentIntentTests {
    func testUnknownCreateBlocksUntilResolvedThenNextSaleUsesNewKey() async throws {
        let files = directory
        defer { try? FileManager.default.removeItem(at: files) }
        var loseResponse = true
        var status = "creation_unknown"
        let active = me(merchant: true, state: "active", paymentMode: "live")
            .replacingOccurrences(of: #""paymentsEnabled":false"#, with: #""paymentsEnabled":true"#)
        let first = sale
        let second = sale.replacingOccurrences(of: #""id":"s-1","number":1"#, with: #""id":"s-2","number":2"#)
            .replacingOccurrences(of: "creation_unknown", with: "awaiting_payment")
        StubURLProtocol.handle { call in
            switch call.path {
            case "/functions/merchant-me/invoke": return .http(200, active)
            case "/functions/sales-create/invoke":
                if (call.payload?["idempotencyKey"] as? String) == "second" { return .http(200, second) }
                return loseResponse ? .fail(.timedOut) : .http(200, first.replacingOccurrences(of: "creation_unknown", with: status))
            case "/functions/sales-get/invoke": return .http(200, first.replacingOccurrences(of: "creation_unknown", with: status))
            default: return catalogOK(call) ?? .http(404, "{}")
            }
        }
        let app = AppModel(setup: .live(live(session(), paymentMode: .live)), haptics: RecordingHaptics(),
                           defaults: freshDefaults(), photoCache: ProductPhotoCache(diskRoot: nil), chargeDirectory: files)
        await app.launch()
        app.stopPendingWatch()
        let original = SaleRequest(idempotencyKey: "original", items: [], amountCents: 100)
        _ = try? await app.startCharge(original, origin: .quick)
        XCTAssertNotNil(app.pendingLiveCharge)
        XCTAssertEqual(app.pendingCount, 1, "an unresolved create is never hidden from the clock")

        let next = SaleRequest(idempotencyKey: "second", items: [], amountCents: 200)
        _ = try? await app.startCharge(next, origin: .quick)
        XCTAssertEqual(StubURLProtocol.calls(to: "/sales-create/invoke").count, 1, "unknown outcome blocks a new key")

        // Explicit retry re-sends the ORIGINAL key; the server still cannot confirm → still blocked.
        loseResponse = false
        try await app.resumePendingCharge()
        XCTAssertEqual(app.pendingLiveCharge?.saleId, "s-1")
        let retries = StubURLProtocol.calls(to: "/sales-create/invoke")
        XCTAssertEqual(retries.count, 2)
        XCTAssertEqual(retries[0].payload as NSDictionary?, retries[1].payload as NSDictionary?)
        app.leaveCharge()
        _ = try? await app.startCharge(next, origin: .quick)
        XCTAssertEqual(StubURLProtocol.calls(to: "/sales-create/invoke").count, 2)

        // The QR is now confirmed: a known open sale no longer blocks the next customer.
        status = "awaiting_payment"
        await app.pollOnce(saleId: "s-1")
        XCTAssertNil(app.pendingLiveCharge)
        try await app.startCharge(next, origin: .quick)
        XCTAssertEqual(app.charge?.sale.id, "s-2")
        let creates = StubURLProtocol.calls(to: "/sales-create/invoke")
        XCTAssertEqual(creates.count, 3)
        XCTAssertEqual(creates.last?.payload?["idempotencyKey"] as? String, "second")
        app.leaveCharge()
    }
}


// MARK: - Local cancel + copy link (contract pending-payments §3a)

extension PaymentIntentTests {
    private func awaitingSale(_ status: String = "awaiting_payment", extra: String = "") -> String {
        #"{"sale":{"id":"s-9","number":9,"kind":"quick","status":"\#(status)","totalCents":9000,"items":[],"charge":{"qrString":"PEY-QR","expiresAt":"2099-01-01T00:00:00Z"},"paymentIssues":[],"createdAt":"2026-11-26T18:00:00Z","demo":false\#(extra)}}"#
    }

    private func liveApp(_ handler: @escaping (StubURLProtocol.Call) -> StubURLProtocol.Reply?) async -> AppModel {
        let active = me(merchant: true, state: "active", paymentMode: "live")
            .replacingOccurrences(of: #""paymentsEnabled":false"#, with: #""paymentsEnabled":true"#)
        StubURLProtocol.handle { call in
            if call.path == "/functions/merchant-me/invoke" { return .http(200, active) }
            return handler(call) ?? catalogOK(call) ?? .http(404, "{}")
        }
        let app = AppModel(setup: .live(live(session(), paymentMode: .live)), haptics: RecordingHaptics(),
                           defaults: freshDefaults(), photoCache: ProductPhotoCache(diskRoot: nil), chargeDirectory: directory)
        await app.launch()
        app.stopPendingWatch()
        return app
    }

    func testCancelSendsOnlySaleIdAndAppliesCancelledSale() async throws {
        let open = awaitingSale()
        let cancelled = awaitingSale("cancelled", extra: #","cancelledAt":"2026-11-26T18:05:00Z""#)
            .replacingOccurrences(of: #""qrString":"PEY-QR""#, with: #""qrString":null"#)
            .replacingOccurrences(of: "}}", with: #"},"cancellation":{"cancelledAt":"2026-11-26T18:05:00Z","alreadyCancelled":false,"linkRevoked":true,"providerQrRevoked":false,"payableUntil":"2099-01-01T00:00:00Z"}}"#)
        let app = await liveApp { call in
            switch call.path {
            case "/functions/sales-get/invoke": return .http(200, open)
            case "/functions/sales-cancel/invoke": return .http(200, cancelled)
            default: return nil
            }
        }
        await app.pollOnce(saleId: "s-9")
        let sale = try XCTUnwrap(app.sales.first { $0.id == "s-9" })
        XCTAssertTrue(app.canCancel(sale))
        try await app.cancelPendingSale(sale)
        let call = try XCTUnwrap(StubURLProtocol.calls(to: "/sales-cancel/invoke").first)
        XCTAssertEqual(call.payload as NSDictionary?, ["saleId": "s-9"] as NSDictionary, "no idempotency key: idempotent per saleId")
        let after = try XCTUnwrap(app.sales.first { $0.id == "s-9" })
        XCTAssertEqual(after.status, .cancelled)
        XCTAssertNotNil(after.cancelledAt)
        XCTAssertNil(after.qr?.qrString)
        XCTAssertEqual(app.pendingCount, 0)
        XCTAssertEqual(StubURLProtocol.calls(to: "/sales-create/invoke").count, 0)
    }

    func testCancelPaidRaceRefreshesAndShowsVerifiedPaid() async throws {
        var status = "awaiting_payment"
        let app = await liveApp { call in
            switch call.path {
            case "/functions/sales-get/invoke": return .http(200, self.awaitingSale(status))
            case "/functions/sales-cancel/invoke":
                status = "paid"
                return .http(409, #"{"error":{"code":"SALE_NOT_CANCELLABLE","message":"paid","details":{"reason":"paid","status":"paid"}}}"#)
            default: return nil
            }
        }
        await app.pollOnce(saleId: "s-9")
        let sale = try XCTUnwrap(app.sales.first { $0.id == "s-9" })
        do { try await app.cancelPendingSale(sale); XCTFail("expected refusal") }
        catch { XCTAssertEqual(error as? ServiceError, .saleNotCancellable("paid")) }
        XCTAssertEqual(app.sales.first { $0.id == "s-9" }?.status, .paid, "refreshed to the verified state")
    }

    func testUnresolvedCreateOffersNoCancelOrCopy() async throws {
        let app = await liveApp { call in
            call.path == "/functions/sales-create/invoke" ? .fail(.timedOut) : nil
        }
        _ = try? await app.startCharge(SaleRequest(idempotencyKey: "u", items: [], amountCents: 100), origin: .quick)
        XCTAssertNotNil(app.pendingLiveCharge)
        var unknown = try JSONDecoder.cobo.decode([String: LiveService.SaleDTO].self, from: Data(sale.utf8))["sale"]!.domain
        unknown.status = .creationUnknown
        XCTAssertFalse(app.canCancel(unknown))
        XCTAssertFalse(app.canCopyLink(unknown))
    }

    func testCopyLinkReusesAuthenticatedShareAndCopiesServerURL() async throws {
        let url = "https://www.cobo.run/p/" + String(repeating: "A", count: 43)
        let app = await liveApp { call in
            switch call.path {
            case "/functions/sales-get/invoke": return .http(200, self.awaitingSale())
            case "/functions/sales-share/invoke":
                return .http(200, #"{"share":{"url":"\#(url)","expiresAt":"2098-01-01T00:00:00.000Z","status":"pending"}}"#)
            default: return nil
            }
        }
        var copied: [URL] = []
        app.copyToPasteboard = { copied.append($0) }
        await app.pollOnce(saleId: "s-9")
        let sale = try XCTUnwrap(app.sales.first { $0.id == "s-9" })
        XCTAssertTrue(app.canCopyLink(sale))
        try await app.copyShareLink(sale)
        XCTAssertEqual(copied.map(\.absoluteString), [url])
        XCTAssertEqual(StubURLProtocol.calls(to: "/sales-share/invoke").first?.payload?["saleId"] as? String, "s-9")
        XCTAssertEqual(StubURLProtocol.calls(to: "/sales-create/invoke").count, 0)
    }
}
