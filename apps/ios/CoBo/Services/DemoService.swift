import Foundation

extension DemoService {
    /// Demo preview is separately typed and never masquerades as a server-issued payment link.
    func shareSale(id: String) async throws -> PaymentShareLink { throw ServiceError.shareNotPayable }
}
import CryptoKit

/// Deterministic, offline service for demos, previews, UI tests and design review.
/// - Accounts are on-device fixtures (email + password digest). Nothing leaves the device.
/// - Social sign-in is simulated only in DEBUG builds launched with `-cobo-demo-social` (design QA); Release never
///   offers it, so no build ships a button that fakes a provider.
/// - Bank account status only changes through explicit demo controls.
/// - Payments only become PAID through `simulatePayment`, and every such sale has `isDemo = true`.
/// - QR payloads are NOT CoDi payloads; a bank app cannot pay them. No money ever moves.
actor DemoService: CategoryCatalogService, EmailPasswordAuthenticating, SocialAuthenticating {
    nonisolated let isDemo = true
    nonisolated let authMethod = AuthMethod.emailPassword
    /// Local fixture sends no email. DEBUG `-cobo-demo-email` simulates delivery for design QA of Paper 09–09d.
    nonisolated let authEmailDelivery: Bool
    /// Local fixture sends no email. DEBUG `-cobo-demo-reset` simulates the reset journey for design QA only;
    /// Release is always false, so no shipped build claims a recovery email.
    nonisolated let authPasswordReset: Bool
    /// DEBUG + `-cobo-demo-social` only (see type doc).
    nonisolated let simulatedSocial: Bool

    struct State: Codable, Equatable {
        var merchant: Merchant?
        var signedIn = false
        /// The single on-device account (new keys are optional so older demo files still decode).
        var accountId: String?
        var accountEmail: String?
        var passwordDigest: String?
        /// "password", "google" or "apple": how this account was created. Used to refuse email-match merges.
        var accountMethod: String?
        var accountDisplayName: String?
        var products: [Product] = []
        var categories: [ProductCategory]? = nil
        /// Soft-deleted products (like products.archived_at): out of every list, kept for the record.
        var archivedProducts: [Product]? = nil
        var sales: [Sale] = []
        var nextSaleNumber = 1
        var nextId = 1
        var saleByIdempotencyKey: [String: String] = [:]
        var stockAppliedSaleIds: Set<String> = []
        var pushToken: Data?
        var bankSubmissionKeys: Set<String> = []
        // Persist reservations across corrections. Optional for older demo-store decoding.
        var bankClabeDigests: Set<String>? = nil
        // Old stores only retained the last four digits; conservatively reserve that suffix.
        var legacyBankClabeLast4: Set<String>? = nil
    }

    enum Store: Sendable {
        case memory
        case applicationSupport
        case file(URL)

        var url: URL? {
            switch self {
            case .memory: return nil
            case .file(let u): return u
            case .applicationSupport:
                let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                return dir.appendingPathComponent("cobo-demo-state.json")
            }
        }
    }

    private(set) var state: State
    private let fileURL: URL?
    private let clock: @Sendable () -> Date
    /// Demo photos stay on this device (never uploaded). `nil` directory = in memory (tests).
    private let photos: ProductPhotoStore
    /// Uploaded-but-not-attached bytes, like objects in the bucket before `product-photo-attach`.
    private var pendingUploads: [String: Data] = [:]

    init(store: Store = .memory, initial: State? = nil, clock: @escaping @Sendable () -> Date = { Date() },
         simulatedSocial: Bool = false, simulatedEmailDelivery: Bool = false, simulatedPasswordReset: Bool = false) {
        #if DEBUG
        self.simulatedSocial = simulatedSocial
        self.authEmailDelivery = simulatedEmailDelivery
        self.authPasswordReset = simulatedPasswordReset
        #else
        self.simulatedSocial = false
        self.authEmailDelivery = false
        self.authPasswordReset = false
        #endif
        self.fileURL = store.url
        self.clock = clock
        switch store {
        case .memory: photos = ProductPhotoStore(directory: nil)
        case .applicationSupport: photos = ProductPhotoStore(directory: ProductPhotoStore.defaultDirectory)
        case .file(let url):
            photos = ProductPhotoStore(directory: url.deletingLastPathComponent()
                .appendingPathComponent("product-photos-\(url.deletingPathExtension().lastPathComponent)"))
        }
        if let initial {
            state = initial
        } else if let url = store.url, let data = try? Data(contentsOf: url),
                  let s = try? JSONDecoder.cobo.decode(State.self, from: data) {
            state = s
        } else {
            state = State()
        }
        if state.merchant?.recovery == nil, let merchant = state.merchant {
            state.merchant?.recovery = Self.recovery(for: merchant.bankAccount)
        }
        if state.bankClabeDigests == nil, let bank = state.merchant?.bankAccount {
            state.legacyBankClabeLast4 = (state.legacyBankClabeLast4 ?? []).union([bank.clabeLast4])
        }
    }

    /// Mirrors v0.5 recovery hints; local demo has no webhook-driven automatic resolution.
    private static func recovery(for bank: BankAccount?) -> ActivationRecovery {
        guard let bank else {
            var hints = ActivationRecovery(canResubmit: true, reason: "no_account")
            hints.sameClabeAllowed = true
            return hints
        }
        switch bank.status {
        case .pending, .processing: return ActivationRecovery(autoResolution: "polling", reason: "in_review")
        case .active: return ActivationRecovery(reason: "active")
        case .error: return ActivationRecovery(canResubmit: true, canCorrect: true,
                                               manualReconciliation: true, reason: "provider_error")
        case .rejected: return ActivationRecovery(canResubmit: true, canCorrect: true, reason: "provider_rejected")
        case .submissionUnknown: return ActivationRecovery(manualReconciliation: true, reason: "unknown_outcome")
        }
    }

    private func persist() {
        guard let fileURL, let data = try? JSONEncoder.cobo.encode(state) else { return }
        try? data.write(to: fileURL, options: [.atomic, .completeFileProtection])
    }

    private func newId(_ prefix: String) -> String {
        defer { state.nextId += 1 }
        return "\(prefix)_demo_\(state.nextId)"
    }

    private func requireMerchant() throws -> Merchant {
        guard state.signedIn else { throw ServiceError.unauthorized }
        guard let m = state.merchant else { throw ServiceError.validation("Completa tu perfil primero.") }
        return m
    }

    // MARK: Auth (on-device fixture accounts)

    static func digest(_ password: String) -> String {
        // Demo only: a local fixture, not a credential store. Still never kept in clear text.
        SHA256.hash(data: Data(password.precomposedStringWithCanonicalMapping.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private var currentUser: AuthUser? {
        guard state.signedIn, let id = state.accountId ?? state.merchant?.id else { return nil }
        return AuthUser(id: id, email: state.accountEmail ?? state.merchant?.email ?? "", emailConfirmed: state.merchant?.emailVerified ?? false,
                        displayName: state.accountDisplayName)
    }

    func passwordPolicy() async -> PasswordPolicy { .volcanoDefault }

    func signUp(email: String, password: String) async throws -> SignUpOutcome {
        let email = LiveService.normalized(email)
        guard EmailRule.isValid(email) else { throw ServiceError.validation("Revisa tu correo.") }
        if let problem = PasswordPolicy.volcanoDefault.problem(password) { throw ServiceError.passwordRejected(problem) }
        // Same answer as Volcano for an existing email: the follow-up sign-in decides (never overwrites the account).
        if state.accountEmail == email || state.merchant.map({ LiveService.normalized($0.email) }) == email {
            return .signedIn(try await signIn(email: email, password: password))
        }
        state = State()
        state.accountId = newId("usr")
        state.accountEmail = email
        state.passwordDigest = Self.digest(password)
        state.accountMethod = "password"
        state.signedIn = true
        persist()
        return .signedIn(currentUser!)
    }

    func signIn(email: String, password: String) async throws -> AuthUser {
        let email = LiveService.normalized(email)
        let known = state.accountEmail ?? state.merchant.map { LiveService.normalized($0.email) }
        guard known == email else { throw ServiceError.invalidCredentials }
        if let d = state.passwordDigest {
            guard d == Self.digest(password) else { throw ServiceError.invalidCredentials }
        } else if state.accountMethod == nil {
            // Legacy (pre-v2, phone) demo account: the first email sign-in sets its local password.
            state.accountEmail = email
            state.passwordDigest = Self.digest(password)
            state.accountMethod = "password"
        } else {
            throw ServiceError.invalidCredentials // a social-only account has no password
        }
        state.signedIn = true
        persist()
        return currentUser!
    }

    func authUser() async throws -> AuthUser {
        guard let u = currentUser else { throw ServiceError.unauthorized }
        return u
    }

    func resendConfirmation(email: String) async throws {
        guard authEmailDelivery else {
            throw ServiceError.notConfigured("El envío de correos todavía no está habilitado. No enviamos ningún enlace.")
        }
        // Simulated (DEBUG design QA): generic success, nothing is sent.
    }

    /// Fixture recovery code accepted by the simulated reset (DEBUG `-cobo-demo-reset` only).
    static let simulatedRecoveryToken = String(repeating: "c0", count: 32)

    func requestPasswordReset(email: String) async throws {
        guard authPasswordReset else {
            throw ServiceError.notConfigured("La recuperación por correo todavía no está habilitada. No enviamos ningún correo.")
        }
        // Simulated: same generic answer for any email, nothing is sent.
    }

    func resetPassword(token: String, newPassword: String) async throws {
        guard authPasswordReset, token == Self.simulatedRecoveryToken, state.accountMethod ?? "password" == "password",
              state.passwordDigest != nil else { throw ServiceError.recoveryTokenInvalid }
        if let problem = PasswordPolicy.volcanoDefault.problem(newPassword) { throw ServiceError.passwordRejected(problem) }
        state.passwordDigest = Self.digest(newPassword)
        state.signedIn = false // Volcano revokes every session on reset
        persist()
    }

    // MARK: Simulated social (DEBUG + -cobo-demo-social only)

    func availableSocialProviders() async -> [SocialProvider] { simulatedSocial ? SocialProvider.allCases : [] }

    /// Deterministic fixture identities: Google shares a name, Apple (private relay) does not, so 02 asks for it.
    static func socialFixture(_ p: SocialProvider) -> (email: String, name: String?) {
        p == .google ? ("rico@gmail.com", "Rico") : ("x7k2m9@privaterelay.appleid.com", nil)
    }

    func signIn(with provider: SocialProvider) async throws -> SocialSignIn {
        guard simulatedSocial else { throw ServiceError.socialUnavailable }
        let f = Self.socialFixture(provider)
        if state.accountEmail == f.email {
            // Same email, different method: refuse like Volcano's 409. Never merge on email alone.
            guard state.accountMethod == provider.rawValue else { throw ServiceError.socialAccountExists(provider, email: f.email) }
        } else {
            state = State()
            state.accountId = newId("usr")
            state.accountEmail = f.email
            state.accountMethod = provider.rawValue
            state.accountDisplayName = f.name
        }
        state.signedIn = true
        persist()
        return SocialSignIn(user: currentUser!, provider: provider)
    }

    func hasSession() async -> Bool { state.signedIn }

    func logout() async {
        state.signedIn = false
        persist()
    }

    // MARK: Merchant

    /// Design QA: makes status reads fail like a dropped connection (08 "No pudimos actualizar el estado").
    private var failStatusReads = false
    func demoSetStatusReadFailure(_ on: Bool) { failStatusReads = on }

    func currentMerchant() async throws -> Merchant? {
        guard state.signedIn else { throw ServiceError.unauthorized }
        if failStatusReads { throw ServiceError.network }
        return state.merchant
    }

    func upsertProfile(_ profile: SignupProfile) async throws -> Merchant {
        guard state.signedIn else { throw ServiceError.unauthorized }
        if var m = state.merchant {
            m.name = profile.name; m.businessName = profile.businessName
            if m.email != profile.email { m.email = profile.email; m.emailVerified = false }
            state.merchant = m
        } else {
            // Saved exactly once, bound to the signed-in account. No phone: PEY does not need one.
            let merchantId = newId("mer")
            state.merchant = Merchant(id: merchantId, name: profile.name, businessName: profile.businessName,
                                      phone: nil, email: profile.email,
                                      emailVerified: false, bankAccount: nil, activation: .needsBankAccount,
                                      paymentsEnabled: false, recovery: Self.recovery(for: nil))
        }
        persist()
        return try requireMerchant()
    }

    func resendEmailVerification() async throws { _ = try requireMerchant() }

    func changeEmail(_ email: String) async throws -> Merchant {
        _ = try requireMerchant()
        guard EmailRule.isValid(email) else { throw ServiceError.validation("Revisa tu correo.") }
        state.merchant?.email = email
        state.merchant?.emailVerified = false
        persist()
        return try requireMerchant()
    }

    func submitBankAccount(holderName: String, clabe: String, entity: AccountEntity,
                           idempotencyKey: String, acknowledgeUnknownPrevious: Bool) async throws -> Merchant {
        _ = try requireMerchant()
        if state.bankSubmissionKeys.contains(idempotencyKey) { return try requireMerchant() } // replay
        if let problem = CLABE.validate(clabe) {
            throw ServiceError.clabeInvalid(problem == .length ? "La CLABE debe tener 18 dígitos." : "Esta CLABE no es válida. Revisa los dígitos.")
        }
        if let existing = state.merchant?.bankAccount {
            switch existing.status {
            case .error, .rejected:
                guard state.merchant?.recovery?.canCorrect == true,
                      state.merchant?.recovery?.canResubmit == true else { throw ServiceError.bankAccountLocked }
            // Acknowledgment and elapsed time cannot establish that Pey created nothing.
            case .submissionUnknown: throw ServiceError.bankAccountLocked
            default: throw ServiceError.bankAccountLocked
            }
        }
        let clabeDigest = Self.digest(CLABE.digits(clabe))
        guard !(state.bankClabeDigests ?? []).contains(clabeDigest),
              !(state.legacyBankClabeLast4 ?? []).contains(CLABE.last4(clabe)) else {
            throw ServiceError.clabeRefused("Esta CLABE necesita revisión. Usa otra cuenta.")
        }
        let bankId = newId("ba")
        state.merchant?.bankAccount = BankAccount(id: bankId, status: .pending, holderName: holderName, entity: entity,
                                                  clabeLast4: CLABE.last4(clabe), errorMessage: nil)
        state.merchant?.activation = .pending
        state.merchant?.paymentsEnabled = false
        state.bankSubmissionKeys.insert(idempotencyKey)
        state.bankClabeDigests = (state.bankClabeDigests ?? []).union([clabeDigest])
        let hints = Self.recovery(for: state.merchant?.bankAccount)
        state.merchant?.recovery = hints
        persist()
        return try requireMerchant()
    }

    // MARK: Catalog

    func listProducts() async throws -> [Product] {
        _ = try requireMerchant()
        return state.products
    }

    func saveProduct(id: String?, _ draft: ProductDraft) async throws -> Product {
        _ = try requireMerchant()
        guard draft.isValid, let price = draft.priceCents else { throw ServiceError.validation("Agrega nombre y precio.") }
        if draft.categoryChanged, let categoryId = draft.categoryId,
           !(state.categories ?? []).contains(where: { $0.id == categoryId && !$0.archived }) {
            throw ServiceError.validation("Elige una categoría disponible.")
        }
        let name = draft.name.trimmingCharacters(in: .whitespaces)
        func attribute(_ raw: String) -> String? {
            let value = ProductAttribute.normalized(raw)
            return value.isEmpty ? nil : value
        }
        if let id {
            guard let i = state.products.firstIndex(where: { $0.id == id }) else { throw ServiceError.notFound }
            state.products[i].name = name
            state.products[i].priceCents = price
            state.products[i].stock = draft.stock
            state.products[i].icon = draft.icon
            state.products[i].quickAccess = draft.quickAccess
            if draft.categoryChanged { state.products[i].categoryId = draft.categoryId }
            if let hidden = draft.hidden { state.products[i].hidden = hidden } // omission preserves
            if draft.attributesChanged {
                state.products[i].size = attribute(draft.size); state.products[i].color = attribute(draft.color)
            }
            // Like products-upsert v0.3: the photo is changed only through the photo calls.
            persist()
            return state.products[i]
        }
        let p = Product(id: newId("prd"), name: name, priceCents: price, stock: draft.stock, icon: draft.icon,
                        quickAccess: draft.quickAccess, sortOrder: state.products.count, categoryId: draft.categoryId,
                        size: attribute(draft.size), color: attribute(draft.color))
        state.products.append(p)
        persist()
        return p
    }

    func setQuickAccess(productIds: [String], enabled: Bool) async throws -> [Product] {
        _ = try requireMerchant()
        for id in productIds {
            if let i = state.products.firstIndex(where: { $0.id == id }) { state.products[i].quickAccess = enabled }
        }
        persist()
        return state.products
    }

    func productPage(_ query: CatalogQuery) async throws -> CatalogPage {
        _ = try requireMerchant()
        let matches = state.products.filter { p in
            (query.query.isEmpty || p.name.range(of: query.query, options: .caseInsensitive) != nil)
            && (query.categoryId == nil || p.categoryId == query.categoryId)
            && (!query.uncategorized || p.categoryId == nil)
            && (query.quickAccess == nil || p.quickAccess == query.quickAccess)
            && (query.ids == nil || query.ids!.contains(p.id))
            && (query.hidden == nil || p.isHidden == query.hidden)
        }.map { p in var p = p; p.hidden = p.isHidden; return p }.sorted { ($0.sortOrder, $0.name, $0.id) < ($1.sortOrder, $1.name, $1.id) }
        let end = min(matches.count, query.offset + query.limit)
        let page = Array(matches.dropFirst(query.offset).prefix(query.limit))
        return CatalogPage(products: page, nextOffset: end < matches.count ? end : nil)
    }

    func categoryPage(query: String, offset: Int) async throws -> CategoryPage {
        _ = try requireMerchant()
        let matches = (state.categories ?? []).filter {
            !$0.archived && (query.isEmpty || $0.name.range(of: query, options: .caseInsensitive) != nil)
        }.sorted { ($0.sortOrder ?? 0, $0.name, $0.id) < ($1.sortOrder ?? 0, $1.name, $1.id) }.map { c in
            var c = c; c.productCount = state.products.filter { $0.categoryId == c.id }.count
            c.sortOrder = c.sortOrder ?? 0 // older demo stores: tied at 0 in name order, like migrated rows
            return c
        }
        let end = min(matches.count, offset + 50)
        return CategoryPage(categories: Array(matches.dropFirst(offset).prefix(50)), hasMore: end < matches.count,
                            nextOffset: end < matches.count ? end : nil,
                            uncategorizedCount: state.products.filter { $0.categoryId == nil }.count, categoryPagingVersion: 1)
    }

    func saveCategory(id: String?, name: String, icon: ProductIcon) async throws -> ProductCategory {
        _ = try requireMerchant()
        let clean = name.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !clean.isEmpty, clean.count <= 80 else { throw ServiceError.validation("Escribe un nombre de 1 a 80 caracteres.") }
        guard !(state.categories ?? []).contains(where: { !$0.archived && $0.id != id && $0.name.lowercased() == clean.lowercased() }) else {
            throw ServiceError.validation("Ya existe una categoría con ese nombre.")
        }
        if let id {
            // Like categories-upsert with an id: edits only an active owned category.
            guard let i = state.categories?.firstIndex(where: { $0.id == id && !$0.archived }) else { throw ServiceError.notFound }
            state.categories?[i].name = clean
            state.categories?[i].icon = icon
            persist()
            var c = state.categories![i]; c.productCount = state.products.filter { $0.categoryId == id }.count
            return c
        }
        // Like categories-upsert: a new category goes last in the merchant order.
        let next = ((state.categories ?? []).filter { !$0.archived }.compactMap(\.sortOrder).max() ?? -1) + 1
        let c = ProductCategory(id: UUID().uuidString, name: clean, icon: icon, sortOrder: next)
        state.categories = (state.categories ?? []) + [c]
        persist(); return c
    }

    func archiveProduct(id: String) async throws {
        _ = try requireMerchant()
        guard let i = state.products.firstIndex(where: { $0.id == id }) else { throw ServiceError.notFound }
        state.archivedProducts = (state.archivedProducts ?? []) + [state.products.remove(at: i)]
        persist()
    }

    func reorderCategories(ids: [String]) async throws -> [ProductCategory] {
        _ = try requireMerchant()
        // Mirrors categories-reorder: the full active owned list, no repeats, or nothing changes.
        guard Set(ids).count == ids.count else { throw ServiceError.validation("Revisa el orden de las categorías.") }
        let active = (state.categories ?? []).filter { !$0.archived }
        guard active.count == ids.count, Set(active.map(\.id)) == Set(ids) else {
            throw ServiceError.validation("Tus categorías cambiaron. Actualiza la lista e inténtalo de nuevo.")
        }
        for (index, id) in ids.enumerated() {
            if let i = state.categories?.firstIndex(where: { $0.id == id }) { state.categories?[i].sortOrder = index }
        }
        persist()
        return try await categoryPage(query: "", offset: 0).categories
    }

    // MARK: Sales

    func createSale(_ request: SaleRequest) async throws -> Sale {
        let m = try requireMerchant()
        // Mirrors the server rule: no charges until the receiving account is ACTIVE.
        guard m.paymentsEnabled, m.activation == .active else { throw ServiceError.paymentsDisabled }
        if let existingId = state.saleByIdempotencyKey[request.idempotencyKey],
           let existing = state.sales.first(where: { $0.id == existingId }) {
            return existing // same key => same sale, never a second QR
        }
        // Server-side price snapshot from the catalog, not from the client.
        var items: [SaleItem] = []
        for line in request.items {
            guard let p = state.products.first(where: { $0.id == line.productId }) else { throw ServiceError.productUnavailable }
            let category = (state.categories ?? []).first { $0.id == p.categoryId }
            items.append(SaleItem(productId: p.id, name: p.name, unitPriceCents: p.priceCents, quantity: line.quantity,
                                  categorySnapshotVersion: 1, categoryId: p.categoryId, categoryName: category?.name, categoryIcon: category?.icon,
                                  size: p.size, color: p.color))
        }
        let subtotal = items.isEmpty ? (request.amountCents ?? 0) : items.reduce(0) { $0 + $1.unitPriceCents * $1.quantity }
        guard subtotal > 0 else { throw ServiceError.validation("El monto debe ser mayor a $0.") }
        // Same rules as the server (contract §5.1).
        let choice: TipChoice
        switch request.tip?.mode {
        case nil: choice = .none
        case "percent"?:
            guard let bp = request.tip?.basisPoints, bp > 0 else { throw ServiceError.validation("Revisa el porcentaje de propina.") }
            choice = .customPercent(basisPoints: bp)
        case "amount"?:
            guard let c = request.tip?.amountCents, c > 0 else { throw ServiceError.validation("Revisa el monto de la propina.") }
            choice = .customAmount(cents: c)
        default: throw ServiceError.validation("Revisa la propina.")
        }
        if choice != .none && !m.tipsOn { throw ServiceError.validation("Activa las propinas en Ajustes.") }
        let money = TipMath.breakdown(subtotalCents: subtotal, choice: choice)
        guard !money.exceedsLimit else { throw ServiceError.validation("El total con propina supera el máximo permitido.") }
        let total = money.totalCents
        let id = newId("sale")
        let now = clock()
        // Deliberately not a CoDi payload: a bank app cannot pay this QR.
        let payload = "COBO-DEMO|NO-ES-CODI|NO-SE-PUEDE-PAGAR|sale=\(id)|amount=\(Money.full(total))"
        let sale = Sale(id: id, number: state.nextSaleNumber, totalCents: total, status: .awaitingPayment,
                        source: request.source, concept: request.concept, items: items,
                        qr: ChargeQR(qrString: payload, expiresAt: now.addingTimeInterval(600)),
                        createdAt: now, paidAt: nil, isDemo: true,
                        subtotalCents: subtotal, tipCents: money.tipCents, tipMode: request.tip?.mode ?? "none",
                        tipBasisPoints: request.tip?.basisPoints)
        state.nextSaleNumber += 1
        state.sales.insert(sale, at: 0)
        state.saleByIdempotencyKey[request.idempotencyKey] = id
        persist()
        return sale
    }

    func getSale(id: String) async throws -> Sale {
        _ = try requireMerchant()
        guard let s = state.sales.first(where: { $0.id == id }) else { throw ServiceError.notFound }
        return s
    }

    func cancelSale(id: String) async throws -> Sale {
        _ = try requireMerchant()
        guard let i = state.sales.firstIndex(where: { $0.id == id }) else { throw ServiceError.notFound }
        switch state.sales[i].status {
        case .cancelled: return state.sales[i] // repeat: same result
        case .awaitingPayment:
            if let exp = state.sales[i].qr?.expiresAt, exp <= clock() { throw ServiceError.saleNotCancellable("expired") }
            state.sales[i].status = .cancelled
            state.sales[i].cancelledAt = clock()
            state.sales[i].qr?.qrString = nil // contract §3a: no payable QR while cancelled
            persist()
            return state.sales[i]
        case .paid: throw ServiceError.saleNotCancellable("paid")
        case .expired: throw ServiceError.saleNotCancellable("expired")
        default: throw ServiceError.saleNotCancellable("unresolved")
        }
    }

    func listSales() async throws -> [Sale] {
        _ = try requireMerchant()
        return state.sales
    }

    func salesReport(_ query: SalesReportQuery) async throws -> SalesReportPage {
        _ = try requireMerchant()
        return SalesReportEngine.page(state.sales, query)
    }

    func updateSettings(tipsEnabled: Bool) async throws -> Merchant {
        _ = try requireMerchant()
        state.merchant?.tipsEnabled = tipsEnabled
        persist()
        return try requireMerchant()
    }

    func pendingSales(recentHours: Int, refresh: Bool) async throws -> PendingSnapshot {
        _ = try requireMerchant()
        return try await pendingFromSalesList(recentHours: recentHours, now: clock())
    }

    @discardableResult
    func registerPushToken(_ token: Data, enabled: Bool) async throws -> PushRegistration? {
        state.pushToken = token
        persist()
        return PushRegistration(configured: false, environmentAccepted: false) // the fixture never delivers
    }

    // MARK: Demo-only controls (never exposed by LiveService)

    func demoSetBankStatus(_ status: BankAccountStatus, errorMessage: String? = nil) {
        guard state.merchant?.bankAccount != nil else { return }
        state.merchant?.bankAccount?.status = status
        state.merchant?.bankAccount?.errorMessage = status == .error ? errorMessage : nil
        state.merchant?.paymentsEnabled = status == .active
        switch status {
        case .pending: state.merchant?.activation = .pending
        case .processing: state.merchant?.activation = .processing
        case .active: state.merchant?.activation = .active
        case .error, .rejected: state.merchant?.activation = .error
        case .submissionUnknown: state.merchant?.activation = .submissionUnknown
        }
        let hints = Self.recovery(for: state.merchant?.bankAccount)
        state.merchant?.recovery = hints
        persist()
    }

    func demoMarkEmailVerified() {
        state.merchant?.emailVerified = true
        persist()
    }

    /// Simulates a verified payment notification. Applies stock exactly once per sale.
    @discardableResult
    func demoSimulatePayment(saleId: String) -> Sale? {
        guard let i = state.sales.firstIndex(where: { $0.id == saleId }) else { return nil }
        // Late payments after expiry are still reconciled, like the server does.
        let status = state.sales[i].status
        guard status == .awaitingPayment || status == .expired || status == .cancelled else { return state.sales[i] }
        // Pey has no revoke: a saved QR can still be paid after a local cancel. Recorded, flagged, stock once.
        if status == .cancelled { state.sales[i].paymentIssues.append("paid_after_cancel") }
        state.sales[i].status = .paid
        state.sales[i].paidAt = clock()
        if !state.stockAppliedSaleIds.contains(saleId) {
            for item in state.sales[i].items {
                // Contract: stock may go negative; a confirmed payment is never rejected for stock.
                if let p = state.products.firstIndex(where: { $0.id == item.productId }), let stock = state.products[p].stock {
                    state.products[p].stock = stock - item.quantity
                }
            }
            state.stockAppliedSaleIds.insert(saleId)
        }
        persist()
        return state.sales[i]
    }

    func demoExpire(saleId: String) {
        guard let i = state.sales.firstIndex(where: { $0.id == saleId }), state.sales[i].status == .awaitingPayment else { return }
        state.sales[i].status = .expired
        persist()
    }

    func demoSeedProducts() {
        let seed: [(String, Int, Int?, ProductIcon, Bool)] = [
            ("Playera básica", 12000, nil, .tshirt48, true),
            ("Tote de lona", 6500, nil, .tote48, true),
            ("Gorra negra", 9000, nil, .hat48, true),
            ("Chamarra denim", 25000, nil, .jacket48, true),
            ("Calcetines", 4500, 8, .sock, false),
            ("Lentes de sol", 15000, 6, .box, false),
        ]
        for (name, price, stock, icon, quick) in seed where !state.products.contains(where: { $0.name == name }) {
            let productId = newId("prd")
            state.products.append(Product(id: productId, name: name, priceCents: price, stock: stock, icon: icon,
                                          quickAccess: quick, sortOrder: state.products.count))
        }
        persist()
    }

    #if DEBUG
    func demoClearCommerceCatalog() {
        guard ScreenshotScenario.commercePreviewEnabled else { return }
        for product in state.products { photos.remove(product.id) }
        state.products = []; state.categories = []; state.archivedProducts = []
        pendingUploads = [:]
        persist()
    }
    #endif

    func demoReset() {
        for p in state.products { photos.remove(p.id) }
        pendingUploads = [:]
        state = State()
        persist()
    }

    #if DEBUG
    /// Designer-only catalog in the isolated screenshot store; never used by live networking.
    func demoSeedWooCommerce() {
        guard ScreenshotScenario.name?.hasPrefix("woocommerce-") == true || ["shopify-import-success", "shopify-import-preview"].contains(ScreenshotScenario.name ?? "") || ScreenshotScenario.commercePreviewEnabled else { return }
        state.products = [
            ("43", "M", "Azul", 3), ("44", "L", "Azul", 0), ("45", "M", "Negro", 7)
        ].map { id, size, color, stock in
            let external = ProductExternal(source: "woocommerce", productId: "42", productTitle: "Playera de algodón",
                variantTitle: "\(size) / \(color)", options: [.init(name: "Talla", value: size), .init(name: "Color", value: color)],
                inventorySource: "woocommerce", available: stock > 0, lastSyncedAt: "2026-12-02T00:00:00Z",
                storeUrl: "https://tutienda.com/tienda", variationId: id, connectionVersion: 1, catalogRevision: 1, taxable: false)
            return Product(id: "woo-\(id)", name: "Playera · \(size) / \(color)", priceCents: 21000, stock: stock,
                           icon: .tshirt48, quickAccess: true, external: external)
        }
        state.products.append(Product(id: "woo-local", name: "Tote local", priceCents: 12000, stock: 4,
                                      icon: .tote48, quickAccess: true, size: "Grande", color: "Natural"))
        persist()
    }
    #endif

    #if DEBUG
    func demoSeedCommerce(provider: String, address: String) {
        guard ScreenshotScenario.commercePreviewEnabled || ["shopify-import-success", "shopify-import-preview"].contains(ScreenshotScenario.name ?? "") else { return }
        // The merchant's own products survive a (re)connection; only previous imports and fixtures are replaced.
        let ownProducts = state.products.filter { $0.external == nil && $0.id != "woo-local" }
        demoSeedWooCommerce()
        let template = state.products[0]
        // Reference: chimchim.club, December 2026. Local fixtures only; stock is simulated.
        let catalog: [(String, Int)] = [
            ("Playera Raccoon Racing Club", 69000), ("Playera Tufty", 45000),
            ("Sobrecamisa El Porky’s", 94900), ("Playera Espadachín", 54900),
            ("Playera Rana Ranchera", 45000), ("Café Morido", 30000),
            ("Print Espadachín", 35000), ("Print Perro Kaiju", 35000),
            ("Vaso Taxi Banana", 21000), ("Bandana Taxi Banana", 64900),
            ("Llavero Taxi Banana", 16000), ("Vaso Drunkzilla", 21000),
            ("Koinobori Neon", 170000), ("Koinobori Spooky", 170000),
            ("Cuadro Hay un Fantasma", 280000), ("Cuadro Frankensoft", 180000),
            ("Cuadro Estambracula", 180000), ("Llavero Tigre Pachón", 16000),
            ("Llavero Drunkzilla", 16000), ("Libreta Don Capi", 22900),
            ("Sticker Don Capi", 3500), ("Sticker Taxi Banana", 3500),
            ("Taza Café Morido", 17000), ("Sticker Raccoon Race", 3500)
        ]
        state.products = catalog.enumerated().flatMap { index, entry -> [Product] in
            let (name, price) = entry
            // Sizes on the other garments are illustrative demo options.
            let options = index < 5 ? ["S", "M", "L", "XL"] : index == 5 ? ["Solo café", "Café + taza"] : [""]
            return options.enumerated().map { variantIndex, option in
                var product = template
                product.id = "demo-commerce-\(index)-\(variantIndex)"
                product.name = name
                product.sortOrder = index * 4 + variantIndex
                product.priceCents = price + (index == 5 && variantIndex == 1 ? 15000 : 0)
                product.stock = 4 + variantIndex * 3
                product.icon = index < 5 ? .tshirt48 : name.hasPrefix("Llavero") ? .key : (name.hasPrefix("Vaso") || name.hasPrefix("Taza") || index == 5) ? .mug : .box
                product.external?.productId = String(100 + index)
                product.external?.variationId = String(1000 + index * 4 + variantIndex)
                product.external?.productTitle = name
                product.external?.variantTitle = option
                product.external?.options = option.isEmpty ? [] : [.init(name: index < 5 ? "Talla" : "Presentación", value: option)]
                return product
            }
        }
        // Mutate a local copy: an optional-chained assignment evaluates its right side inside the write access, so
        // reading `state` there (`state.products[i].id`) is an exclusivity violation that aborts at runtime.
        state.products = state.products.map { product in
            guard var external = product.external else { return product }
            var product = product
            external.source = provider
            external.inventorySource = provider
            if provider == "woocommerce" { external.storeUrl = address }
            else {
                external.shopDomain = address
                external.variantId = external.variationId
                external.inventoryItemId = product.id
                external.locationId = "demo-location"
                external.storeUrl = nil
            }
            product.external = external
            return product
        } + ownProducts
        persist()
    }
    #endif

    // MARK: Product photos (same contract shape as §4.1, but bytes stay on the device)

    func prepareProductPhoto(productId: String, photo: PreparedPhoto) async throws -> PhotoUploadTicket {
        _ = try requireMerchant()
        guard let p = state.products.first(where: { $0.id == productId }) else { throw ServiceError.notFound }
        guard photo.sizeBytes > 0, photo.sizeBytes <= PhotoMIME.maxBytes, PhotoMIME.sniff(photo.data) == photo.mime else {
            throw ServiceError.photoRejected(nil)
        }
        let path = "demo/products/\(p.id)/\(UUID().uuidString.lowercased()).\(photo.mime.fileExtension)"
        return PhotoUploadTicket(bucket: "product-photos", path: path, url: URL(string: "demo://product-photos/\(path)")!,
                                 method: "POST", formField: "file", contentType: photo.mime.rawValue,
                                 maxBytes: PhotoMIME.maxBytes, auth: "user_access_token")
    }

    func uploadProductPhoto(_ ticket: PhotoUploadTicket, photo: PreparedPhoto,
                            progress: @escaping @Sendable (Double) -> Void) async throws {
        _ = try requireMerchant()
        progress(0.5)
        pendingUploads[ticket.path] = photo.data
        progress(1)
    }

    func attachProductPhoto(productId: String, path: String) async throws -> Product {
        _ = try requireMerchant()
        guard let i = state.products.firstIndex(where: { $0.id == productId }) else { throw ServiceError.notFound }
        if state.products[i].photoPath == path { return state.products[i] } // idempotent
        guard path.hasPrefix("demo/products/\(productId)/"), let data = pendingUploads.removeValue(forKey: path) else {
            throw ServiceError.notFound
        }
        photos.save(data, for: productId)
        state.products[i].hasPhoto = true
        state.products[i].photoPath = path
        persist()
        return state.products[i]
    }

    func removeProductPhoto(productId: String) async throws -> Product {
        _ = try requireMerchant()
        guard let i = state.products.firstIndex(where: { $0.id == productId }) else { throw ServiceError.notFound }
        photos.remove(productId)
        state.products[i].hasPhoto = false
        state.products[i].photoPath = nil
        persist()
        return state.products[i]
    }

    func productPhotoData(for product: Product) async throws -> Data? {
        guard product.hasPhoto else { return nil }
        return photos.load(product.id)
    }
}
