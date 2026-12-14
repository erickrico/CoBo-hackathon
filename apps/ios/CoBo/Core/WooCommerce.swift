import Foundation

struct WooCommerceState: Codable, Equatable {
    var commerce: CommerceAuthority? = nil
    var configured = false
    var state = "unconfigured"
    var storeUrl: String?
    var pendingStoreUrl: String?
    var storeName: String?
    var currency: String?
    var lastSyncedAt: Date?
    var importedCount: Int?
    var productCount = 0
    var readyCount: Int?
    var unavailableCount = 0
    var pendingSalesCount = 0
    var errorCode: String?
    var canSell: Bool { state == "connected" && currency == "MXN" && storeUrl != nil }
    var connectionLabel: String {
        switch state {
        case "connected": return "Conectada"
        case "connecting": return "Conectando…"
        case "needs_attention": return "Necesita atención"
        case "unconfigured": return "No disponible"
        default: return "Desconectada"
        }
    }
    var issueMessage: String? {
        guard let errorCode else { return nil }
        return errorCode.lowercased().contains("currency") ? "Tu tienda debe usar MXN para cobrar con CoBo." : "Revisa el acceso y la configuración de tu tienda en WooCommerce. Tus ventas pagadas se conservan."
    }
}

struct WooCommerceSaleSync: Codable, Equatable {
    var state: String
    var orderId: String?
    var errorCode: String?
    var updatedAt: Date?
    var isSynced: Bool { state == "synced" }
    var isSending: Bool { ["queued", "submitting", "order_recorded"].contains(state) }
    var needsConnection: Bool {
        ["woocommerce_reconnect_required", "access_revoked", "connection_required", "disconnected"].contains(errorCode ?? "")
    }
    var accountingRejected: Bool {
        state == "needs_attention" && ["unsupported_paid_accounting", "unsupported_tip_representation", "unsupported_tax_representation", "unsupported_mixed_local_lines"].contains(errorCode ?? "")
    }
    var title: String {
        if isSynced { return "Registrada en WooCommerce" + (orderId.map { " · Pedido #\($0)" } ?? "") }
        return isSending ? "Enviando a WooCommerce" : "WooCommerce · Requiere revisión"
    }
    var detail: String {
        if accountingRejected { return "Requiere revisión · no se envió a tu tienda." }
        if state == "unknown" { return "No sabemos si tu tienda registró el pedido. Revisa el estado antes de hacer cambios." }
        if isSending { return "El pago está recibido. Estamos confirmando el registro en tu tienda." }
        return "El registro de esta venta necesita revisión. Revisa el estado en WooCommerce antes de hacer cambios."
    }
}

enum WooCommerceURL {
    /// Local format validation only. DNS, SSRF and redirects are validated by the backend.
    static func normalize(_ input: String) throws -> String {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let raw = value.contains("://") ? value : "https://" + value
        guard !value.isEmpty, !value.contains(where: { $0.isWhitespace }),
              var parts = URLComponents(string: raw), parts.scheme?.lowercased() == "https",
              let host = parts.host?.lowercased(), host.contains("."), !host.hasSuffix("."),
              !host.contains(":"), host != "localhost", !host.hasSuffix(".local"),
              !host.split(separator: ".").allSatisfy({ Int($0) != nil }),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.port == nil || parts.port == 443,
              !parts.path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) else {
            throw ServiceError.validation("Escribe la dirección completa, por ejemplo tutienda.com.")
        }
        parts.scheme = "https"; parts.host = host; parts.port = nil
        while parts.path.hasSuffix("/") { parts.path.removeLast() }
        guard let url = parts.url else { throw ServiceError.validation("Revisa la dirección de tu tienda.") }
        return url.absoluteString
    }
}

protocol WooCommerceServicing {
    func woocommerceStatus() async throws -> WooCommerceState
    func woocommerceConnect(storeUrl: String) async throws -> ShopifyAuthorization
    func woocommerceRefresh() async throws -> WooCommerceState
    func woocommerceDisconnect() async throws -> WooCommerceState
}
