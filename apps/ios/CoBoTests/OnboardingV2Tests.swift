import XCTest
import AuthenticationServices
@testable import CoBo

// Onboarding v2 (Paper p-7-2, contract v0.5): social routing, phone optional, session/account isolation and the
// activation/retry guards. Uses the shared StubURLProtocol (PhotoTests.swift) and the local DemoService fixture.

private let api = URL(string: "https://api.volcano.dev")!
private let anon = "ak-public-anon"
private let callback = URL(string: "https://auth.cobo.example/auth/callback")!
private let strong = "una frase larga y segura de verdad"
private let appID = "8V8Z9ZQ725.mx.cobo.app"
private let aasa = #"{"webcredentials":{"apps":["8V8Z9ZQ725.mx.cobo.app"]}}"#
private let aasaPath = "/.well-known/apple-app-site-association"

private func stubSession() -> URLSession {
    let c = URLSessionConfiguration.ephemeral
    c.protocolClasses = [StubURLProtocol.self]
    return URLSession(configuration: c)
}

private func live(_ store: InMemorySessionStore = InMemorySessionStore(), delivery: Bool = false, reset: Bool = false) -> LiveService {
    let s = stubSession()
    return LiveService(baseURL: api, anonKey: anon, session: store, http: s, photoHTTP: s, authEmailDelivery: delivery, authPasswordReset: reset, paymentMode: .demo, env: [:])
}

private func defaults() -> UserDefaults {
    let name = "cobo.v2.tests.\(UUID().uuidString)"
    let d = UserDefaults(suiteName: name)!
    d.removePersistentDomain(forName: name)
    return d
}

private final class NoPush: PushPermissionRequesting {
    func currentStatus() async -> UNAuthorizationStatus { .denied }
    func request() async -> Bool { false }
}

@MainActor private func model(_ setup: ServiceSetup, _ d: UserDefaults = defaults(), haptics: RecordingHaptics = RecordingHaptics()) -> AppModel {
    AppModel(setup: setup, haptics: haptics, push: NoPush(), defaults: d, photoCache: ProductPhotoCache(diskRoot: nil))
}

/// Records the authorize URL and answers like ASWebAuthenticationSession would.
private final class FakePresenter: WebAuthPresenting, @unchecked Sendable {
    enum Mode { case code(String), cancel, wrongState, error(String), confirmationRequired }
    var supportsHTTPSCallback = true
    var mode: Mode = .code("one-time-code")
    var lastURL: URL?

    func authenticate(url: URL, callback: URL) async throws -> URL {
        lastURL = url
        let state = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "client_state" }?.value ?? ""
        switch mode {
        case .confirmationRequired:
            return URL(string: "\(callback.absoluteString)?vh_status=confirmation_required&state=\(state)&email=fixture%40example.com")!
        case .cancel: throw ServiceError.socialCancelled
        case .code(let c): return URL(string: "\(callback.absoluteString)?code=\(c)&state=\(state)")!
        case .wrongState: return URL(string: "\(callback.absoluteString)?code=x&state=forged")!
        case .error(let e): return URL(string: "\(callback.absoluteString)?error=\(e)&state=\(state)")!
        }
    }
}

private func meJSON(state: String, phone: String? = nil, bank: String = "null", recovery: String? = nil) -> String {
    let p = phone.map { "\"\($0)\"" } ?? "null"
    let r = recovery.map { ",\"recovery\":\($0)" } ?? ""
    return #"{"merchant":{"id":"m-1","fullName":"Ana López","businessName":"Tacos Ana","phoneE164":\#(p),"email":"ana@example.com","emailVerified":false},"bankAccount":\#(bank),"activation":{"state":"\#(state)","paymentsEnabled":false,"errorMessage":null\#(r)},"capabilities":{"paymentMode":"demo","demoControls":true}}"#
}

private let noProfile = #"{"merchant":null,"bankAccount":null,"activation":{"state":"needs_profile","paymentsEnabled":false},"capabilities":{"paymentMode":"demo"}}"#

private func catalog(_ call: StubURLProtocol.Call) -> StubURLProtocol.Reply? {
    if call.path.hasSuffix("/products-list/invoke") { return .http(200, #"{"products":[]}"#) }
    if call.path.hasSuffix("/sales-list/invoke") { return .http(200, #"{"sales":[],"nextCursor":null}"#) }
    return nil
}

// MARK: - Provider gating (never advertise an unconfigured provider)

final class SocialProviderGatingTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testNoConfigurationMeansNoProviders() async {
        StubURLProtocol.handle { _ in .redirect("https://accounts.google.com/o/oauth2/v2/auth") }
        let l = live()
        let providers = await l.availableSocialProviders()
        XCTAssertEqual(providers, [])
        XCTAssertTrue(StubURLProtocol.calls.isEmpty, "no probe without a build configuration")
    }

    func testFactoryIgnoresNonHTTPSCallbackAndUnknownProviders() {
        let cfg = ServiceFactory.config(bundle: Bundle(for: Self.self), env: [
            "COBO_SERVICE_MODE": "live", "COBO_API_BASE_URL": "https://api.volcano.dev", "COBO_VOLCANO_ANON_KEY": anon,
            "COBO_OAUTH_PROVIDERS": "google, facebook", "COBO_OAUTH_CALLBACK_URL": "cobo://auth/callback"])
        XCTAssertEqual(cfg.oauthProviders, [.google])
        XCTAssertNil(cfg.oauthCallback, "a custom scheme is hijackable without PKCE: refused")
        guard case .live(let l) = ServiceFactory.make(config: cfg, demoStore: .memory) else { return XCTFail() }
        XCTAssertNil(l.oauth)
    }

    func testIOSBelow174HasNoSocial() async {
        StubURLProtocol.handle { _ in .redirect("https://accounts.google.com/o/oauth2/v2/auth") }
        let l = live()
        let p = FakePresenter(); p.supportsHTTPSCallback = false
        l.configureOAuth(providers: [.google, .apple], callback: callback, presenter: p, appIdentifier: appID)
        let providers = await l.availableSocialProviders()
        XCTAssertEqual(providers, [], "iOS 17.0–17.3: email only")
    }

    func testPreflightHidesProviderVolcanoDoesNotHave() async {
        StubURLProtocol.handle { call in
            if call.path == aasaPath { return .http(200, aasa) }
            return call.path.hasSuffix("/google/authorize") ? .redirect("https://accounts.google.com/o/oauth2/v2/auth") : .http(404, #"{"error":"OAuth provider not configured"}"#)
        }
        let l = live()
        l.configureOAuth(providers: [.google, .apple], callback: callback, presenter: FakePresenter(), appIdentifier: appID)
        let providers = await l.availableSocialProviders()
        XCTAssertEqual(providers, [.google], "Apple answers 404 today: hidden, never disabled")
        let probe = try? XCTUnwrap(StubURLProtocol.calls(to: "/google/authorize").first?.request.url)
        let q = URLComponents(url: probe!, resolvingAgainstBaseURL: false)!.queryItems!
        XCTAssertEqual(q.first { $0.name == "redirect_url" }?.value, callback.absoluteString)
        XCTAssertEqual(q.first { $0.name == "response_mode" }?.value, "code")
        _ = await l.availableSocialProviders()
        XCTAssertEqual(StubURLProtocol.calls(to: "/authorize").count, 2, "preflight cached for the launch")
        let aasaCall = try? XCTUnwrap(StubURLProtocol.calls(to: aasaPath).first?.request.url)
        XCTAssertEqual(aasaCall?.host, callback.host, "association checked on the callback host itself")
    }

    func testPreflightRequiresGoogleAuthorizationRedirect() async {
        for bad in [StubURLProtocol.Reply.http(304, ""), .http(307, ""), .redirect("https://unrelated.example/auth")] {
            StubURLProtocol.handle { call in call.path == aasaPath ? .http(200, aasa) : bad }
            let service = live()
            service.configureOAuth(providers: [.google], callback: callback, presenter: FakePresenter(), appIdentifier: appID)
            let providers = await service.availableSocialProviders()
            XCTAssertEqual(providers, [])
        }
    }

    func testMissingOrWrongAssociationHidesEveryProvider() async {
        for reply in [StubURLProtocol.Reply.http(404, "not found"),
                      .http(200, #"{"webcredentials":{"apps":["ABCDE12345.mx.other.app"]}}"#),
                      .http(200, #"{"applinks":{"details":[]}}"#),
                      .http(301, "")] {
            StubURLProtocol.handle { call in call.path == aasaPath ? reply : .redirect("https://accounts.google.com/o/oauth2/v2/auth") }
            let l = live()
            l.configureOAuth(providers: [.google], callback: callback, presenter: FakePresenter(), appIdentifier: appID)
            let providers = await l.availableSocialProviders()
            XCTAssertEqual(providers, [], "\(reply): iOS could not deliver the callback, so no button")
            XCTAssertTrue(StubURLProtocol.calls(to: "/authorize").isEmpty, "no provider probe without the association")
        }
    }

    func testMalformedAppIdentifierDisablesOAuth() {
        let l = live()
        l.configureOAuth(providers: [.google], callback: callback, presenter: FakePresenter(), appIdentifier: ".mx.cobo.app")
        XCTAssertNil(l.oauth, "an unsigned build (empty team) never offers social sign-in")
    }

    func testReleaseDemoNeverSimulatesSocialUnlessAsked() async {
        let providers = await DemoService(store: .memory).availableSocialProviders()
        XCTAssertEqual(providers, [])
    }
}

// MARK: - OAuth callback validation (state, origin, errors)

final class OAuthCallbackTests: XCTestCase {
    func testCallbackShapeSubdiagnosticsPreserveEveryOriginGuard() throws {
        let goodQuery = "?code=controlled-code&state=controlled-state"
        let samples: [(String, SocialAuthDiagnostic.Stage)] = [
            ("http://auth.cobo.example/auth/callback" + goodQuery, .callbackScheme),
            ("https://wrong.example/auth/callback" + goodQuery, .callbackHost),
            ("https://auth.cobo.example:443/auth/callback" + goodQuery, .callbackDefaultPort),
            ("https://auth.cobo.example:444/auth/callback" + goodQuery, .callbackOtherPort),
            ("https://user@auth.cobo.example/auth/callback" + goodQuery, .callbackCredentials),
            (callback.absoluteString + goodQuery + "#sensitive-value", .callbackNonemptyFragment),
            ("https://auth.cobo.example/auth/callback/" + goodQuery, .callbackPath),
            (callback.absoluteString, .callbackQueryMissing)
        ]
        for (raw, expected) in samples {
            var last: SocialAuthDiagnostic.Stage?
            XCTAssertThrowsError(try LiveService.code(from: URL(string: raw)!, expectedState: "controlled-state", callback: callback, provider: .google, diagnose: { last = $0 }))
            XCTAssertEqual(last, expected)
            XCTAssertFalse(SocialAuthDiagnostic(stage: expected, httpStatus: nil).reference.contains("sensitive"))
        }
    }

    func testEmptyFragmentAcceptsOnlyNoPayloadAndPreservesQueryCode() throws {
        for suffix in ["", "#"] {
            let url = URL(string: callback.absoluteString + "?code=controlled%2Bcode%2F%3D&state=controlled-state" + suffix)!
            let components = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
            XCTAssertEqual(components.fragment, suffix.isEmpty ? nil : "")
            XCTAssertEqual(components.percentEncodedFragment, suffix.isEmpty ? nil : "")
            XCTAssertEqual(try LiveService.code(from: url, expectedState: "controlled-state", callback: callback, provider: .google), "controlled+code/=")
        }
    }

    func testEncodedAndNonemptyFragmentPayloadsRemainRejected() throws {
        for fragment in ["payload", "access_token=controlled", "%00", "%20", "%23", "%2523", "%26", "%E2%80%8B", "%", "#"] {
            let url = URL(string: callback.absoluteString + "?code=controlled&state=controlled-state#" + fragment)!
            let components = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
            XCTAssertFalse(try XCTUnwrap(components.percentEncodedFragment).isEmpty)
            XCTAssertFalse(try XCTUnwrap(components.fragment).isEmpty)
            var last: SocialAuthDiagnostic.Stage?
            XCTAssertThrowsError(try LiveService.code(from: url, expectedState: "controlled-state", callback: callback, provider: .google, diagnose: { last = $0 }))
            XCTAssertEqual(last, .callbackNonemptyFragment)
        }
    }

    func testEmptyFragmentDoesNotBypassQueryStateOrCodeValidation() throws {
        let cases: [(String, SocialAuthDiagnostic.Stage)] = [
            ("#", .callbackQueryMissing),
            ("?code=controlled#", .callbackState),
            ("?code=controlled&state=forged#", .callbackState),
            ("?code=controlled&state=controlled-state&state=controlled-state#", .callbackFields),
            ("?code=controlled&code=other&state=controlled-state#", .callbackFields),
            ("?state=controlled-state#", .callbackOutcome),
            ("?code=&state=controlled-state#", .callbackFields)
        ]
        for (suffix, expected) in cases {
            var last: SocialAuthDiagnostic.Stage?
            XCTAssertThrowsError(try LiveService.code(from: URL(string: callback.absoluteString + suffix)!, expectedState: "controlled-state", callback: callback, provider: .google, diagnose: { last = $0 }))
            XCTAssertEqual(last, expected)
        }
    }

    func testAppleHTTPSMatcherAndServerQueryContract() throws {
        guard #available(iOS 17.4, *) else { return }
        let matcher = ASWebAuthenticationSession.Callback.https(host: callback.host!, path: callback.path)
        // Matches Volcano redirectOAuthAuthorizationCode: query code/state, no fragment.
        let valid = URL(string: callback.absoluteString + "?code=controlled%2Bcode%2F%3D&state=controlled-state")!
        XCTAssertTrue(matcher.matchesURL(valid))
        XCTAssertEqual(try LiveService.code(from: valid, expectedState: "controlled-state", callback: callback, provider: .google), "controlled+code/=")
        // Apple's host/path matcher is not our full security validator: missing query is still rejected.
        XCTAssertTrue(matcher.matchesURL(callback))
        XCTAssertThrowsError(try LiveService.code(from: callback, expectedState: "controlled-state", callback: callback, provider: .google))
    }

    func testCallbackDiagnosticsKeepStrictValidationAndNeverContainValues() throws {
        let nonce = String(repeating: "a", count: 64)
        let actual = URL(string: callback.absoluteString + "?code=opaque%2Bcode%2F%3D&state=" + nonce)!
        var stages: [SocialAuthDiagnostic.Stage] = []
        XCTAssertEqual(try LiveService.code(from: actual, expectedState: nonce, callback: callback, provider: .google, diagnose: { stages.append($0) }), "opaque+code/=")
        XCTAssertEqual(stages, [.callbackOrigin, .callbackFields, .callbackState, .callbackOutcome])
        for (suffix, expected) in [("?code=x&state=bad", SocialAuthDiagnostic.Stage.callbackState),
                                    ("?code=x&state=" + nonce + "&state=" + nonce, .callbackFields),
                                    ("?code=x&state=" + nonce + "#access_token=secret", .callbackNonemptyFragment)] {
            stages = []
            XCTAssertThrowsError(try LiveService.code(from: URL(string: callback.absoluteString + suffix)!, expectedState: nonce, callback: callback, provider: .google, diagnose: { stages.append($0) }))
            XCTAssertEqual(stages.last, expected)
        }
    }

    func testStateMustMatchExactlyOnce() {
        let ok = URL(string: "https://auth.cobo.example/auth/callback?code=abc&state=s1")!
        XCTAssertEqual(try LiveService.code(from: ok, expectedState: "s1", callback: callback, provider: .google), "abc")
        for bad in ["https://auth.cobo.example/auth/callback?code=abc&state=s2",
                    "https://auth.cobo.example/auth/callback?code=abc&state=s1&state=s1",
                    "https://evil.example/auth/callback?code=abc&state=s1",
                    "https://user@auth.cobo.example/auth/callback?code=abc&state=s1",
                    "https://auth.cobo.example:444/auth/callback?code=abc&state=s1",
                    "https://auth.cobo.example/auth/callback?code=abc&state=s1#token",
                    "https://auth.cobo.example/auth/callback?code=abc&state=s1&code",
                    "https://auth.cobo.example/auth/callback?code=abc&state=s1&error=account_exists",
                    "https://auth.cobo.example/other?code=abc&state=s1",
                    "https://auth.cobo.example/auth/callback?state=s1"] {
            XCTAssertThrowsError(try LiveService.code(from: URL(string: bad)!, expectedState: "s1", callback: callback, provider: .google), bad) {
                XCTAssertEqual($0 as? ServiceError, .socialFailed)
            }
        }
    }

    func testProviderErrorsMapHonestly() {
        let exists = URL(string: "https://auth.cobo.example/auth/callback?error=account_exists&state=s")!
        XCTAssertThrowsError(try LiveService.code(from: exists, expectedState: "s", callback: callback, provider: .google)) {
            XCTAssertEqual($0 as? ServiceError, .socialAccountExists(.google, email: nil))
        }
        let denied = URL(string: "https://auth.cobo.example/auth/callback?error=access_denied&state=s")!
        XCTAssertThrowsError(try LiveService.code(from: denied, expectedState: "s", callback: callback, provider: .apple)) {
            XCTAssertEqual($0 as? ServiceError, .socialCancelled)
        }
    }

    func testNonceIsRandomAndComparedSafely() {
        let a = OAuthState.make(), b = OAuthState.make()
        XCTAssertEqual(a.count, 64); XCTAssertNotEqual(a, b)
        XCTAssertTrue(OAuthState.matches(a, a)); XCTAssertFalse(OAuthState.matches(a, b)); XCTAssertFalse(OAuthState.matches("", ""))
    }
}

// MARK: - Social sign-in routing and account isolation (live wire)

@MainActor
final class SocialSignInFlowTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    private func configured(_ presenter: FakePresenter, store: InMemorySessionStore = InMemorySessionStore(),
                            merchantMe: String, name: String? = "Ana López", exchangeStatus: Int = 200) -> LiveService {
        let meta = name.map { #","user_metadata":{"full_name":"\#($0)","avatar":{"x":1}}"# } ?? ""
        StubURLProtocol.handle { call in
            switch call.path {
            case aasaPath: return .http(200, aasa)
            case let p where p.hasSuffix("/authorize"): return .redirect("https://accounts.google.com/o/oauth2/v2/auth")
            case "/auth/oauth/exchange":
                return exchangeStatus == 200
                    ? .http(200, #"{"access_token":"social-access","token_type":"bearer","expires_in":3600,"refresh_token":"social-refresh","user":{"id":"user-g","email":"ana@gmail.com","email_confirmed":true\#(meta)}}"#)
                    : .http(exchangeStatus, #"{"error":"an account with this email already exists"}"#)
            case "/functions/merchant-me/invoke": return .http(200, merchantMe)
            default: return catalog(call) ?? .http(404, "{}")
            }
        }
        let l = live(store)
        l.configureOAuth(providers: [.google], callback: callback, presenter: presenter, appIdentifier: appID)
        return l
    }

    func testExchangeFailureReportsOnlyStageAndHTTPStatus() async {
        let store = InMemorySessionStore()
        let service = configured(FakePresenter(), store: store, merchantMe: noProfile, exchangeStatus: 400)
        let app = model(.live(service))
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        XCTAssertEqual(service.socialDiagnostic?.reference, "G07-400")
        XCTAssertTrue(app.socialError?.hasSuffix("Referencia: G07-400.") == true)
        XCTAssertFalse(app.socialError?.contains("one-time-code") == true)
        XCTAssertFalse(app.socialError?.contains("ana@gmail.com") == true)
        XCTAssertNil(store.load())
    }

    func testActualFlatTokenContractWithMalformedOptionalProfileNameStillSignsIn() async throws {
        let store = InMemorySessionStore()
        let service = configured(FakePresenter(), store: store, merchantMe: noProfile)
        StubURLProtocol.handle { call in
            switch call.path {
            case aasaPath: return .http(200, aasa)
            case let path where path.hasSuffix("/authorize"): return .redirect("https://accounts.google.com/o/oauth2/v2/auth")
            case "/auth/oauth/exchange":
                return .http(200, #"{"access_token":"fixture-access","refresh_token":"fixture-refresh","expires_in":3600,"token_type":"bearer","user":{"id":"fixture-user","email":"fixture@example.com","email_confirmed":true,"user_metadata":{"full_name":17,"name":null}}}"#)
            case "/functions/merchant-me/invoke": return .http(200, noProfile)
            default: return .http(404, "{}")
            }
        }
        let app = model(.live(service))
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        XCTAssertEqual(app.onboardingPath, [.business])
        XCTAssertEqual(service.socialDiagnostic?.stage, .complete)
        XCTAssertNotNil(store.load())
    }

    func testMalformedTokenAndMissingConfirmationHaveDistinctSafeStages() async {
        for (body, reference) in [
            (#"{"access_token":"secret","refresh_token":"secret","user":{"id":17}}"#, "G08-200"),
            (#"{"access_token":"secret","refresh_token":"secret","user":{"id":"u","email":"fixture@example.com"}}"#, "G09-200")
        ] {
            let store = InMemorySessionStore()
            let service = configured(FakePresenter(), store: store, merchantMe: noProfile)
            StubURLProtocol.handle { _ in .http(200, body) }
            do { _ = try await service.signIn(with: .google); XCTFail("Must reject malformed identity") }
            catch { XCTAssertEqual(service.socialDiagnostic?.reference, reference) }
            XCTAssertNil(store.load())
        }
    }

    func testNewSocialUserGoesToBusinessWithProviderName() async throws {
        let p = FakePresenter()
        let store = InMemorySessionStore()
        let app = model(.live(configured(p, store: store, merchantMe: noProfile)))
        await app.loadSocialProviders()
        XCTAssertEqual(app.socialProviders, [.google])
        await app.signIn(with: .google)
        XCTAssertEqual(app.route, .onboarding)
        XCTAssertEqual(app.onboardingPath, [.business], "new user: 02 · Tu negocio")
        XCTAssertEqual(app.signup.name, "Ana López", "provider name pre-fills 02 (display only)")
        XCTAssertEqual(app.signup.email, "ana@gmail.com")
        XCTAssertEqual(store.load()?.accessToken, "social-access", "ordinary Volcano session in the Keychain store")
        let exchange = try XCTUnwrap(StubURLProtocol.calls(to: "/auth/oauth/exchange").first)
        XCTAssertEqual(exchange.auth, "Bearer \(anon)")
        XCTAssertEqual(exchange.json?["code"] as? String, "one-time-code")
        XCTAssertEqual(exchange.json?["redirect_url"] as? String, callback.absoluteString)
        XCTAssertNil(app.socialInFlight)
        // Bank ownership never comes from the provider name.
        XCTAssertTrue(app.bank.holder.isEmpty)
    }

    func testSocialUserWithoutNameIsAskedForIt() async {
        let app = model(.live(configured(FakePresenter(), merchantMe: noProfile, name: nil)))
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        XCTAssertEqual(app.onboardingPath, [.business])
        XCTAssertNotNil(app.signup.nameError, "02a: 'Tu nombre' is required and empty")
        XCTAssertFalse(app.signup.businessValid)
    }

    func testReturningSocialUserRestoresIntoCaja() async {
        let app = model(.live(configured(FakePresenter(), merchantMe: meJSON(state: "needs_bank_account"))))
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        XCTAssertEqual(app.route, .main, "authoritative merchant-me: no business question again")
        XCTAssertEqual(app.merchant?.businessName, "Tacos Ana")
        XCTAssertEqual(app.activationBanner, .notStarted)
        XCTAssertTrue(StubURLProtocol.calls(to: "/merchant-profile-upsert/invoke").isEmpty)
    }

    func testCancelReturnsToWelcomeWithNothingCreated() async {
        let p = FakePresenter(); p.mode = .cancel
        let store = InMemorySessionStore()
        let app = model(.live(configured(p, store: store, merchantMe: noProfile)))
        app.route = .welcome
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        XCTAssertEqual(app.route, .welcome)
        XCTAssertNil(app.socialError, "cancel shows no error")
        XCTAssertNil(store.load())
        XCTAssertTrue(StubURLProtocol.calls(to: "/auth/oauth/exchange").isEmpty)
    }

    func testIncompleteOrUnconfirmedExchangeNeverAdoptsSession() async {
        for (confirmed, refresh) in [(true, ""), (false, "fixture-refresh")] {
            let store = InMemorySessionStore()
            let service = configured(FakePresenter(), store: store, merchantMe: noProfile)
            StubURLProtocol.handle { call in
                if call.path == aasaPath { return .http(200, aasa) }
                if call.path.hasSuffix("/authorize") { return .redirect("https://accounts.google.com/o/oauth2/v2/auth") }
                if call.path == "/auth/oauth/exchange" {
                    return .http(200, #"{"user":{"id":"fixture","email":"fixture@example.com","email_confirmed":\#(confirmed)},"access_token":"fixture","refresh_token":"\#(refresh)"}"#)
                }
                return .http(500, "{}")
            }
            let app = model(.live(service))
            await app.loadSocialProviders()
            await app.signIn(with: .google)
            XCTAssertNil(store.load())
            XCTAssertTrue(StubURLProtocol.calls(to: "/merchant-me/invoke").isEmpty)
            if confirmed { XCTAssertNotNil(app.socialError) }
            else { XCTAssertEqual(app.confirmContext, .social(.google)) }
        }
    }

    func testConfirmationCallbackRoutesToResendWithoutExchange() async {
        let p = FakePresenter(); p.mode = .confirmationRequired
        let store = InMemorySessionStore()
        let app = model(.live(configured(p, store: store, merchantMe: noProfile)))
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        XCTAssertEqual(app.confirmContext, .social(.google))
        XCTAssertEqual(app.onboardingPath.last, .confirmEmail)
        XCTAssertEqual(app.loginEmail, "fixture@example.com")
        XCTAssertNil(store.load())
        XCTAssertTrue(StubURLProtocol.calls(to: "/auth/oauth/exchange").isEmpty)
    }

    func testForgedStateNeverExchangesTheCode() async {
        let p = FakePresenter(); p.mode = .wrongState
        let app = model(.live(configured(p, merchantMe: noProfile)))
        app.route = .welcome
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        XCTAssertTrue(StubURLProtocol.calls(to: "/auth/oauth/exchange").isEmpty)
        XCTAssertEqual(app.socialError, "No pudimos iniciar sesión con Google. Inténtalo de nuevo o usa otra opción. Referencia: G04.")
        XCTAssertEqual(app.socialProviders, [.google], "every option stays available (01b)")
    }

    func testEmailCollisionShowsVerifyAccessAndNeverMerges() async {
        let store = InMemorySessionStore()
        let app = model(.live(configured(FakePresenter(), store: store, merchantMe: noProfile, exchangeStatus: 409)))
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        guard case .accountExists(.google, _)? = app.onboardingPath.first else { return XCTFail("\(app.onboardingPath)") }
        XCTAssertNil(store.load(), "no session, no link")
        XCTAssertTrue(StubURLProtocol.calls.allSatisfy { !$0.path.contains("/link") }, "never calls a link endpoint")
    }

    func testSocialSignInNeverInheritsAnEmailMatchedDraft() async {
        let d = defaults()
        // An email signup on this device left a pre-session draft for the same address.
        let draft = SignupDraft(ownerId: nil, ownerEmail: "ana@gmail.com", form: SignupForm(name: "Otra", business: "Negocio ajeno", email: "ana@gmail.com"))
        d.set(try! JSONEncoder().encode(draft), forKey: "cobo.signupDraft")
        let app = model(.live(configured(FakePresenter(), merchantMe: noProfile)), d)
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        XCTAssertEqual(app.signup.business, "", "matching email is not the same account")
        XCTAssertEqual(app.signup.name, "Ana López")
        XCTAssertNil(app.savedSignupDraft())
    }
}

// MARK: - Phone optional + legacy accounts

@MainActor
final class PhoneOptionalTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testMerchantDecodesWithoutPhoneAndKeepsLegacyPhone() async throws {
        let store = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { call in
            call.path.hasSuffix("/merchant-me/invoke") ? .http(200, meJSON(state: "needs_bank_account")) : (catalog(call) ?? .http(404, "{}"))
        }
        let none = try await live(store).currentMerchant()
        XCTAssertNil(none?.phone)

        StubURLProtocol.handle { call in
            call.path.hasSuffix("/merchant-me/invoke") ? .http(200, meJSON(state: "pending", phone: "+525512345678",
                bank: #"{"id":"b","holderName":"Ana","entity":"PERSON","clabeMasked":"7771","status":"PENDING","errorMessage":null}"#))
                : (catalog(call) ?? .http(404, "{}"))
        }
        let app = model(.live(live(store)))
        await app.launch()
        XCTAssertEqual(app.route, .main, "legacy accounts still restore")
        XCTAssertEqual(app.merchant?.phone, "5512345678", "legacy contact number kept for display")
        XCTAssertEqual(app.activationBanner, .inReview)
    }

    func testOldDraftWithPhoneStillDecodes() throws {
        let json = #"{"ownerId":"u","ownerEmail":"a@b.co","form":{"name":"Ana","business":"Tacos","phone":"5512345678","email":"a@b.co"}}"#
        let d = try JSONDecoder().decode(SignupDraft.self, from: Data(json.utf8))
        XCTAssertEqual(d.form.business, "Tacos")
    }

    func testDemoProfileHasNoPhone() async throws {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "rico@ejemplo.com", password: strong)
        let m = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar Luna", email: "rico@ejemplo.com"))
        XCTAssertNil(m.phone)
    }
}

// MARK: - Activation: optional, recovery guards, no blind re-registration

@MainActor
final class ActivationGuardTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    private func signedInDemo(_ d: UserDefaults = defaults()) async throws -> (AppModel, DemoService, RecordingHaptics) {
        let demo = DemoService(store: .memory)
        let haptics = RecordingHaptics()
        let app = model(.demo(demo), d, haptics: haptics)
        app.beginSignup()
        app.signup = SignupForm(name: "Rico", business: "", email: "rico@ejemplo.com")
        app.signupPassword = strong
        try await app.createAccountWithEmail()
        XCTAssertEqual(app.onboardingPath, [.bankAccount], "Local demo preserves standalone onboarding")
        XCTAssertEqual(app.merchant?.businessName, "Tienda de Rico", "default display name, editable in Tu perfil")
        XCTAssertEqual(app.merchant?.name, "Rico", "the full name stays the typed one")
        return (app, demo, haptics)
    }

    func testDefaultBusinessNameAndEditingKeepLegalNamesSeparate() async throws {
        XCTAssertEqual(SignupForm.defaultBusinessName(name: "ana lópez", email: "x@y.com"), "Tienda de Ana")
        XCTAssertEqual(SignupForm.defaultBusinessName(name: "", email: "rico.perez@gmail.com"), "Tienda de Rico")
        XCTAssertEqual(SignupForm.defaultBusinessName(name: "", email: "7@x.com"), "Tienda")
        XCTAssertEqual(ReviewAccountView.grouped("002010077777777771", masked: true), "•••• •••• •••• ••77 71")
        XCTAssertEqual(ReviewAccountView.grouped("002010077777777771", masked: false), "0020 1007 7777 7777 71",
                       "all 18 digits stay inspectable before consent")
        let (app, demo, _) = try await signedInDemo()
        try await app.updateBusinessName("  Bazar Luna ")
        XCTAssertEqual(app.merchant?.businessName, "Bazar Luna")
        XCTAssertEqual(app.merchant?.name, "Rico", "renaming the business never touches the full name")
        let stored = try await demo.currentMerchant()
        XCTAssertEqual(stored?.businessName, "Bazar Luna")
        do { try await app.updateBusinessName("B"); XCTFail() } catch {}
    }

    func testSkipAllowsProductsWithPaymentsDisabled() async throws {
        let (app, _, _) = try await signedInDemo()
        app.skipActivation()
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.activationBanner, .notStarted)
        XCTAssertFalse(app.paymentsEnabled)
        let saved = try await app.saveProduct(id: nil, draft: ProductDraft(name: "Taco", priceText: "25"))
        XCTAssertEqual(saved.name, "Taco", "catalog works before activation")
        do { try await app.startCharge(SaleRequest(idempotencyKey: "k", items: [], amountCents: 100, concept: nil), origin: .quick); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .paymentsDisabled) }
    }

    func testExistingPortalAccountNeverSubmitsAndCatalogRemainsUsable() async throws {
        let (app, demo, _) = try await signedInDemo()
        app.showExistingPeyAccount()
        XCTAssertTrue(app.existingPeyAccountNeedsReview)
        XCTAssertEqual(app.onboardingPath, [.existingPeyAccount])
        app.bank.holder = "Ana López"; app.bank.clabe = "012180015826225713"; app.bank.ownershipConfirmed = true
        do { try await app.submitBankAccount(); XCTFail("must never register again") } catch {}
        let merchant = try await demo.currentMerchant()
        XCTAssertNil(merchant?.bankAccount)
        app.skipActivation()
        XCTAssertEqual(app.activationBanner, .existingAccount)
        let product = try await app.saveProduct(id: nil, draft: ProductDraft(name: "Taco", priceText: "25"))
        XCTAssertEqual(product.name, "Taco")
        await app.refreshMerchant()
        XCTAssertTrue(app.existingPeyAccountNeedsReview, "GET does not erase the portal safety reminder")
    }

    func testConsentAndOperationalGateBlockSubmission() async throws {
        let (app, demo, _) = try await signedInDemo()
        app.bank.holder = "Ana López"; app.bank.clabe = "012180015826225713"
        do { try await app.submitBankAccount(); XCTFail("consent required") } catch {}
        app.bank.ownershipConfirmed = true
        app.merchant?.activationAccess = MerchantActivationAccess(paymentsEligible: false, registrationEnabled: false,
            paymentsEnabled: false, publicProductionEnabled: false, operationReason: "activation_unavailable")
        do { try await app.submitBankAccount(); XCTFail("release guard required") } catch {}
        let merchant = try await demo.currentMerchant()
        XCTAssertNil(merchant?.bankAccount)
    }

    func testActiveButDisabledNeverAnnouncesReady() async throws {
        let (app, _, _) = try await signedInDemo()
        app.skipActivation()
        app.merchant?.activation = .active
        app.merchant?.paymentsEnabled = false
        app.sheet = nil
        app.showActivationTransitionIfNeeded()
        XCTAssertNil(app.sheet)
        XCTAssertEqual(app.activationBanner, .paymentsUnavailable)
    }

    func testActivateNowRunsBankFlowAndPending() async throws {
        let (app, _, haptics) = try await signedInDemo()
        XCTAssertEqual(app.onboardingPath, [.bankAccount])
        XCTAssertTrue(app.bank.holder.isEmpty, "legal holder is typed, never taken from the account name")
        app.bank.holder = "Ricardo Pérez López"; app.bank.clabe = "012180015826225713"; app.bank.ownershipConfirmed = true
        try await app.submitBankAccount()
        XCTAssertEqual(app.onboardingPath.last, .pendingActivation)
        XCTAssertEqual(app.activationBanner, .inReview)
        XCTAssertTrue(haptics.events.contains(.selection))
    }

    func testUnknownOutcomeNeverResubmits() async throws {
        let session = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        var meState = "needs_bank_account"
        StubURLProtocol.handle { call in
            switch call.path {
            case "/functions/merchant-me/invoke": return .http(200, meJSON(state: meState))
            case "/functions/bank-account-submit/invoke": return .fail(.timedOut)
            default: return catalog(call) ?? .http(404, "{}")
            }
        }
        let app = model(.live(live(session)))
        await app.refreshMerchant(routeAfter: true)
        XCTAssertEqual(app.route, .main)
        app.beginActivation()
        app.bank.holder = "Ana López"; app.bank.clabe = "012180015826225713"; app.bank.ownershipConfirmed = true
        do { try await app.submitBankAccount(); XCTFail() } catch { XCTAssertTrue((error as? ServiceError)?.isAmbiguous ?? false) }
        XCTAssertEqual(app.onboardingPath.last, .submissionUnconfirmed, "07a: no retry, no edit")
        XCTAssertEqual(StubURLProtocol.calls(to: "/bank-account-submit/invoke").count, 1, "never re-sent automatically")

        app.enterMain()
        await app.refreshMerchant()
        XCTAssertEqual(app.activationBanner, .confirming, "08b while the server still shows no account")
        app.beginActivation()
        XCTAssertEqual(app.route, .main, "no 'Activar cobros' after an unanswered submit")

        meState = "submission_unknown"
        await app.refreshMerchant()
        XCTAssertEqual(app.activationBanner, .confirming)
        XCTAssertEqual(StubURLProtocol.calls(to: "/bank-account-submit/invoke").count, 1)
    }

    func testKnownRejectionReturnsTo05WithFreshKey() async throws {
        let session = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { call in
            switch call.path {
            case "/functions/merchant-me/invoke": return .http(200, meJSON(state: "needs_bank_account"))
            case "/functions/bank-account-submit/invoke":
                return .http(502, #"{"error":{"code":"PROVIDER_REJECTED","message":"x","retryable":false,"details":{"providerCode":"INVALID_CLABE"}}}"#)
            default: return catalog(call) ?? .http(404, "{}")
            }
        }
        let app = model(.live(live(session)))
        await app.refreshMerchant(routeAfter: true)
        app.beginActivation()
        app.onboardingPath.append(.review)
        app.bank.holder = "Ana López"; app.bank.clabe = "012180015826225713"; app.bank.ownershipConfirmed = true
        let firstKey = app.bank.idempotencyKey
        do { try await app.submitBankAccount(); XCTFail() } catch {}
        XCTAssertEqual(app.onboardingPath, [.bankAccount], "05b: back on 05 with the data kept")
        XCTAssertNotNil(app.bankServerError)
        XCTAssertEqual(app.bank.clabe, "012180015826225713")
        XCTAssertNotEqual(app.bank.idempotencyKey, firstKey, "a corrected submit is a new request")
        XCTAssertFalse(app.submissionUnconfirmed)
        // v0.5 delta 2: the refused CLABE is never re-sent as-is.
        app.onboardingPath.append(.review); app.bank.ownershipConfirmed = true
        do { try await app.submitBankAccount(); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .clabeRefused("Esta CLABE ya no se puede usar. Usa una cuenta diferente.")) }
        XCTAssertEqual(StubURLProtocol.calls(to: "/bank-account-submit/invoke").count, 1, "same digits: no second POST")
    }

    func testServerCLABERefusalsAreKnownOutcomesOn05() async throws {
        let session = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        for (reason, copy) in [("clabe_already_registered", "Esta CLABE necesita revisión. Usa otra cuenta."),
                               ("clabe_unavailable", "No podemos usar esta CLABE.")] {
            StubURLProtocol.handle { call in
                switch call.path {
                case "/functions/merchant-me/invoke": return .http(200, meJSON(state: "needs_bank_account"))
                case "/functions/bank-account-submit/invoke":
                    return .http(409, #"{"error":{"code":"BANK_ACCOUNT_LOCKED","message":"x","retryable":false,"details":{"reason":"\#(reason)"}}}"#)
                default: return catalog(call) ?? .http(404, "{}")
                }
            }
            let app = model(.live(live(session)))
            await app.refreshMerchant(routeAfter: true)
            app.beginActivation(); app.onboardingPath.append(.review)
            app.bank.holder = "Ana López"; app.bank.clabe = "012180015826225713"; app.bank.ownershipConfirmed = true
            do { try await app.submitBankAccount(); XCTFail() } catch {}
            XCTAssertEqual(app.bankServerError, copy, reason)
            XCTAssertEqual(app.onboardingPath, [.bankAccount], reason)
            XCTAssertFalse(app.submissionUnconfirmed, "\(reason) is a known outcome, not 07a")
        }
        // Other lock reasons (pending, submission_unknown…) stay a generic lock with no re-send.
        let other = LiveService(baseURL: api, anonKey: anon, session: session, env: [:])
        let body = Data(#"{"error":{"code":"BANK_ACCOUNT_LOCKED","message":"x","retryable":false,"details":{"reason":"submission_unknown"}}}"#.utf8)
        XCTAssertEqual(other.mapError(status: 409, data: body), .bankAccountLocked)
    }

    func testCorrectionAfterErrorAsksForAnotherCLABE() async {
        let session = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        let bank = #"{"id":"b","holderName":"Ana López","entity":"PERSON","clabeMasked":"7771","status":"ERROR","errorMessage":null}"#
        let recovery = #"{"canResubmit":true,"sameClabeAllowed":false,"canCorrect":true,"autoResolution":"none","manualReconciliation":true,"reason":"provider_error"}"#
        StubURLProtocol.handle { call in
            call.path.hasSuffix("/merchant-me/invoke") ? .http(200, meJSON(state: "error", bank: bank, recovery: recovery)) : (catalog(call) ?? .http(404, "{}"))
        }
        let app = model(.live(live(session)))
        await app.refreshMerchant(routeAfter: true)
        XCTAssertEqual(app.merchant?.recovery?.sameClabeAllowed, false)
        app.beginCorrection()
        XCTAssertTrue(app.correctionNeedsNewClabe)
    }

    func testStatusReadFailureKeepsCachedStateAndRetriesWithGETOnly() async {
        let session = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        var fail = false
        StubURLProtocol.handle { call in
            if call.path.hasSuffix("/merchant-me/invoke") {
                return fail ? .fail(.notConnectedToInternet)
                    : .http(200, meJSON(state: "pending", bank: #"{"id":"b","holderName":"Ana","entity":"PERSON","clabeMasked":"7771","status":"PENDING","errorMessage":null}"#))
            }
            return catalog(call) ?? .http(404, "{}")
        }
        let app = model(.live(live(session)))
        await app.refreshMerchant(routeAfter: true)
        fail = true
        await app.refreshMerchant()
        XCTAssertTrue(app.activationFetchFailed)
        XCTAssertEqual(app.activationBanner, .inReview, "the cached state stays authoritative")
        fail = false
        await app.retryActivationStatus()
        XCTAssertFalse(app.activationFetchFailed)
        XCTAssertTrue(StubURLProtocol.calls(to: "/bank-account-submit/invoke").isEmpty, "Reintentar never POSTs")
    }


    func testSignedInServerFailureKeepsSessionAndOffersStatusRetry() async {
        let session = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { _ in .http(503, "{}") }
        let app = model(.live(live(session)))
        await app.launch()
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.activationBanner, .statusUnavailable)
        XCTAssertFalse(app.paymentsEnabled)
        XCTAssertNotNil(session.load())
    }

    func testApprovedAccountResumesEmptyCajaWithoutBankSubmission() async {
        let session = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        let bank = #"{"id":"existing-bank","holderName":"Ana","entity":"PERSON","clabeMasked":"7771","status":"ACTIVE","errorMessage":null}"#
        let approved = meJSON(state: "active", bank: bank)
            .replacingOccurrences(of: #""paymentsEnabled":false"#, with: #""paymentsEnabled":true"#)
        StubURLProtocol.handle { call in
            call.path.hasSuffix("/merchant-me/invoke") ? .http(200, approved) : (catalog(call) ?? .http(404, "{}"))
        }
        let app = model(.live(live(session)))
        await app.launch()
        XCTAssertEqual(app.route, .main)
        XCTAssertTrue(app.onboardingPath.isEmpty)
        XCTAssertEqual(app.merchant?.bankAccount?.id, "existing-bank")
        XCTAssertEqual(app.merchant?.activation, .active)
        XCTAssertTrue(app.catalogLoaded)
        XCTAssertTrue(app.products.isEmpty)
        XCTAssertTrue(StubURLProtocol.calls(to: "/bank-account-submit/invoke").isEmpty)
    }

    func testSignedInLaunchWithUnreadableStatusShows08cNotWelcome() async {
        let session = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        var fail = true
        StubURLProtocol.handle { call in
            if call.path.hasSuffix("/merchant-me/invoke") { return fail ? .fail(.notConnectedToInternet) : .http(200, meJSON(state: "pending",
                bank: #"{"id":"b","holderName":"Ana","entity":"PERSON","clabeMasked":"7771","status":"PENDING","errorMessage":null}"#)) }
            return catalog(call) ?? .http(404, "{}")
        }
        let app = model(.live(live(session)))
        await app.launch()
        XCTAssertEqual(app.route, .main, "a signed-in merchant is never shown the sign-in options")
        XCTAssertEqual(app.activationBanner, .statusUnavailable)
        XCTAssertFalse(app.paymentsEnabled)
        fail = false
        await app.retryActivationStatus()
        XCTAssertEqual(app.activationBanner, .inReview)
        XCTAssertTrue(StubURLProtocol.calls(to: "/bank-account-submit/invoke").isEmpty)
    }

    func testCorrectionOnlyWithServerCapability() async {
        let session = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        let bank = #"{"id":"b","holderName":"Ana López","entity":"BUSINESS","clabeMasked":"7771","status":"ERROR","errorMessage":"Banxico rejected"}"#
        var recovery: String? = nil
        StubURLProtocol.handle { call in
            call.path.hasSuffix("/merchant-me/invoke") ? .http(200, meJSON(state: "error", bank: bank, recovery: recovery)) : (catalog(call) ?? .http(404, "{}"))
        }
        let app = model(.live(live(session)))
        await app.refreshMerchant(routeAfter: true)
        app.sheet = nil
        XCTAssertEqual(app.activationBanner, .needsReview)
        XCTAssertFalse(app.canCorrectBankAccount, "older backend without recovery: fail closed")
        app.beginCorrection()
        XCTAssertEqual(app.route, .main)

        recovery = #"{"canResubmit":true,"canCorrect":true,"autoResolution":"none","manualReconciliation":false,"reason":"provider_error"}"#
        await app.refreshMerchant()
        XCTAssertTrue(app.canCorrectBankAccount)
        let oldKey = app.bank.idempotencyKey
        app.beginCorrection()
        XCTAssertEqual(app.onboardingPath, [.bankAccount])
        XCTAssertEqual(app.bank.holder, "Ana López"); XCTAssertEqual(app.bank.entity, .business)
        XCTAssertTrue(app.bank.clabe.isEmpty, "05c: CLABE empty")
        XCTAssertNotEqual(app.bank.idempotencyKey, oldKey)
    }
}

// MARK: - Email confirmation + resend (gated on delivery; works without a session)

@MainActor
final class EmailConfirmationTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testOptionalConfirmationCanBeRequestedWithoutSigningIn() async throws {
        StubURLProtocol.handle { call in
            call.path == "/auth/resend-confirmation" ? .http(200, "{}") : .http(404, "{}")
        }
        let app = model(.live(live(delivery: true)))
        app.beginLogin()
        app.loginEmail = "Fixture@example.com"
        app.loginPassword = "unsent"
        app.requestConfirmationFromLogin()
        XCTAssertEqual(app.onboardingPath.last, .confirmEmail)
        XCTAssertEqual(app.confirmContext, .resendRequest)
        XCTAssertEqual(app.loginPassword, "")
        XCTAssertTrue(StubURLProtocol.calls.isEmpty)
        try await app.resendConfirmation()
        XCTAssertEqual(StubURLProtocol.calls.map(\.path), ["/auth/resend-confirmation"])
        XCTAssertEqual(StubURLProtocol.calls.first?.json?["email"] as? String, "fixture@example.com")
        XCTAssertTrue(app.resendRequested)
    }

    func testUnconfirmedSignInShowsConfirmStateNotAnError() async throws {
        StubURLProtocol.handle { call in
            call.path == "/auth/signin" ? .http(403, #"{"error":"email confirmation required"}"#) : .http(404, "{}")
        }
        let app = model(.live(live(delivery: true)))
        app.beginLogin()
        app.loginEmail = "Ana@Example.com"; app.loginPassword = strong
        try await app.logInWithEmail()
        XCTAssertEqual(app.onboardingPath.last, .confirmEmail)
        XCTAssertEqual(app.confirmContext, .signInBlocked)
        XCTAssertEqual(app.loginEmail, "ana@example.com")
        XCTAssertTrue(app.loginPassword.isEmpty)
    }

    func testResendWorksWithoutSessionUsingEnteredEmail() async throws {
        StubURLProtocol.handle { call in
            call.path == "/auth/resend-confirmation" ? .http(200, #"{"message":"ok"}"#) : .http(404, "{}")
        }
        let store = InMemorySessionStore()
        let app = model(.live(live(store, delivery: true)))
        app.showConfirmEmail("ana@example.com", context: .signInBlocked)
        try await app.resendConfirmation()
        let call = try XCTUnwrap(StubURLProtocol.calls(to: "/auth/resend-confirmation").first)
        XCTAssertEqual(call.auth, "Bearer \(anon)", "anon key: no session needed")
        XCTAssertEqual(call.json?["email"] as? String, "ana@example.com")
        XCTAssertNil(store.load())
        XCTAssertTrue(StubURLProtocol.calls(to: "/auth/user").isEmpty, "never reads a (missing) session")
        XCTAssertEqual(app.resendNotice, "Si tu correo necesita confirmación, te enviamos un enlace.", "generic: no enumeration")
        XCTAssertTrue(app.resendRequested)
        XCTAssertGreaterThan(app.resendCooldown, 0)
        try await app.resendConfirmation()
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/resend-confirmation").count, 1, "cooldown blocks a second send")
    }

    func testResendIsUnavailableWithoutDelivery() async throws {
        StubURLProtocol.handle { _ in .http(200, "{}") }
        let app = model(.live(live(delivery: false)))
        app.showConfirmEmail("ana@example.com")
        XCTAssertFalse(app.emailDeliveryAvailable)
        try await app.resendConfirmation()
        XCTAssertTrue(StubURLProtocol.calls.isEmpty, "never claims or calls a send that would not be delivered")
    }

    func testResendRateLimitedSaysTryLater() async {
        StubURLProtocol.handle { _ in .http(429, #"{"error":"too many"}"#) }
        let app = model(.live(live(delivery: true)))
        app.showConfirmEmail("ana@example.com")
        do { try await app.resendConfirmation(); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .validation("Intenta más tarde.")) }
        XCTAssertGreaterThan(app.resendCooldown, 0)
    }
}

// MARK: - Demo fixture social (DEBUG design QA only)

@MainActor
final class DemoSocialTests: XCTestCase {
    func testSimulatedSocialRefusesEmailMatchedPasswordAccount() async throws {
        let demo = DemoService(store: .memory, simulatedSocial: true)
        _ = try await demo.signUp(email: "rico@gmail.com", password: strong)
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar Luna", email: "rico@gmail.com"))
        await demo.logout()
        let app = model(.demo(demo))
        app.route = .welcome
        await app.loadSocialProviders()
        await app.signIn(with: .google)
        XCTAssertEqual(app.onboardingPath, [.accountExists(.google, maskedEmail: "r•••@gmail.com")])
        let signedIn = await demo.hasSession()
        XCTAssertFalse(signedIn, "no session and no merge")
        let user = try? await demo.authUser()
        XCTAssertNil(user)
    }

    func testAppleWithoutNameAsksForIt() async {
        let demo = DemoService(store: .memory, simulatedSocial: true)
        let app = model(.demo(demo))
        await app.loadSocialProviders()
        await app.signIn(with: .apple)
        XCTAssertEqual(app.onboardingPath, [.business])
        XCTAssertTrue(app.signup.name.isEmpty)
        XCTAssertTrue(app.accountUser?.isPrivateRelayEmail ?? false)
    }
}

// MARK: - Local demo must enforce the same v0.5 recovery boundary as live

final class DemoRecoveryParityTests: XCTestCase {
    private let first = "002010077777777771"
    private let second = "012180015826225713"

    private func registered() async throws -> DemoService {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "recovery@example.com", password: strong)
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar", email: "recovery@example.com"))
        _ = try await submit(demo, first, key: "first")
        return demo
    }

    private func submit(_ demo: DemoService, _ clabe: String, key: String, acknowledge: Bool = false) async throws -> Merchant {
        try await demo.submitBankAccount(holderName: "Ricardo Pérez López", clabe: clabe, entity: .person,
                                         idempotencyKey: key, acknowledgeUnknownPrevious: acknowledge)
    }

    func testUnknownCannotUnlockWithAcknowledgmentDifferentAccountOrElapsedTime() async throws {
        let original = try await registered()
        await original.demoSetBankStatus(.submissionUnknown)
        let snapshot = await original.state
        // Relaunch with a clock decades ahead: waiting never proves the previous POST was not accepted.
        let demo = DemoService(initial: snapshot, clock: { Date(timeIntervalSince1970: 4_000_000_000) })
        for clabe in [first, second] {
            for acknowledge in [false, true] {
                do {
                    _ = try await submit(demo, clabe, key: UUID().uuidString, acknowledge: acknowledge)
                    XCTFail("An unknown submission must never create a second registration")
                } catch { XCTAssertEqual(error as? ServiceError, .bankAccountLocked) }
            }
        }
        let after = await demo.state
        XCTAssertEqual(after, snapshot)
        let replay = try await submit(demo, first, key: "first", acknowledge: true)
        XCTAssertEqual(replay.bankAccount?.id, snapshot.merchant?.bankAccount?.id)
        XCTAssertEqual(replay.activation, .submissionUnknown)
        XCTAssertEqual(replay.recovery?.canCorrect, false)
        XCTAssertEqual(replay.recovery?.canResubmit, false)
        XCTAssertEqual(replay.recovery?.autoResolution, "none")
        XCTAssertEqual(replay.recovery?.manualReconciliation, true)
    }

    func testErrorAndRejectedReserveOldCLABEsAcrossCorrectionAndReload() async throws {
        for status in [BankAccountStatus.error, .rejected] {
            let demo = try await registered()
            await demo.demoSetBankStatus(status)
            let before = await demo.state
            XCTAssertEqual(before.merchant?.recovery?.canCorrect, true)
            XCTAssertEqual(before.merchant?.recovery?.sameClabeAllowed, false)
            XCTAssertEqual(before.merchant?.recovery?.manualReconciliation, status == .error)
            do {
                _ = try await submit(demo, first, key: "same", acknowledge: true)
                XCTFail("Refused CLABE remains reserved")
            } catch { guard case .clabeRefused = error as? ServiceError else { return XCTFail("Expected CLABE-specific refusal: \(error)") } }
            let unchanged = await demo.state
            XCTAssertEqual(unchanged, before)
            let corrected = try await submit(demo, second, key: "different")
            XCTAssertNotEqual(corrected.bankAccount?.id, before.merchant?.bankAccount?.id)
            XCTAssertEqual(corrected.activation, .pending)
            await demo.demoSetBankStatus(status)
            let saved = await demo.state
            let decoded = try JSONDecoder.cobo.decode(DemoService.State.self, from: JSONEncoder.cobo.encode(saved))
            let restored = DemoService(initial: decoded)
            do {
                _ = try await submit(restored, first, key: "old-after-reload")
                XCTFail("Retired bank CLABE must remain reserved after reload")
            } catch { guard case .clabeRefused = error as? ServiceError else { return XCTFail("Expected CLABE-specific refusal: \(error)") } }
        }
    }

    func testCorrectionRequiresExplicitCapability() async throws {
        let demo = try await registered()
        await demo.demoSetBankStatus(.error)
        var denied = await demo.state
        denied.merchant?.recovery = ActivationRecovery(canResubmit: true, canCorrect: false)
        let service = DemoService(initial: denied)
        do {
            _ = try await submit(service, second, key: "denied")
            XCTFail("A different account alone cannot bypass the correction capability")
        } catch { XCTAssertEqual(error as? ServiceError, .bankAccountLocked) }
        let after = await service.state
        XCTAssertEqual(after, denied)
    }

    @MainActor func testAppCorrectionFailsClosedForDemoWithoutCapability() async throws {
        let demo = try await registered()
        await demo.demoSetBankStatus(.error)
        let app = model(.demo(demo))
        app.merchant = try await demo.currentMerchant()
        XCTAssertTrue(app.canCorrectBankAccount)
        app.merchant?.recovery = nil
        XCTAssertFalse(app.canCorrectBankAccount)
        app.beginCorrection()
        XCTAssertFalse(app.correctingBankAccount)
    }

    func testLegacyStoreLoadsAndKeepsOldBankReserved() async throws {
        let demo = try await registered()
        await demo.demoSetBankStatus(.error)
        let snapshot = await demo.state
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder.cobo.encode(snapshot)) as? [String: Any])
        json.removeValue(forKey: "bankClabeDigests")
        json.removeValue(forKey: "legacyBankClabeLast4")
        var merchant = try XCTUnwrap(json["merchant"] as? [String: Any])
        merchant.removeValue(forKey: "recovery")
        json["merchant"] = merchant
        let old = try JSONDecoder.cobo.decode(DemoService.State.self, from: JSONSerialization.data(withJSONObject: json))
        let migrated = DemoService(initial: old)
        let current = try await migrated.currentMerchant()
        XCTAssertEqual(current?.recovery?.canCorrect, true)
        do {
            _ = try await submit(migrated, first, key: "legacy-same")
            XCTFail("Legacy last-four-only bank must stay reserved")
        } catch { guard case .clabeRefused = error as? ServiceError else { return XCTFail("Expected CLABE-specific refusal: \(error)") } }
        let corrected = try await submit(migrated, second, key: "legacy-different")
        XCTAssertEqual(corrected.activation, .pending)
    }
}


@MainActor
final class PasswordResetGateTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testConfirmationOnDoesNotEnableReset() async throws {
        StubURLProtocol.handle { _ in .http(200, "{}") }
        let app = model(.live(live(delivery: true)))
        XCTAssertTrue(app.emailDeliveryAvailable)
        XCTAssertFalse(app.passwordResetAvailable)
        do { try await app.requestPasswordReset(email: "ana@example.com"); XCTFail("reset must stay off") }
        catch { XCTAssertNotNil(error as? ServiceError) }
        XCTAssertTrue(StubURLProtocol.calls.isEmpty)
        app.showConfirmEmail("ana@example.com")
        try await app.resendConfirmation()
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/resend-confirmation").count, 1)
        XCTAssertTrue(StubURLProtocol.calls(to: "/auth/forgot-password").isEmpty)
    }

    func testIndependentlyEnabledResetCallsEndpoint() async throws {
        StubURLProtocol.handle { _ in .http(200, "{}") }
        let app = model(.live(live(delivery: false, reset: true)))
        XCTAssertFalse(app.emailDeliveryAvailable)
        XCTAssertTrue(app.passwordResetAvailable)
        try await app.requestPasswordReset(email: "ana@example.com")
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/forgot-password").count, 1)
    }

    func testMissingAndExplicitResetConfiguration() throws {
        let empty = Bundle(for: Self.self)
        XCTAssertFalse(ServiceFactory.config(bundle: empty, env: [:]).authPasswordReset)
        XCTAssertFalse(ServiceFactory.config(bundle: empty, env: ["COBO_AUTH_EMAIL_DELIVERY": "on"]).authPasswordReset)
        for value in ["off", "", "$(COBO_AUTH_PASSWORD_RESET)", "unexpected"] {
            XCTAssertFalse(ServiceFactory.config(bundle: empty, env: ["COBO_AUTH_PASSWORD_RESET": value]).authPasswordReset)
        }
        let cfg = ServiceFactory.config(bundle: empty, env: ["COBO_SERVICE_MODE": "live", "COBO_API_BASE_URL": api.absoluteString,
            "COBO_VOLCANO_ANON_KEY": anon, "COBO_AUTH_PASSWORD_RESET": "on"])
        XCTAssertTrue(cfg.authPasswordReset)
        guard case .live(let service) = ServiceFactory.make(config: cfg) else { return XCTFail("live config") }
        XCTAssertTrue(service.authPasswordReset)
        XCTAssertFalse(service.authEmailDelivery)
    }
}

// MARK: - Account recovery (issue 1/7). Deterministic: stubbed Volcano wire + local fixture, no email, no real account.
// Wire shapes are Volcano's AuthForgotPassword / AuthResetPassword handlers (internal/handlers/auth_password_reset.go).

private let recoveryToken = String(repeating: "ab", count: 32)
private let resetOK = #"{"message":"Password reset successful. Please sign in with your new password."}"#

final class RecoveryLinkTests: XCTestCase {
    func testAcceptsCodeCoBoEnvelopeAndVolcanoLink() {
        let generated = "https://volcano.dev/auth/reset?token=\(recoveryToken)"
        let encoded = generated.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
        XCTAssertEqual(RecoveryLink.token(from: "  \(recoveryToken.uppercased())\n"), recoveryToken)
        XCTAssertEqual(RecoveryLink.token(from: "https://cobo.example/reset#reset_url=\(encoded)"), recoveryToken)
        XCTAssertEqual(RecoveryLink.token(from: generated), recoveryToken)
    }

    func testRejectsEverythingElseWithoutGuessing() {
        let good = "https://volcano.dev/auth/reset?token=\(recoveryToken)"
        let encoded = good.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
        for bad in ["", "bogus", String(recoveryToken.dropLast()), recoveryToken + "a", String(repeating: "g", count: 64),
                    "https://volcano.dev/auth/reset?token=\(recoveryToken)&token=\(recoveryToken)",
                    "https://volcano.dev/auth/reset",
                    "javascript:alert(1)?token=\(recoveryToken)", "cobo://reset?token=\(recoveryToken)",
                    "https://user:pw@volcano.dev/auth/reset?token=\(recoveryToken)",
                    "https://cobo.example/reset?x=1#reset_url=\(encoded)",
                    "https://cobo.example/reset#reset_url=\(encoded)&reset_url=\(encoded)",
                    "https://cobo.example/reset#confirmation_url=\(encoded)",
                    "https://cobo.example/reset#reset_url=not-a-url",
                    String(repeating: "a", count: 5000)] {
            XCTAssertNil(RecoveryLink.token(from: bad), bad.prefix(80).description)
        }
    }
}

@MainActor
final class PasswordRecoveryFlowTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testResetIsOffUnlessIndependentlyEnabledAndNeverSendsWhenOff() async {
        StubURLProtocol.handle { _ in .http(200, resetOK) }
        let app = model(.live(live(delivery: true, reset: false)))
        do { try await app.resetPassword(link: recoveryToken, newPassword: strong); XCTFail("reset must stay off") }
        catch { if case .notConfigured = error as? ServiceError {} else { XCTFail("\(error)") } }
        XCTAssertTrue(StubURLProtocol.calls.isEmpty)
    }

    func testMalformedLinkIsRejectedOnDevice() async {
        StubURLProtocol.handle { _ in .http(200, resetOK) }
        let app = model(.live(live(reset: true)))
        do { try await app.resetPassword(link: "https://volcano.dev/auth/reset", newPassword: strong); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .recoveryTokenInvalid) }
        XCTAssertTrue(StubURLProtocol.calls.isEmpty, "a link without one valid token is never sent")
    }

    func testPastedEmailLinkSendsOnlyTheTokenThenReturnsToSignIn() async throws {
        StubURLProtocol.handle { _ in .http(200, resetOK) }
        let app = model(.live(live(reset: true)))
        app.loginEmail = "ana@example.com"; app.loginPassword = "vieja"
        app.onboardingPath = [.login, .forgotPassword, .resetPassword]
        let inner = "https://volcano.dev/auth/reset?token=\(recoveryToken)".addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
        try await app.resetPassword(link: "https://cobo.example/reset#reset_url=\(inner)", newPassword: strong)
        let call = try XCTUnwrap(StubURLProtocol.calls(to: "/auth/reset-password").first)
        XCTAssertEqual(call.auth, "Bearer \(anon)")
        XCTAssertEqual(call.json?["token"] as? String, recoveryToken)
        XCTAssertEqual(call.json?["new_password"] as? String, strong)
        XCTAssertEqual(call.json?.count, 2)
        XCTAssertEqual(app.onboardingPath, [.login])
        XCTAssertEqual(app.loginEmail, "ana@example.com")
        XCTAssertEqual(app.loginPassword, "")
        XCTAssertNotNil(app.authNotice)
    }

    func testExpiredUsedAndUnknownTokensAreDeadLinksButBadKeyIsConfiguration() async {
        let app = model(.live(live(reset: true)))
        for message in ["invalid or expired recovery token", "recovery token has expired"] {
            StubURLProtocol.handle { _ in .http(401, #"{"error":"\#(message)"}"#) }
            do { try await app.resetPassword(link: recoveryToken, newPassword: strong); XCTFail() }
            catch { XCTAssertEqual(error as? ServiceError, .recoveryTokenInvalid, message) }
        }
        StubURLProtocol.handle { _ in .http(401, #"{"error":"invalid anon key"}"#) }
        do { try await app.resetPassword(link: recoveryToken, newPassword: strong); XCTFail() }
        catch { if case .notConfigured = error as? ServiceError {} else { XCTFail("bad key is not an expired link: \(error)") } }
    }

    func testPolicyReuseAndDisabledResponsesAreHonest() async {
        let app = model(.live(live(reset: true)))
        let cases: [(Int, String, ServiceError)] = [
            (400, "password was used recently, cannot reuse last 3 passwords", .passwordRejected("Ya usaste esta contraseña. Elige otra.")),
            (400, "password appears in a known data breach; choose a different password",
             .passwordRejected("Esta contraseña aparece en filtraciones conocidas o es muy común. Elige otra.")),
            (403, "password reset is disabled for this project", .authForbidden("La recuperación de contraseña no está habilitada.")),
            (429, "rate limit exceeded, try again later", .rateLimited(retryAfter: nil)),
        ]
        for (status, message, expected) in cases {
            StubURLProtocol.handle { _ in .http(status, #"{"error":"\#(message)"}"#) }
            do { try await app.resetPassword(link: recoveryToken, newPassword: strong); XCTFail() }
            catch { XCTAssertEqual(error as? ServiceError, expected, message) }
        }
    }

    /// Volcano revokes every session on reset. A session still on this device is dropped, never reused.
    func testResetDropsAnyStoredSessionAndAccountState() async throws {
        let store = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { call in
            call.path == "/auth/reset-password" ? .http(200, resetOK) : .http(401, #"{"error":"session has been revoked"}"#)
        }
        let app = model(.live(live(store, reset: true)))
        app.loginEmail = "ana@example.com"
        try await app.resetPassword(link: recoveryToken, newPassword: strong)
        XCTAssertNil(store.load())
        XCTAssertNil(app.merchant)
        XCTAssertEqual(app.route, .onboarding)
        XCTAssertEqual(app.onboardingPath, [.login])
        XCTAssertEqual(app.loginEmail, "ana@example.com", "the merchant signs in again with the same email")
    }

    /// Same generic answer whether the email has a password, only Google, or no account (anti-enumeration).
    func testForgotPasswordIsIdenticalForPasswordSocialOnlyAndUnknownEmails() async throws {
        StubURLProtocol.handle { _ in .http(200, #"{"message":"If the email exists, a password reset link has been sent"}"#) }
        let app = model(.live(live(reset: true)))
        for email in ["ana@example.com", "google-only@example.com", "nadie@example.com"] {
            try await app.requestPasswordReset(email: email)
        }
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/forgot-password").count, 3)
        XCTAssertNil(app.authNotice); XCTAssertEqual(app.route, .launching)
    }
}

// MARK: - Revoked / expired sessions (another device reset the password, or the session expired)

@MainActor
final class RevokedSessionTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    private func revoked(_ call: StubURLProtocol.Call) -> StubURLProtocol.Reply {
        call.path == "/auth/refresh" ? .http(401, #"{"error":"invalid refresh token"}"#)
                                     : .http(401, #"{"error":"session has been revoked"}"#)
    }

    func testColdLaunchWithRevokedSessionLandsOnWelcomeWithNothingKept() async {
        let store = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle(revoked)
        let app = model(.live(live(store)))
        await app.launch()
        XCTAssertEqual(app.route, .welcome)
        XCTAssertNil(store.load())
        XCTAssertNil(app.merchant)
        XCTAssertTrue(app.onboardingPath.isEmpty)
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/refresh").count, 1, "one refresh attempt, no retry loop")
    }

    func testExpiredAccessTokenIsRefreshedSilentlyOnColdLaunch() async {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        let store = InMemorySessionStore(AuthSession(accessToken: "old", refreshToken: "r1", expiresAt: t0.addingTimeInterval(-60)))
        let s = stubSession()
        let service = LiveService(baseURL: api, anonKey: anon, session: store, http: s, photoHTTP: s, paymentMode: .demo, now: { t0 }, env: [:])
        StubURLProtocol.handle { call in
            if call.path == "/auth/refresh" {
                return .http(200, #"{"access_token":"new","token_type":"bearer","expires_in":3600,"refresh_token":"r2","user":{"id":"u","email":"ana@example.com","email_confirmed":true,"status":"active"}}"#)
            }
            if call.path.hasSuffix("/merchant-me/invoke") {
                return call.auth == "Bearer new" ? .http(200, meJSON(state: "needs_bank_account")) : .http(401, #"{"error":"jwt expired"}"#)
            }
            return catalog(call) ?? .http(404, "{}")
        }
        let app = model(.live(service))
        await app.launch()
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(store.load()?.refreshToken, "r2")
    }

    func testRevocationWhileSignedInSignsOutAndWipesTheAccount() async {
        let store = InMemorySessionStore(AuthSession(accessToken: "a", refreshToken: "r", expiresAt: nil))
        StubURLProtocol.handle { call in
            if call.path.hasSuffix("/merchant-me/invoke") { return .http(200, meJSON(state: "needs_bank_account")) }
            return catalog(call) ?? .http(404, "{}")
        }
        let app = model(.live(live(store)))
        await app.launch()
        XCTAssertEqual(app.route, .main)
        XCTAssertNotNil(app.merchant)

        StubURLProtocol.handle(revoked) // e.g. a password reset on another device
        await app.refreshMerchant()
        XCTAssertEqual(app.route, .welcome)
        XCTAssertNil(app.merchant)
        XCTAssertNil(store.load())
        XCTAssertTrue(app.products.isEmpty && app.sales.isEmpty)
    }
}

// MARK: - Same-email collisions (local fixture: never touches real identities)

final class SameEmailCollisionTests: XCTestCase {
    func testGoogleNeverMergesIntoPasswordAccountBeforeOrAfterReset() async throws {
        let demo = DemoService(store: .memory, simulatedSocial: true, simulatedPasswordReset: true)
        let email = DemoService.socialFixture(.google).email
        _ = try await demo.signUp(email: email, password: strong)
        await demo.logout()
        do { _ = try await demo.signIn(with: .google); XCTFail("never merged on email") }
        catch { XCTAssertEqual(error as? ServiceError, .socialAccountExists(.google, email: email)) }

        let newPassword = "otra frase larga y muy segura"
        try await demo.requestPasswordReset(email: email)
        try await demo.resetPassword(token: DemoService.simulatedRecoveryToken, newPassword: newPassword)
        let signedIn = await demo.hasSession()
        XCTAssertFalse(signedIn, "reset revokes sessions")
        do { _ = try await demo.signIn(email: email, password: strong); XCTFail("old password stops working") }
        catch { XCTAssertEqual(error as? ServiceError, .invalidCredentials) }
        _ = try await demo.signIn(email: email, password: newPassword)
        await demo.logout()
        do { _ = try await demo.signIn(with: .google); XCTFail("a reset never links Google") }
        catch { XCTAssertEqual(error as? ServiceError, .socialAccountExists(.google, email: email)) }
    }

    func testSocialOnlyAccountHasNoPasswordToReset() async throws {
        let demo = DemoService(store: .memory, simulatedSocial: true, simulatedPasswordReset: true)
        _ = try await demo.signIn(with: .google)
        await demo.logout()
        try await demo.requestPasswordReset(email: DemoService.socialFixture(.google).email) // generic, nothing sent
        do { try await demo.resetPassword(token: DemoService.simulatedRecoveryToken, newPassword: strong); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .recoveryTokenInvalid) }
        do { _ = try await demo.signIn(email: DemoService.socialFixture(.google).email, password: strong); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .invalidCredentials) }
    }

    func testReleaseShapedDemoNeverOffersReset() async {
        let demo = DemoService(store: .memory)
        XCTAssertFalse(demo.authPasswordReset)
        do { try await demo.requestPasswordReset(email: "ana@example.com"); XCTFail() }
        catch { if case .notConfigured = error as? ServiceError {} else { XCTFail("\(error)") } }
    }
}
