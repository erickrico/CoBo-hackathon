import Foundation

// Asynchronous pending payments (docs/contracts/pending-payments.md v1, docs/design/pending-payments-ios.md).
// A shared QR keeps living on the server after the merchant returns to Caja. These types only describe what the
// server last reported; nothing here marks a sale paid, celebrates, or touches the current cart.

/// `sales-pending` response (contract §3). `open`: creating / awaiting_payment / creation_unknown.
/// `recent`: paid or expired within the window, or any sale with payment issues.
struct PendingSnapshot: Equatable {
    var open: [Sale] = []
    var recent: [Sale] = []
    var serverTime: Date?
}

/// What a pending row says (contract §3 "Display mapping"). Never "Enviado": a share sheet proves nothing.
enum PendingDisplayState: Equatable {
    case pending, paid, expired, review

    static func of(_ sale: Sale, now: Date) -> PendingDisplayState {
        // A verified payment after a local cancel stays Pagado (the note lives in the sale detail).
        if sale.paymentIssues.contains(where: { $0 != "paid_after_cancel" }) { return .review }
        switch sale.status {
        case .paid: return .paid
        case .expired, .creationFailed, .cancelled: return .expired
        case .creating, .creationUnknown: return .review
        case .awaitingPayment:
            if let exp = sale.qr?.expiresAt, exp <= now { return .expired }
            return .pending
        }
    }

    var title: String {
        switch self {
        case .pending: return "Pendiente"
        case .paid: return "Pagado"
        case .expired: return "Vencido"
        case .review: return "En revisión"
        }
    }

    /// Counted by the Caja clock: still payable, or unresolved and needing the merchant's attention.
    var needsAttention: Bool { self == .pending || self == .review }
}

enum PendingPayments {
    /// Open rows the clock counts. `.paid`-with-issues stays in Recientes (it is settled; Ventas explains it).
    static func attention(_ open: [Sale], now: Date) -> [Sale] {
        open.filter { $0.status != .paid && PendingDisplayState.of($0, now: now).needsAttention }
    }

    /// The badge is discreet: the exact number up to 9, then "9+".
    static func badge(_ count: Int) -> String? { count <= 0 ? nil : count > 9 ? "9+" : "\(count)" }

    /// Merges one authoritative sale read into the snapshot. A sale that left the open set moves to `recent`
    /// (so the list can show it turning Pagado/Vencido in place), never silently disappears.
    static func merge(_ sale: Sale, into snapshot: inout PendingSnapshot) {
        let isOpen = sale.status == .creating || sale.status == .awaitingPayment || sale.status == .creationUnknown
        let wasTracked = snapshot.open.contains { $0.id == sale.id } || snapshot.recent.contains { $0.id == sale.id }
        snapshot.open.removeAll { $0.id == sale.id }
        snapshot.recent.removeAll { $0.id == sale.id }
        if isOpen { snapshot.open.insert(sale, at: 0); sortNewestFirst(&snapshot.open) }
        else if wasTracked { snapshot.recent.insert(sale, at: 0); sortNewestFirst(&snapshot.recent) }
    }

    static func sortNewestFirst(_ sales: inout [Sale]) { sales.sort { $0.createdAt > $1.createdAt } }
}

/// `devices-register` additive `push` block (contract §2). Registration success alone never means delivery.
struct PushRegistration: Equatable, Decodable {
    var configured: Bool
    var environmentAccepted: Bool
    var deliverable: Bool { configured && environmentAccepted }
}

/// A notification tap (contract §4 payload `cobo{v,kind,saleId,route}`). The push is only a hint: the app re-reads
/// the sale and never marks it paid, celebrates, or touches the current cart because of it.
enum PushRoute: Equatable {
    case sale(String)
    case account
    case ventas

    init?(userInfo: [AnyHashable: Any]) {
        guard let cobo = userInfo["cobo"] as? [String: Any] else { return nil }
        let version = (cobo["v"] as? Int) ?? (cobo["v"] as? NSNumber)?.intValue
        let route = cobo["route"] as? String
        guard version == 1 else { self = .ventas; return }
        switch route {
        case "sale":
            guard let id = cobo["saleId"] as? String, !id.isEmpty, id.count <= 64,
                  id.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }) else { self = .ventas; return }
            self = .sale(id)
        case "account": self = .account
        default: self = .ventas
        }
    }
}

extension CoBoService {
    /// Fallback for a backend without `sales-pending`: the recent sales page, classified the same way.
    func pendingFromSalesList(recentHours: Int, now: Date = Date()) async throws -> PendingSnapshot {
        let sales = try await listSales()
        let cutoff = now.addingTimeInterval(-Double(recentHours) * 3600)
        var snap = PendingSnapshot(serverTime: nil)
        for s in sales {
            switch s.status {
            case .creating, .awaitingPayment, .creationUnknown: snap.open.append(s)
            case .paid, .expired, .cancelled:
                if s.createdAt >= cutoff || !s.paymentIssues.isEmpty { snap.recent.append(s) }
            case .creationFailed: break
            }
        }
        PendingPayments.sortNewestFirst(&snap.open); PendingPayments.sortNewestFirst(&snap.recent)
        snap.open = Array(snap.open.prefix(50)); snap.recent = Array(snap.recent.prefix(50))
        return snap
    }
}

/// The APNs environment this token belongs to (contract pending-payments §2): the SIGNED build's `aps-environment`
/// entitlement, read from its embedded provisioning profile (development → sandbox; production → production).
/// App Store builds carry no embedded profile and are always production. Without a readable profile (simulator,
/// unsigned) the build configuration decides: Debug → sandbox, Release → production.
enum APNsEnvironment: String {
    case sandbox, production

    static func current(bundle: Bundle = .main) -> APNsEnvironment {
        if let url = bundle.url(forResource: "embedded", withExtension: "mobileprovision"),
           let data = try? Data(contentsOf: url), let value = entitlement(inProfile: data) {
            return value
        }
        #if targetEnvironment(simulator)
        #if DEBUG
        return .sandbox
        #else
        return .production
        #endif
        #else
        return .production // a device build without an embedded profile is an App Store install
        #endif
    }

    /// The profile is a CMS envelope around a plain XML plist; only that plist is read.
    static func entitlement(inProfile data: Data) -> APNsEnvironment? {
        guard let start = data.range(of: Data("<?xml".utf8)),
              let end = data.range(of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex) else { return nil }
        let plist = data.subdata(in: start.lowerBound..<end.upperBound)
        guard let root = try? PropertyListSerialization.propertyList(from: plist, format: nil) as? [String: Any],
              let entitlements = root["Entitlements"] as? [String: Any],
              let aps = entitlements["aps-environment"] as? String else { return nil }
        switch aps {
        case "development": return .sandbox
        case "production": return .production
        default: return nil
        }
    }
}
