import Foundation
import AuthenticationServices
import UIKit
import OSLog

// Social sign-in (Onboarding v2, Paper p-7-2) through Volcano's browser OAuth flow
// (docs/backend/native-auth.md "The exact contract"):
//   1. GET  {api}/auth/oauth/{provider}/authorize?anon_key&redirect_url&response_mode=code&client_state={nonce}
//   2. provider ⇄ Volcano callback
//   3. Volcano 303 → {redirect_url}?code=…&state={nonce}   (or ?error=…)
//   4. POST {api}/auth/oauth/exchange {code, redirect_url}  (anon key) → normal Volcano session
//
// Security rules implemented here:
// - The callback is an **https** URL on the app's associated domain, intercepted by ASWebAuthenticationSession
//   (`.https(host:path:)`, iOS 17.4+). Volcano's exchange has no PKCE, so a custom-scheme bounce would let any app
//   that registers the scheme redeem the code. There is no custom-scheme fallback. On iOS 17.0–17.3 social sign-in
//   is unavailable and only email is shown.
// - `state` is 256 random bits per attempt, compared in constant time, and used once.
// - Ephemeral browser session: no Safari cookies are shared.
// - A provider is offered only when the build enables it, the callback host serves an AASA listing this app under
//   `webcredentials` (without it iOS cannot intercept the callback), AND a live authorize preflight answers with a
//   redirect (a 404 "provider not configured" hides it). No button is shown on speculation.
// - An email collision (409) is reported as such. Accounts are never merged because emails match.

/// Allowlisted diagnostics only: never accept a URL, code, token, email or server error string.
struct SocialAuthDiagnostic: Equatable {
    enum Stage: String {
        case browserAssociationRejected = "G01D", browserContextMissing = "G01M", browserContextInvalid = "G01I"
        case browserStarting = "G01S", browserStarted = "G01R", browserStartFailed = "G01F"
        case browserTimedOut = "G01T", browserAnchorMissing = "G01A", browserCancelled = "G01C"
        case browser = "G01", callbackOrigin = "G02", callbackFields = "G03", callbackState = "G04"
        case callbackOutcome = "G05", exchangeRequest = "G06", exchangeResponse = "G07"
        case exchangeDecode = "G08", exchangeIdentity = "G09", sessionSave = "G10", sessionSaved = "G11"
        case merchantRead = "G12", complete = "G13"
        case callbackComponents = "G02C", callbackScheme = "G02S", callbackHost = "G02H"
        case callbackPath = "G02P", callbackQueryMissing = "G02Q", callbackCredentials = "G02U"
        case callbackDefaultPort = "G02PD", callbackOtherPort = "G02PO"
        case callbackEmptyFragment = "G02FE", callbackNonemptyFragment = "G02FV"
    }
    let stage: Stage
    let httpStatus: Int?
    var reference: String { stage.rawValue + (httpStatus.map { "-\($0)" } ?? "") }
    private static let logger = Logger(subsystem: "mx.cobo.app", category: "SocialAuth")
    func log() { Self.logger.notice("stage=\(stage.rawValue, privacy: .public) http=\(httpStatus ?? 0, privacy: .public)") }
}

/// What a build needs for social sign-in. Built from `COBO_OAUTH_PROVIDERS` + `COBO_OAUTH_CALLBACK_URL`.
struct OAuthConfiguration {
    var providers: [SocialProvider]
    var callback: URL
    var presenter: WebAuthPresenting
    /// "<TEAM>.mx.cobo.app". The callback host's AASA must list it, or no provider is shown.
    var appIdentifier: String
    /// Cached preflight answers for this launch (provider → usable).
    var preflight: [SocialProvider: Bool] = [:]
    var associationVerified: Bool?
}

/// Presents the provider page and returns the intercepted https callback URL.
/// Throws `ServiceError.socialCancelled` when the person closes the sheet.
protocol WebAuthPresenting: AnyObject, Sendable {
    /// False on iOS < 17.4, where an https callback cannot be intercepted.
    var supportsHTTPSCallback: Bool { get }
    func authenticate(url: URL, callback: URL) async throws -> URL
}

/// A bounded, exactly-once continuation: a browser that never calls back must not lock Welcome forever.
/// The browser completion and deadline run on the main actor; late callbacks cannot finish a new attempt.
struct WebAuthBrowserError: Error {
    let stage: SocialAuthDiagnostic.Stage
}

/// Inspect only known OS error fields in memory. Never return/log raw descriptions or userInfo.
/// ASWebAuthenticationSession Code=1 can also contain an explicit association rejection.
/// This is diagnostic categorization only; it never changes callback/authentication validation.
enum WebAuthErrorClassifier {
    static func failure(_ error: Error?) -> Error {
        guard let error else { return ServiceError.socialFailed }
        let ns = error as NSError
        guard ns.domain == ASWebAuthenticationSessionError.errorDomain else { return ServiceError.socialFailed }
        if ns.code == ASWebAuthenticationSessionError.Code.presentationContextNotProvided.rawValue {
            return WebAuthBrowserError(stage: .browserContextMissing)
        }
        if ns.code == ASWebAuthenticationSessionError.Code.presentationContextInvalid.rawValue {
            return WebAuthBrowserError(stage: .browserContextInvalid)
        }
        if ns.code == ASWebAuthenticationSessionError.Code.canceledLogin.rawValue {
            if associationRejected(ns, depth: 0) { return WebAuthBrowserError(stage: .browserAssociationRejected) }
            return ServiceError.socialCancelled
        }
        return ServiceError.socialFailed
    }

    private static func associationRejected(_ error: NSError, depth: Int) -> Bool {
        guard depth < 3 else { return false }
        for key in [NSLocalizedDescriptionKey, NSLocalizedFailureReasonErrorKey, "NSDebugDescription"] {
            guard let text = (error.userInfo[key] as? String)?.lowercased() else { continue }
            if text.contains("not associated with domain") || text.contains("requires associated domains using the webcredentials") {
                return true
            }
        }
        if let underlying = error.userInfo[NSUnderlyingErrorKey] as? NSError {
            return associationRejected(underlying, depth: depth + 1)
        }
        return false
    }
}

@MainActor
final class WebAuthAttempt {
    private var continuation: CheckedContinuation<URL, Error>?
    private var deadline: Task<Void, Never>?
    private var cancelBrowser: (() -> Void)?

    func run(timeoutNanoseconds: UInt64 = 120_000_000_000,
             start: (@escaping (Result<URL, Error>) -> Void) -> Bool,
             cancel: @escaping () -> Void) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            cancelBrowser = cancel
            let started = start { [weak self] result in self?.finish(result) }
            guard self.continuation != nil else { return }
            guard started else {
                finish(.failure(WebAuthBrowserError(stage: .browserStartFailed)), cancel: true)
                return
            }
            deadline = Task { [weak self] in
                do { try await Task.sleep(nanoseconds: timeoutNanoseconds) } catch { return }
                self?.finish(.failure(WebAuthBrowserError(stage: .browserTimedOut)), cancel: true)
            }
        }
    }

    private func finish(_ result: Result<URL, Error>, cancel: Bool = false) {
        guard let continuation else { return }
        self.continuation = nil
        deadline?.cancel()
        deadline = nil
        let cancelAction = cancelBrowser
        cancelBrowser = nil
        if cancel { cancelAction?() }
        continuation.resume(with: result)
    }
}

final class SystemWebAuthPresenter: NSObject, WebAuthPresenting, ASWebAuthenticationPresentationContextProviding, @unchecked Sendable {
    var supportsHTTPSCallback: Bool {
        if #available(iOS 17.4, *) { return true }
        return false
    }

    @MainActor private var current: ASWebAuthenticationSession?
    @MainActor private var anchor: UIWindow?

    @MainActor
    func authenticate(url: URL, callback: URL) async throws -> URL {
        guard #available(iOS 17.4, *), let host = callback.host else { throw ServiceError.socialUnavailable }
        // A fabricated UIWindow is not a usable presentation context. Fail visibly instead of waiting on it.
        guard let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
            .filter({ $0.activationState == .foregroundActive })
            .flatMap(\.windows).first(where: { $0.isKeyWindow && !$0.isHidden }) else {
            throw WebAuthBrowserError(stage: .browserAnchorMissing)
        }
        anchor = window
        defer { current = nil; anchor = nil }
        let attempt = WebAuthAttempt()
        SocialAuthDiagnostic(stage: .browserStarting, httpStatus: nil).log()
        return try await attempt.run(start: { completion in
            let session = ASWebAuthenticationSession(url: url, callback: .https(host: host, path: callback.path)) { url, error in
                Task { @MainActor in
                    if let url { completion(.success(url)); return }
                    let failure = WebAuthErrorClassifier.failure(error)
                    if failure as? ServiceError == .socialCancelled {
                        SocialAuthDiagnostic(stage: .browserCancelled, httpStatus: nil).log()
                    }
                    completion(.failure(failure))
                }
            }
            session.prefersEphemeralWebBrowserSession = true
            session.presentationContextProvider = self
            current = session
            let started = session.start()
            SocialAuthDiagnostic(stage: started ? .browserStarted : .browserStartFailed, httpStatus: nil).log()
            return started
        }, cancel: { [weak self] in self?.current?.cancel() })
    }

    @MainActor
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        // authenticate has already retained the active scene's real window for this attempt.
        anchor ?? ASPresentationAnchor()
    }
}

enum OAuthState {
    /// 256-bit random hex nonce for `client_state`.
    static func make() -> String {
        var g = SystemRandomNumberGenerator()
        return (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255, using: &g)) }.joined()
    }

    /// Constant-time comparison so the check leaks nothing about the expected nonce.
    static func matches(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count, !x.isEmpty else { return false }
        return zip(x, y).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }
}

extension LiveService: SocialAuthenticating {
    func recordSocialStage(_ stage: SocialAuthDiagnostic.Stage, httpStatus: Int? = nil) {
        let diagnostic = SocialAuthDiagnostic(stage: stage, httpStatus: httpStatus)
        socialDiagnostic = diagnostic
        diagnostic.log()
    }

    func configureOAuth(providers: [SocialProvider], callback: URL, presenter: WebAuthPresenting, appIdentifier: String) {
        guard let target = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              target.scheme == "https", target.host?.isEmpty == false, target.port == nil,
              target.user == nil, target.password == nil, target.fragment == nil, target.query == nil,
              target.percentEncodedPath == "/auth/callback",
              appIdentifier.split(separator: ".").first.map({ $0.count == 10 }) == true else { return }
        oauth = OAuthConfiguration(providers: providers, callback: callback, presenter: presenter, appIdentifier: appIdentifier)
    }

    /// `GET https://<callback host>/.well-known/apple-app-site-association`: 200, no redirect, JSON whose
    /// `webcredentials.apps` contains this app. A missing or wrong file means iOS would never deliver the callback.
    private func associationReady() async -> Bool {
        guard let oauth, let host = oauth.callback.host,
              let url = URL(string: "https://\(host)/.well-known/apple-app-site-association") else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 10
        req.cachePolicy = .reloadIgnoringLocalCacheData
        guard let (data, resp) = try? await http.data(for: req, delegate: NoRedirect()),
              (resp as? HTTPURLResponse)?.statusCode == 200, resp.mimeType == "application/json",
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let apps = (json["webcredentials"] as? [String: Any])?["apps"] as? [String] else { return false }
        return apps.contains(oauth.appIdentifier)
    }

    func authorizeURL(_ provider: SocialProvider, state: String) -> URL? {
        guard let oauth else { return nil }
        var c = URLComponents(url: baseURL.appendingPathComponent("auth/oauth/\(provider.rawValue)/authorize"),
                              resolvingAgainstBaseURL: false)
        c?.queryItems = [
            URLQueryItem(name: "anon_key", value: anonKey),
            URLQueryItem(name: "redirect_url", value: oauth.callback.absoluteString),
            URLQueryItem(name: "response_mode", value: "code"),
            URLQueryItem(name: "client_state", value: state),
        ]
        return c?.url
    }

    func availableSocialProviders() async -> [SocialProvider] {
        guard let oauth, oauth.presenter.supportsHTTPSCallback else { return [] }
        if oauth.associationVerified == nil {
            let verified = await associationReady() // read first: no write access to `oauth` across the await
            self.oauth?.associationVerified = verified
        }
        guard self.oauth?.associationVerified == true else { return [] }
        var usable: [SocialProvider] = []
        for p in SocialProvider.allCases where oauth.providers.contains(p) {
            if let known = self.oauth?.preflight[p] { if known { usable.append(p) }; continue }
            let ok = await preflight(p)
            self.oauth?.preflight[p] = ok
            if ok { usable.append(p) }
        }
        return usable
    }

    /// GET authorize without following the redirect: 3xx = configured; 404/400/anything else = hidden.
    private func preflight(_ provider: SocialProvider) async -> Bool {
        guard let url = authorizeURL(provider, state: OAuthState.make()) else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 10
        guard let (_, resp) = try? await http.data(for: req, delegate: NoRedirect()),
              let response = resp as? HTTPURLResponse, response.statusCode == 307,
              let location = response.value(forHTTPHeaderField: "Location"),
              let target = URLComponents(string: location),
              target.scheme == "https", target.port == nil, target.user == nil, target.password == nil else { return false }
        switch provider {
        case .google: return target.host == "accounts.google.com" && target.path == "/o/oauth2/v2/auth"
        case .apple: return target.host == "appleid.apple.com" && target.path == "/auth/authorize"
        }
    }

    func signIn(with provider: SocialProvider) async throws -> SocialSignIn {
        socialDiagnostic = nil
        guard let oauth, oauth.providers.contains(provider), oauth.presenter.supportsHTTPSCallback else {
            throw ServiceError.socialUnavailable
        }
        let state = OAuthState.make()
        guard let url = authorizeURL(provider, state: state) else { throw ServiceError.socialUnavailable }
        recordSocialStage(.browser)
        let returned: URL
        do { returned = try await oauth.presenter.authenticate(url: url, callback: oauth.callback) }
        catch let error as WebAuthBrowserError {
            recordSocialStage(error.stage)
            throw ServiceError.socialFailed
        }
        let code = try Self.code(from: returned, expectedState: state, callback: oauth.callback, provider: provider,
                                 diagnose: { self.recordSocialStage($0) })
        struct Body: Encodable { let code: String; let redirect_url: String }
        recordSocialStage(.exchangeRequest)
        let (data, status) = try await anonPOST("auth/oauth/exchange", Body(code: code, redirect_url: oauth.callback.absoluteString))
        recordSocialStage(.exchangeResponse, httpStatus: status)
        switch status {
        case 200:
            recordSocialStage(.exchangeDecode, httpStatus: status)
            guard let r = try? JSONDecoder().decode(TokenResponse.self, from: data), let user = r.user, !user.id.isEmpty,
                  !r.access_token.isEmpty, r.refresh_token?.isEmpty == false else {
                throw ServiceError.socialFailed
            }
            recordSocialStage(.exchangeIdentity, httpStatus: status)
            guard let email = user.email, EmailRule.isValid(email), let confirmed = user.email_confirmed else {
                throw ServiceError.socialFailed
            }
            guard confirmed else { throw ServiceError.socialConfirmationRequired(provider, email: email) }
            recordSocialStage(.sessionSave)
            try store(r)
            recordSocialStage(.sessionSaved)
            return SocialSignIn(user: user.domain, provider: provider)
        case 409: throw ServiceError.socialAccountExists(provider, email: nil)
        case 403: throw authError(status: status, data: data, operation: .signin) // incl. .emailConfirmationRequired
        case 429: throw ServiceError.rateLimited(retryAfter: nil)
        default: throw ServiceError.socialFailed
        }
    }

    /// Validates the intercepted callback: same https origin and path, single matching state, then the code.
    static func code(from url: URL, expectedState: String, callback: URL, provider: SocialProvider,
                     diagnose: (SocialAuthDiagnostic.Stage) -> Void = { _ in }) throws -> String {
        diagnose(.callbackOrigin)
        func reject(_ stage: SocialAuthDiagnostic.Stage) throws -> Never {
            diagnose(stage)
            throw ServiceError.socialFailed
        }
        guard let target = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            try reject(.callbackComponents)
        }
        guard target.scheme == "https" else { try reject(.callbackScheme) }
        guard target.host == callback.host else { try reject(.callbackHost) }
        if let port = target.port { try reject(port == 443 ? .callbackDefaultPort : .callbackOtherPort) }
        guard target.user == nil, target.password == nil else { try reject(.callbackCredentials) }
        // A trailing # carries no fragment payload (observed G02FE on device).
        // Check the encoded representation too: percent-encoded payloads are never empty.
        guard (target.fragment?.isEmpty ?? true),
              (target.percentEncodedFragment?.isEmpty ?? true) else {
            try reject(.callbackNonemptyFragment)
        }
        guard target.percentEncodedPath == callback.path else { try reject(.callbackPath) }
        guard let items = target.queryItems else { try reject(.callbackQueryMissing) }
        diagnose(.callbackFields)
        var fields: [String: String] = [:]
        for item in items {
            guard fields[item.name] == nil, let value = item.value, !value.isEmpty else { throw ServiceError.socialFailed }
            fields[item.name] = value
        }
        diagnose(.callbackState)
        guard let state = fields.removeValue(forKey: "state"), OAuthState.matches(state, expectedState) else {
            throw ServiceError.socialFailed
        }
        diagnose(.callbackOutcome)
        if let error = fields.removeValue(forKey: "error") {
            guard fields.isEmpty || Set(fields.keys) == ["error_description"] else { throw ServiceError.socialFailed }
            switch error {
            case "account_exists", "email_exists": throw ServiceError.socialAccountExists(provider, email: nil)
            case "access_denied": throw ServiceError.socialCancelled
            default: throw ServiceError.socialFailed
            }
        }
        if fields["vh_status"] == "confirmation_required", fields.count == 2,
           let email = fields["email"], EmailRule.isValid(email) {
            throw ServiceError.socialConfirmationRequired(provider, email: email)
        }
        guard fields.count == 1, let code = fields["code"] else { throw ServiceError.socialFailed }
        return code
    }
}

final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }
}
