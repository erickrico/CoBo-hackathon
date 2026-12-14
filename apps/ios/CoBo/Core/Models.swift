import Foundation

enum BankAccountStatus: String, Codable, Equatable {
    case pending = "PENDING", processing = "PROCESSING", active = "ACTIVE", error = "ERROR"
    case rejected = "REJECTED", submissionUnknown = "SUBMISSION_UNKNOWN"

    /// Pey sends mixed casing in some payloads; normalize.
    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self).uppercased()
        self = BankAccountStatus(rawValue: raw) ?? .pending
    }
}

/// Server-derived onboarding state (contracts/cobo-api.md §3). Authoritative over local guesses.
enum ActivationState: String, Codable, Equatable {
    case needsProfile = "needs_profile", needsBankAccount = "needs_bank_account"
    case submissionUnknown = "submission_unknown", pending, processing, active, error

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self).lowercased()
        self = ActivationState(rawValue: raw) ?? .pending
    }
}

enum AccountEntity: String, Codable, CaseIterable, Identifiable {
    case person = "PERSON", business = "BUSINESS"
    var id: String { rawValue }
    var label: String { self == .person ? "Persona" : "Empresa" }
    var holderLabel: String { self == .person ? "Nombre completo del titular" : "Razón social" }
}

struct BankAccount: Codable, Equatable {
    var id: String
    var status: BankAccountStatus
    var holderName: String
    var entity: AccountEntity
    var clabeLast4: String
    var errorMessage: String?
    /// Server flag (contract §9): this account lives in the backend's demo provider (`PEY_MODE=demo`). Never real money.
    var isDemo: Bool = false
}

/// `merchant-me.capabilities`: what the backend really supports this wave. Every field is optional on the wire,
/// so an older backend decodes to the conservative defaults (nothing email-dependent, no demo claims).
struct Capabilities: Codable, Equatable {
    var phoneOtp = false
    var webhooks = false
    var pushDelivery = false
    var cancelCharge = false
    var emailPasswordAuth = false
    /// Volcano Auth really delivers mail (SMTP). Gates every "we sent you an email" claim.
    var emailDelivery = false
    var emailVerification = false
    var passwordReset = false
    var emailChange = false
    var accountDeletion = false
    /// `demo-controls` is callable (backend PEY_MODE=demo).
    var merchantPeyAvailable = false
    var merchantPeyConnected = false
    var demoControls = false
    /// "demo" when the backend runs PEY_MODE=demo (simulated provider), "live" for real Pey, nil when unknown.
    var paymentMode: String? = nil
    /// Raw `providerEnvironment` (contract "Provider environment"), lowercased. nil = absent (deployed v0.5 backends).
    /// Sandbox reports `paymentMode: "live"`, so only this field says whether money can be real.
    var providerEnvironment: String? = nil

    /// The recognized environment; nil when absent OR unrecognized. Never inferred from `paymentMode`.
    var environment: ProviderEnvironment? { providerEnvironment.flatMap(ProviderEnvironment.init(rawValue:)) }
    /// Real money only when the server says live AND production (contract). Everything else is never money.
    var isRealMoney: Bool { paymentMode == "live" && environment == .production }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func flag(_ k: CodingKeys) -> Bool { ((try? c.decodeIfPresent(Bool.self, forKey: k)) ?? nil) ?? false }
        phoneOtp = flag(.phoneOtp); webhooks = flag(.webhooks); pushDelivery = flag(.pushDelivery)
        cancelCharge = flag(.cancelCharge); emailPasswordAuth = flag(.emailPasswordAuth)
        emailDelivery = flag(.emailDelivery); emailVerification = flag(.emailVerification)
        passwordReset = flag(.passwordReset); emailChange = flag(.emailChange); accountDeletion = flag(.accountDeletion)
        merchantPeyAvailable = flag(.merchantPeyAvailable)
        merchantPeyConnected = flag(.merchantPeyConnected)
        demoControls = flag(.demoControls)
        paymentMode = ((try? c.decodeIfPresent(String.self, forKey: .paymentMode)) ?? nil)?.lowercased()
        // A non-string value is kept as an unrecognized marker so it can never pass as "absent" (legacy demo).
        if c.contains(.providerEnvironment) {
            let raw = (try? c.decodeIfPresent(String.self, forKey: .providerEnvironment)) ?? nil
            providerEnvironment = raw?.lowercased() ?? "invalid"
        }
    }
}

/// `capabilities.providerEnvironment` values the app recognizes. Anything else is unknown.
enum ProviderEnvironment: String, Equatable { case demo, sandbox, production, unconfigured }

/// `merchant-me.activation.recovery` (contract v0.5 §3.1): the server's authoritative answer about what the app
/// may offer. Never inferred from the status. Missing (older backend) = nothing allowed beyond the first submit.
struct ActivationRecovery: Codable, Equatable {
    var canResubmit = false
    /// false after ERROR: a correction must use a DIFFERENT CLABE (server answers 409 clabe_already_registered).
    var sameClabeAllowed = false
    var canCorrect = false
    /// "polling", "activation_webhook_only" or "none". Copy never promises automatic resolution for "none".
    var autoResolution = "none"
    var manualReconciliation = false
    var reason: String? = nil

    init(canResubmit: Bool = false, canCorrect: Bool = false, autoResolution: String = "none",
         manualReconciliation: Bool = false, reason: String? = nil) {
        self.canResubmit = canResubmit; self.canCorrect = canCorrect; self.autoResolution = autoResolution
        self.manualReconciliation = manualReconciliation; self.reason = reason
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func flag(_ k: CodingKeys) -> Bool { ((try? c.decodeIfPresent(Bool.self, forKey: k)) ?? nil) ?? false }
        canResubmit = flag(.canResubmit); canCorrect = flag(.canCorrect); manualReconciliation = flag(.manualReconciliation)
        sameClabeAllowed = flag(.sameClabeAllowed)
        autoResolution = ((try? c.decodeIfPresent(String.self, forKey: .autoResolution)) ?? nil) ?? "none"
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? nil
    }
}

/// Additive server gate. Product eligibility never overrides operational release restrictions.
struct MerchantActivationAccess: Codable, Equatable {
    var paymentsEligible: Bool
    var registrationEnabled: Bool
    var paymentsEnabled: Bool
    var publicProductionEnabled: Bool
    var operationReason: String
}

struct Merchant: Codable, Equatable {
    var id: String
    var name: String
    var businessName: String
    /// Legacy contact number (v0.4 accounts). PEY bank registration needs only alias, name, CLABE and entity, so new
    /// accounts never collect it; when present it is preserved server-side and only displayed.
    var phone: String? = nil
    var email: String
    var emailVerified: Bool
    var bankAccount: BankAccount?
    var activation: ActivationState
    /// Server-authoritative switch. Client UI mirrors it but the server must also reject charges.
    var paymentsEnabled: Bool
    var activationErrorMessage: String? = nil
    var capabilities = Capabilities()
    /// v0.5 recovery hints; nil from older backends (fail closed: no correction, no resubmit beyond first).
    var recovery: ActivationRecovery? = nil
    /// v0.5 `refreshAfterSeconds`: re-read `merchant-me` after this long while in review / unknown.
    var refreshAfterSeconds: Int? = nil
    var activationAccess: MerchantActivationAccess? = nil
    /// v0.6 `merchant.settings.tipsEnabled` (propinas). Optional so older stores/backends decode; nil = off.
    var tipsEnabled: Bool? = nil

    var tipsOn: Bool { tipsEnabled ?? false }

    var initials: String {
        let parts = name.split(separator: " ").prefix(2)
        let s = parts.compactMap { $0.first }.map(String.init).joined()
        return s.isEmpty ? "?" : s.uppercased()
    }
    var firstName: String { name.split(separator: " ").first.map(String.init) ?? name }
}

struct SignupProfile: Codable, Equatable {
    var name: String
    var businessName: String
    var email: String
}

struct AuthSession: Codable, Equatable {
    var accessToken: String
    var refreshToken: String?
    var expiresAt: Date?

    /// True when the access token is expired or about to be (refresh proactively, contract §2).
    func needsRefresh(now: Date = Date(), leeway: TimeInterval = 60) -> Bool {
        guard let expiresAt else { return false }
        return expiresAt.timeIntervalSince(now) <= leeway
    }
}

/// How a service signs merchants in. Both the local demo and live use email + password (Volcano Auth has no
/// phone/SMS method, contract §2); social providers are layered on top only when really configured.
enum AuthMethod: Equatable { case emailPassword, unavailable }

/// Social sign-in providers (Onboarding v2, Paper p-7-2). A provider is offered only when it is configured end to
/// end (build setting + https callback + a live authorize preflight); nothing is advertised speculatively.
enum SocialProvider: String, CaseIterable, Codable, Identifiable {
    case google, apple
    var id: String { rawValue }
    var buttonTitle: String { self == .google ? "Continuar con Google" : "Continuar con Apple" }
    var displayName: String { self == .google ? "Google" : "Apple" }
}

/// The outcome of a provider sign-in: a normal Volcano session plus whatever name the provider shared.
/// The name is a display name only. It is never used as proof of bank-account ownership.
struct SocialSignIn: Equatable {
    var user: AuthUser
    var provider: SocialProvider
}

/// Volcano `GET /auth/password-policy` (SDK 2.3.0 `AuthPasswordPolicy`). The server stays authoritative:
/// it also rejects known-compromised passwords, which the app cannot check.
struct PasswordPolicy: Codable, Equatable {
    var minLength: Int
    var maxLength: Int
    var requireUppercase = false
    var requireLowercase = false
    var requireNumbers = false
    var requireSpecialChars = false
    var compromisedPasswordsRejected = true

    enum CodingKeys: String, CodingKey {
        case minLength = "effective_min_length", maxLength = "max_length"
        case requireUppercase = "require_uppercase", requireLowercase = "require_lowercase"
        case requireNumbers = "require_numbers", requireSpecialChars = "require_special_chars"
        case compromisedPasswordsRejected = "compromised_passwords_rejected"
    }

    init(minLength: Int, maxLength: Int, requireUppercase: Bool = false, requireLowercase: Bool = false,
         requireNumbers: Bool = false, requireSpecialChars: Bool = false, compromisedPasswordsRejected: Bool = true) {
        self.minLength = minLength; self.maxLength = maxLength
        self.requireUppercase = requireUppercase; self.requireLowercase = requireLowercase
        self.requireNumbers = requireNumbers; self.requireSpecialChars = requireSpecialChars
        self.compromisedPasswordsRejected = compromisedPasswordsRejected
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        minLength = try c.decode(Int.self, forKey: .minLength)
        maxLength = try c.decode(Int.self, forKey: .maxLength)
        requireUppercase = try c.decodeIfPresent(Bool.self, forKey: .requireUppercase) ?? false
        requireLowercase = try c.decodeIfPresent(Bool.self, forKey: .requireLowercase) ?? false
        requireNumbers = try c.decodeIfPresent(Bool.self, forKey: .requireNumbers) ?? false
        requireSpecialChars = try c.decodeIfPresent(Bool.self, forKey: .requireSpecialChars) ?? false
        compromisedPasswordsRejected = try c.decodeIfPresent(Bool.self, forKey: .compromisedPasswordsRejected) ?? true
    }

    /// Volcano's documented floor (contract §2), used only until the live policy has been read.
    static let volcanoDefault = PasswordPolicy(minLength: 15, maxLength: 128)

    /// Volcano counts Unicode characters after NFC normalization.
    static func length(_ password: String) -> Int { password.precomposedStringWithCanonicalMapping.unicodeScalars.count }

    /// First problem in es-MX, or nil. Compromised-password screening happens on the server only.
    func problem(_ password: String) -> String? {
        let n = Self.length(password)
        if n < minLength { return "Usa al menos \(minLength) caracteres." }
        if n > maxLength { return "Usa como máximo \(maxLength) caracteres." }
        let scalars = password.unicodeScalars
        if requireUppercase, !scalars.contains(where: { ("A"..."Z").contains($0) }) { return "Incluye una letra mayúscula (A-Z)." }
        if requireLowercase, !scalars.contains(where: { ("a"..."z").contains($0) }) { return "Incluye una letra minúscula (a-z)." }
        if requireNumbers, !scalars.contains(where: { ("0"..."9").contains($0) }) { return "Incluye un número (0-9)." }
        if requireSpecialChars, !scalars.contains(where: { $0.isASCII && $0.properties.isPatternSyntax }) { return "Incluye un símbolo, como ! o #." }
        return nil
    }

    /// Helper line shown under the password field.
    var hint: String {
        var parts = ["Mínimo \(minLength) caracteres"]
        if requireUppercase { parts.append("una mayúscula") }
        if requireLowercase { parts.append("una minúscula") }
        if requireNumbers { parts.append("un número") }
        if requireSpecialChars { parts.append("un símbolo") }
        var s = parts.joined(separator: ", ") + "."
        if compromisedPasswordsRejected { s += " No uses contraseñas comunes o filtradas." }
        return s
    }
}

/// Volcano `AuthUser` (subset). `emailConfirmed` is the only source of email verification (contract §2).
struct AuthUser: Codable, Equatable {
    var id: String
    var email: String
    var emailConfirmed: Bool
    /// Name shared by a social provider (Google profile / Apple first authorization), if any. Display only.
    var displayName: String? = nil
    /// Apple "Hide My Email" relay address: valid for sign-in, never a reliable channel for bank notices.
    var isPrivateRelayEmail: Bool { email.lowercased().hasSuffix("@privaterelay.appleid.com") }
}

enum SignUpOutcome: Equatable {
    /// Signed in right away (project does not require email confirmation).
    case signedIn(AuthUser)
    /// Project requires confirmation: no session until the merchant opens the email link and signs in.
    case confirmationRequired
}

enum ProductIcon: String, Codable, CaseIterable, Identifiable {
    case shirt, pants, sock, cap, taco, drink, bread, cutlery, bag, mug, key, box
    case tshirt48, tote48, hat48, jacket48
    var id: String { rawValue }
    /// Exact Paper glyphs (design/assets/icons). 48-viewBox tile drawings are seed-only, never in the picker.
    var assetName: String {
        switch self {
        case .shirt: return "icon-product-ropa-playera"
        case .pants: return "icon-product-ropa-pantalon"
        case .sock: return "icon-product-ropa-calcetin"
        case .cap: return "icon-product-ropa-gorra"
        case .taco: return "icon-product-comida-taco"
        case .drink: return "icon-product-comida-bebida"
        case .bread: return "icon-product-comida-pan"
        case .cutlery: return "icon-product-comida-cubiertos"
        case .bag: return "icon-product-merch-bolsa"
        case .mug: return "icon-product-merch-taza"
        case .key: return "icon-product-merch-llavero"
        case .box: return "icon-product-merch-box"
        case .tshirt48: return "icon-tile-playera"
        case .tote48: return "icon-tile-tote"
        case .hat48: return "icon-tile-gorra"
        case .jacket48: return "icon-tile-chamarra"
        }
    }

    /// Unknown keys from the server render as the default box icon (spec §4-06).
    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ProductIcon(rawValue: raw) ?? .box
    }


    static let pickerCategories: [(title: String, icons: [ProductIcon])] = [
        ("Ropa", [.shirt, .pants, .sock, .cap]),
        ("Comida", [.taco, .drink, .bread, .cutlery]),
        ("Merch", [.bag, .mug, .key, .box]),
    ]

    var categoryAndName: String {
        switch self {
        case .shirt, .tshirt48: return "Ropa · Playera"
        case .pants: return "Ropa · Pantalón"
        case .sock: return "Ropa · Calcetines"
        case .cap, .hat48: return "Ropa · Gorra"
        case .jacket48: return "Ropa · Chamarra"
        case .taco: return "Comida · Taco"
        case .drink: return "Comida · Bebida"
        case .bread: return "Comida · Panadería"
        case .cutlery: return "Comida · Platillo"
        case .bag, .tote48: return "Merch · Bolsa"
        case .mug: return "Merch · Taza"
        case .key: return "Merch · Llavero"
        case .box: return "Merch · Caja"
        }
    }
}

struct Product: Codable, Equatable, Identifiable, Hashable {
    var id: String
    var name: String
    var priceCents: Int
    /// nil = stock not tracked.
    var stock: Int?
    var icon: ProductIcon
    var quickAccess: Bool
    var hasPhoto: Bool = false
    var photoPath: String? = nil
    var sortOrder: Int = 0
    var categoryId: String? = nil
    /// v0.8: hidden from Caja, still in the inventory. nil = the server does not report it (hiding unavailable).
    var hidden: Bool? = nil
    var isHidden: Bool { hidden ?? false }
    var external: ProductExternal? = nil
    /// Optional descriptive values for this local row; price and stock still belong to this product.
    var size: String? = nil
    var color: String? = nil
}

enum ProductAttribute {
    static func normalized(_ value: String) -> String {
        value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
    static func problem(_ value: String) -> String? {
        if value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) {
            return "Usa texto sin saltos de línea ni caracteres de control."
        }
        return normalized(value).unicodeScalars.count > 40 ? "Usa hasta 40 caracteres." : nil
    }
}

struct ProductDraft: Equatable {
    var name: String = ""
    var priceText: String = ""
    var stockText: String = ""
    var icon: ProductIcon = .box
    var quickAccess: Bool = true
    /// What to do with the photo on save (applied through the photo calls, after the product is saved).
    var photoChange: PhotoChange = .keep
    var categoryId: String? = nil
    /// Omission preserves assignment for older clients and quick-access-only edits.
    var categoryChanged = false
    /// v0.8 visibility; nil omits it so a save never un-hides a product by accident.
    var hidden: Bool? = nil
    var size = ""
    var color = ""
    var attributesChanged = false

    /// The editable fields of a saved product (no photo change, category and visibility untouched).
    init(_ p: Product) {
        self.init(name: p.name, priceText: Money.full(p.priceCents).replacingOccurrences(of: "$", with: ""),
                  stockText: p.stock.map(String.init) ?? "", icon: p.icon, quickAccess: p.quickAccess)
        size = p.size ?? ""; color = p.color ?? ""
    }

    init(name: String = "", priceText: String = "", stockText: String = "", icon: ProductIcon = .box,
         quickAccess: Bool = true, photoChange: PhotoChange = .keep) {
        self.name = name; self.priceText = priceText; self.stockText = stockText
        self.icon = icon; self.quickAccess = quickAccess; self.photoChange = photoChange
    }

    var priceCents: Int? { Money.parse(priceText) }
    var stock: Int? { stockText.isEmpty ? nil : Int(stockText.filter(\.isNumber)) }
    var sizeError: String? { ProductAttribute.problem(size) }
    var colorError: String? { ProductAttribute.problem(color) }
    var isValid: Bool {
        !name.trimmingCharacters(in: .whitespaces).isEmpty && (priceCents ?? 0) > 0 && sizeError == nil && colorError == nil
    }
}

/// contracts/cobo-api.md §5. `cancelled` is a LOCAL CoBo cancellation (pending-payments contract): Pey has no QR
/// revoke, so a saved QR may still be paid and then the sale turns `paid` with `paid_after_cancel`.
enum SaleStatus: String, Codable, Equatable {
    case creating, awaitingPayment = "awaiting_payment", paid, expired, cancelled
    case creationFailed = "creation_failed", creationUnknown = "creation_unknown"

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self).lowercased()
        self = SaleStatus(rawValue: raw) ?? .creationUnknown
    }

    /// Polling continues while the server may still change the status.
    var isPollable: Bool { self == .creating || self == .awaitingPayment || self == .expired }
    var isTerminalFailure: Bool { self == .creationFailed }
}

enum SaleSource: String, Codable { case quick, items = "itemized" }

/// Snapshot of the price at sale creation. Later product price edits never change this.
struct SaleItem: Codable, Equatable, Hashable {
    var productId: String
    var name: String
    var unitPriceCents: Int
    var quantity: Int
    var categorySnapshotVersion: Int? = nil
    var categoryId: String? = nil
    var categoryName: String? = nil
    var categoryIcon: ProductIcon? = nil
    var external: ProductExternal? = nil
    var size: String? = nil
    var color: String? = nil
    var displayName: String {
        [name, size.map { "Talla \($0)" }, color].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// The client never sees Pey QR ids or transaction ids (they are different things; the server owns both).
struct ChargeQR: Codable, Equatable {
    var qrString: String?
    var expiresAt: Date?
}

struct Sale: Codable, Equatable, Identifiable {
    var id: String
    /// Per-merchant sequence for "Venta #025". Optional until the backend provides it.
    var number: Int?
    var totalCents: Int
    var status: SaleStatus
    var source: SaleSource
    var concept: String?
    var items: [SaleItem]
    var qr: ChargeQR?
    var createdAt: Date
    var paidAt: Date?
    var paymentIssues: [String] = []
    /// True only for the deterministic demo service. UI must label these as simulated.
    var isDemo: Bool = false
    /// v0.6 server snapshot (contract §5.1). Optional so pre-v0.6 sales and demo stores decode as "no tip".
    /// `totalCents` stays the QR amount = subtotal + tip.
    var subtotalCents: Int? = nil
    var tipCents: Int? = nil
    /// "none" | "percent" | "amount".
    var tipMode: String? = nil
    /// Percent tips only: 1500 = 15 %.
    var tipBasisPoints: Int? = nil
    /// Report-only attribution; sale total and tip always remain full transaction facts.
    var categorySubtotalCents: Int? = nil
    var categoryAttributionComplete: Bool? = nil
    /// Set once by `sales-cancel`; kept if a late verified payment later turns the sale paid.
    var cancelledAt: Date? = nil
    var shopifySync: ShopifySaleSync? = nil
    var woocommerceSync: WooCommerceSaleSync? = nil

    var tipAmountCents: Int { tipCents ?? 0 }
    var subtotalAmountCents: Int { subtotalCents ?? (totalCents - tipAmountCents) }
    var hasTip: Bool { tipAmountCents > 0 }

    var numberLabel: String {
        if let number { return String(format: "Venta #%03d", number) }
        return "Venta #" + String(id.replacingOccurrences(of: "-", with: "").suffix(3)).uppercased()
    }
    var itemCount: Int { items.reduce(0) { $0 + $1.quantity } }
    /// Verified payment that arrived after a local cancellation: still Pagado, with a secondary note.
    var paidAfterCancel: Bool { paymentIssues.contains("paid_after_cancel") }
}

/// A server-issued link for an existing charge. Kept separate from the nonpayable demo preview.
struct PaymentShareLink: Equatable {
    let saleId: String
    let url: URL
    let expiresAt: Date

    static func isPayable(_ sale: Sale, now: Date) -> Bool {
        !sale.isDemo && sale.status == .awaitingPayment && sale.qr?.qrString?.isEmpty == false
            && (sale.qr?.expiresAt.map { $0 > now } ?? false)
    }

    func isUsable(for sale: Sale, now: Date) -> Bool {
        saleId == sale.id && expiresAt > now && Self.isPayable(sale, now: now)
            && (sale.qr?.expiresAt.map { expiresAt <= $0 } ?? false)
    }
}

struct SaleRequest: Codable, Equatable {
    /// Generated once per charge attempt and reused on retry so an ambiguous create never yields two QRs.
    var idempotencyKey: String
    var items: [SaleItem]
    var amountCents: Int?
    var concept: String?
    /// v0.6 tip (nil = "Sin propina" or tips off; never sent then, so retries match pre-v0.6 requests).
    var tip: TipWire? = nil

    var source: SaleSource { items.isEmpty ? .quick : .items }
}

struct Cart: Equatable {
    private(set) var quantities: [String: Int] = [:]

    var isEmpty: Bool { quantities.isEmpty }
    var count: Int { quantities.values.reduce(0, +) }
    func quantity(of id: String) -> Int { quantities[id] ?? 0 }

    /// Returns false when blocked by tracked stock, so the UI can warn instead of tick.
    @discardableResult
    mutating func add(_ p: Product) -> Bool {
        let next = quantity(of: p.id) + 1
        if let stock = p.stock, next > stock { return false }
        quantities[p.id] = next
        return true
    }

    mutating func remove(_ p: Product) {
        let next = quantity(of: p.id) - 1
        quantities[p.id] = next > 0 ? next : nil
    }

    mutating func clear() { quantities = [:] }

    func total(in products: [Product]) -> Int {
        products.reduce(0) { $0 + $1.priceCents * quantity(of: $1.id) }
    }

    /// Snapshot with current prices; the server re-snapshots authoritatively.
    func items(in products: [Product]) -> [SaleItem] {
        products.compactMap { p in
            let q = quantity(of: p.id)
            return q > 0 ? SaleItem(productId: p.id, name: p.name, unitPriceCents: p.priceCents, quantity: q, external: p.external, size: p.size, color: p.color) : nil
        }
    }

    /// Drop lines for products that no longer exist.
    mutating func prune(to products: [Product]) {
        let ids = Set(products.map(\.id))
        quantities = quantities.filter { ids.contains($0.key) }
    }
}
