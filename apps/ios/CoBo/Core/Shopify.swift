import Foundation

enum ShopifyDomain {
    /// Only the store hostname belongs in the connection request, never a pasted path or query.
    static func normalize(_ input: String) -> String? {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let store = #/(?:https?://)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com)(?:[/?#][^\s\\]*)?/#.ignoresCase()
        guard let match = value.wholeMatch(of: store), match.1.utf8.allSatisfy({ $0 < 128 }) else { return nil }
        return match.1.lowercased()
    }
}

/// Additive wire contract: docs/contracts/shopify-connected-pos.md. Unknown states fail closed.
struct ShopifyState: Codable, Equatable {
    struct Location: Codable, Equatable { var id: String; var name: String }
    var commerce: CommerceAuthority? = nil
    var configured = false
    var state = "unconfigured"
    var shopDomain: String?
    var pendingShopDomain: String?
    var shopName: String?
    var location: Location?
    var currency: String?
    var lastSyncedAt: Date?
    var productCount = 0
    var pendingSalesCount = 0
    var errorCode: String?
    var canSell: Bool { state == "connected" && currency == "MXN" && location != nil }
    var issueMessage: String? {
        guard let errorCode else { return nil }
        let code = errorCode.lowercased()
        if code.contains("currency") { return "Tu tienda debe usar MXN para cobrar con CoBo." }
        if code.contains("location") { return "Revisa la ubicación principal en Shopify: debe estar activa y permitir administrar existencias. No elegimos otra ubicación." }
        return "Revisa la conexión y la configuración de tu tienda en Shopify. Después, actualiza el catálogo."
    }
    var connectionLabel: String {
        switch state {
        case "connected": return "Conectada"
        case "connecting": return "Conectando…"
        case "needs_attention": return "Necesita atención"
        case "unconfigured": return "No disponible"
        default: return "Desconectada"
        }
    }
}

struct ProductExternal: Codable, Equatable, Hashable {
    struct Option: Codable, Equatable, Hashable { var name: String; var value: String }
    var source: String
    var shopDomain: String?
    var productId: String
    var variantId: String?
    var inventoryItemId: String?
    var locationId: String?
    var productTitle: String
    var variantTitle: String
    var options: [Option]
    var photoUrl: String?
    var inventorySource: String
    var available: Bool
    var lastSyncedAt: String
    var storeUrl: String? = nil
    var variationId: String? = nil
    var connectionVersion: Int? = nil
    var catalogRevision: Int? = nil
    var taxable: Bool? = nil
}

// Source compatibility for existing Shopify fixtures and callers; wire keys are unchanged.
typealias ShopifyExternal = ProductExternal

struct ShopifySaleSync: Codable, Equatable {
    var state: String
    var orderId: String?
    var errorCode: String?
    var updatedAt: Date?
    var isSynced: Bool { state == "synced" }
    var needsAttention: Bool { state == "needs_attention" || state == "unknown" }
    var needsConnection: Bool {
        guard needsAttention, let code = errorCode?.lowercased() else { return false }
        return ["disconnected", "shop_disconnected", "connection_required", "access_revoked", "token_expired", "shopify_disconnected", "shopify_reconnect_required"].contains(code)
    }
    var attentionMessage: String {
        if ["unsupported_tip_representation", "tax_details_required", "unsupported_tax_representation", "unsupported_mixed_local_lines"].contains(errorCode ?? "") {
            return "Esta venta incluye datos que Shopify no puede registrar automáticamente. Revisa esta venta en Shopify."
        }
        return "El registro necesita revisión. Comprueba el estado de esta venta en Shopify antes de realizar cambios."
    }
    var title: String {
        isSynced ? "Venta registrada en Shopify" : needsAttention ? "Shopify · Necesita atención" : "Enviando a Shopify"
    }
}

extension Product {
    var isShopifyManaged: Bool { external?.source == "shopify" }
    var isWooCommerceManaged: Bool { external?.source == "woocommerce" }
    var isImported: Bool { external != nil }
    var providerName: String { isWooCommerceManaged ? "WooCommerce" : isShopifyManaged ? "Shopify" : "tu tienda" }
    var displayTitle: String { external?.productTitle ?? name }
    var variantLabel: String {
        external?.options.map { "\($0.name): \($0.value)" }.joined(separator: " · ")
            ?? [size.map { "Talla: \($0)" }, color.map { "Color: \($0)" }].compactMap { $0 }.joined(separator: " · ")
    }
    var catalogGroupID: String { external.map { "\($0.source)|\($0.storeUrl ?? $0.shopDomain ?? "")|\($0.productId)" } ?? id }
    static func groupedForCaja(_ products: [Product]) -> [Product] {
        var seen = Set<String>()
        return products.filter { seen.insert($0.catalogGroupID).inserted }
    }
}

struct ShopifyStockChange: Error, LocalizedError {
    let products: [Product]
    var errorDescription: String? { "Las existencias cambiaron antes de cobrar. Revisa o quita los productos del carrito." }
}

protocol ShopifyServicing {
    func shopifyStatus() async throws -> ShopifyState
    func shopifyConnect(shopDomain: String) async throws -> ShopifyAuthorization
    func shopifyRefresh() async throws -> ShopifyState
    func shopifyDisconnect() async throws -> ShopifyState
}

struct ShopifyAuthorization: Decodable {
    let authorizeUrl: URL
    let callbackUrl: URL
    /// No redirect value is ever interpreted as connection, payment, or synchronization success.
    static func validCallback(_ returned: URL, expected: URL) -> Bool {
        returned.scheme == "https" && returned.host == expected.host && returned.path == expected.path
            && returned.port == expected.port && returned.user == nil && returned.password == nil && returned.fragment == nil
    }
}

/// Preserve the exact server reason in memory; expose only known categories in UI/diagnostics.
struct CommerceDisconnectBlock: Equatable {
    enum Category: Int { case unknown = 1, pendingSalesSync = 2, pendingCheckout = 3 }
    let reason: String?
    var serverMessage: String? = nil
    var category: Category {
        switch reason {
        case "pending_sales_sync": return .pendingSalesSync
        case "pending_checkout": return .pendingCheckout
        default: return .unknown
        }
    }
    var message: String {
        if let serverMessage, !serverMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return serverMessage }
        switch category {
        case .pendingSalesSync:
            return "Hay ventas pendientes de sincronizar con la tienda. Esto es distinto de los cobros pendientes de pago. No vuelvas a cobrar al cliente; revisa el estado de la sincronización antes de desconectar."
        case .pendingCheckout:
            return "El servidor todavía está verificando cobros. Puede incluir cobros vencidos o cancelados que ya no aparecen como pendientes. No vuelvas a cobrar al cliente; revisa el estado antes de desconectar."
        case .unknown:
            return "El servidor no permite desconectar la tienda todavía y no indicó un motivo reconocido. Revisa el estado de la conexión antes de volver a intentar."
        }
    }
}

/// Additive AWS handoff contract. Missing activeProvider is unknown, never a release.
struct CommerceAuthority: Codable, Equatable {
    var activeProvider: String?
    var canSwitchProvider: Bool
    var disconnectBlockedReason: String?
    struct DisconnectBlocker: Codable, Equatable { var message: String }
    var disconnectBlocker: DisconnectBlocker?
    var providerWasReported: Bool

    enum CodingKeys: String, CodingKey { case activeProvider, canSwitchProvider, disconnectBlockedReason, disconnectBlocker }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        providerWasReported = c.contains(.activeProvider)
        activeProvider = try c.decodeIfPresent(String.self, forKey: .activeProvider)
        canSwitchProvider = try c.decodeIfPresent(Bool.self, forKey: .canSwitchProvider) ?? false
        disconnectBlockedReason = try c.decodeIfPresent(String.self, forKey: .disconnectBlockedReason)
        disconnectBlocker = try c.decodeIfPresent(DisconnectBlocker.self, forKey: .disconnectBlocker)
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if providerWasReported { try c.encode(activeProvider, forKey: .activeProvider) }
        try c.encode(canSwitchProvider, forKey: .canSwitchProvider)
        try c.encodeIfPresent(disconnectBlockedReason, forKey: .disconnectBlockedReason)
        try c.encodeIfPresent(disconnectBlocker, forKey: .disconnectBlocker)
    }
    var blockedMessage: String? {
        disconnectBlockedReason.map { CommerceDisconnectBlock(reason: $0, serverMessage: disconnectBlocker?.message).message }
    }
    var released: Bool { providerWasReported && activeProvider == nil && canSwitchProvider && disconnectBlockedReason == nil }
}
