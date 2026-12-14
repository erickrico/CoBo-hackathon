import Foundation

/// Errors the UI knows how to explain. Live HTTP errors are mapped into these.
enum ServiceError: Error, Equatable, LocalizedError {
    case rateLimited(retryAfter: Int?)
    case paymentsDisabled
    case clabeInvalid(String?)
    case validation(String)
    case notFound
    case unauthorized          // session expired and refresh failed
    case network               // no connectivity / timeout: outcome unknown
    case server(String?)       // 5xx / unexpected
    case notConfigured(String)
    case bankAccountLocked
    /// 409 BANK_ACCOUNT_LOCKED with a CLABE-specific reason: a known refusal, nothing was registered (05b-style field error).
    case clabeRefused(String)
    case idempotencyConflict
    case operationInProgress(retryAfterMs: Int?)
    case productUnavailable
    case providerRejected(String?)
    case providerUnavailable
    case photoRejected(String?)  // storage or attach rejected the bytes (type/size/content)
    case storageUnavailable      // STORAGE_UNAVAILABLE: nothing changed, retry is safe
    case storageQuota            // Volcano Storage 413 plan limit
    case shareNotPayable
    /// 409 SALE_NOT_CANCELLABLE: `reason` unresolved | paid | expired (nothing changed).
    case saleNotCancellable(String?)
    case commerceDisconnectBlocked(CommerceDisconnectBlock)
    case sharingNotConfigured
    // Email + password auth (Volcano /auth/*; live only)
    case invalidCredentials      // signin 401: wrong email or password (never says which)
    case passwordRejected(String)  // signup/reset 400 from the password policy or breach screening
    case authForbidden(String?)  // 403: signups disabled, email domain not allowed
    case emailConfirmationRequired // 403 "confirm": the account exists but its email is not confirmed yet
    case recoveryTokenInvalid    // reset-password 401
    // Social sign-in (Onboarding v2)
    case socialCancelled         // the person closed the provider sheet: no account was created, nothing to show
    /// Volcano 409: an account with this email already exists with another method. Never auto-merged by email.
    case socialAccountExists(SocialProvider, email: String?)
    case socialConfirmationRequired(SocialProvider, email: String)
    case socialFailed            // provider/exchange failure: "No pudimos iniciar sesión. Inténtalo de nuevo."
    case socialUnavailable       // provider not configured (or turned off) on this build/server

    var errorDescription: String? {
        switch self {
        case .rateLimited: return "Demasiados intentos. Espera un momento antes de reintentar."
        case .paymentsDisabled: return "Los cobros se habilitan cuando tu cuenta esté activa."
        case .clabeInvalid(let m): return m ?? "Revisa tu CLABE: no parece válida o el banco no admite CoDi."
        case .validation(let m): return m
        case .notFound: return "No encontramos la información solicitada."
        case .unauthorized: return "Tu sesión terminó. Vuelve a iniciar sesión."
        case .network: return "Sin conexión. Tus datos siguen aquí; intenta de nuevo."
        case .server(let m): return m ?? "Algo salió mal de nuestro lado. Intenta de nuevo."
        case .notConfigured(let m): return m
        case .bankAccountLocked: return "Ya hay una cuenta en registro. No la enviamos de nuevo."
        case .clabeRefused(let m): return m
        case .idempotencyConflict: return "Este cobro ya se intentó con otros datos. Crea un cobro nuevo."
        case .operationInProgress: return "Seguimos procesando tu solicitud…"
        case .productUnavailable: return "Un producto ya no está disponible. Revisa tu carrito."
        case .providerRejected(let m): return m ?? "Pey rechazó la solicitud. Revisa los datos."
        case .providerUnavailable: return "El servicio de pagos no responde. No se creó nada; intenta de nuevo."
        case .photoRejected(let m): return m ?? "No pudimos guardar esa foto. Usa una imagen JPG, PNG o HEIC de hasta 5 MB."
        case .storageUnavailable: return "No pudimos verificar la foto. No se cambió nada; intenta de nuevo."
        case .storageQuota: return "Se alcanzó el límite de almacenamiento de fotos. Intenta más tarde."
        case .shareNotPayable: return "Este cobro ya no está disponible para compartir. Regresa al pago para revisar su estado."
        case .saleNotCancellable(let reason):
            switch reason {
            case "paid"?: return "Este cobro ya se pagó. Lo verás en Ventas."
            case "expired"?: return "Este cobro ya venció. Lo verás en Ventas."
            case "unresolved"?: return "Este cobro sigue en revisión y no se puede cancelar."
            default: return "Este cobro ya no se puede cancelar. Revisa Ventas."
            }
        case .sharingNotConfigured: return "Compartir enlaces no está disponible por ahora. Puedes continuar con el QR."
        case .commerceDisconnectBlocked(let block): return block.message
        case .invalidCredentials: return "Correo o contraseña incorrectos."
        case .passwordRejected(let m): return m
        case .authForbidden(let m): return m ?? "No podemos dar acceso con este correo por ahora."
        case .emailConfirmationRequired: return "Confirma tu correo para entrar."
        case .recoveryTokenInvalid: return "El enlace ya no es válido. Puede haber vencido o ya haberse usado. Pide uno nuevo."
        case .socialCancelled: return "Cancelaste el inicio de sesión."
        case .socialAccountExists:
            return "Ya existe una cuenta CoBo con este correo. Entra con tu correo y contraseña; no unimos cuentas solo porque el correo coincide."
        case .socialConfirmationRequired: return "Confirma tu correo antes de volver a intentar."
        case .socialFailed: return "No pudimos iniciar sesión. Inténtalo de nuevo."
        case .socialUnavailable: return "Esta opción de acceso no está disponible por ahora. Usa tu correo."
        }
    }

    /// When true the request may or may not have been applied server-side.
    var isAmbiguous: Bool {
        switch self { case .network, .server, .operationInProgress: return true; default: return false }
    }
}

/// The only boundary between UI and backend. Two implementations:
/// - `DemoService`: deterministic, local, clearly labelled DEMO. Never moves money.
/// - `LiveService`: HTTP client for the CoBo backend (Volcano). Holds no Pey secrets.
protocol CoBoService: AnyObject, Sendable {
    var isDemo: Bool { get }
    /// How this service signs merchants in (email + password for both demo and live).
    var authMethod: AuthMethod { get }

    func hasSession() async -> Bool
    func logout() async

    // Merchant / profile. `currentMerchant` returns nil when the profile does not exist yet.
    func currentMerchant() async throws -> Merchant?
    /// Never sends a phone: PEY does not need one and new onboarding does not collect it. A legacy stored phone is
    /// left untouched by the backend (the field is simply omitted).
    func upsertProfile(_ profile: SignupProfile) async throws -> Merchant
    func resendEmailVerification() async throws
    func changeEmail(_ email: String) async throws -> Merchant

    // Receiving bank account (Pey alias = business name, set server-side)
    func submitBankAccount(holderName: String, clabe: String, entity: AccountEntity,
                           idempotencyKey: String, acknowledgeUnknownPrevious: Bool) async throws -> Merchant

    // Catalog
    func listProducts() async throws -> [Product]
    func saveProduct(id: String?, _ draft: ProductDraft) async throws -> Product
    func setQuickAccess(productIds: [String], enabled: Bool) async throws -> [Product]

    // Product photos (contract §4.1). `saveProduct` never changes the photo; only these do.
    func prepareProductPhoto(productId: String, photo: PreparedPhoto) async throws -> PhotoUploadTicket
    /// Sends the bytes to `ticket.url` with the merchant's own token. `progress` reports 0…1 of the body.
    func uploadProductPhoto(_ ticket: PhotoUploadTicket, photo: PreparedPhoto,
                            progress: @escaping @Sendable (Double) -> Void) async throws
    func attachProductPhoto(productId: String, path: String) async throws -> Product
    func removeProductPhoto(productId: String) async throws -> Product
    /// Image bytes for `product.photoPath` (authenticated; nil when the product has no photo or it is gone).
    func productPhotoData(for product: Product) async throws -> Data?

    // Sales / charges. Retrying `createSale` with the SAME idempotencyKey is the recovery path.
    func createSale(_ request: SaleRequest) async throws -> Sale
    func getSale(id: String) async throws -> Sale
    /// Creates or retrieves a bearer link to this same charge; never creates, settles or cancels a sale.
    func shareSale(id: String) async throws -> PaymentShareLink
    /// LOCAL cancellation of a known awaiting sale (pending-payments contract): CoBo stops offering it and revokes its
    /// share links. Pey cannot revoke a QR, so a saved code may still be paid; that payment is still recorded.
    func cancelSale(id: String) async throws -> Sale
    func listSales() async throws -> [Sale]
    /// Cobros pendientes (contract pending-payments §3). `refresh` asks the server to reconcile a few open sales
    /// (entry, foreground, pull to refresh only; never on a timer).
    func pendingSales(recentHours: Int, refresh: Bool) async throws -> PendingSnapshot
    /// Ventas (contract §5.2): filters and totals over ALL persisted sales, never just the loaded page.
    func salesReport(_ query: SalesReportQuery) async throws -> SalesReportPage

    // Settings (contract §3.2). Propinas are off by default.
    func updateSettings(tipsEnabled: Bool) async throws -> Merchant

    // Push. Returns the server's delivery flags when it reports them (contract pending-payments §2).
    @discardableResult
    func registerPushToken(_ token: Data, enabled: Bool) async throws -> PushRegistration?
}

/// Volcano email + password accounts (contract §2 "Native HTTP auth endpoints"). Only `LiveService`
/// and the local `DemoService` (on-device fixture accounts) conform. Live uses the public anon key only.
protocol EmailPasswordAuthenticating: AnyObject, Sendable {
    /// Whether the project actually delivers confirmation emails. Public build setting,
    /// because the anti-enumeration API answers "sent" either way. When false the UI never claims an email went out.
    var authEmailDelivery: Bool { get }
    /// Independently verified password-reset flow; never inferred from confirmation delivery.
    var authPasswordReset: Bool { get }
    /// Live `GET /auth/password-policy`; falls back to Volcano's documented default when unreachable.
    func passwordPolicy() async -> PasswordPolicy
    /// `POST /auth/signup`, then `POST /auth/signin` when the project does not require confirmation.
    func signUp(email: String, password: String) async throws -> SignUpOutcome
    /// `POST /auth/signin`; stores the session in the Keychain.
    func signIn(email: String, password: String) async throws -> AuthUser
    /// `GET /auth/user` with the merchant's token.
    func authUser() async throws -> AuthUser
    /// `POST /auth/resend-confirmation {email}` (anon key, no session). Generic 200: never reveals whether the email
    /// exists or whether anything was sent. Callers offer it only when email delivery is really configured.
    func resendConfirmation(email: String) async throws
    /// `POST /auth/forgot-password`. Generic answer: never reveals whether the email exists.
    func requestPasswordReset(email: String) async throws
    /// `POST /auth/reset-password` with the recovery token from the email.
    func resetPassword(token: String, newPassword: String) async throws
}

/// Social sign-in (Google / Apple) through Volcano OAuth. Providers are listed only when usable right now; the
/// session that results is an ordinary Volcano session (same Keychain store, refresh and logout as email).
protocol SocialAuthenticating: AnyObject, Sendable {
    /// Providers that are configured end to end. Empty means: show only the email option.
    func availableSocialProviders() async -> [SocialProvider]
    /// Runs the provider flow. Throws `.socialCancelled` when the person backs out (nothing was created),
    /// `.socialAccountExists` on an email collision, `.socialFailed` otherwise.
    func signIn(with provider: SocialProvider) async throws -> SocialSignIn
}

/// Explicit service selection. Live mode with missing configuration is an ERROR state shown to the
/// user/developer; it NEVER silently falls back to demo.
enum ServiceSetup {
    case demo(DemoService)
    case live(LiveService)
    case misconfigured(String)

    var service: (any CoBoService)? {
        switch self {
        case .demo(let d): return d
        case .live(let l): return l
        case .misconfigured: return nil
        }
    }
}

enum PaymentMode: String, Encodable { case demo, live }

/// What the BUILD was made for (`COBO_BACKEND_ENV`). Sandbox and production both write with `paymentMode: "live"`,
/// so each also pins the provider environment it may write to. Unknown or mismatched environments block writes.
enum PaymentIntent: String, Equatable {
    case demo, sandbox, production

    /// `COBO_BACKEND_ENV`: "demo", "sandbox", or "live"/"production" (real Pey). Anything else is no intent.
    init?(buildValue: String) {
        switch buildValue.trimmingCharacters(in: .whitespaces).lowercased() {
        case "demo": self = .demo
        case "sandbox": self = .sandbox
        case "live", "production": self = .production
        default: return nil
        }
    }

    init(mode: PaymentMode) { self = mode == .demo ? .demo : .production }

    var paymentMode: PaymentMode { self == .demo ? .demo : .live }

    /// Whether this build may write (bank account, sale) against a server reporting `capabilities`.
    /// Demo keeps deployed v0.5 compatibility: an ABSENT field is accepted only for the demo provider.
    func accepts(_ caps: Capabilities?) -> Bool {
        guard let caps, caps.paymentMode == paymentMode.rawValue else { return false }
        switch self {
        case .demo: return caps.providerEnvironment == nil || caps.environment == .demo
        case .sandbox: return caps.environment == .sandbox
        case .production: return caps.environment == .production
        }
    }
}

enum ServiceFactory {
    struct Config: Equatable {
        var mode: String
        var baseURL: URL?
        var anonKey: String
        var applicationOrigin = ""
        /// `COBO_AUTH_EMAIL_DELIVERY=on` only when the Volcano project really sends auth emails (SMTP configured).
        var authEmailDelivery = false
        /// COBO_AUTH_PASSWORD_RESET=on only after the reset email and destination are verified.
        var authPasswordReset = false
        /// `COBO_BACKEND_ENV`: demo | sandbox | live (production). Pins both the write mode and provider environment.
        var paymentIntent: PaymentIntent?
        /// Write mode implied by the intent (`COBO_BACKEND_ENV=demo` shows "DEMO NUBE" at launch).
        var paymentMode: PaymentMode? { paymentIntent?.paymentMode }
        /// `COBO_OAUTH_PROVIDERS`, e.g. "google,apple". Empty (the default) = no social buttons.
        var oauthProviders: [SocialProvider] = []
        /// `COBO_OAUTH_CALLBACK_URL`: exact https URL allowlisted in Volcano and served by the app's associated domain.
        var oauthCallback: URL? = nil
        /// "<TEAM>.mx.cobo.app": must appear in the callback host's AASA `webcredentials.apps`.
        var appIdentifier = ""
    }

    static func config(bundle: Bundle = .main, env: [String: String] = ProcessInfo.processInfo.environment) -> Config {
        func value(_ envKey: String, _ plistKey: String) -> String {
            if let v = env[envKey], !v.isEmpty { return v }
            return (bundle.object(forInfoDictionaryKey: plistKey) as? String) ?? ""
        }
        let urlString = value("COBO_API_BASE_URL", "COBOAPIBaseURL")
        let on: Set<String> = ["on", "1", "true", "yes"]
        return Config(mode: value("COBO_SERVICE_MODE", "COBOServiceMode").lowercased(),
                      baseURL: URL(string: urlString).flatMap { $0.scheme?.hasPrefix("http") == true ? $0 : nil },
                      anonKey: value("COBO_VOLCANO_ANON_KEY", "COBOVolcanoAnonKey"),
                      applicationOrigin: value("COBO_APPLICATION_BASE_URL", "COBOApplicationBaseURL"),
                      authEmailDelivery: on.contains(value("COBO_AUTH_EMAIL_DELIVERY", "COBOAuthEmailDelivery").lowercased()),
                      authPasswordReset: on.contains(value("COBO_AUTH_PASSWORD_RESET", "COBOAuthPasswordReset").lowercased()),
                      paymentIntent: PaymentIntent(buildValue: value("COBO_BACKEND_ENV", "COBOBackendEnv")),
                      oauthProviders: value("COBO_OAUTH_PROVIDERS", "COBOOAuthProviders").lowercased()
                        .split(separator: ",").compactMap { SocialProvider(rawValue: $0.trimmingCharacters(in: .whitespaces)) },
                      oauthCallback: URL(string: value("COBO_OAUTH_CALLBACK_URL", "COBOOAuthCallbackURL"))
                        .flatMap { $0.scheme == "https" && $0.host?.isEmpty == false ? $0 : nil },
                      appIdentifier: value("COBO_APP_ID", "COBOAppIdentifier"))
    }

    static func make(config: Config = config(), demoStore: DemoService.Store = .applicationSupport,
                     demoSocial: Bool = false, demoEmailDelivery: Bool = false, demoPasswordReset: Bool = false) -> ServiceSetup {
        switch config.mode {
        case "demo":
            return .demo(DemoService(store: demoStore, simulatedSocial: demoSocial, simulatedEmailDelivery: demoEmailDelivery,
                                     simulatedPasswordReset: demoPasswordReset))
        case "live":
            guard let url = config.baseURL else {
                return .misconfigured("Falta COBO_API_BASE_URL (URL de la API de Volcano) para el modo live.")
            }
            guard !config.anonKey.isEmpty else {
                return .misconfigured("Falta COBO_VOLCANO_ANON_KEY (llave pública anon de Volcano) para el modo live.")
            }
            guard !config.anonKey.lowercased().hasPrefix("sk-") else {
                return .misconfigured("COBO_VOLCANO_ANON_KEY parece una llave de servicio (sk-…). La app solo acepta la llave pública anon.")
            }
            var applicationURL: URL?
            if !config.applicationOrigin.isEmpty {
                guard let target = URL(string: config.applicationOrigin), target.scheme == "https",
                      target.host?.isEmpty == false, target.user == nil, target.password == nil,
                      target.query == nil, target.fragment == nil else {
                    return .misconfigured("COBO_APPLICATION_BASE_URL debe ser una URL HTTPS válida.")
                }
                applicationURL = target
            }
            let live = LiveService(baseURL: url, applicationURL: applicationURL, anonKey: config.anonKey, session: KeychainSessionStore(),
                                   authEmailDelivery: config.authEmailDelivery, authPasswordReset: config.authPasswordReset, paymentMode: config.paymentMode,
                                   paymentIntent: config.paymentIntent)
            if let callback = config.oauthCallback, !config.oauthProviders.isEmpty {
                live.configureOAuth(providers: config.oauthProviders, callback: callback, presenter: SystemWebAuthPresenter(),
                                    appIdentifier: config.appIdentifier)
            }
            return .live(live)
        case "":
            return .misconfigured("Falta COBO_SERVICE_MODE. Usa \"demo\" (datos de muestra) o \"live\" (backend CoBo).")
        default:
            return .misconfigured("COBO_SERVICE_MODE=\"\(config.mode)\" no es válido. Usa \"demo\" o \"live\".")
        }
    }
}
