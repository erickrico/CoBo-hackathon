import Foundation

/// HTTP client for the CoBo backend per `contracts/cobo-api.md` v0.4:
/// every operation is `POST {VOLCANO_API_URL}/functions/{name}/invoke` with a JSON object body
/// and the Volcano user JWT. It never talks to Pey and holds no Pey or Volcano service keys
/// (only the public anon key, used for /auth/refresh).
///
/// STATUS: the backend (including §4.1 product photos) is deployed to CoBo-App (demo); this client is covered
/// by protocol/network tests with a stubbed URLSession, not yet by an end-to-end run from the app.
/// Merchants sign in with Volcano email + password (`EmailPasswordAuthenticating`, contract §2): only the
/// public anon key is used for `/auth/*`; the session (access + refresh token) lives in the Keychain.
final class LiveService: CategoryCatalogService, EmailPasswordAuthenticating, @unchecked Sendable {
    let isDemo = false
    let authMethod = AuthMethod.emailPassword
    let authEmailDelivery: Bool
    let authPasswordReset: Bool
    /// Explicit build intent. Missing or unknown configuration disables payment writes.
    let paymentMode: PaymentMode?
    /// Build intent including the provider environment (sandbox vs production share `paymentMode: live`).
    let paymentIntent: PaymentIntent?
    let baseURL: URL  // Volcano Auth
    let applicationURL: URL
    let anonKey: String
    let session: SessionStoring
    let http: URLSession
    /// Social sign-in wiring (`configureOAuth`). nil = no providers on this build.
    var oauth: OAuthConfiguration?
    var socialDiagnostic: SocialAuthDiagnostic?
    /// Storage traffic (photo upload/download). Ephemeral and without URLCache, so authorized image
    /// responses are never written to the system HTTP cache; `ProductPhotoCache` owns caching.
    private let photoHTTP: URLSession
    private let refresher = RefreshCoordinator()
    private let now: @Sendable () -> Date
    /// Last `merchant-me.capabilities` (also returned before the profile exists, when `merchant` is null).
    private(set) var lastCapabilities: Capabilities?

    static var photoSessionConfiguration: URLSessionConfiguration {
        let c = URLSessionConfiguration.ephemeral
        c.urlCache = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.httpCookieStorage = nil
        c.timeoutIntervalForRequest = 60
        return c
    }

    init(baseURL: URL, applicationURL: URL? = nil, anonKey: String, session: SessionStoring, http: URLSession = .shared, photoHTTP: URLSession? = nil,
         authEmailDelivery: Bool = false, authPasswordReset: Bool = false, paymentMode: PaymentMode? = nil,
         paymentIntent: PaymentIntent? = nil, now: @escaping @Sendable () -> Date = { Date() },
         env: [String: String] = ProcessInfo.processInfo.environment) {
        self.authEmailDelivery = authEmailDelivery
        self.authPasswordReset = authPasswordReset
        // An explicit intent wins; a bare mode keeps its historical meaning (demo, or live = production).
        let intent = paymentIntent ?? paymentMode.map(PaymentIntent.init(mode:))
        self.paymentIntent = intent
        self.paymentMode = intent?.paymentMode
        self.now = now
        self.baseURL = baseURL
        self.applicationURL = applicationURL ?? baseURL
        self.anonKey = anonKey
        self.session = session
        self.http = http
        self.photoHTTP = photoHTTP ?? URLSession(configuration: Self.photoSessionConfiguration)
        #if DEBUG
        if let token = env["COBO_DEV_ACCESS_TOKEN"], !token.isEmpty {
            try? session.save(AuthSession(accessToken: token, refreshToken: env["COBO_DEV_REFRESH_TOKEN"], expiresAt: nil))
        }
        #endif
    }

    // MARK: Wire DTOs (contract §3–§6)

    struct MeDTO: Decodable {
        struct MerchantDTO: Decodable {
            let id: String; let fullName: String; let businessName: String
            let phoneE164: String?; let email: String?; let emailVerified: Bool?
            struct Settings: Decodable { let tipsEnabled: Bool? }
            let settings: Settings?
        }
        struct BankDTO: Decodable {
            let id: String; let holderName: String; let entity: AccountEntity
            let clabeMasked: String?; let status: BankAccountStatus; let errorMessage: String?; let demo: Bool?
        }
        struct ActivationDTO: Decodable {
            let state: ActivationState; let paymentsEnabled: Bool; let errorMessage: String?
            let recovery: ActivationRecovery?; let refreshAfterSeconds: Int?
            let access: MerchantActivationAccess?
        }
        let merchant: MerchantDTO?
        let bankAccount: BankDTO?
        let activation: ActivationDTO?
        let capabilities: Capabilities?

        func toDomain() -> Merchant? {
            guard let m = merchant else { return nil }
            let bank = bankAccount.map {
                BankAccount(id: $0.id, status: $0.status, holderName: $0.holderName, entity: $0.entity,
                            clabeLast4: String(($0.clabeMasked ?? "").filter(\.isNumber).suffix(4)), errorMessage: $0.errorMessage,
                            isDemo: $0.demo ?? false)
            }
            return Merchant(id: m.id, name: m.fullName, businessName: m.businessName,
                            phone: m.phoneE164.flatMap { $0.isEmpty ? nil : PhoneMX.digits(String($0.dropFirst(3))) },
                            email: m.email ?? "",
                            emailVerified: m.emailVerified ?? false, bankAccount: bank,
                            activation: activation?.state ?? (bank == nil ? .needsBankAccount : .pending),
                            paymentsEnabled: activation?.paymentsEnabled ?? false,
                            activationErrorMessage: activation?.errorMessage,
                            capabilities: capabilities ?? Capabilities(),
                            recovery: activation?.recovery, refreshAfterSeconds: activation?.refreshAfterSeconds,
                            activationAccess: activation?.access,
                            tipsEnabled: m.settings?.tipsEnabled ?? false)
        }
    }

    struct ProductDTO: Decodable {
        let id: String; let name: String; let priceCents: Int; let icon: String?
        let photoPath: String?; let trackStock: Bool; let stockQuantity: Int?
        let quickAccess: Bool; let sortOrder: Int?; let archived: Bool?
        let categoryId: String?; let hidden: Bool?
        let external: ProductExternal?
        let size: String?; let color: String?
        var domain: Product {
            Product(id: id, name: name, priceCents: priceCents, stock: trackStock ? (stockQuantity ?? 0) : nil,
                    icon: ProductIcon(rawValue: icon ?? "box") ?? .box, quickAccess: quickAccess,
                    hasPhoto: photoPath != nil || external?.photoUrl != nil, photoPath: photoPath ?? external?.photoUrl,
                    sortOrder: sortOrder ?? 0, categoryId: categoryId, hidden: hidden, external: external, size: size, color: color)
        }
    }

    struct SaleDTO: Decodable {
        struct Item: Decodable {
            let productId: String?; let name: String; let unitPriceCents: Int; let quantity: Int
            let categorySnapshotVersion: Int?; let categoryId: String?; let categoryName: String?; let categoryIcon: ProductIcon?
            let external: ProductExternal?
            let size: String?; let color: String?
        }
        struct Charge: Decodable { let qrString: String?; let expiresAt: Date?; let failureReason: String? }
        let id: String; let number: Int?; let kind: String; let status: SaleStatus; let totalCents: Int
        let concept: String?; let items: [Item]; let charge: Charge?; let paidAt: Date?
        let paymentIssues: [String]?; let createdAt: Date; let demo: Bool?
        struct Tip: Decodable { let mode: String; let basisPoints: Int?; let amountCents: Int? }
        let subtotalCents: Int?; let tipCents: Int?; let tip: Tip?
        let categorySubtotalCents: Int?; let categoryAttributionComplete: Bool?
        let cancelledAt: Date?
        let shopifySync: ShopifySaleSync?
        let woocommerceSync: WooCommerceSaleSync?
        var domain: Sale {
            Sale(id: id, number: number, totalCents: totalCents, status: status,
                 source: kind == "itemized" ? .items : .quick, concept: concept,
                 items: items.map { SaleItem(productId: $0.productId ?? "", name: $0.name, unitPriceCents: $0.unitPriceCents, quantity: $0.quantity,
                                            categorySnapshotVersion: $0.categorySnapshotVersion, categoryId: $0.categoryId,
                                            categoryName: $0.categoryName, categoryIcon: $0.categoryIcon, external: $0.external, size: $0.size, color: $0.color) },
                 qr: charge.map { ChargeQR(qrString: $0.qrString, expiresAt: $0.expiresAt) },
                 createdAt: createdAt, paidAt: paidAt, paymentIssues: paymentIssues ?? [], isDemo: demo ?? false,
                 subtotalCents: subtotalCents, tipCents: tipCents ?? 0, tipMode: tip?.mode ?? "none", tipBasisPoints: tip?.basisPoints,
                 categorySubtotalCents: categorySubtotalCents, categoryAttributionComplete: categoryAttributionComplete,
                 cancelledAt: cancelledAt, shopifySync: shopifySync, woocommerceSync: woocommerceSync)
        }
    }

    private struct Empty: Encodable {}
    private struct Payload<B: Encodable>: Encodable { let payload: B }
    private struct ProductsResp: Decodable { let products: [ProductDTO]; let nextOffset: Int? }
    private struct ProductResp: Decodable { let product: ProductDTO }
    private struct SaleResp: Decodable { let sale: SaleDTO }
    private struct SalesResp: Decodable { let sales: [SaleDTO]; let nextCursor: String? }

    // MARK: Auth

    func hasSession() async -> Bool { session.load() != nil }

    /// `POST /auth/logout` with the anon key and the refresh token (SDK 2.3.0 `authLogout`). The local
    /// session is cleared whatever the server answers, so a dead network never keeps a merchant signed in.
    func logout() async {
        if let refresh = session.load()?.refreshToken {
            _ = try? await anonPOST("auth/logout", ["refresh_token": refresh])
        }
        session.clear()
        lastCapabilities = nil
    }

    // MARK: Email + password (Volcano /auth/*, anon key only)

    struct TokenResponse: Decodable {
        let access_token: String; let refresh_token: String?; let expires_in: Double?; let user: UserDTO?
    }
    struct UserDTO: Decodable {
        let id: String; let email: String?; let email_confirmed: Bool?
        let user_metadata: Metadata?
        /// Provider profile fields (Google `name`, Apple first-authorization `full_name`). Lenient: any non-string
        /// value is ignored rather than failing the whole sign-in.
        struct Metadata: Decodable {
            var name: String?
            init(from decoder: Decoder) throws {
                struct K: CodingKey {
                    var stringValue: String; var intValue: Int? { nil }
                    init(stringValue: String) { self.stringValue = stringValue }
                    init?(intValue: Int) { nil }
                }
                let c = try decoder.container(keyedBy: K.self)
                func str(_ k: String) -> String? {
                    let v = ((try? c.decodeIfPresent(String.self, forKey: K(stringValue: k))) ?? nil)?
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    return (v?.isEmpty ?? true) ? nil : v
                }
                let joined = [str("given_name"), str("family_name")].compactMap { $0 }.joined(separator: " ")
                name = str("full_name") ?? str("name") ?? (joined.isEmpty ? nil : joined)
            }
        }
        var domain: AuthUser {
            AuthUser(id: id, email: email ?? "", emailConfirmed: email_confirmed ?? false, displayName: user_metadata?.name)
        }
    }
    /// Volcano platform error body: `{"error": "text", "code"?: "…"}` (not a CoBo envelope).
    private struct PlatformError: Decodable { let error: String; let code: String? }

    func passwordPolicy() async -> PasswordPolicy {
        var req = URLRequest(url: baseURL.appendingPathComponent("auth/password-policy"))
        req.setValue("Bearer \(anonKey)", forHTTPHeaderField: "Authorization")
        req.timeoutInterval = 15
        guard let (data, resp) = try? await http.data(for: req), (resp as? HTTPURLResponse)?.statusCode == 200,
              let p = try? JSONDecoder().decode(PasswordPolicy.self, from: data) else { return .volcanoDefault }
        return p
    }

    func signUp(email: String, password: String) async throws -> SignUpOutcome {
        struct Body: Encodable { let email: String; let password: String }
        struct Resp: Decodable { let confirmation_required: Bool }
        let email = Self.normalized(email)
        let (data, status) = try await anonPOST("auth/signup", Body(email: email, password: password))
        // 201 is returned identically for new and already-registered emails (anti-enumeration).
        guard status == 201 || status == 200 else { throw authError(status: status, data: data, operation: .signup) }
        guard let r = try? JSONDecoder().decode(Resp.self, from: data) else { throw ServiceError.server("Respuesta inesperada del servidor.") }
        if r.confirmation_required { return .confirmationRequired }
        return .signedIn(try await signIn(email: email, password: password))
    }

    func signIn(email: String, password: String) async throws -> AuthUser {
        struct Body: Encodable { let email: String; let password: String }
        let (data, status) = try await anonPOST("auth/signin", Body(email: Self.normalized(email), password: password))
        guard status == 200 else { throw authError(status: status, data: data, operation: .signin) }
        guard let r = try? JSONDecoder().decode(TokenResponse.self, from: data), let user = r.user else {
            throw ServiceError.server("Respuesta inesperada del servidor.")
        }
        try store(r)
        return user.domain
    }

    func authUser() async throws -> AuthUser {
        struct Resp: Decodable { let user: UserDTO }
        let (data, status) = try await authorized({ [baseURL] token in
            var req = URLRequest(url: baseURL.appendingPathComponent("auth/user"))
            req.timeoutInterval = 20
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            return req
        }, perform: { [http] req in try await http.data(for: req) })
        if status == 401 { session.clear(); throw ServiceError.unauthorized }
        guard status == 200, let r = try? JSONDecoder().decode(Resp.self, from: data) else { throw ServiceError.server(nil) }
        return r.user.domain
    }

    func resendConfirmation(email: String) async throws {
        let (data, status) = try await anonPOST("auth/resend-confirmation", ["email": Self.normalized(email)])
        switch status {
        case 200, 202, 204: return
        case 429: throw ServiceError.rateLimited(retryAfter: nil)
        default: throw authError(status: status, data: data, operation: .recovery)
        }
    }

    func requestPasswordReset(email: String) async throws {
        let (data, status) = try await anonPOST("auth/forgot-password", ["email": Self.normalized(email)])
        guard status == 200 else { throw authError(status: status, data: data, operation: .recovery) }
    }

    func resetPassword(token: String, newPassword: String) async throws {
        struct Body: Encodable { let token: String; let new_password: String }
        let (data, status) = try await anonPOST("auth/reset-password",
                                                Body(token: token.trimmingCharacters(in: .whitespacesAndNewlines), new_password: newPassword))
        // 401 is an unknown, used or expired token ("invalid or expired recovery token" / "recovery token has
        // expired"), except a bad anon key, which authError reports as configuration rather than a dead link.
        guard status == 200 else { throw authError(status: status, data: data, operation: .reset) }
    }

    static func normalized(_ email: String) -> String { email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

    func store(_ r: TokenResponse, previousRefresh: String? = nil) throws {
        try session.save(AuthSession(accessToken: r.access_token, refreshToken: r.refresh_token ?? previousRefresh,
                                     expiresAt: r.expires_in.map { now().addingTimeInterval($0) }))
    }

    /// Anon-key request to a Volcano `/auth/*` endpoint. Throws `.network` when nothing came back.
    func anonPOST<B: Encodable>(_ path: String, _ body: B) async throws -> (Data, Int) {
        var req = URLRequest(url: baseURL.appendingPathComponent(path))
        req.httpMethod = "POST"
        req.timeoutInterval = 25
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("Bearer \(anonKey)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(body)
        let data: Data, resp: URLResponse
        do { (data, resp) = try await http.data(for: req, delegate: NoRedirect()) }
        catch {
            if error is CancellationError || (error as? URLError)?.code == .cancelled { throw CancellationError() }
            throw ServiceError.network
        }
        guard let status = (resp as? HTTPURLResponse)?.statusCode else { throw ServiceError.network }
        return (data, status)
    }

    enum AuthOperation { case signup, signin, recovery, reset }

    /// Maps Volcano auth responses (SDK 2.3.0 OpenAPI + live probes 2026-11-21) to es-MX errors.
    /// Server text is English and never shown raw.
    func authError(status: Int, data: Data, operation: AuthOperation) -> ServiceError {
        let text = ((try? JSONDecoder().decode(PlatformError.self, from: data))?.error ?? "").lowercased()
        // v0.5 §2.8: matched on the text (status still to be confirmed in staging). Not a wrong-password error.
        if operation == .signin, text.contains("confirmation required") || (status == 403 && text.contains("confirm")) {
            return .emailConfirmationRequired
        }
        switch status {
        case 400:
            if text.contains("breach") || text.contains("compromised") || text.contains("common") {
                return .passwordRejected("Esta contraseña aparece en filtraciones conocidas o es muy común. Elige otra.")
            }
            if text.contains("at least") {
                let n = text.split(whereSeparator: { !$0.isNumber }).first.map(String.init) ?? "15"
                return .passwordRejected("Usa al menos \(n) caracteres.")
            }
            if text.contains("at most") || text.contains("exceed") || text.contains("too long") {
                return .passwordRejected("La contraseña es demasiado larga.")
            }
            if text.contains("used recently") || text.contains("reuse") {
                return .passwordRejected("Ya usaste esta contraseña. Elige otra.")
            }
            if text.contains("password") { return .passwordRejected("Esta contraseña no cumple los requisitos. Elige otra.") }
            if text.contains("email") { return .validation("Revisa tu correo.") }
            return .validation(operation == .signin ? "Escribe tu correo y contraseña." : "Revisa tus datos.")
        case 401:
            if text.contains("anon") || text.contains("key") || text.contains("proxy") {
                return .notConfigured("La configuración pública de la app no es válida (llave anon). Esta versión no puede iniciar sesión.")
            }
            return operation == .reset ? .recoveryTokenInvalid : .invalidCredentials
        case 403:
            if text.contains("confirm") { return .emailConfirmationRequired }
            if text.contains("domain") { return .authForbidden("Este correo no está permitido en CoBo por ahora.") }
            if text.contains("disabled") && operation == .signup { return .authForbidden("El registro de cuentas está cerrado por ahora.") }
            if text.contains("disabled") && (operation == .recovery || operation == .reset) { return .authForbidden("La recuperación de contraseña no está habilitada.") }
            return .authForbidden(nil)
        case 429: return .rateLimited(retryAfter: nil)
        case 503: return .server("No pudimos revisar tu contraseña en este momento. Intenta de nuevo en un minuto.")
        default: return .server(nil)
        }
    }

    // MARK: Merchant

    func currentMerchant() async throws -> Merchant? {
        let me: MeDTO = try await invoke("merchant-me", Empty())
        guard me.merchant != nil || me.activation?.state == .needsProfile else {
            throw ServiceError.server("No pudimos confirmar el estado de tu perfil. Intenta de nuevo.")
        }
        // `emailVerified` is server-authoritative: confirmed in Volcano Auth AND equal to the profile email.
        lastCapabilities = me.capabilities
        return me.toDomain()
    }

    func upsertProfile(_ profile: SignupProfile) async throws -> Merchant {
        // No `phoneE164` key at all: never a fabricated or empty value (PEY needs no merchant phone). The backend
        // keeps any legacy stored number unchanged.
        struct Body: Encodable { let fullName, businessName, email: String }
        let me: MeDTO = try await invoke("merchant-profile-upsert",
                                         Body(fullName: profile.name, businessName: profile.businessName, email: profile.email))
        guard let m = me.toDomain() else { throw ServiceError.server(nil) }
        return m
    }

    /// Confirmation is for the *sign-in* email (Volcano Auth), which may differ from the profile contact email.
    func resendEmailVerification() async throws {
        guard lastCapabilities?.emailVerification ?? authEmailDelivery else {
            throw ServiceError.notConfigured("El envío de correos todavía no está habilitado. No enviamos ningún enlace.")
        }
        let email = try await authUser().email
        let (_, status) = try await anonPOST("auth/resend-confirmation", ["email": email])
        if status == 429 { throw ServiceError.rateLimited(retryAfter: nil) }
        guard status < 300 else { throw ServiceError.server(nil) }
    }

    func changeEmail(_ email: String) async throws -> Merchant {
        guard let m = try await currentMerchant() else { throw ServiceError.notFound }
        return try await upsertProfile(SignupProfile(name: m.name, businessName: m.businessName, email: email))
    }

    func submitBankAccount(holderName: String, clabe: String, entity: AccountEntity,
                           idempotencyKey: String, acknowledgeUnknownPrevious: Bool) async throws -> Merchant {
        let mode = try await verifiedPaymentMode()
        struct Body: Encodable {
            let expectedPaymentMode: PaymentMode
            let holderName, clabe, entity: String; let ownershipConfirmed: Bool
            let idempotencyKey: String; let acknowledgeUnknownPrevious: Bool
        }
        let me: MeDTO = try await invoke("bank-account-submit",
                                         Body(expectedPaymentMode: mode, holderName: holderName, clabe: CLABE.digits(clabe), entity: entity.rawValue,
                                              ownershipConfirmed: true, idempotencyKey: idempotencyKey,
                                              acknowledgeUnknownPrevious: acknowledgeUnknownPrevious))
        guard let m = me.toDomain() else { throw ServiceError.server(nil) }
        return m
    }

    func connectPey(apiKey: String) async throws -> Merchant {
        guard applicationURL.scheme == "https", applicationURL.host != baseURL.host,
              try await verifiedPaymentMode() == .live, lastCapabilities?.merchantPeyAvailable == true else {
            throw Self.environmentMismatch
        }
        struct Body: Encodable {
            let apiKey: String
            let expectedPaymentMode = "live"
            let ownershipConfirmed = true
        }
        let me: MeDTO = try await invoke("pey-account-connect", Body(apiKey: apiKey), transport: photoHTTP, redirect: NoRedirect())
        guard let merchant = me.toDomain(), merchant.capabilities.merchantPeyConnected else {
            throw ServiceError.server("No pudimos confirmar la conexión con Pey.")
        }
        return merchant
    }

    // MARK: Catalog

    func listProducts() async throws -> [Product] {
        struct Body: Encodable { let includeArchived = false; let offset: Int }
        var products: [Product] = []
        var offset = 0
        var visited = Set<Int>()
        repeat {
            guard visited.insert(offset).inserted else { throw ServiceError.server("No pudimos completar el catálogo.") }
            let r: ProductsResp = try await invoke("products-list", Body(offset: offset))
            products += r.products.filter { $0.archived != true }.map(\.domain)
            guard let next = r.nextOffset else { break }
            offset = next
        } while true
        return products
    }

    func saveProduct(id: String?, _ draft: ProductDraft) async throws -> Product {
        if let problem = draft.sizeError ?? draft.colorError { throw ServiceError.validation(problem) }
        struct Body: Encodable {
            // v0.3: photoPath is read-only in products-upsert and is deliberately never sent (§4.1 owns it).
            let id: String?; let name: String; let priceCents: Int; let icon: String
            let trackStock: Bool; let stockQuantity: Int?; let quickAccess: Bool; let sortOrder: Int?
            let categoryId: String?; let categoryChanged: Bool; let hidden: Bool?
            let size: String; let color: String; let attributesChanged: Bool
            enum CodingKeys: String, CodingKey { case id, name, priceCents, icon, trackStock, stockQuantity, quickAccess, sortOrder, categoryId, hidden, size, color }
            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encodeIfPresent(id, forKey: .id); try c.encode(name, forKey: .name)
                try c.encode(priceCents, forKey: .priceCents); try c.encode(icon, forKey: .icon)
                try c.encode(trackStock, forKey: .trackStock); try c.encodeIfPresent(stockQuantity, forKey: .stockQuantity)
                try c.encode(quickAccess, forKey: .quickAccess); try c.encodeIfPresent(sortOrder, forKey: .sortOrder)
                if categoryChanged { try c.encode(categoryId, forKey: .categoryId) }
                try c.encodeIfPresent(hidden, forKey: .hidden) // omission preserves visibility
                if id == nil || attributesChanged {
                    try c.encode(size, forKey: .size); try c.encode(color, forKey: .color)
                }
            }
        }
        let r: ProductResp = try await invoke("products-upsert",
                                              Body(id: id, name: draft.name.trimmingCharacters(in: .whitespaces),
                                                   priceCents: draft.priceCents ?? 0, icon: draft.icon.rawValue,
                                                   trackStock: draft.stock != nil, stockQuantity: draft.stock,
                                                   quickAccess: draft.quickAccess, sortOrder: nil,
                                                   categoryId: draft.categoryId, categoryChanged: draft.categoryChanged, hidden: draft.hidden,
                                                   size: ProductAttribute.normalized(draft.size),
                                                   color: ProductAttribute.normalized(draft.color), attributesChanged: draft.attributesChanged))
        return r.product.domain
    }

    func setQuickAccess(productIds: [String], enabled: Bool) async throws -> [Product] {
        // Resolve the requested IDs directly; favorites beyond the first page must remain editable.
        var all: [Product] = []
        for start in stride(from: 0, to: productIds.count, by: 50) {
            let ids = Array(productIds[start..<min(start + 50, productIds.count)])
            do { all = CatalogCache.merging(try await productPage(CatalogQuery(ids: ids)).products, into: all) }
            catch ServiceError.notConfigured { all = try await listProducts(); break }
        }
        guard Set(productIds).isSubset(of: Set(all.map(\.id))) else { throw ServiceError.productUnavailable }
        var updated: [Product] = []
        for p in all where productIds.contains(p.id) {
            var d = ProductDraft(name: p.name, priceText: String(Double(p.priceCents) / 100), stockText: p.stock.map(String.init) ?? "",
                                 icon: p.icon, quickAccess: enabled)
            d.priceText = Money.full(p.priceCents).replacingOccurrences(of: "$", with: "")
            updated.append(try await saveProduct(id: p.id, d))
        }
        return CatalogCache.merging(updated, into: try await listProducts())
    }

    func productPage(_ query: CatalogQuery) async throws -> CatalogPage {
        struct Response: Decodable {
            let products: [ProductDTO]; let hasMore: Bool?; let nextOffset: Int?; let categoryPagingVersion: Int?
        }
        let r: Response = try await invoke("products-list", query)
        guard r.categoryPagingVersion == 1, let more = r.hasMore else {
            throw ServiceError.notConfigured("El catálogo completo aún no está disponible en este servidor.")
        }
        guard !more || r.nextOffset != nil else { throw ServiceError.server(nil) }
        return CatalogPage(products: r.products.filter { $0.archived != true }.map(\.domain), nextOffset: more ? r.nextOffset : nil)
    }

    func categoryPage(query: String, offset: Int) async throws -> CategoryPage {
        struct Body: Encodable { let query: String; let offset: Int; let limit = 50 }
        let page: CategoryPage = try await invoke("categories-list", Body(query: query, offset: offset))
        guard page.categoryPagingVersion == 1 else { throw ServiceError.notConfigured("Categorías no disponibles en este servidor.") }
        return page
    }

    func saveCategory(id: String?, name: String, icon: ProductIcon) async throws -> ProductCategory {
        struct Body: Encodable { let id: String?; let name: String; let icon: String } // nil id is omitted (create)
        struct Response: Decodable { let category: ProductCategory }
        let r: Response = try await invoke("categories-upsert", Body(id: id, name: name, icon: icon.rawValue))
        return r.category
    }

    func archiveProduct(id: String) async throws {
        struct Body: Encodable { let id: String; let archived = true }
        let _: ProductResp = try await invoke("products-archive", Body(id: id))
    }

    func reorderCategories(ids: [String]) async throws -> [ProductCategory] {
        struct Body: Encodable { let ids: [String] }
        let page: CategoryPage = try await invoke("categories-reorder", Body(ids: ids))
        return page.categories
    }

    // MARK: Product photos (contract §4.1)

    private static let photoBucket = "product-photos"

    func prepareProductPhoto(productId: String, photo: PreparedPhoto) async throws -> PhotoUploadTicket {
        guard photo.sizeBytes > 0, photo.sizeBytes <= PhotoMIME.maxBytes else {
            throw ServiceError.photoRejected("La foto debe pesar como máximo 5 MB.")
        }
        guard PhotoMIME.sniff(photo.data) == photo.mime else {
            throw ServiceError.photoRejected("Esa imagen no es un JPG, PNG o HEIC válido.")
        }
        struct Body: Encodable { let productId: String; let contentType: String; let sizeBytes: Int }
        struct Resp: Decodable { let upload: PhotoUploadTicket }
        let r: Resp = try await invoke("product-photo-prepare",
                                       Body(productId: productId, contentType: photo.mime.rawValue, sizeBytes: photo.sizeBytes))
        guard isTrustworthy(r.upload, productId: productId, photo: photo) else {
            throw ServiceError.server("Respuesta inesperada del servidor.")
        }
        return r.upload
    }

    /// The user's token is only ever sent to our own API host, to the exact bucket/path the backend chose.
    func isTrustworthy(_ t: PhotoUploadTicket, productId: String, photo: PreparedPhoto) -> Bool {
        let sameScheme = t.url.scheme == "https" || (applicationURL.scheme == "http" && t.url.scheme == "http")
        return sameScheme
            && t.url.host?.lowercased() == applicationURL.host?.lowercased()
            && t.url.port == applicationURL.port
            && t.url.query == nil
            && t.bucket == Self.photoBucket
            && t.url.path.hasSuffix("/storage/\(Self.photoBucket)/\(t.path)")
            && PhotoPath.isValid(t.path, productId: productId)
            && t.path.hasSuffix("." + photo.mime.fileExtension)
            && t.method.uppercased() == "POST"
            && t.auth == "user_access_token"
            && t.contentType == photo.mime.rawValue
            && !t.formField.isEmpty
            && photo.sizeBytes <= t.maxBytes
    }

    func uploadProductPhoto(_ ticket: PhotoUploadTicket, photo: PreparedPhoto,
                            progress: @escaping @Sendable (Double) -> Void) async throws {
        let form = MultipartForm()
        let body = form.body(field: ticket.formField, fileName: ticket.fileName, mime: ticket.contentType, data: photo.data)
        let delegate = UploadProgressDelegate(progress)
        let (_, status) = try await authorized({ token in
            var req = URLRequest(url: ticket.url)
            req.httpMethod = "POST"
            req.timeoutInterval = 60
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            req.setValue(form.contentType, forHTTPHeaderField: "Content-Type")
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            return req
        }, perform: { [photoHTTP] req in try await photoHTTP.upload(for: req, from: body, delegate: delegate) })
        switch status {
        case 200, 201: progress(1)
        case 400: throw ServiceError.photoRejected("La foto no es compatible o pesa más de 5 MB. Usa JPG, PNG o HEIC.")
        case 401: session.clear(); throw ServiceError.unauthorized
        case 403: throw ServiceError.photoRejected("No se pudo guardar la foto en tu cuenta.")
        case 413: throw ServiceError.storageQuota
        case 429: throw ServiceError.rateLimited(retryAfter: nil)
        default: throw ServiceError.server(nil)
        }
    }

    func attachProductPhoto(productId: String, path: String) async throws -> Product {
        struct Body: Encodable { let productId: String; let path: String }
        let r: ProductResp = try await invoke("product-photo-attach", Body(productId: productId, path: path))
        return r.product.domain
    }

    func removeProductPhoto(productId: String) async throws -> Product {
        struct Body: Encodable { let productId: String }
        let r: ProductResp = try await invoke("product-photo-remove", Body(productId: productId))
        return r.product.domain
    }

    /// `GET {api}/storage/product-photos/{photoPath}` with the user's token (owner-read policy).
    func photoURL(for path: String) -> URL? {
        guard PhotoPath.isValid(path) else { return nil }
        return path.split(separator: "/").reduce(applicationURL.appendingPathComponent("storage").appendingPathComponent(Self.photoBucket)) {
            $0.appendingPathComponent(String($1))
        }
    }

    func productPhotoData(for product: Product) async throws -> Data? {
        if product.isImported, let raw = product.external?.photoUrl {
            let allowedHost = product.isShopifyManaged ? "cdn.shopify.com" : product.external?.storeUrl.flatMap { URL(string: $0)?.host }
            guard let allowedHost, let url = URL(string: raw), url.scheme == "https", url.host == allowedHost,
                  url.user == nil, url.password == nil else { return nil }
            // Public approved provider host only: never send the merchant JWT or follow a redirect.
            let (data, response) = try await photoHTTP.data(from: url, delegate: NoRedirect())
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  data.count <= 2 * PhotoMIME.maxBytes, ProductPhotoThumbnail.acceptsImportedData(data) else { return nil }
            return data
        }
        guard product.hasPhoto, let path = product.photoPath, let url = photoURL(for: path) else { return nil }
        let (data, status) = try await authorized({ token in
            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            req.timeoutInterval = 30
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            req.setValue("image/jpeg, image/png, image/heic", forHTTPHeaderField: "Accept")
            return req
        }, perform: { [photoHTTP] req in try await photoHTTP.data(for: req) })
        switch status {
        case 200:
            guard data.count <= 2 * PhotoMIME.maxBytes, PhotoMIME.sniff(data) != nil else {
                throw ServiceError.server("La foto guardada no es una imagen válida.")
            }
            return data
        case 404, 403: return nil // gone, or not this user's object: show the icon
        case 401: session.clear(); throw ServiceError.unauthorized
        default: throw ServiceError.server(nil)
        }
    }

    // MARK: Sales

    func createSale(_ request: SaleRequest) async throws -> Sale {
        let mode = try await verifiedPaymentMode()
        struct Line: Encodable { let productId: String; let quantity: Int }
        struct Body: Encodable {
            let expectedPaymentMode: PaymentMode
            let idempotencyKey: String; let kind: String
            let amountCents: Int?; let concept: String?; let items: [Line]?
            /// Omitted (nil) when tips are off, so the request hash equals a pre-v0.6 request.
            let tip: TipWire?
        }
        let concept = request.concept?.trimmingCharacters(in: .whitespaces)
        let body = request.items.isEmpty
            ? Body(expectedPaymentMode: mode, idempotencyKey: request.idempotencyKey, kind: "quick", amountCents: request.amountCents,
                   concept: (concept?.isEmpty ?? true) ? nil : concept, items: nil, tip: request.tip)
            : Body(expectedPaymentMode: mode, idempotencyKey: request.idempotencyKey, kind: "itemized", amountCents: nil, concept: nil,
                   items: request.items.map { Line(productId: $0.productId, quantity: $0.quantity) }, tip: request.tip)
        let r: SaleResp = try await invoke("sales-create", body)
        guard r.sale.demo == (mode == .demo) else { throw ServiceError.server("No pudimos verificar el modo del cobro.") }
        return r.sale.domain
    }

    /// Re-reads `merchant-me` right before every bank/sale write. The server must report this build's payment mode
    /// AND provider environment: a production build never writes to sandbox/unknown, a sandbox build never to
    /// production, and an absent environment is accepted only by a demo build (deployed v0.5 compatibility).
    private func verifiedPaymentMode() async throws -> PaymentMode {
        guard let paymentMode, let paymentIntent else {
            throw ServiceError.notConfigured("Esta versión no está configurada para cobros.")
        }
        let caps: Capabilities?
        do { caps = try await currentMerchant()?.capabilities ?? lastCapabilities }
        catch let error as ServiceError where error.isAmbiguous {
            throw ServiceError.notConfigured("No pudimos verificar el modo de cobro. Revisa tu conexión e intenta de nuevo.")
        }
        guard caps?.paymentMode == paymentMode.rawValue else {
            throw ServiceError.notConfigured("El modo de cobro del servidor no coincide con esta versión.")
        }
        guard paymentIntent.accepts(caps) else { throw Self.environmentMismatch }
        return paymentMode
    }

    static let environmentMismatch = ServiceError.notConfigured("El entorno de pagos del servidor no coincide con esta versión. No se envió nada.")

    func getSale(id: String) async throws -> Sale {
        struct Body: Encodable { let saleId: String }
        let r: SaleResp = try await invoke("sales-get", Body(saleId: id))
        guard paymentMode != .live || r.sale.demo != nil else { throw ServiceError.server("Falta el modo de la venta.") }
        return r.sale.domain
    }

    func cancelSale(id: String) async throws -> Sale {
        struct Body: Encodable { let saleId: String }
        do {
            let r: SaleResp = try await invoke("sales-cancel", Body(saleId: id))
            guard paymentMode != .live || r.sale.demo != nil else { throw ServiceError.server("Falta el modo de la venta.") }
            return r.sale.domain
        } catch ServiceError.server(let message) where message?.contains("(404)") == true {
            // Backend without `sales-cancel` yet: nothing was changed.
            throw ServiceError.notConfigured("Cancelar cobros aún no está disponible. No se cambió nada.")
        }
    }

    func shareSale(id: String) async throws -> PaymentShareLink {
        guard applicationURL.scheme == "https", applicationURL.host?.isEmpty == false,
              applicationURL.user == nil, applicationURL.password == nil, applicationURL.query == nil, applicationURL.fragment == nil else {
            throw ServiceError.notConfigured("Compartir requiere una API HTTPS configurada.")
        }
        struct Body: Encodable { let saleId: String }
        struct Response: Decodable {
            struct Share: Decodable { let url: String; let expiresAt: Date; let status: String }
            let share: Share
        }
        // Never follow a redirect carrying the merchant's authenticated share operation.
        let config = http.configuration
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpCookieStorage = nil
        let transport = URLSession(configuration: config, delegate: PaymentShareRedirectPolicy(), delegateQueue: nil)
        defer { transport.finishTasksAndInvalidate() }
        let response: Response = try await invoke("sales-share", Body(saleId: id), transport: transport)
        guard response.share.status == "pending",
              response.share.expiresAt > now(),
              let url = Self.validatedPaymentShareURL(response.share.url) else {
            throw ServiceError.server("El servidor no devolvió un enlace de pago válido.")
        }
        return PaymentShareLink(saleId: id, url: url, expiresAt: response.share.expiresAt)
    }

    /// Contract v1 pins the public origin and exact token grammar. No QR parsing or endpoint fallback.
    static func validatedPaymentShareURL(_ value: String) -> URL? {
        let prefix = "https://www.cobo.run/p/"
        guard value.hasPrefix(prefix) else { return nil }
        let token = String(value.dropFirst(prefix.count))
        guard token.utf8.count == 43,
              token.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0)
                  || (48...57).contains($0) || $0 == 45 || $0 == 95 }) else { return nil }
        return URL(string: value)
    }

    func salesReport(_ q: SalesReportQuery) async throws -> SalesReportPage {
        struct Period: Encodable {
            let kind: String; let date: String?; let from: String?; let to: String?; let timeZone: String
        }
        struct Body: Encodable {
            let period: Period; let status: String?; let concept: String?; let tip: String?
            let limit: Int; let cursor: String?; let includeSummary: Bool
            let categoryKey: String?; let includeCategorySummary: Bool
        }
        struct Bucket: Decodable { let count, subtotalCents, tipCents, totalCents: Int }
        struct Tips: Decodable {
            let paidSalesWithTip: Int; let tipCents: Int
            let averageTipBasisPoints: Int?; let averageTipSampleCount: Int?
        }
        struct Summary: Decodable { let paid, pending, notPaid, review: Bucket; let tips: Tips; let complete: Bool }
        struct PeriodOut: Decodable { let from: Date; let to: Date }
        struct Resp: Decodable {
            let period: PeriodOut; let sales: [SaleDTO]; let nextCursor: String?; let summary: Summary?
            let categorySummary: CategorySalesSummary?
        }
        let tz = q.timeZone.identifier
        let iso = ISO8601DateFormatter()
        let period: Period
        switch q.period {
        case .day(let d): period = Period(kind: "day", date: ReportPeriod.dateString(d, timeZone: q.timeZone), from: nil, to: nil, timeZone: tz)
        case .week(let d): period = Period(kind: "week", date: ReportPeriod.dateString(d, timeZone: q.timeZone), from: nil, to: nil, timeZone: tz)
        case .range(let f, let t): period = Period(kind: "range", date: nil, from: iso.string(from: f), to: iso.string(from: t), timeZone: tz)
        }
        let concept = SalesReportEngine.normalized(q.concept)
        let r: Resp = try await invoke("sales-report", Body(period: period, status: q.status?.rawValue, concept: concept, tip: q.tip?.rawValue,
                                                             limit: q.limit, cursor: q.cursor, includeSummary: q.includeSummary,
                                                             categoryKey: q.categoryKey, includeCategorySummary: q.includeCategorySummary))
        if q.categoryKey != nil && r.categorySummary == nil {
            throw ServiceError.notConfigured("El reporte por categoría aún no está disponible en este servidor.")
        }
        guard paymentMode != .live || r.sales.allSatisfy({ $0.demo != nil }) else {
            throw ServiceError.server("No pudimos verificar el modo de las ventas.")
        }
        let b = { (x: Bucket) in SalesBucket(count: x.count, subtotalCents: x.subtotalCents, tipCents: x.tipCents, totalCents: x.totalCents) }
        let summary = r.summary.map {
            SalesSummary(paid: b($0.paid), pending: b($0.pending), notPaid: b($0.notPaid), review: b($0.review),
                         paidSalesWithTip: $0.tips.paidSalesWithTip, paidTipCents: $0.tips.tipCents,
                         averageTipBasisPoints: $0.tips.averageTipBasisPoints,
                         averageTipSampleCount: $0.tips.averageTipSampleCount, complete: $0.complete)
        }
        return SalesReportPage(from: r.period.from, to: r.period.to, sales: r.sales.map(\.domain), nextCursor: r.nextCursor,
                               summary: summary, categorySummary: r.categorySummary)
    }

    func updateSettings(tipsEnabled: Bool) async throws -> Merchant {
        struct Body: Encodable { let tipsEnabled: Bool }
        let me: MeDTO = try await invoke("merchant-settings-update", Body(tipsEnabled: tipsEnabled))
        if let caps = me.capabilities { lastCapabilities = caps }
        guard let m = me.toDomain() else { throw ServiceError.server("No encontramos tu perfil.") }
        return m
    }

    func listSales() async throws -> [Sale] {
        struct Body: Encodable { let limit = 50; let before: String?; let status: String? }
        let r: SalesResp = try await invoke("sales-list", Body(before: nil, status: nil))
        guard paymentMode != .live || r.sales.allSatisfy({ $0.demo != nil }) else {
            throw ServiceError.server("No pudimos verificar el modo de las ventas.")
        }
        return r.sales.map(\.domain)
    }

    func pendingSales(recentHours: Int, refresh: Bool) async throws -> PendingSnapshot {
        struct Body: Encodable { let recentHours: Int; let refresh: Bool }
        struct Resp: Decodable { let open: [SaleDTO]; let recent: [SaleDTO]; let serverTime: Date? }
        let r: Resp
        do { r = try await invoke("sales-pending", Body(recentHours: max(0, min(24, recentHours)), refresh: refresh)) }
        catch ServiceError.server(let message) where message?.contains("(404)") == true {
            // Backend without `sales-pending` (not deployed yet): same classification over the recent sales page.
            return try await pendingFromSalesList(recentHours: recentHours)
        }
        guard paymentMode != .live || (r.open + r.recent).allSatisfy({ $0.demo != nil }) else {
            throw ServiceError.server("No pudimos verificar el modo de las ventas.")
        }
        return PendingSnapshot(open: r.open.map(\.domain), recent: r.recent.map(\.domain), serverTime: r.serverTime)
    }

    @discardableResult
    func registerPushToken(_ token: Data, enabled: Bool) async throws -> PushRegistration? {
        struct Body: Encodable { let apnsToken: String; let environment: String; let enabled: Bool }
        struct Resp: Decodable { let push: PushRegistration? }
        let environment = APNsEnvironment.current().rawValue
        let r: Resp = try await invoke("devices-register",
                                       Body(apnsToken: token.map { String(format: "%02x", $0) }.joined(),
                                            environment: environment, enabled: enabled))
        return r.push
    }

    // MARK: Cloud demo controls (contract §9; backend PEY_MODE=demo only, 501 otherwise)

    enum DemoControl: Equatable {
        case processAccount, activateAccount, failAccount(String)
        case simulatePayment(saleId: String)
    }

    /// Server-authorized: acts only on the caller's own demo bank account / demo sales. Never real money.
    /// `simulatePayment` leaves the sale unchanged; it becomes paid only via the normal `sales-get` read-back.
    @discardableResult
    func demoControl(_ control: DemoControl) async throws -> Merchant? {
        struct Body: Encodable { let action: String; let saleId: String?; let errorMessage: String? }
        struct SimResp: Decodable { let demo: Bool; let simulated: Bool }
        switch control {
        case .simulatePayment(let saleId):
            let r: SimResp = try await invoke("demo-controls", Body(action: "simulate_payment", saleId: saleId, errorMessage: nil))
            guard r.demo, r.simulated else { throw ServiceError.server("Respuesta inesperada del servidor.") }
            return nil
        case .processAccount:
            return try await accountControl(Body(action: "process_account", saleId: nil, errorMessage: nil))
        case .activateAccount:
            return try await accountControl(Body(action: "activate_account", saleId: nil, errorMessage: nil))
        case .failAccount(let msg):
            return try await accountControl(Body(action: "fail_account", saleId: nil, errorMessage: msg))
        }
    }

    private func accountControl<B: Encodable>(_ body: B) async throws -> Merchant? {
        let me: MeDTO = try await invoke("demo-controls", body)
        return me.toDomain()
    }

    // MARK: Transport

    private func invoke<B: Encodable, R: Decodable>(_ function: String, _ body: B, transport: URLSession? = nil,
                                                    redirect: URLSessionTaskDelegate? = nil) async throws -> R {
        // contract v0.2: direct invoke body is {"payload": {...}}; response is the function body unwrapped.
        let json = try JSONEncoder.cobo.encode(Payload(payload: body))
        let url = applicationURL.appendingPathComponent("functions/\(function)/invoke")
        let (data, status) = try await authorized({ token in
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.timeoutInterval = 25
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            req.httpBody = json // same bytes on the retry => same idempotencyKey
            return req
        }, perform: { [http] req in try await (transport ?? http).data(for: req, delegate: redirect) })
        guard status == 200 else { throw mapError(status: status, data: data) }
        do { return try JSONDecoder.cobo.decode(R.self, from: data) }
        catch { throw ServiceError.server("Respuesta inesperada del servidor.") }
    }

    /// Sends a request with the user's access token; on a Volcano 401 refreshes once (shared across
    /// concurrent callers) and replays the identical request with the new token.
    private func authorized(_ build: (String) -> URLRequest,
                            perform: (URLRequest) async throws -> (Data, URLResponse),
                            allowRefresh: Bool = true) async throws -> (Data, Int) {
        guard var s = session.load() else { throw ServiceError.unauthorized }
        if allowRefresh, s.needsRefresh(now: now()), s.refreshToken != nil {
            // Proactive refresh (contract §2). A network failure here falls through to the current token.
            do {
                try await refresher.refresh { [weak self] in try await self?.performRefresh() }
                guard let fresh = session.load() else { throw ServiceError.unauthorized }
                s = fresh
            } catch ServiceError.unauthorized { throw ServiceError.unauthorized } catch {}
        }
        let data: Data, response: URLResponse
        do { (data, response) = try await perform(build(s.accessToken)) }
        catch {
            if error is CancellationError || (error as? URLError)?.code == .cancelled { throw CancellationError() }
            throw ServiceError.network
        }
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw ServiceError.network }
        if status == 401, allowRefresh, Self.errorCode(data) == nil || Self.errorCode(data) == "UNAUTHENTICATED" {
            try await refresher.refresh { [weak self] in try await self?.performRefresh() }
            return try await authorized(build, perform: perform, allowRefresh: false)
        }
        return (data, status)
    }

    private func performRefresh() async throws {
        guard let current = session.load(), let refresh = current.refreshToken else {
            session.clear(); throw ServiceError.unauthorized
        }
        let (data, status) = try await anonPOST("auth/refresh", ["refresh_token": refresh])
        switch status {
        case 200:
            guard let r = try? JSONDecoder().decode(TokenResponse.self, from: data) else { throw ServiceError.server(nil) }
            // Volcano rotates refresh tokens: always keep the newest one.
            try store(r, previousRefresh: refresh)
        case 401, 403:
            // Revoked/expired refresh token or account no longer allowed: sign out locally.
            session.clear(); throw ServiceError.unauthorized
        case 429: throw ServiceError.rateLimited(retryAfter: nil)
        default: throw ServiceError.server(nil) // transient: keep the session, the caller may retry
        }
    }

    private struct ErrorEnvelope: Decodable {
        struct Details: Decodable { let reason: String?; let activationState: String?; let message: String? }
        struct E: Decodable { let code: String; let message: String?; let retryable: Bool?; let details: Details? }
        let error: E
    }

    private static func errorCode(_ data: Data) -> String? {
        (try? JSONDecoder().decode(ErrorEnvelope.self, from: data))?.error.code
    }

    func mapError(status: Int, data: Data) -> ServiceError {
        guard let env = try? JSONDecoder().decode(ErrorEnvelope.self, from: data) else {
            // Not a CoBo envelope: Volcano transport error (contract §1 TRANSPORT_ERROR).
            if status == 401 { session.clear(); return .unauthorized }
            return status >= 500 ? .server(nil) : .server("No pudimos completar la solicitud (\(status)).")
        }
        let msg = env.error.message
        switch env.error.code {
        case "commerce_disconnect_blocked", "COMMERCE_DISCONNECT_BLOCKED", "commerce_disconnect_pending", "COMMERCE_DISCONNECT_PENDING":
            return .commerceDisconnectBlocked(CommerceDisconnectBlock(reason: env.error.details?.reason, serverMessage: env.error.details?.message))
        case "operation_in_progress": return .operationInProgress(retryAfterMs: nil)
        case "WOOCOMMERCE_UNCONFIGURED": return .notConfigured("WooCommerce todavía no está disponible. Puedes seguir sin tienda en línea.")
        case "COMMERCE_PROVIDER_ALREADY_BOUND", "WOOCOMMERCE_STORE_ALREADY_BOUND": return .validation("Este negocio ya está vinculado a una tienda. Solo puedes reconectar esa misma tienda.")
        case "WOOCOMMERCE_CART_UNSUPPORTED": return .validation("Cobra los productos de WooCommerce por separado y sin propina.")
        case "WOOCOMMERCE_INVALID_URL", "invalid_store_url": return .validation("Escribe una dirección HTTPS válida, por ejemplo tutienda.com.")
        case "store_not_allowed": return .validation("Esta tienda no está habilitada para conectar con CoBo todavía.")
        case "WOOCOMMERCE_NOT_FOUND", "woo_not_found": return .validation("No encontramos WooCommerce en esa dirección.")
        case "WOOCOMMERCE_AUTH_DISABLED", "WOOCOMMERCE_PERMISSION_DENIED", "rest_blocked": return .validation("Tu tienda no permite conectar apps.")
        case "currency_not_mxn": return .validation("Tu tienda debe usar MXN para cobrar con CoBo.")
        case "WOOCOMMERCE_UNAVAILABLE", "WOOCOMMERCE_BINDING_MISMATCH": return .validation("Revisa la conexión con WooCommerce. Tus ventas pagadas se conservan.")
        case "SHOPIFY_UNCONFIGURED": return .notConfigured("Shopify todavía no está disponible. Puedes seguir usando CoBo sin conectar tu tienda.")
        case "SHOPIFY_SHOP_ALREADY_BOUND": return .validation("Esta cuenta ya está vinculada a otra tienda. Reconecta la tienda original.")
        case "SHOPIFY_UNAVAILABLE", "SHOPIFY_BINDING_MISMATCH": return .validation("Revisa la conexión con Shopify antes de cobrar sus productos. Tus ventas pagadas se conservan.")
        case "SHARE_NOT_PAYABLE": return .shareNotPayable
        case "SALE_NOT_CANCELLABLE": return .saleNotCancellable(env.error.details?.reason)
        case "SHARING_NOT_CONFIGURED": return .sharingNotConfigured
        case "RATE_LIMITED": return .rateLimited(retryAfter: nil)
        case "VALIDATION_FAILED": return .validation(msg ?? "Revisa los datos.")
        case "UNAUTHENTICATED": session.clear(); return .unauthorized
        case "NOT_FOUND": return .notFound
        case "PROFILE_REQUIRED": return .validation(msg ?? "Completa tu perfil primero.")
        case "PAYMENTS_DISABLED":
            switch env.error.details?.activationState {
            case "payment_mode_mismatch": return .notConfigured("El modo de cobro del servidor no coincide con esta versión.")
            case "live_pilot_consumed": return .notConfigured("La prueba ya tiene un cobro asignado. Consulta Ventas.")
            case "live_pilot_policy_unconfirmed":
                return .notConfigured("Los cobros simultáneos no están habilitados para esta prueba. Revisa Cobros pendientes.")
            case "live_pilot_restricted": return .validation("Esta operación no está autorizada para la prueba de cobro.")
            default: return .paymentsDisabled
            }
        case "BANK_ACCOUNT_LOCKED":
            // Contract v0.5: reasons pending|processing|active|submission_unknown|clabe_already_registered|clabe_unavailable.
            switch env.error.details?.reason {
            case "clabe_already_registered": return .clabeRefused("Esta CLABE necesita revisión. Usa otra cuenta.")
            case "clabe_unavailable": return .clabeRefused("No podemos usar esta CLABE.")
            default: return .bankAccountLocked
            }
        case "IDEMPOTENCY_CONFLICT": return .idempotencyConflict
        case "OPERATION_IN_PROGRESS": return .operationInProgress(retryAfterMs: nil)
        case "PRODUCT_UNAVAILABLE": return .productUnavailable
        case "NOT_AVAILABLE": return .notConfigured(msg ?? "Función no disponible todavía.")
        case "PROVIDER_REJECTED": return .providerRejected(msg)
        case "PROVIDER_UNAVAILABLE": return .providerUnavailable
        case "STORAGE_UNAVAILABLE": return .storageUnavailable
        default: return .server(msg)
        }
    }
}

private final class PaymentShareRedirectPolicy: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

extension LiveService: ShopifyServicing {
    private struct ShopifyResponse: Decodable { var shopify: ShopifyState; let commerce: CommerceAuthority? }
    func shopifyStatus() async throws -> ShopifyState {
        var r: ShopifyResponse = try await invoke("shopify-status", Empty())
        r.shopify.commerce = r.commerce
        return r.shopify
    }
    func shopifyConnect(shopDomain: String) async throws -> ShopifyAuthorization {
        struct Body: Encodable { let shopDomain: String }
        return try await invoke("shopify-connect", Body(shopDomain: shopDomain))
    }
    func shopifyRefresh() async throws -> ShopifyState {
        var r: ShopifyResponse = try await invoke("shopify-refresh", Empty())
        r.shopify.commerce = r.commerce
        return r.shopify
    }
    func shopifyDisconnect() async throws -> ShopifyState {
        var r: ShopifyResponse = try await invoke("shopify-disconnect", Empty())
        r.shopify.commerce = r.commerce
        return r.shopify
    }
}

/// Ensures concurrent 401s trigger a single refresh request.
actor RefreshCoordinator {
    private var inFlight: Task<Void, Error>?
    func refresh(_ op: @escaping @Sendable () async throws -> Void) async throws {
        if let inFlight { return try await inFlight.value }
        let t = Task { try await op() }
        inFlight = t
        defer { inFlight = nil }
        try await t.value
    }
}


extension LiveService: WooCommerceServicing {
    private struct WooCommerceResponse: Decodable { var woocommerce: WooCommerceState; let commerce: CommerceAuthority? }
    func woocommerceStatus() async throws -> WooCommerceState {
        var r: WooCommerceResponse = try await invoke("woocommerce-status", Empty())
        r.woocommerce.commerce = r.commerce
        return r.woocommerce
    }
    func woocommerceConnect(storeUrl: String) async throws -> ShopifyAuthorization {
        struct Body: Encodable { let storeUrl: String }
        return try await invoke("woocommerce-connect", Body(storeUrl: storeUrl))
    }
    func woocommerceRefresh() async throws -> WooCommerceState {
        var r: WooCommerceResponse = try await invoke("woocommerce-refresh", Empty())
        r.woocommerce.commerce = r.commerce
        return r.woocommerce
    }
    func woocommerceDisconnect() async throws -> WooCommerceState {
        var r: WooCommerceResponse = try await invoke("woocommerce-disconnect", Empty())
        r.woocommerce.commerce = r.commerce
        return r.woocommerce
    }
}
