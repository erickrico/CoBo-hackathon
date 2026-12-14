import SwiftUI
import Observation
import UserNotifications

/// Top-level routes. Onboarding steps live inside `.onboarding` as a NavigationStack path.
enum AppRoute: Equatable {
    case launching
    case misconfigured(String)
    case welcome
    case authUnavailable          // a service with no supported sign-in method (honest blocked state)
    case onboarding
    case main
}

/// Onboarding v2 (Paper p-7-2). Account: `login` (email) / `signupDetails` (email: name, email, password) or a
/// social provider from Welcome. The profile is saved automatically (default business display name; `business`
/// appears only to ask the required full name when the identity gave none), then the activation starts at 05:
/// `bankAccount` (05) → `review` (06) → `pendingActivation` (07) → `shopify` (store choice: Shopify / WooCommerce /
/// start from scratch, only when a store connector is available) → `notifications` (if undecided) → Caja.
/// Live and the local demo share this order; only the demo's activation and store import are simulated.
enum OnboardingStep: Hashable {
    case signupDetails, business, shopify, bankAccount, review, pendingActivation, notifications, login
    /// 07a: the submit's outcome is unknown. No retry and no edit: only "Ir a Caja" (Paper 6X4-2).
    case submissionUnconfirmed, existingPeyAccount
    /// 01c: the provider email belongs to an account created another way. Never merged (Paper 6R3-2).
    case accountExists(SocialProvider, maskedEmail: String?)
    case confirmEmail, forgotPassword, resetPassword
}

/// What the Caja activation banner shows. Derived from server state only; each state has its own recovery.
enum ActivationBanner: Equatable {
    case existingAccount, paymentsUnavailable
    case notStarted       // 04: no receiving account yet. Tappable: starts 05.
    case inReview         // 08: PENDING. Informational only; never a "check again" button.
    case processing       // PEY is registering the account with Banxico. Informational only.
    case confirming       // SUBMISSION_UNKNOWN (server) or an unanswered submit (local): never re-sent. Support only.
    case needsReview      // ERROR: generic copy; no resubmit until the backend exposes an explicit capability (05c).
    case statusUnavailable // 08c: signed in, but the first status read failed (no last known state). GET-only retry.
}

enum MainTab: Hashable { case caja, ventas }

enum MainDestination: Hashable {
    case quickCharge
    case quickAccess
    case productEditor(String?)   // nil = new product
    case categoryDetail(String)   // Inventario › Categorías › one category (products + Editar)
    case newProduct(categoryId: String) // new product with its category preselected
}

/// Sheets / full-screen flows over the main shell.
enum MainSheet: Identifiable, Equatable {
    case pendingStatus, readyToCharge, recovery, verifyEmail, emailConfirmed, profile, accountSummary, saleDetail(String)
    /// Cobros pendientes (Caja clock). A sheet over Caja: the current draft stays exactly as it was.
    case pendingCharges, shopify, woocommerce, onlineStore
    /// Contextual "Avisos de pago" offer after the first Seguir cobrando, only when the server can deliver.
    case paymentAlerts
    var id: String {
        switch self {
        case .saleDetail(let id): return "sale-\(id)"
        default: return String(describing: self)
        }
    }
}

/// Profile draft. No phone: PEY bank registration needs only alias, name, CLABE and entity, so v2 never asks for one.
/// (Older saved drafts that still contain a `phone` key decode fine; the key is ignored.)
struct SignupForm: Equatable, Codable {
    var name = ""
    var business = ""
    var email = ""

    var nameError: String? { name.trimmingCharacters(in: .whitespaces).count >= 2 ? nil : "Escribe tu nombre." }
    var businessError: String? { business.trimmingCharacters(in: .whitespaces).count >= 2 ? nil : "Escribe el nombre de tu negocio." }
    var emailError: String? { EmailRule.isValid(email) ? nil : "Revisa tu correo." }
    /// Email account step (name + email; the password is checked separately).
    var accountValid: Bool { nameError == nil && emailError == nil }
    /// 02 · Tu negocio (name may come from the provider).
    var businessValid: Bool { nameError == nil && businessError == nil }
    var isValid: Bool { nameError == nil && businessError == nil && emailError == nil }
    var isEmpty: Bool { [name, business, email].allSatisfy { $0.trimmingCharacters(in: .whitespaces).isEmpty } }
    /// Editable display name (also the Pey alias for a future registration), never the legal holder: "Tienda de Ana"
    /// from the identity's first name, else from the email's local part, else "Tienda". Changeable in Tu perfil.
    static func defaultBusinessName(name: String, email: String) -> String {
        func first(_ raw: String) -> String? {
            let token = raw.split(whereSeparator: { !$0.isLetter }).first.map(String.init) ?? ""
            guard token.count >= 2 else { return nil }
            return token.prefix(1).uppercased() + token.dropFirst().lowercased()
        }
        let given = name.trimmingCharacters(in: .whitespaces).split(separator: " ").first.map(String.init) ?? ""
        let source = given.count >= 2 ? given.prefix(1).uppercased() + given.dropFirst()
                                      : first(String(email.split(separator: "@").first ?? ""))
        guard let source else { return "Tienda" }
        return String("Tienda de \(source)".prefix(60))
    }
    var profile: SignupProfile {
        SignupProfile(name: name.trimmingCharacters(in: .whitespaces), businessName: business.trimmingCharacters(in: .whitespaces),
                      email: email.trimmingCharacters(in: .whitespaces))
    }
}

/// A profile draft saved on this device, owned by one account. Restored ONLY for the same signed-in identity
/// (Volcano user id; the normalized email is a fallback for a draft written before the account had a session).
struct SignupDraft: Codable, Equatable {
    var ownerId: String?
    var ownerEmail: String
    var form: SignupForm

    /// `allowEmailFallback` is true only for the email signup that wrote the draft before its session existed.
    /// A social sign-in never inherits a draft by matching email (accounts are not merged on email alone).
    func belongs(to user: AuthUser, allowEmailFallback: Bool = true) -> Bool {
        if let ownerId { return ownerId == user.id }
        return allowEmailFallback && ownerEmail == LiveService.normalized(user.email)
    }
}

struct BankForm: Equatable {
    var entity: AccountEntity = .person
    var holder = ""
    var clabe = ""
    var ownershipConfirmed = false
    /// One key per review screen; reused on retries so a double tap never double-submits.
    var idempotencyKey = UUID().uuidString.lowercased()

    var holderError: String? { holder.trimmingCharacters(in: .whitespaces).count >= 2 ? nil : "Escribe el nombre del titular." }
    var clabeError: String? {
        switch CLABE.validate(clabe) {
        case .length?: return "La CLABE debe tener 18 dígitos."
        case .checksum?: return "Revisa tu CLABE. El dígito de control no coincide."
        case nil: return nil
        }
    }
    var isValid: Bool { holderError == nil && clabeError == nil }
}

/// A charge being shown on the QR screen.
struct ActiveCharge: Equatable, Identifiable {
    var sale: Sale
    var origin: ChargeOrigin
    /// Reopened from Cobros pendientes / Ventas: an older sale shown over the CURRENT draft. Finishing or leaving it
    /// never clears that draft or navigation.
    var reopened = false
    /// Reopened from the Cobros pendientes sheet: ← returns to that list (Paper 8.06).
    var fromPendingList = false
    var id: String { sale.id }
}
enum ChargeOrigin: String, Codable { case quick, cart }

struct PendingLiveCharge: Codable, Equatable {
    let request: SaleRequest
    let origin: ChargeOrigin
    var saleId: String?
}

@MainActor
@Observable
final class AppModel {
    #if DEBUG
    @ObservationIgnored var cajaDiagnostics: CajaDiagnostics? = CajaDiagnostics.enabled ? CajaDiagnostics() : nil
    #endif
    // Dependencies
    private(set) var service: (any CoBoService)?
    let haptics: HapticsPerforming
    let push: PushPermissionRequesting
    /// Private product photos, scoped to the signed-in merchant and wiped on sign-out.
    let photoCache: ProductPhotoCache
    let photoUploader = ProductPhotoUploader()

    // State
    var route: AppRoute = .launching
    var onboardingPath: [OnboardingStep] = []
    var tab: MainTab = .caja
    var sheet: MainSheet?
    var merchant: Merchant?
    var products: [Product] = []
    var shopify = ShopifyState()
    var shopifyBusy = false
    var shopifyImporting = false
    var shopifyImportNotice: String?
    var commerceGeneration = 0
    var pendingStoreImport: String?
    var completedStoreImport: String?
    var shopifyError: String?
    var shopifyStatusVerified = false
    var woocommerce = WooCommerceState()
    var woocommerceBusy = false
    var woocommerceError: String?
    var woocommerceStatusVerified = false
    var woocommerceConnectionIncomplete = false
    var disconnectEvidenceVersion = 0
    private(set) var latestDisconnectAuthority: CommerceAuthority?
    private(set) var lastDisconnectRefusal: CommerceDisconnectBlock?
    private(set) var lastDisconnectRefusalProvider: String?

    func beginDisconnectEvidenceRead() -> Int {
        disconnectEvidenceVersion += 1
        return disconnectEvidenceVersion
    }

    func recordDisconnectRefusal(_ block: CommerceDisconnectBlock, provider: String) {
        disconnectEvidenceVersion += 1
        lastDisconnectRefusal = block; lastDisconnectRefusalProvider = provider
    }
    func acceptDisconnectAuthority(_ authority: CommerceAuthority?, evidenceVersion: Int) {
        // A status request begun before a refusal cannot erase that newer refusal.
        guard evidenceVersion == disconnectEvidenceVersion, let authority, authority.providerWasReported else { return }
        latestDisconnectAuthority = authority
        lastDisconnectRefusal = nil; lastDisconnectRefusalProvider = nil
    }
    func disconnectBlock(provider: String) -> CommerceDisconnectBlock? {
        if lastDisconnectRefusalProvider == provider { return lastDisconnectRefusal }
        guard latestDisconnectAuthority?.activeProvider == provider else { return nil }
        return latestDisconnectAuthority?.disconnectBlockedReason.map { CommerceDisconnectBlock(reason: $0, serverMessage: latestDisconnectAuthority?.disconnectBlocker?.message) }
    }
    func refreshDisconnectStatus() async {
        let generation = sessionGeneration
        await refreshShopify()
        guard generation == sessionGeneration else { return }
        await refreshWooCommerce()
        guard generation == sessionGeneration else { return }
        await refreshPending(reconcile: false)
    }
    var cartCompatibilityError: String?
    var categories: [ProductCategory] = []
    var categoryNextOffset: Int?
    var uncategorizedCount = 0
    var categoriesAvailable = false
    var categoryError: String?
    var sales: [Sale] = []
    /// Propinas setting write in flight / last failure (ProfileSheet "Pedir propina").
    var tipsSettingSaving = false
    var tipsSettingError: String?
    var cart = Cart()
    var signup = SignupForm()
    var bank = BankForm()
    // Live email + password. Passwords live only in memory and are wiped after every attempt that succeeds.
    var signupPassword = ""
    var loginEmail = ""
    var loginPassword = ""
    var passwordPolicy = PasswordPolicy.volcanoDefault
    /// Signed in (Volcano session) but the merchant profile does not exist yet: 02 is the root.
    var profileOnly = false
    /// Social providers usable right now (empty = email only). Loaded on Welcome; never guessed.
    var socialProviders: [SocialProvider] = []
    var socialProvidersLoaded = false
    /// The provider whose sheet is open ("Conectando…"); blocks double taps on every sign-in option.
    var socialInFlight: SocialProvider?
    /// Inline Welcome error after a failed provider sign-in. Other options stay available.
    var socialError: String?
    /// One-line confirmation shown on the login screen (e.g. after a password reset).
    var authNotice: String?
    /// Resend cooldown for the confirmation email (seconds left; 0 = may resend).
    var resendCooldown = 0
    /// 09b: a resend was accepted (generic answer). 09c uses the view's own error.
    var resendRequested = false
    /// 09 (after signup) vs 09a (sign-in refused until confirmed).
    var confirmContext: ConfirmContext = .afterSignup
    /// 09d: the login screen was reached from a confirmation screen.
    var loginAfterConfirmation = false
    enum ConfirmContext: Equatable { case afterSignup, signInBlocked, resendRequest, social(SocialProvider) }
    var resendNotice: String?
    private var cooldownTask: Task<Void, Never>?
    /// Authoritative signed-in identity (live). The profile email always comes from here.
    private(set) var accountUser: AuthUser?
    /// Bumped on every sign-in / sign-out. Async work started under an older generation must not apply results.
    private(set) var sessionGeneration = 0
    var quickChargePresented = false
    var mainPath: [MainDestination] = []
    var charge: ActiveCharge?
    private var returnToCajaAfterCharge = false
    private var pendingSheetAfterCharge: MainSheet?
    private var offerAlertsAfterCharge = false
    private(set) var pendingLiveCharge: PendingLiveCharge?
    private(set) var chargeInFlight = false
    private let chargeDirectory: URL
    private var pendingChargeFile: URL? {
        guard live?.paymentMode == .live, let merchant else { return nil }
        let filename = Data(merchant.id.utf8).base64EncodedString().replacingOccurrences(of: "/", with: "_")
        return chargeDirectory.appendingPathComponent(filename + ".json")
    }
    var isOffline = false
    var lastError: String?
    var bankSubmissionUnknown = false
    var catalogLoaded = false
    /// Invalidates visible query snapshots after an authoritative catalog change (never after a page read).
    var catalogRevision = 0
    /// The last `merchant-me` read failed. The cached state's banner stays; only its last line becomes
    /// "No pudimos actualizar el estado · Reintentar" (GET only). Never shown as an activation failure.
    var activationFetchFailed = false
    var activationRetrying = false
    /// 05b: PEY rejected the CLABE (known outcome: nothing was registered). Shown on the CLABE field.
    var bankServerError: String?
    /// CLABE digits the server refused (PEY REJECTED / clabe_already_registered / unavailable): never re-sent as-is.
    var refusedClabe: String?

    private var pollTask: Task<Void, Never>?
    private var activationTask: Task<Void, Never>?

    // MARK: Pending payments state (docs/contracts/pending-payments.md)
    /// Last server view of open + recent sales. Individual reads merge in through `applySaleUpdate`.
    private(set) var pending = PendingSnapshot()
    private(set) var pendingLoaded = false
    var pendingRefreshing = false
    /// Clock for local expiry of awaiting rows; ticked by the pending watch.
    private(set) var pendingNow = Date()
    /// The cart that a cart-origin charge was created from. Consumed exactly once when a QR is confirmed.
    private var chargeDraft: Cart?
    private var pendingWatchTask: Task<Void, Never>?
    /// A notification tap that arrived before the main shell was ready.
    private var deferredPushRoute: PushRoute?
    /// Sale detail requested by a notification while another QR is on screen (presented by ChargeView).
    var notificationSaleID: String?
    private(set) var lastPushToken: Data?
    private(set) var pushRegistration: PushRegistration?
    private let defaults: UserDefaults

    var isDemo: Bool { service?.isDemo ?? false }
    /// Charging needs server `paymentsEnabled` + `active`. Live additionally needs a KNOWN payment mode (demo or live):
    /// a missing/unknown/unconfigured mode blocks charges (contract v0.4 §3). The local fixture has its own path.
    var paymentsEnabled: Bool {
        guard merchant?.paymentsEnabled == true, merchant?.activation == .active else { return false }
        if isDemo { return true }
        guard let mode = serverCapabilities?.paymentMode, mode == live?.paymentMode?.rawValue else { return false }
        return paymentEnvironmentMatches
    }
    /// The server's provider environment is the one this build was made for (contract "Provider environment").
    /// Absent is accepted only by a demo build (deployed v0.5); unknown never passes. Local fixture: always.
    var paymentEnvironmentMatches: Bool {
        if isDemo { return true }
        guard let intent = live?.paymentIntent else { return false }
        return intent.accepts(serverCapabilities)
    }
    /// Signed in to a backend that reports the Pey sandbox: never money, labelled on every payment surface.
    /// Shown whenever the server says sandbox, whatever the build intent (a mismatch also blocks writes).
    var isSandbox: Bool {
        if ScreenshotScenario.previewSandbox { return true } // DEBUG design-review render only
        return !isDemo && serverCapabilities?.environment == .sandbox
    }
    /// Sandbox strip on signed-in surfaces only (the merchant is cleared on sign-out, so Welcome never shows it).
    var showsSandboxStrip: Bool { isSandbox && merchant != nil }
    /// The server is live AND production. The only state in which a charge can move real money.
    var isRealMoney: Bool { !isDemo && serverCapabilities?.isRealMoney == true }
    /// Signed in, live-style build, but the backend's environment is not this build's: writes are refused.
    var paymentEnvironmentMismatch: Bool {
        guard !isDemo, live?.paymentIntent != nil, let caps = serverCapabilities, caps.paymentMode != nil else { return false }
        return !paymentEnvironmentMatches && caps.paymentMode == live?.paymentMode?.rawValue
    }
    var demo: DemoService? { service as? DemoService }
    var live: LiveService? { service as? LiveService }
    var emailAuth: (any EmailPasswordAuthenticating)? { service as? any EmailPasswordAuthenticating }
    var socialAuth: (any SocialAuthenticating)? { service as? any SocialAuthenticating }
    var authMethod: AuthMethod { service?.authMethod ?? .unavailable }
    var usesEmailPassword: Bool { authMethod == .emailPassword && emailAuth != nil }
    /// The current environment, using the public build setting until the server reports its mode.
    var isCloudDemo: Bool {
        guard let live else { return false }
        if let mode = serverCapabilities?.paymentMode { return mode == "demo" }
        return live.paymentMode == .demo
    }
    /// Server capabilities once signed in (even before the profile exists); nil before sign-in.
    var serverCapabilities: Capabilities? { merchant?.capabilities ?? live?.lastCapabilities }
    /// Backend-authorized cloud demo controls only exist for a demo bank account (contract §9).
    /// The CURRENT backend says it is the demo provider and lets us call `demo-controls` (contract v0.4 §3/§9).
    /// Missing fields (older deploy) mean unknown: fail closed. A historical demo record is labelled, never controllable.
    var backendAllowsDemoControls: Bool {
        guard live?.paymentMode == .demo, let caps = serverCapabilities else { return false }
        return caps.paymentMode == "demo" && caps.demoControls
    }
    var cloudDemoControlsAvailable: Bool { backendAllowsDemoControls && merchant?.bankAccount?.isDemo == true }
    /// "Simular pago" for this sale: local fixture always (its own explicit allowance), cloud only when allowed now.
    func canSimulatePayment(_ sale: Sale) -> Bool {
        guard sale.isDemo else { return false }
        return isDemo || backendAllowsDemoControls
    }

    /// How the merchant will learn the account is active, from channels that really exist. Never promises a send.
    /// Onboarding v2 rule 5: no SMS / email / notification delivery promises anywhere.
    var activationNoticeLine: String { "Verás el estado en Caja." }

    /// Activation progress (Paper v2: two segments, 05 → 1, 06/07 → 2). Account steps show no bar.
    func progress(_ step: OnboardingStep) -> Int {
        switch step {
        case .bankAccount: return 1
        case .review, .pendingActivation: return 2
        default: return 0
        }
    }
    static let activationSegments = 2

    /// Caja banner for the current server state; nil when active (or no merchant).
    var activationBanner: ActivationBanner? {
        guard let m = merchant else { return route == .main && activationFetchFailed ? .statusUnavailable : nil }
        if existingPeyAccountNeedsReview { return .existingAccount }
        switch m.activation {
        case .needsBankAccount, .needsProfile: return submissionUnconfirmed ? .confirming : .notStarted
        case .pending: return .inReview
        case .processing: return .processing
        case .submissionUnknown: return .confirming
        case .error: return .needsReview
        case .active: return paymentsEnabled ? nil : .paymentsUnavailable
        }
    }
    /// Whether the app may say "we sent you an email". Local demo: never sends, its own labelled controls stand in.
    /// Server capability wins once known; before sign-in only the public build setting can say.
    var emailDeliveryAvailable: Bool {
        guard let emailAuth else { return false }
        return serverCapabilities?.emailDelivery ?? emailAuth.authEmailDelivery
    }
    var passwordResetAvailable: Bool { emailAuth != nil && (serverCapabilities?.passwordReset ?? emailAuth!.authPasswordReset) }
    /// Verification reminder + resend: local demo (labelled controls) or a backend that really sends mail.
    /// v2 rule 5: no "we sent you an email" anywhere unless delivery is real (or simulated in a DEBUG demo run).
    var emailVerificationAvailable: Bool {
        if isDemo { return emailAuth?.authEmailDelivery ?? false }
        return serverCapabilities?.emailVerification ?? emailDeliveryAvailable
    }
    /// Profile email == account email on the backend; changing it needs the (mail-based) email-change flow.
    var emailChangeAvailable: Bool { isDemo || (serverCapabilities?.emailChange ?? false) }

    init(setup: ServiceSetup, haptics: HapticsPerforming = SystemHaptics(), push: PushPermissionRequesting = SystemPushPermission(),
         defaults: UserDefaults = .standard, photoCache: ProductPhotoCache? = nil,
         chargeDirectory: URL = URL.applicationSupportDirectory.appending(path: "PendingLiveCharges")) {
        self.chargeDirectory = chargeDirectory
        self.haptics = haptics
        self.push = push
        self.photoCache = photoCache ?? ProductPhotoCache()
        self.defaults = defaults
        switch setup {
        case .misconfigured(let reason): route = .misconfigured(reason)
        default: service = setup.service
        }
    }

    // MARK: Launch / routing

    func launch() async {
        guard let service else { return }
        if await service.hasSession() {
            await refreshMerchant(routeAfter: true)
        } else {
            photoCache.clearAll() // no session: nothing from a previous user may be shown
            route = .welcome
        }
    }

    /// Decides where the user resumes, from server state only.
    /// Returning users: the server decides. No profile → 02 (never re-asks anything already stored). A profile,
    /// whatever its activation (not started, in review, error…), restores straight into Caja, where the banner shows
    /// the real state; activation stays optional.
    func routeFromMerchant() {
        guard let m = merchant, m.activation != .needsProfile else {
            profileOnly = true
            onboardingPath = [.business]
            route = .onboarding
            return
        }
        profileOnly = false
        onboardingPath = []
        route = .main
        showActivationTransitionIfNeeded()
        didEnterMain()
    }

    /// Local record that a bank submit got no answer, per merchant. While set (and the server shows no account),
    /// Caja shows 08b and offers no "Activar cobros": the app never re-sends an unconfirmed registration.
    private func unconfirmedKey(_ merchantId: String) -> String { "cobo.submissionUnconfirmed.\(merchantId)" }
    var submissionUnconfirmed: Bool { merchant.map { defaults.bool(forKey: unconfirmedKey($0.id)) } ?? false }
    func markSubmissionUnconfirmed() {
        guard let id = merchant?.id else { return }
        defaults.set(true, forKey: unconfirmedKey(id))
    }
    /// The server now reports a receiving account (any status): it is authoritative from here on.
    private func reconcileSubmissionFlag() {
        guard let m = merchant, m.bankAccount != nil || (m.activation != .needsBankAccount && m.activation != .needsProfile) else { return }
        defaults.removeObject(forKey: unconfirmedKey(m.id))
    }

    /// 08c "Reintentar": only re-reads the status (GET `merchant-me`). Never re-sends anything.
    func retryActivationStatus() async {
        guard !activationRetrying else { return }
        activationRetrying = true
        defer { activationRetrying = false }
        // No last known state yet: a successful read must also route (02 for a missing profile, or Caja).
        await refreshMerchant(routeAfter: merchant == nil)
        if activationFetchFailed { haptics.play(.warning) }
    }

    func refreshMerchant(routeAfter: Bool = false) async {
        guard let service else { return }
        let generation = sessionGeneration
        do {
            let previous = merchant?.activation
            let fresh = try await service.currentMerchant()
            guard generation == sessionGeneration else { return } // signed out / switched account meanwhile
            merchant = fresh
            try loadPendingCharge()
            activationFetchFailed = false
            reconcileSubmissionFlag()
            photoCache.setScope(merchant?.id) // a different user clears the cache first
            isOffline = false
            if merchant == nil, routeAfter, accountUser == nil, let emailAuth {
                // Resuming an interrupted signup: the email is the account's, read from Volcano Auth.
                let user = try await emailAuth.authUser()
                guard generation == sessionGeneration else { return }
                adoptAccount(user)
            }
            if merchant != nil { await loadCatalog() }
            guard generation == sessionGeneration else { return }
            if routeAfter { routeFromMerchant() }
            else if previous != merchant?.activation { showActivationTransitionIfNeeded() }
            startActivationWatchIfNeeded()
        } catch ServiceError.unauthorized {
            guard generation == sessionGeneration else { return }
            await signOutLocally()
        } catch ServiceError.network {
            guard generation == sessionGeneration else { return }
            isOffline = true
            activationFetchFailed = true
            // Signed in but unreadable: Caja with 08c (no claim about the account), never Welcome's sign-in options.
            if routeAfter, route == .launching { route = .main }
        } catch {
            guard generation == sessionGeneration else { return }
            lastError = error.localizedDescription
            activationFetchFailed = true
            if routeAfter, route == .launching { route = .main }
        }
    }

    private var readyShownKey: String { "cobo.readyShown.\(merchant?.bankAccount?.id ?? "-")" }

    /// "Listo para cobrar" once per activation; Recuperación when ERROR.
    func showActivationTransitionIfNeeded() {
        guard route == .main, let m = merchant else { return }
        if paymentsEnabled, m.activation == .active, !defaults.bool(forKey: readyShownKey) {
            defaults.set(true, forKey: readyShownKey)
            haptics.play(.selection)
            sheet = .readyToCharge
        } else if m.activation == .error, sheet == nil {
            sheet = .recovery
        }
    }

    /// While pending/processing, refresh in the foreground so the state "updates automatically".
    func startActivationWatchIfNeeded() {
        activationTask?.cancel()
        guard let a = merchant?.activation, a == .pending || a == .processing || a == .submissionUnknown else { return }
        activationTask = Task { [weak self] in
            while !Task.isCancelled {
                let wait = self?.isDemo == true ? 3 : max(self?.merchant?.refreshAfterSeconds ?? 30, 10)
            try? await Task.sleep(for: .seconds(wait))
                guard !Task.isCancelled, let self else { return }
                await self.refreshMerchant()
            }
        }
    }

    func signOut() async {
        if let token = lastPushToken { _ = try? await service?.registerPushToken(token, enabled: false) }
        await service?.logout()
        await signOutLocally()
    }

    private func signOutLocally() async {
        resetAccountState()
        clearSignupDraft()
        loginEmail = ""
        route = .welcome
    }

    /// Everything that belongs to one account: wiped on sign-out AND before another account signs in.
    private func resetAccountState() {
        sessionGeneration += 1
        pendingStoreImport = nil; completedStoreImport = nil
        shopify = ShopifyState(); shopifyBusy = false; shopifyImporting = false; shopifyError = nil; shopifyStatusVerified = false
        shopifyImportNotice = nil
        woocommerce = WooCommerceState(); woocommerceBusy = false; woocommerceError = nil
        woocommerceStatusVerified = false; woocommerceConnectionIncomplete = false
        cartCompatibilityError = nil
        pollTask?.cancel(); activationTask?.cancel()
        photoCache.clearAll(); photoUploader.reset()
        merchant = nil; products = []; sales = []; cart.clear(); charge = nil; sheet = nil
        returnToCajaAfterCharge = false; pendingSheetAfterCharge = nil; offerAlertsAfterCharge = false
        catalogRevision += 1
        categories = []; categoriesAvailable = false; categoryNextOffset = nil; categoryError = nil; uncategorizedCount = 0
        onboardingPath = []; mainPath = []; catalogLoaded = false; tab = .caja
        signup = SignupForm(); bank = BankForm(); bankSubmissionUnknown = false
        signupPassword = ""; loginPassword = ""; profileOnly = false; authNotice = nil; socialError = nil
        accountUser = nil; isOffline = false; lastError = nil; demoError = nil
        disconnectEvidenceVersion += 1; latestDisconnectAuthority = nil
        lastDisconnectRefusal = nil; lastDisconnectRefusalProvider = nil
        activationFetchFailed = false; activationRetrying = false; bankServerError = nil; correctingBankAccount = false; refusedClabe = nil; activationFirstRun = false
        pushPromptAfterCommerceChoice = false
        pendingLiveCharge = nil; chargeInFlight = false
        paidHapticPlayed = []
        pending = PendingSnapshot(); pendingLoaded = false; pendingRefreshing = false;
        chargeDraft = nil; notificationSaleID = nil; deferredPushRoute = nil; pushRegistration = nil; lastPushToken = nil
        pendingWatchTask?.cancel(); pendingWatchTask = nil
    }

    /// Makes `user` the current identity: the profile email is theirs, and only THEIR draft may come back.
    private func adoptAccount(_ user: AuthUser, allowEmailDraft: Bool = true) {
        accountUser = user
        if let data = defaults.data(forKey: Self.draftKey), let draft = try? JSONDecoder().decode(SignupDraft.self, from: data) {
            if draft.belongs(to: user, allowEmailFallback: allowEmailDraft) {
                if signup.isEmpty || LiveService.normalized(signup.email) == LiveService.normalized(user.email) { signup = draft.form }
            } else {
                clearSignupDraft() // another account's draft: never shown, never submitted
                signup = SignupForm()
            }
        }
        signup.email = user.email
        // The provider's name pre-fills 02 (display only; never bank-ownership proof). A typed name wins.
        if signup.name.trimmingCharacters(in: .whitespaces).isEmpty, let name = user.displayName { signup.name = name }
    }

    // MARK: Onboarding actions

    /// Welcome "Continuar con correo": the email sign-in screen (it links to email signup).
    func beginLogin() {
        guard usesEmailPassword else { route = .authUnavailable; return }
        loginAfterConfirmation = false
        onboardingPath = [.login]
        route = .onboarding
    }

    /// "Crear cuenta con correo": name, email, password. Already signed in → 02 instead (no password is asked).
    func beginSignup() {
        guard usesEmailPassword else { route = .authUnavailable; return }
        if accountUser != nil, merchant == nil {
            profileOnly = true
            onboardingPath = [.business]
        } else {
            profileOnly = false
            Task { await loadPasswordPolicy() }
            onboardingPath = [.signupDetails]
        }
        route = .onboarding
    }

    /// Caja banner "Activar cobros →" (04) or 03 "Activar cobros": the optional activation, 05 first.
    /// This is a device-local safety reminder, not a provider status or a submitted support request.
    var existingPeyAccountNeedsReview: Bool {
        guard let m = merchant, m.bankAccount == nil, !m.capabilities.merchantPeyConnected else { return false }
        return defaults.bool(forKey: "cobo.existingPeyAccount.\(m.id)")
    }
    var canConnectPey: Bool {
        isRealMoney && paymentEnvironmentMatches && serverCapabilities?.merchantPeyAvailable == true
    }
    func connectPey(_ key: String) async throws {
        guard canConnectPey, let live, let owner = merchant?.id else { throw LiveService.environmentMismatch }
        let updated = try await live.connectPey(apiKey: key)
        guard merchant?.id == owner, updated.id == owner else { throw ServiceError.unauthorized }
        merchant = updated
        defaults.removeObject(forKey: "cobo.existingPeyAccount.\(owner)")
        routeFromMerchant()
    }
    func showExistingPeyAccount() {
        guard let m = merchant, m.bankAccount == nil else { return }
        defaults.set(true, forKey: "cobo.existingPeyAccount.\(m.id)")
        bank = BankForm()
        onboardingPath = [.existingPeyAccount]
        route = .onboarding
    }
    var registrationAvailable: Bool {
        guard !existingPeyAccountNeedsReview, !submissionUnconfirmed else { return false }
        if let access = merchant?.activationAccess { return access.registrationEnabled }
        // Backward compatibility is limited to the explicitly labelled demo provider.
        return isDemo || (isCloudDemo && paymentEnvironmentMatches)
    }
    func showPaymentAvailability() {
        if existingPeyAccountNeedsReview { showExistingPeyAccount() }
        else if merchant?.activation == .needsBankAccount && !submissionUnconfirmed { beginActivation() }
        else { sheet = merchant?.activation == .error ? .recovery : .pendingStatus }
    }
    func beginActivation() {
        if existingPeyAccountNeedsReview { showExistingPeyAccount(); return }
        // Never after an unanswered submit (08b) or when the server says submissions are not allowed.
        guard let m = merchant, m.activation == .needsBankAccount, !submissionUnconfirmed,
              m.recovery?.canResubmit ?? true else { return }
        if bank.holder.isEmpty && bank.clabe.isEmpty { bank = BankForm() }
        activationFirstRun = false
        if route == .main { onboardingPath = [.bankAccount]; route = .onboarding }
        else { onboardingPath.append(.bankAccount) }
    }

    static func isKnownClabeRefusal(_ e: ServiceError) -> Bool {
        switch e { case .providerRejected, .clabeInvalid, .clabeRefused: return true; default: return false }
    }

    /// 05c after ERROR: the previous CLABE may not be reused (server `sameClabeAllowed: false`).
    var correctionNeedsNewClabe: Bool { correctingBankAccount && !(merchant?.recovery?.sameClabeAllowed ?? false) }

    /// 05c "Corregir datos" (08a): only when the server says `recovery.canCorrect` (contract v0.5 §3.1).
    /// Holder and type prefilled, CLABE empty, a NEW idempotency key: this is a new registration, never a replay.
    var canCorrectBankAccount: Bool {
        guard let m = merchant, m.activation == .error else { return false }
        return m.recovery?.canCorrect == true
    }
    var correctingBankAccount = false

    func beginCorrection() {
        guard canCorrectBankAccount, let previous = merchant?.bankAccount else { return }
        var form = BankForm()
        form.entity = previous.entity
        form.holder = previous.holderName
        bank = form
        bankServerError = nil
        correctingBankAccount = true
        onboardingPath = [.bankAccount]
        route = .onboarding
    }

    /// True while 05 is the first-run screen right after the profile save (no back; "Lo haré después" instead).
    var activationFirstRun = false
    /// Set by `finishActivationRequest` when the push prompt must follow the store choice.
    var pushPromptAfterCommerceChoice = false

    /// 05 "Lo haré después": Caja with products available and charging disabled (banner 04).
    func skipActivation() {
        haptics.play(.selection)
        if commerceChoiceAvailable {
            activationFirstRun = false
            pushPromptAfterCommerceChoice = false
            onboardingPath = [.shopify]
            route = .onboarding
        } else {
            enterMain()
        }
    }

    // MARK: Social sign-in (Google / Apple)

    /// Asks the service which providers are usable now. Live: build setting + https callback + authorize preflight.
    func loadSocialProviders() async {
        guard let socialAuth else { socialProviders = []; socialProvidersLoaded = true; return }
        let providers = await socialAuth.availableSocialProviders()
        socialProviders = providers
        socialProvidersLoaded = true
    }

    /// The same button signs up and signs in. Returning users restore from `merchant-me`; new ones go to 02.
    /// Cancel returns to Welcome having created nothing; an email collision is explained, never merged.
    func signIn(with provider: SocialProvider) async {
        guard let socialAuth, socialInFlight == nil, socialProviders.contains(provider) else { return }
        socialInFlight = provider
        socialError = nil
        defer { socialInFlight = nil }
        do {
            let result = try await socialAuth.signIn(with: provider)
            resetAccountState() // nothing of a previous account (form, cart, photos, polls) may carry over
            adoptAccount(result.user, allowEmailDraft: false)
            live?.recordSocialStage(.merchantRead)
            await refreshMerchant(routeAfter: true)
            if route == .welcome || route == .launching {
                // Signed in, but merchant-me could not be read: keep the session and say so honestly.
                socialError = socialFailureMessage(.socialFailed, provider)
            } else {
                live?.recordSocialStage(.complete)
            }
        } catch ServiceError.socialCancelled {
            // Nothing was created; stay on Welcome without an error.
        } catch ServiceError.socialConfirmationRequired(let provider, let email) {
            loginPassword = ""
            showConfirmEmail(email, context: .social(provider))
        } catch ServiceError.emailConfirmationRequired {
            socialError = "Confirma tu correo para entrar con \(provider.displayName)."
            haptics.play(.warning)
        } catch ServiceError.socialAccountExists(let p, let email) {
            haptics.play(.warning)
            loginEmail = email ?? ""
            onboardingPath = [.accountExists(p, maskedEmail: email.map(Self.maskEmail))]
            route = .onboarding
        } catch let e as ServiceError {
            socialError = socialFailureMessage(e, provider)
            haptics.play(.error)
        } catch {
            socialError = socialFailureMessage(.socialFailed, provider)
            haptics.play(.error)
        }
    }

    /// Only shown after a failure; this reference contains no account or credential data.
    private func socialFailureMessage(_ error: ServiceError, _ provider: SocialProvider) -> String? {
        guard let message = Self.socialMessage(error, provider) else { return nil }
        guard let diagnostic = live?.socialDiagnostic else { return message }
        return message + " Referencia: " + diagnostic.reference + "."
    }

    /// "rico@gmail.com" → "r•••@gmail.com" (01c shows which account, without revealing it fully).
    static func maskEmail(_ email: String) -> String {
        let parts = email.split(separator: "@", maxSplits: 1)
        guard parts.count == 2, let first = parts[0].first else { return email }
        return "\(first)•••@\(parts[1])"
    }

    /// 01b copy (Paper 6Q0-2). Retryable failures name the provider and keep every option available.
    static func socialMessage(_ e: ServiceError, _ p: SocialProvider) -> String? {
        switch e {
        case .socialUnavailable, .rateLimited, .authForbidden: return e.errorDescription
        default: return "No pudimos iniciar sesión con \(p.displayName). Inténtalo de nuevo o usa otra opción."
        }
    }

    // MARK: Email + password (live, Volcano Auth)

    func loadPasswordPolicy() async {
        guard let emailAuth else { return }
        passwordPolicy = await emailAuth.passwordPolicy()
    }

    var signupPasswordError: String? { passwordPolicy.problem(signupPassword) }
    /// Live 01 is valid when the profile is valid and, unless already signed in, the password passes the policy.
    var signupReady: Bool { signup.accountValid && (profileOnly || signupPasswordError == nil) }

    private static let draftKey = "cobo.signupDraft"

    /// The profile (never the password) survives an interrupted signup on this device, scoped to its account.
    func saveSignupDraft(ownerId: String? = nil) {
        let draft = SignupDraft(ownerId: ownerId, ownerEmail: LiveService.normalized(signup.email), form: signup)
        if let data = try? JSONEncoder().encode(draft) { defaults.set(data, forKey: Self.draftKey) }
    }

    func savedSignupDraft() -> SignupDraft? {
        defaults.data(forKey: Self.draftKey).flatMap { try? JSONDecoder().decode(SignupDraft.self, from: $0) }
    }

    private func clearSignupDraft() { defaults.removeObject(forKey: Self.draftKey) }

    /// Email "Crear cuenta": the Volcano account only. The business (and the profile write) is 02 · Tu negocio.
    func createAccountWithEmail() async throws {
        guard let service, let emailAuth else { return }
        if !(await service.hasSession()) {
            saveSignupDraft(ownerId: nil)
            let outcome: SignUpOutcome
            do {
                outcome = try await emailAuth.signUp(email: signup.email, password: signupPassword)
            } catch ServiceError.invalidCredentials {
                // Signup answers the same for an existing email; the follow-up sign-in then fails.
                throw ServiceError.validation("Ya existe una cuenta con este correo. Inicia sesión.")
            }
            signupPassword = ""
            switch outcome {
            case .confirmationRequired:
                showConfirmEmail(LiveService.normalized(signup.email))
                return
            case .signedIn(let user):
                sessionGeneration += 1
                photoCache.clearAll()
                adoptAccount(user)
                profileOnly = true // the account exists now: a retry only saves the profile
            }
        } else if accountUser == nil {
            let generation = sessionGeneration
            let user = try await emailAuth.authUser()
            guard generation == sessionGeneration else { return }
            adoptAccount(user)
            profileOnly = true
        }
        signupPassword = ""
        let generation = sessionGeneration
        // An existing profile for this account (e.g. "signup" with an email that already has one) is resumed,
        // never overwritten.
        let existing = try await service.currentMerchant()
        guard generation == sessionGeneration else { return }
        if let existing, existing.activation != .needsProfile {
            merchant = existing
            photoCache.setScope(existing.id)
            clearSignupDraft()
            signup = SignupForm()
            await loadCatalog()
            guard generation == sessionGeneration else { return }
            routeFromMerchant()
            startActivationWatchIfNeeded()
            return
        }
        saveSignupDraft(ownerId: accountUser?.id)
        profileOnly = true
        // No "Tu negocio" step: with a name the profile is saved now and 05 follows. The full name is a required
        // contract field (never derived from the email), so only without one does `business` ask for it.
        if signup.nameError == nil { try await completeProfile() } else { onboardingPath = [.business] }
    }

    /// Saves the profile with the typed/identity full name and a default display business name, then 05.
    func completeProfile() async throws {
        if signup.businessError != nil {
            signup.business = SignupForm.defaultBusinessName(name: signup.name, email: accountUser?.email ?? signup.email)
        }
        try await saveBusiness()
    }

    /// Tu perfil "Nombre del negocio": display name only (the legal holder is the bank step's own field). An
    /// already registered bank account keeps the alias it was registered with (server snapshot).
    func updateBusinessName(_ raw: String) async throws {
        guard let service, let m = merchant else { return }
        let name = raw.trimmingCharacters(in: .whitespaces)
        guard (2...60).contains(name.count) else { throw ServiceError.validation("Escribe entre 2 y 60 caracteres.") }
        guard name != m.businessName else { return }
        let generation = sessionGeneration
        let saved = try await service.upsertProfile(SignupProfile(name: m.name, businessName: name, email: m.email))
        guard generation == sessionGeneration else { return }
        merchant = saved
        haptics.play(.selection)
    }

    /// Tu perfil "Tu nombre": the owner's personal name (contract `fullName`, 2–120). Same upsert as the business
    /// name; never touches the bank holder.
    func updateFullName(_ raw: String) async throws {
        guard let service, let m = merchant else { return }
        let name = raw.trimmingCharacters(in: .whitespaces)
        guard (2...120).contains(name.count) else { throw ServiceError.validation("Escribe entre 2 y 120 caracteres.") }
        guard name != m.name else { return }
        let generation = sessionGeneration
        let saved = try await service.upsertProfile(SignupProfile(name: name, businessName: m.businessName, email: m.email))
        guard generation == sessionGeneration else { return }
        merchant = saved
        haptics.play(.selection)
    }

    /// 02 "Continuar": `merchant-profile-upsert` (no phone), then 03. Rechecks `merchant-me` before writing so a
    /// profile that already exists (or a write whose response was lost) is resumed, never overwritten.
    func saveBusiness() async throws {
        guard let service else { return }
        if accountUser == nil, let emailAuth {
            let generation = sessionGeneration
            let user = try await emailAuth.authUser()
            guard generation == sessionGeneration else { return }
            adoptAccount(user, allowEmailDraft: false)
        }
        guard let account = accountUser else { throw ServiceError.unauthorized }
        signup.email = account.email // the profile email is always the signed-in account's
        let generation = sessionGeneration
        let existing = try await service.currentMerchant()
        guard generation == sessionGeneration else { return }
        if let existing, existing.activation != .needsProfile {
            merchant = existing
            photoCache.setScope(existing.id)
            clearSignupDraft()
            signup = SignupForm()
            await loadCatalog()
            guard generation == sessionGeneration else { return }
            routeFromMerchant()
            startActivationWatchIfNeeded()
            return
        }
        saveSignupDraft(ownerId: account.id)
        let saved = try await service.upsertProfile(signup.profile)
        guard generation == sessionGeneration else { return }
        merchant = saved
        photoCache.setScope(saved.id)
        clearSignupDraft()
        profileOnly = false
        haptics.play(.selection)
        // 05 always follows the profile. Connector status is read now so the store choice after 07 (or after
        // "Lo haré después") knows whether to appear; it is never shown before the bank step.
        if bank.holder.isEmpty && bank.clabe.isEmpty { bank = BankForm() }
        activationFirstRun = true
        await refreshShopify()
        guard generation == sessionGeneration else { return }
        await refreshWooCommerce()
        guard generation == sessionGeneration else { return }
        onboardingPath = [.bankAccount]
    }

    /// Live "Iniciar sesión": then resume from server state (profile, bank account or Caja).
    func logInWithEmail() async throws {
        guard let emailAuth else { return }
        let user: AuthUser
        do { user = try await emailAuth.signIn(email: loginEmail, password: loginPassword) }
        catch ServiceError.emailConfirmationRequired {
            // Not an error to retry: the account exists and needs its email confirmed first.
            loginPassword = ""
            showConfirmEmail(LiveService.normalized(loginEmail), context: .signInBlocked)
            return
        }
        let email = loginEmail
        resetAccountState() // nothing of a previous account (form, cart, photos, polls) may carry over
        loginEmail = email
        if route == .onboarding { onboardingPath = [.login] }
        adoptAccount(user)
        await refreshMerchant(routeAfter: true)
        if route == .onboarding, onboardingPath == [.login] {
            if isOffline { throw ServiceError.network }
            if let lastError { throw ServiceError.server(lastError) }
        }
    }

    /// Confirmation-required state (signup with confirmation on, or a sign-in answered 403 "confirm").
    func showConfirmEmail(_ email: String, context: ConfirmContext = .afterSignup) {
        loginEmail = email
        confirmContext = context
        resendNotice = nil
        resendRequested = false
        if onboardingPath.last != .confirmEmail { onboardingPath.append(.confirmEmail) }
        if route != .onboarding { route = .onboarding }
    }

    func requestConfirmationFromLogin() {
        guard emailDeliveryAvailable, EmailRule.isValid(loginEmail) else { return }
        loginPassword = ""
        showConfirmEmail(LiveService.normalized(loginEmail), context: .resendRequest)
    }

    /// "Reenviar correo": only when delivery is really configured. The answer is generic by design, so the copy never
    /// claims the email exists; a cooldown prevents hammering the endpoint.
    func resendConfirmation() async throws {
        guard let emailAuth, emailDeliveryAvailable, resendCooldown == 0, EmailRule.isValid(loginEmail) else { return }
        do {
            try await emailAuth.resendConfirmation(email: loginEmail)
            resendNotice = "Si tu correo necesita confirmación, te enviamos un enlace."
            resendRequested = true
            haptics.play(.selection)
            startResendCooldown(60)
        } catch ServiceError.rateLimited {
            startResendCooldown(60)
            throw ServiceError.validation("Intenta más tarde.")
        }
    }

    private func startResendCooldown(_ seconds: Int) {
        cooldownTask?.cancel()
        resendCooldown = seconds
        cooldownTask = Task { [weak self] in
            while !Task.isCancelled, let self, self.resendCooldown > 0 {
                try? await Task.sleep(for: .seconds(1))
                self.resendCooldown -= 1
            }
        }
    }

    func requestPasswordReset(email: String) async throws {
        guard let emailAuth else { return }
        guard passwordResetAvailable else {
            throw ServiceError.notConfigured("La recuperación por correo todavía no está habilitada. No enviamos ningún correo.")
        }
        try await emailAuth.requestPasswordReset(email: email)
    }

    /// `link` is what the merchant pastes: the email link or its code. Malformed input never reaches the server.
    /// Volcano revokes every session of the account on success (handlers `revokeSessionsAfterPasswordReset`),
    /// so nothing signed in survives: any stored session is dropped locally and the merchant signs in again.
    func resetPassword(link: String, newPassword: String) async throws {
        guard let emailAuth else { return }
        guard passwordResetAvailable else {
            throw ServiceError.notConfigured("La recuperación por correo todavía no está habilitada.")
        }
        guard let token = RecoveryLink.token(from: link) else { throw ServiceError.recoveryTokenInvalid }
        try await emailAuth.resetPassword(token: token, newPassword: newPassword)
        let email = loginEmail
        if let service, await service.hasSession() {
            await service.logout()
            await signOutLocally()
            loginEmail = email
        }
        loginPassword = ""
        authNotice = "Contraseña actualizada. Entra con tu contraseña nueva."
        onboardingPath = [.login]
        route = .onboarding
    }

    func submitBankAccount() async throws {
        guard let service else { return }
        guard bank.ownershipConfirmed else { throw ServiceError.validation("Confirma tu autorización para registrar esta cuenta.") }
        guard registrationAvailable else { throw ServiceError.notConfigured("La activación de cobros aún no está disponible. Puedes preparar tus productos.") }
        if let refused = refusedClabe, refused == CLABE.digits(bank.clabe) {
            throw ServiceError.clabeRefused("Esta CLABE ya no se puede usar. Usa una cuenta diferente.")
        }
        bankServerError = nil
        do {
            merchant = try await service.submitBankAccount(holderName: bank.holder.trimmingCharacters(in: .whitespaces),
                                                          clabe: bank.clabe, entity: bank.entity,
                                                          idempotencyKey: bank.idempotencyKey,
                                                          acknowledgeUnknownPrevious: bankSubmissionUnknown)
            bankSubmissionUnknown = false
            correctingBankAccount = false
            if merchant?.activation == .error { haptics.play(.warning) } else { haptics.play(.selection) }
            onboardingPath.append(.pendingActivation)
            startActivationWatchIfNeeded()
        } catch let e as ServiceError where e.isAmbiguous {
            // Unknown outcome (timeout, network, 5xx): never re-sent from the app (07a → 08b). The key is kept so
            // the backend can only ever replay this exact request.
            markSubmissionUnconfirmed()
            haptics.play(.warning)
            onboardingPath.append(.submissionUnconfirmed)
            throw e
        } catch let e as ServiceError where Self.isKnownClabeRefusal(e) {
            // 05b: a known refusal (PEY 4xx, or the server refusing this CLABE), so nothing was registered. Back to
            // 05 with the data kept; the next submit is a new request (fresh key), allowed because the outcome is known.
            // Contract v0.5 delta 2: a refused CLABE stays refused (sameClabeAllowed=false); ask for a DIFFERENT one.
            if case .clabeRefused(let m) = e { bankServerError = m }
            else { bankServerError = "No pudimos registrar esta CLABE. Usa una cuenta diferente, de un banco con CoDi." }
            refusedClabe = CLABE.digits(bank.clabe)
            bank.idempotencyKey = UUID().uuidString.lowercased()
            bank.ownershipConfirmed = false
            haptics.play(.error)
            if let i = onboardingPath.lastIndex(of: .bankAccount) { onboardingPath = Array(onboardingPath.prefix(through: i)) }
            throw ServiceError.providerRejected(bankServerError)
        }
    }

    /// Store choice (Shopify / WooCommerce / start from scratch) is offered once, after 07 or 05 "Lo haré después",
    /// only when a connector is usable (server `configured`, or the explicitly simulated DEBUG demo).
    var commerceChoiceAvailable: Bool { shopifyAvailable || woocommerceAvailable }

    /// After "Preparar mis productos": store choice when available, then the push prompt only if never decided.
    func finishActivationRequest() async {
        let generation = sessionGeneration
        // DEBUG demo only, labelled "Simular activación y continuar": no provider is contacted.
        if interactiveCommerceDemo { await demoSetBank(.active) }
        var wantsPush = false
        if isDemo || serverCapabilities?.pushDelivery == true { wantsPush = await push.currentStatus() == .notDetermined }
        guard generation == sessionGeneration else { return }
        if commerceChoiceAvailable {
            pushPromptAfterCommerceChoice = wantsPush
            onboardingPath = [.shopify]
            route = .onboarding
        } else if wantsPush {
            onboardingPath.append(.notifications)
        } else {
            enterMain()
        }
    }

    /// Leaves the store choice: after a verified connection + import, or "Empezar sin tienda en línea".
    func finishCommerceChoice() {
        if pushPromptAfterCommerceChoice {
            pushPromptAfterCommerceChoice = false
            onboardingPath = [.notifications]
            route = .onboarding
        } else {
            enterMain()
        }
    }

    func requestPush() async {
        _ = await push.request()
        enterMain()
    }

    func enterMain() {
        activationFirstRun = false
        pushPromptAfterCommerceChoice = false
        onboardingPath = []
        route = .main
        tab = .caja
        Task { await loadCatalog() }
        didEnterMain()
    }

    /// Main shell is up: refresh the token for an already-authorized device and apply a waiting notification tap.
    private func didEnterMain() {
        Task { await push.registerIfAuthorized() }
        if let route = deferredPushRoute { deferredPushRoute = nil; handlePushRoute(route) }
        startPendingWatch()
    }

    func didReceivePushToken(_ token: Data) {
        lastPushToken = token
        let generation = sessionGeneration
        Task {
            guard let registration = try? await service?.registerPushToken(token, enabled: true) else { return }
            guard generation == sessionGeneration else { return }
            pushRegistration = registration
        }
    }

    // MARK: Payment alerts (APNs)

    /// The server can actually deliver: capability, or the registration's own flags. Never inferred from a token.
    var pushDeliveryAvailable: Bool {
        if let pushRegistration { return pushRegistration.deliverable }
        return serverCapabilities?.pushDelivery == true
    }
    private var paymentAlertsOfferedKey: String { "cobo.paymentAlertsOffered.\(merchant?.id ?? "-")" }

    /// Offered once, right after the first Seguir cobrando, only when delivery is real and iOS has not asked yet.
    func offerPaymentAlertsIfUseful() async {
        guard route == .main, pushDeliveryAvailable, !defaults.bool(forKey: paymentAlertsOfferedKey),
              sheet == nil, charge == nil else { return }
        guard await push.currentStatus() == .notDetermined else { return }
        guard sheet == nil, charge == nil else { return }
        defaults.set(true, forKey: paymentAlertsOfferedKey)
        sheet = .paymentAlerts
    }

    func enablePaymentAlerts() async {
        _ = await push.request()
        if sheet == .paymentAlerts { sheet = nil }
    }

    /// A notification was tapped (or arrived at launch). Opens the ORIGINAL sale over whatever is on screen:
    /// the cart, a typed quick charge and any visible QR all stay as they were.
    func handlePushRoute(_ pushRoute: PushRoute) {
        guard route == .main else { deferredPushRoute = pushRoute; return }
        switch pushRoute {
        case .sale(let id):
            Task { await pollOnce(saleId: id) } // the push is a hint: re-read current truth
            if charge?.sale.id == id { return } // already on screen; its own polling decides
            if charge != nil { notificationSaleID = id; return }
            sheet = .saleDetail(id)
        case .account:
            Task { await refreshMerchant() }
        case .ventas:
            if charge == nil, sheet == nil { tab = .ventas }
        }
    }

    // MARK: Pending payments

    /// Rows the Caja clock counts (server `open`, minus awaiting rows whose QR window passed locally), plus a local
    /// unresolved create the server has not answered yet. Never hides an attempt that still needs recovery.
    var pendingAttention: [Sale] { PendingPayments.attention(pending.open, now: pendingNow) }
    var pendingCount: Int {
        let unresolvedLocal = pendingLiveCharge.map { p in p.saleId == nil || !pending.open.contains { $0.id == p.saleId } } ?? false
        return pendingAttention.count + (unresolvedLocal ? 1 : 0)
    }
    var showsPendingClock: Bool { route == .main && pendingCount > 0 }

    /// `sales-pending`. `reconcile` only on entry, foreground and pull to refresh (contract §3: not on a timer).
    func refreshPending(reconcile: Bool) async {
        guard let service, route == .main, merchant != nil else { return }
        let generation = sessionGeneration
        if reconcile { pendingRefreshing = true }
        defer { if generation == sessionGeneration, reconcile { pendingRefreshing = false } }
        do {
            let fresh = try await service.pendingSales(recentHours: 0, refresh: reconcile)
            guard generation == sessionGeneration else { return }
            pendingNow = Date()
            // Each row goes through the single transition point: stale local recovery clears, old payments stay quiet.
            for sale in fresh.open + fresh.recent where sales.contains(where: { $0.id == sale.id }) || charge?.sale.id == sale.id {
                applySaleUpdate(sale)
            }
            var merged = fresh
            // Keep rows this session watched leave the open set visible (as Pagado/Vencido) instead of vanishing.
            for old in pending.open + pending.recent where !(fresh.open + fresh.recent).contains(where: { $0.id == old.id }) {
                if let latest = sales.first(where: { $0.id == old.id }), latest.status != .creating,
                   latest.status != .awaitingPayment, latest.status != .creationUnknown {
                    merged.recent.append(latest)
                }
            }
            PendingPayments.sortNewestFirst(&merged.recent)
            pending = merged
            pendingLoaded = true
            for sale in fresh.open + fresh.recent where !sales.contains(where: { $0.id == sale.id }) { upsertSale(sale) }
            isOffline = false
        } catch ServiceError.network {
            guard generation == sessionGeneration else { return }
            isOffline = true
        } catch ServiceError.unauthorized {
            await signOutLocally()
        } catch {}
    }

    /// Foreground-only, bounded: while anything is open, re-read last-known state (no provider reconcile) and tick
    /// local expiry. The backend scheduler/webhook keep the rows current.
    func startPendingWatch() {
        pendingWatchTask?.cancel()
        pendingWatchTask = Task { [weak self] in
            await self?.refreshPending(reconcile: true)
            var ticks = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                guard !Task.isCancelled, let self else { return }
                guard self.route == .main, UIApplication.shared.applicationState == .active else { continue }
                self.pendingNow = Date()
                ticks += 1
                if ticks % 5 == 0, !self.pending.open.isEmpty { await self.refreshPending(reconcile: false) }
            }
        }
    }

    func stopPendingWatch() { pendingWatchTask?.cancel(); pendingWatchTask = nil }

    /// Swipe "Cancelar" in Cobros pendientes: only a KNOWN awaiting, still-payable sale. Unresolved creates keep their
    /// recovery path and are never "cancelled". The server cancels locally and revokes share links; the row leaves
    /// the pending list and the sale stays in Ventas as Cancelado. Leaving or dismissing a QR is never a cancellation.
    /// The latest state this app knows for a sale (a row/closure may hold an older copy).
    private func latest(_ sale: Sale) -> Sale { sales.first { $0.id == sale.id } ?? sale }

    func canCancel(_ stale: Sale) -> Bool {
        let sale = latest(stale)
        return sale.status == .awaitingPayment && PendingDisplayState.of(sale, now: pendingNow) == .pending
            && pendingLiveCharge?.saleId != sale.id && charge?.sale.id != sale.id
    }

    func cancelPendingSale(_ sale: Sale) async throws {
        guard let service, canCancel(sale) else { throw ServiceError.saleNotCancellable(nil) }
        let generation = sessionGeneration
        do {
            let updated = try await service.cancelSale(id: sale.id)
            guard generation == sessionGeneration else { throw CancellationError() }
            guard updated.id == sale.id else { throw ServiceError.server("Respuesta inesperada del servidor.") }
            applySaleUpdate(updated)
        } catch ServiceError.saleNotCancellable(let reason) {
            // Refused: nothing changed server-side. Re-read so the row shows the truth (e.g. it was just paid).
            await pollOnce(saleId: sale.id)
            throw ServiceError.saleNotCancellable(reason)
        } catch ServiceError.unauthorized {
            await signOutLocally()
            throw ServiceError.unauthorized
        }
    }

    /// Swipe "Copiar enlace": the SAME authenticated share link (`sales-share` creates or reuses its token).
    func canCopyLink(_ stale: Sale) -> Bool {
        let sale = latest(stale)
        if isDemo, ScreenshotScenario.previewShareActions { return canCancel(sale) } // DEBUG evidence only
        return service?.isDemo == false && PaymentShareLink.isPayable(sale, now: pendingNow) && pendingLiveCharge?.saleId != sale.id
    }

    var copyToPasteboard: (URL) -> Void = { UIPasteboard.general.url = $0 }

    @discardableResult
    func copyShareLink(_ sale: Sale) async throws -> URL {
        guard let service, canCopyLink(sale) else { throw ServiceError.shareNotPayable }
        if isDemo, ScreenshotScenario.previewShareActions { // DEBUG evidence only: fixed non-payable fixture URL
            copyToPasteboard(ScreenshotScenario.previewShareURL)
            return ScreenshotScenario.previewShareURL
        }
        let generation = sessionGeneration
        let link = try await service.shareSale(id: sale.id)
        guard generation == sessionGeneration else { throw CancellationError() }
        guard link.isUsable(for: latest(sale), now: Date()) else { throw ServiceError.shareNotPayable }
        copyToPasteboard(link.url)
        return link.url
    }

    // MARK: Settings

    /// Server-authoritative (contract §3.2). The toggle reflects `merchant.tipsOn` only after the server confirms.
    func setTipsEnabled(_ on: Bool) async {
        guard let service, !tipsSettingSaving, merchant?.tipsOn != on else { return }
        let generation = sessionGeneration
        tipsSettingSaving = true; tipsSettingError = nil
        defer { tipsSettingSaving = false }
        do {
            let m = try await service.updateSettings(tipsEnabled: on)
            guard generation == sessionGeneration else { return }
            merchant = m
            haptics.play(.selection)
        } catch {
            guard generation == sessionGeneration else { return }
            tipsSettingError = "No pudimos guardar el ajuste de propinas. Intenta de nuevo."
            haptics.play(.warning)
        }
    }

    // MARK: Catalog

    func loadCatalog() async {
        guard let service else { return }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        await refreshShopify()
        await refreshWooCommerce()
        guard generation == sessionGeneration && commerceEpoch == commerceGeneration, !Task.isCancelled else { return }
        do {
            async let p = service.listProducts()
            async let s = service.listSales()
            let freshProducts = try await p.sorted { ($0.sortOrder, $0.name) < ($1.sortOrder, $1.name) }
            try Task.checkCancellation()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            // Products and sales are independent reads. A failed sales refresh must not discard a
            // successful product snapshot or suppress the visible catalog's invalidation.
            reconcileShopifyCatalog(freshProducts)
            catalogLoaded = true
            await loadCategories()
            let freshSales = try await s
            try Task.checkCancellation()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            sales = freshSales
            isOffline = false
        } catch ServiceError.network {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration, !Task.isCancelled else { return }
            isOffline = true
        } catch ServiceError.unauthorized {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration, !Task.isCancelled else { return }
            await signOutLocally()
        } catch {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration, !Task.isCancelled,
                  !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
            lastError = error.localizedDescription
        }
    }

    var quickAccessProducts: [Product] { products.filter(\.quickAccess) }

    func mergeProducts(_ page: [Product]) {
        products = CatalogCache.merging(page.map { ImportedCatalogQuickAccess.applying(to: $0) }, into: products)
    }

    func productPage(_ query: CatalogQuery) async throws -> CatalogPage {
        #if DEBUG
        if service?.isDemo == true {
            if ScreenshotScenario.wants("caja-empty-loading") {
                try await Task.sleep(for: .seconds(300))
            }
            if ScreenshotScenario.wants("caja-empty-error") { throw ServiceError.network }
        }
        #endif
        guard let catalog = service as? any CategoryCatalogService else { throw ServiceError.notConfigured("Catálogo no disponible.") }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        let page = try await ImportedCatalogQuickAccess.page(query) { request in
            let page = try await catalog.productPage(request)
            try Task.checkCancellation()
            guard generation == self.sessionGeneration && commerceEpoch == self.commerceGeneration else { throw CancellationError() }
            return page
        }
        guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { throw CancellationError() }
        try Task.checkCancellation()
        mergeProducts(page.products)
        return page
    }

    func loadCategories() async {
        guard let catalog = service as? any CategoryCatalogService else { return }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        do {
            let page = try await catalog.categoryPage(query: "", offset: 0)
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            categories = page.categories; categoryNextOffset = page.nextOffset
            uncategorizedCount = page.uncategorizedCount; categoriesAvailable = true; categoryError = nil
            // Caja's inline rail replaces the directory: include categories beyond the first page.
            var visited: Set<Int> = [0]
            while let offset = categoryNextOffset {
                guard visited.insert(offset).inserted else { throw ServiceError.server(nil) }
                let next = try await catalog.categoryPage(query: "", offset: offset)
                guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
                categories += next.categories.filter { item in !categories.contains { $0.id == item.id } }
                categoryNextOffset = next.nextOffset
            }
        } catch {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            categoryError = "No pudimos cargar las categorías. Intenta de nuevo."
        }
    }

    func addToCart(_ p: Product) {
        guard canAddImported(p) else { haptics.play(.warning); sheet = p.isWooCommerceManaged ? .woocommerce : .shopify; return }
        let lines = cart.items(in: products)
        if !lines.isEmpty && (hasWooCommerceCart != p.isWooCommerceManaged) {
            cartCompatibilityError = "Cobra los productos de WooCommerce por separado. Termina o cancela este cobro primero."
            haptics.play(.warning); return
        }
        mergeProducts([p])
        cartCompatibilityError = nil
        if cart.add(p) { haptics.play(.selection) } else { haptics.play(.warning) }
    }

    func removeFromCart(_ p: Product, all: Bool = false) {
        if all { while cart.quantity(of: p.id) > 0 { cart.remove(p) } } else { cart.remove(p) }
        haptics.play(.selection)
    }

    func saveProduct(id: String?, draft: ProductDraft) async throws -> Product {
        if let id, products.first(where: { $0.id == id })?.isImported == true {
            throw ServiceError.validation("Este producto se administra en tu tienda en línea.")
        }
        guard let service else { throw ServiceError.notConfigured("Sin servicio") }
        let saved = try await service.saveProduct(id: id, draft)
        mergeProducts([saved])
        await loadCatalog()
        return saved
    }

    // MARK: Product photos (contract §4.1)

    /// Applies the editor's photo intent to an already-saved product. Safe to call again after a failure:
    /// the uploader resumes from the last step that is known to have succeeded.
    @discardableResult
    func applyPhotoChange(_ change: PhotoChange, to product: Product,
                          progress: @escaping @MainActor (ProductPhotoUploader.Stage, Double) -> Void = { _, _ in }) async throws -> Product {
        guard let service else { throw ServiceError.notConfigured("Sin servicio") }
        let updated: Product
        do {
            switch change {
            case .keep:
                return product
            case .replace(let photo):
                updated = try await photoUploader.upload(photo, productId: product.id, service: service, progress: progress)
                // Show the new photo right away from the bytes we just sent (no download needed).
                photoCache.seed(photo.data, for: updated, useDisk: !service.isDemo)
            case .remove:
                guard product.hasPhoto else { return product }
                updated = try await service.removeProductPhoto(productId: product.id)
                if let old = product.photoPath { photoCache.invalidate(path: old) }
            }
        } catch ServiceError.unauthorized {
            await signOutLocally()
            throw ServiceError.unauthorized
        }
        if let i = products.firstIndex(where: { $0.id == updated.id }) { products[i] = updated }
        return updated
    }

    func cachedPhoto(for product: Product) -> UIImage? { photoCache.cachedImage(for: product) }

    /// Loads a product photo through the authenticated loader (live) or the local demo store.
    func photo(for product: Product) async -> UIImage? {
        guard let service, product.hasPhoto else { return nil }
        return await photoCache.image(for: product, useDisk: !service.isDemo) { p in
            try await service.productPhotoData(for: p)
        }
    }

    func addToQuickAccess(_ ids: [String]) async throws {
        guard let service, !ids.isEmpty else { return }
        guard !products.contains(where: { ids.contains($0.id) && $0.isImported }) else {
            throw ServiceError.validation("Los productos importados se administran en tu tienda en línea.")
        }
        mergeProducts(try await service.setQuickAccess(productIds: ids, enabled: true))
    }

    // MARK: Charges

    private func loadPendingCharge() throws {
        guard let file = pendingChargeFile else { pendingLiveCharge = nil; return }
        do {
            pendingLiveCharge = try JSONDecoder().decode(PendingLiveCharge.self, from: Data(contentsOf: file))
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            pendingLiveCharge = nil
        } catch {
            throw ServiceError.notConfigured("No pudimos leer el cobro guardado. Solicita que se revise antes de crear otro.")
        }
    }

    private func savePendingCharge(_ pending: PendingLiveCharge?) throws {
        guard let file = pendingChargeFile else { throw ServiceError.paymentsDisabled }
        if let pending {
            var directory = chargeDirectory
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var attributes = URLResourceValues()
            attributes.isExcludedFromBackup = true
            try directory.setResourceValues(attributes)
            try JSONEncoder().encode(pending).write(to: file, options: [.atomic, .completeFileProtection])
        } else {
            try FileManager.default.removeItem(at: file)
        }
        pendingLiveCharge = pending
    }

    func startCharge(_ request: SaleRequest, origin: ChargeOrigin) async throws {
        guard !chargeInFlight, let service else { throw ServiceError.operationInProgress(retryAfterMs: nil) }
        guard paymentsEnabled else {
            sheet = .pendingStatus
            throw ServiceError.paymentsDisabled
        }
        let preflightGeneration = sessionGeneration
        do {
            chargeInFlight = true
            defer { if preflightGeneration == sessionGeneration { chargeInFlight = false } }
            try await validateShopifyCharge(request)
            try await validateWooCommerceCharge(request)
        }
        guard preflightGeneration == sessionGeneration else { throw CancellationError() }
        chargeDraft = origin == .cart ? cart : nil
        if live?.paymentMode == .live {
            try loadPendingCharge()
            // Only an UNRESOLVED create blocks (no sale known yet, or the server still could not confirm its QR).
            // A known open sale is on the server and in Cobros pendientes; it no longer blocks the next customer.
            guard pendingLiveCharge == nil else {
                chargeDraft = nil
                throw ServiceError.validation("Hay un cobro sin confirmar. Revísalo en Caja antes de crear otro.")
            }
            try savePendingCharge(PendingLiveCharge(request: request, origin: origin))
            try await resumePendingCharge()
            return
        }
        let generation = sessionGeneration
        chargeInFlight = true
        defer { if generation == sessionGeneration { chargeInFlight = false } }
        var retries = 0
        while true {
            do {
                let sale = try await service.createSale(request)
                guard generation == sessionGeneration else { throw CancellationError() }
                try showCharge(sale, origin: origin)
                return
            } catch ServiceError.operationInProgress where retries < 2, ServiceError.network where retries < 2 {
                retries += 1
                try await Task.sleep(for: .seconds(retries))
                guard generation == sessionGeneration else { throw CancellationError() }
            }
        }
    }

    /// Only an explicit tap can re-submit a saved intent. Once a sale ID is known, recovery is read-only.
    func resumePendingCharge() async throws {
        guard !chargeInFlight, let live, live.paymentMode == .live else { return }
        try loadPendingCharge()
        guard var pending = pendingLiveCharge else { return }
        let generation = sessionGeneration
        chargeInFlight = true
        defer { if generation == sessionGeneration { chargeInFlight = false } }
        let sale: Sale
        if let id = pending.saleId {
            sale = try await live.getSale(id: id)
        } else {
            do { sale = try await live.createSale(pending.request) }
            catch let error as ServiceError {
                guard generation == sessionGeneration else { throw CancellationError() }
                // These server refusals precede creation, after the same-key lookup.
                switch error {
                case .validation, .productUnavailable, .paymentsDisabled:
                    try savePendingCharge(nil)
                default: break
                }
                throw error
            }
        }
        guard generation == sessionGeneration else { throw CancellationError() }
        guard !sale.isDemo, pending.saleId == nil || pending.saleId == sale.id else {
            throw ServiceError.validation("La respuesta no corresponde al cobro guardado.")
        }
        pending.saleId = sale.id
        try savePendingCharge(pending)
        // Resolved create: the sale (or its definite failure) is known server-side. Keep the guard only while the
        // server itself is still unsure whether a QR exists.
        if !Self.creationUnresolved(sale.status) { try savePendingCharge(nil) }
        try showCharge(sale, origin: pending.origin)
        if sale.status == .paid { applySaleUpdate(sale) }
    }

    static func creationUnresolved(_ status: SaleStatus) -> Bool { status == .creating || status == .creationUnknown }

    private func showCharge(_ sale: Sale, origin: ChargeOrigin) throws {
        upsertSale(sale)
        if sale.status == .creationFailed {
            chargeDraft = nil
            throw ServiceError.providerRejected("El proveedor rechazó la creación del QR. Revisa la venta.")
        }
        returnToCajaAfterCharge = false; pendingSheetAfterCharge = nil; offerAlertsAfterCharge = false
        charge = ActiveCharge(sale: sale, origin: origin)
        PendingPayments.merge(sale, into: &pending)
        consumeDraftIfConfirmed(sale)
        if sale.status != .paid { startPolling(saleId: sale.id) }
    }

    /// The checkout's cart becomes this sale exactly once, when its QR is confirmed. Only that same cart is cleared:
    /// anything else is another customer's draft and stays.
    private func consumeDraftIfConfirmed(_ sale: Sale) {
        guard let draft = chargeDraft, !Self.creationUnresolved(sale.status) else { return }
        chargeDraft = nil
        if cart == draft { cart.clear() }
    }

    private func upsertSale(_ sale: Sale) {
        if let i = sales.firstIndex(where: { $0.id == sale.id }) { sales[i] = sale } else { sales.insert(sale, at: 0) }
    }

    /// Poll sales-get every ~2.5s while the QR is visible. PAID only from the service.
    func startPolling(saleId: String) {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(2500))
                guard !Task.isCancelled, let self else { return }
                await self.pollOnce(saleId: saleId)
                if let s = self.charge?.sale, s.id == saleId, !s.status.isPollable || s.status == .paid { return }
            }
        }
    }

    func pollOnce(saleId: String) async {
        guard let service else { return }
        let generation = sessionGeneration
        do {
            let sale = try await service.getSale(id: saleId)
            guard generation == sessionGeneration else { return }
            isOffline = false
            applySaleUpdate(sale)
        } catch ServiceError.network {
            isOffline = true
        } catch {}
    }

    /// Single place where authoritative paid updates are recognized.
    var paidMotionSaleID: String?

    /// Feedback is consumed before dispatch, including silent background/restored confirmations.
    func applySaleUpdate(_ sale: Sale) {
        // The visible checkout is the transition source; a catalog refresh can already contain PAID.
        let before = (charge?.sale.id == sale.id ? charge?.sale.status : nil)
            ?? sales.first(where: { $0.id == sale.id })?.status
        let celebrate = PaidMotionGate.consume(account: merchant?.id ?? "unknown",
            ledger: isDemo ? "local-demo" : (sale.isDemo ? "cloud-demo" : "live"), saleID: sale.id,
            before: before, after: sale.status, foreground: UIApplication.shared.applicationState == .active,
            visible: charge?.sale.id == sale.id, defaults: defaults)
        // Polling and simulation read-back can deliver the same result in one render pass.
        // Keep the fresh event until the presentation claims it; duplicates must not erase it.
        if celebrate { paidMotionSaleID = sale.id }
        else if sale.status != .paid, paidMotionSaleID == sale.id { paidMotionSaleID = nil }
        if celebrate {
            haptics.play(.paymentConfirmed)
            UIAccessibility.post(notification: .announcement,
                argument: PaidMotionGate.announcement(total: sale.totalCents, tip: sale.tipAmountCents))
        }
        upsertSale(sale)
        let visible = charge?.sale.id == sale.id
        if visible { charge?.sale = sale; consumeDraftIfConfirmed(sale) }
        PendingPayments.merge(sale, into: &pending)
        let resolvedPending = pendingLiveCharge?.saleId == sale.id && !Self.creationUnresolved(sale.status)
        if resolvedPending { try? savePendingCharge(nil) }
        if sale.status == .paid, before != .paid || resolvedPending, !paidHapticPlayed.contains(sale.id) {
            paidHapticPlayed.insert(sale.id)
            // The cart is never touched here: a payment belongs to its own sale, whose draft was consumed when its
            // QR was confirmed. An older sale settling while another customer's cart/QR is open stays quiet.
            Task { await loadCatalog() } // stock was decremented server-side
        }
    }
    private var paidHapticPlayed: Set<String> = []


    /// Stop showing the QR. The sale stays payable and pending on the server. No haptic, no toast.
    func leaveCharge() {
        pollTask?.cancel()
        paidMotionSaleID = nil
        haptics.cancelPaymentFeedback()
        if let sale = charge?.sale { PendingPayments.merge(sale, into: &pending) }
        charge = nil
    }

    /// "Seguir cobrando": back to a fresh Caja while the charge keeps waiting on the server. Never cancels it.
    /// A reopened older sale returns to wherever the merchant was (their current draft is untouched).
    func continueCharging() {
        let reopened = charge?.reopened ?? false
        returnToCajaAfterCharge = !reopened
        offerAlertsAfterCharge = true
        leaveCharge()
    }

    func finishPaidCharge() {
        #if DEBUG
        cajaDiagnostics?.record(.finishPaid, app: self)
        #endif
        let reopened = charge?.reopened ?? false
        returnToCajaAfterCharge = !reopened
        pollTask?.cancel()
        paidMotionSaleID = nil
        haptics.cancelPaymentFeedback()
        charge = nil
        // The paid sale's own draft was consumed at QR time; a reopened sale must not reset the current one.
    }

    /// UIKit has removed the cover. Only now mutate its presenting stack or open another sheet.
    func chargeCoverDidDismiss() {
        #if DEBUG
        cajaDiagnostics?.record(.coverDismissed, app: self)
        #endif
        guard charge == nil else { return }
        let reset = returnToCajaAfterCharge
        let nextSheet = pendingSheetAfterCharge
        let alerts = offerAlertsAfterCharge
        returnToCajaAfterCharge = false; pendingSheetAfterCharge = nil; offerAlertsAfterCharge = false
        guard route == .main else { return }
        // Cart checkout already has an empty mainPath. Setting [] again cannot restart Caja's
        // keyed query, and fullScreenCover does not reliably recreate that view or its task.
        catalogRevision += 1
        if reset { mainPath = []; tab = .caja }
        if let nextSheet, sheet == nil { sheet = nextSheet }
        else if alerts { Task { await offerPaymentAlertsIfUseful() } }
    }

    /// Shows the SAME existing charge again (never a new QR). Payable/expired awaiting rows only.
    func reopenCharge(_ sale: Sale, fromPendingList: Bool = false) {
        guard sale.status == .awaitingPayment || sale.status == .expired else { return }
        if charge?.sale.id == sale.id { return }
        returnToCajaAfterCharge = false; pendingSheetAfterCharge = nil; offerAlertsAfterCharge = false
        charge = ActiveCharge(sale: sales.first { $0.id == sale.id } ?? sale, origin: .quick, reopened: true,
                              fromPendingList: fromPendingList)
        startPolling(saleId: sale.id)
    }

    /// QR header ←. A sale reopened from Cobros pendientes goes back to that list; otherwise same as Seguir cobrando.
    func backFromCharge() {
        guard charge?.fromPendingList == true else { continueCharging(); return }
        pendingSheetAfterCharge = .pendingCharges
        leaveCharge()
    }

    // MARK: Demo controls (DemoService only)

    var demoError: String?

    /// Local demo marks the sale paid itself. Cloud demo asks `demo-controls` to record a simulated provider payment;
    /// the sale only turns paid through the normal `sales-get` read-back (contract §9), so polling decides.
    func demoSimulatePayment() async {
        guard let sale = charge?.sale else { return }
        await demoSimulatePayment(sale)
    }

    /// Also used from Cobros pendientes for an older sale (demo ledgers only): it then settles quietly.
    func demoSimulatePayment(_ sale: Sale) async {
        guard canSimulatePayment(sale) else { return }
        if let demo {
            if let paid = await demo.demoSimulatePayment(saleId: sale.id) { applySaleUpdate(paid) }
        } else if let live {
            do {
                demoError = nil
                try await live.demoControl(.simulatePayment(saleId: sale.id))
                await pollOnce(saleId: sale.id)
            } catch { demoError = error.localizedDescription }
        }
    }

    func demoSetBank(_ status: BankAccountStatus) async {
        if let demo {
            await demo.demoSetBankStatus(status)
        } else if let live, cloudDemoControlsAvailable {  // fail closed when the backend does not say demo
            let control: LiveService.DemoControl
            switch status {
            case .processing: control = .processAccount
            case .active: control = .activateAccount
            case .error, .rejected: control = .failAccount("DEMO: CLABE sin CoDi")
            default: return // the cloud demo has no "back to pending" control
            }
            do { demoError = nil; _ = try await live.demoControl(control) }
            catch { demoError = error.localizedDescription }
        }
        await refreshMerchant()
    }

    func demoVerifyEmail() async {
        await demo?.demoMarkEmailVerified()
        await refreshMerchant()
    }

    func demoSeed() async {
        await demo?.demoSeedProducts()
        await loadCatalog()
    }

    func restartCommerceOnboardingDemo() async {
        guard interactiveCommerceDemo else { return }
        await demoReset()
        UserDefaults.standard.set(true, forKey: ScreenshotScenario.commercePreviewEnabledKey)
        // Restart in place: no one-shot request is stored, so the next launch resumes instead of resetting again.
        #if DEBUG
        ScreenshotScenario.commercePreviewActive = nil
        #endif
        await loadSocialProviders()
        route = .welcome
    }

    func demoReset() async {
        await demo?.demoReset()
        // Demo data and per-account flags go; the device's QA preview setting stays. Removing it made the next icon
        // launch (no arguments) open the default demo store with email only, as if the session had been lost.
        UserDefaults.standard.dictionaryRepresentation().keys
            .filter { $0.hasPrefix("cobo.") && $0 != ScreenshotScenario.commercePreviewEnabledKey }.forEach {
            UserDefaults.standard.removeObject(forKey: $0)
        }
        await signOutLocally()
    }
}

enum CajaDiagnosticRegion: String, Codable { case viewport, content, grid }

#if DEBUG
/// Local-only allowlisted telemetry. Not observable: recording must not invalidate SwiftUI views.
@MainActor final class CajaDiagnostics {
    static var enabled: Bool {
        isEnabled(arguments: ProcessInfo.processInfo.arguments)
    }
    static func isEnabled(arguments: [String]) -> Bool {
        arguments.contains("-cobo-caja-diagnostics") || arguments.contains("-cobo-connection-diagnostics")
    }
    enum Event: String, Codable {
        case captureStarted, capturePaused, heartbeat, appeared, disappeared, queryStarted, queryCompleted
        case queryCancelled, queryStale, queryFailed, loadTaskStarted, loadTaskEnded, finishPaid, coverDismissed, geometry
    }
    enum Metric: String {
        case appProducts, appDisplayable, catalogRevision, commerceGeneration, pathDepth, cartCount, chargePresent
        case tabCaja, routeMain, catalogLoaded, queryProducts, displayFiltered, renderableProducts, groupedTiles
        case loading, hasError, loadFinished, queryLength, categoryFilter, uncategorized, quickAccess, hidden
        case queryOffset, nextOffset, viewVisible, requestRevision, taskCancelled, filterKind, mountedTiles
        case serverShopifyPendingSync, serverWooPendingSync, shopifyStatusVerified, wooStatusVerified
        case disconnectReasonCategory, disconnectReasonSource, localPendingBadge, localPendingOpen, localPendingRecent, localPendingLoaded
        case localAwaiting, localCreating, localCreationUnknown, localExpired, localCancelled, localStoreSyncPending
    }
    enum ErrorKind: String, Codable { case cancellation, network, unauthorized, service, other }
    typealias Region = CajaDiagnosticRegion
    struct Entry: Codable { let at: Date; let event: Event; let metrics: [String: Int]; let error: ErrorKind? }
    struct Bounds: Codable { let at: Date; let x: Double; let y: Double; let width: Double; let height: Double }
    struct Scroll: Codable { let at: Date; let offsetY: Double; let contentHeight: Double }
    struct Snapshot: Codable {
        let version: Int
        let capturedAt: Date
        let active: Bool
        let metrics: [String: Int]
        let bounds: [String: Bounds]
        let scroll: Scroll?
        let events: [Entry]
    }
    let capacity: Int
    let fileURL: URL
    private(set) var active = false
    private var metrics: [String: Int] = [:]
    private var bounds: [String: Bounds] = [:]
    private var scrollState: Scroll?
    private(set) var events: [Entry] = []

    init(fileURL: URL = URL.cachesDirectory.appending(path: "cobo-caja-diagnostics.json"), capacity: Int = 128) {
        self.fileURL = fileURL; self.capacity = min(128, max(1, capacity))
    }
    func set(_ key: Metric, _ value: Int) { metrics[key.rawValue] = value }
    func sample(app: AppModel) {
        set(.appProducts, app.products.count); set(.appDisplayable, app.products.filter(app.displayInCaja).count)
        set(.catalogRevision, app.catalogRevision); set(.commerceGeneration, app.commerceGeneration)
        set(.pathDepth, app.mainPath.count); set(.cartCount, app.cart.count)
        set(.chargePresent, app.charge == nil ? 0 : 1); set(.tabCaja, app.tab == .caja ? 1 : 0)
        set(.routeMain, app.route == .main ? 1 : 0); set(.catalogLoaded, app.catalogLoaded ? 1 : 0)
        set(.serverShopifyPendingSync, app.shopify.pendingSalesCount); set(.serverWooPendingSync, app.woocommerce.pendingSalesCount)
        set(.shopifyStatusVerified, app.shopifyStatusVerified ? 1 : 0); set(.wooStatusVerified, app.woocommerceStatusVerified ? 1 : 0)
        let authorityBlock = app.latestDisconnectAuthority?.disconnectBlockedReason.map { CommerceDisconnectBlock(reason: $0) }
        set(.disconnectReasonCategory, (app.lastDisconnectRefusal ?? authorityBlock)?.category.rawValue ?? 0)
        set(.disconnectReasonSource, app.lastDisconnectRefusal != nil ? 2 : authorityBlock != nil ? 1 : 0)
        set(.localPendingBadge, app.pendingCount); set(.localPendingOpen, app.pending.open.count)
        set(.localPendingRecent, app.pending.recent.count); set(.localPendingLoaded, app.pendingLoaded ? 1 : 0)
        set(.localAwaiting, app.sales.filter { $0.status == .awaitingPayment }.count)
        set(.localCreating, app.sales.filter { $0.status == .creating }.count)
        set(.localCreationUnknown, app.sales.filter { $0.status == .creationUnknown }.count)
        set(.localExpired, app.sales.filter { $0.status == .expired }.count)
        set(.localCancelled, app.sales.filter { $0.status == .cancelled }.count)
        set(.localStoreSyncPending, app.sales.filter {
            ($0.shopifySync.map { !$0.isSynced } ?? false) || ($0.woocommerceSync.map { !$0.isSynced } ?? false)
        }.count)
    }
    func sample(query: CatalogQuery, results: CatalogResults, app: AppModel) {
        sample(app: app)
        set(.queryLength, query.query.count); set(.categoryFilter, query.categoryId == nil ? 0 : 1)
        set(.uncategorized, query.uncategorized ? 1 : 0)
        set(.quickAccess, query.quickAccess.map { $0 ? 1 : 0 } ?? -1)
        set(.hidden, query.hidden.map { $0 ? 1 : 0 } ?? -1); set(.queryOffset, query.offset)
        set(.nextOffset, results.nextOffset ?? -1); set(.queryProducts, results.products.count)
        let displayed = results.products.filter(app.displayInCaja)
        let renderable = displayed.filter { !$0.isWooCommerceManaged || $0.external?.available == true || app.isImportedPaused($0) }
        set(.displayFiltered, displayed.count); set(.renderableProducts, renderable.count)
        set(.groupedTiles, Product.groupedForCaja(renderable).count)
        set(.loading, results.loading ? 1 : 0); set(.hasError, results.error == nil ? 0 : 1)
    }
    func record(_ event: Event, app: AppModel? = nil, error: ErrorKind? = nil) {
        if let app { sample(app: app) }
        events.append(Entry(at: Date(), event: event, metrics: metrics, error: error))
        if events.count > capacity { events.removeFirst(events.count - capacity) }
    }
    func geometry(_ region: Region, _ rect: CGRect) {
        guard [rect.minX, rect.minY, rect.width, rect.height].allSatisfy(\.isFinite) else { return }
        let previous = bounds[region.rawValue]
        // Round to points and ignore unchanged geometry; never write on every scroll frame.
        let value = Bounds(at: Date(), x: Double(rect.minX.rounded()), y: Double(rect.minY.rounded()),
                           width: Double(rect.width.rounded()), height: Double(rect.height.rounded()))
        guard previous?.x != value.x || previous?.y != value.y || previous?.width != value.width || previous?.height != value.height else { return }
        bounds[region.rawValue] = value
    }
    func tile(_ appeared: Bool) { set(.mountedTiles, max(0, (metrics[Metric.mountedTiles.rawValue] ?? 0) + (appeared ? 1 : -1))) }
    func scroll(offset: CGFloat, contentHeight: CGFloat) {
        guard offset.isFinite, contentHeight.isFinite else { return }
        scrollState = Scroll(at: Date(), offsetY: Double(offset.rounded()), contentHeight: Double(contentHeight.rounded()))
    }
    func setActive(_ value: Bool, app: AppModel) {
        active = value; record(value ? .captureStarted : .capturePaused, app: app); flush()
    }
    func heartbeat(app: AppModel) {
        guard active else { return }
        record(.heartbeat, app: app); flush()
    }
    func encoded() throws -> Data {
        let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .iso8601; encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(Snapshot(version: 1, capturedAt: Date(), active: active, metrics: metrics, bounds: bounds, scroll: scrollState, events: events))
    }
    func flush() {
        guard let data = try? encoded() else { return }
        try? data.write(to: fileURL, options: [.atomic, .completeFileProtection])
    }
    static func errorKind(_ error: Error) -> ErrorKind {
        if error is CancellationError || (error as? URLError)?.code == .cancelled { return .cancellation }
        if let error = error as? ServiceError {
            switch error { case .network: return .network; case .unauthorized: return .unauthorized; default: return .service }
        }
        return .other
    }
}
#endif
