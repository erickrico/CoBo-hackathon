import Foundation

/// Propinas (contract §5.1). The server is authoritative; this mirrors its math so the charge screen can show
/// subtotal / propina / total before the QR is requested. Integer centavos and integer basis points only.
enum TipChoice: Equatable, Hashable, Sendable {
    /// Explicit "Sin propina".
    case none
    /// Preset chip 10 / 15 / 20 %.
    case preset(Int)
    /// "Otra propina" → Porcentaje. 1250 = 12.5 %. Applied to the subtotal, never to subtotal + tip.
    case customPercent(basisPoints: Int)
    /// "Otra propina" → Monto. Fixed centavos.
    case customAmount(cents: Int)

    static let presetPercents = [10, 15, 20]
    static let presets: [TipChoice] = [.none] + presetPercents.map { .preset($0) }

    /// Wire form for `sales-create.tip`; nil for `.none` so the request equals a pre-v0.6 one.
    var wire: TipWire? {
        switch self {
        case .none: return nil
        case .preset(let p): return TipWire(mode: "percent", basisPoints: p * 100, amountCents: nil)
        case .customPercent(let bp): return TipWire(mode: "percent", basisPoints: bp, amountCents: nil)
        case .customAmount(let c): return TipWire(mode: "amount", basisPoints: nil, amountCents: c)
        }
    }

    var label: String {
        switch self {
        case .none: return "Sin propina"
        case .preset(let p): return "\(p)%"
        case .customPercent(let bp): return TipMath.percentLabel(basisPoints: bp)
        case .customAmount(let c): return Money.short(c)
        }
    }
}

struct TipWire: Codable, Equatable, Sendable {
    var mode: String
    var basisPoints: Int?
    var amountCents: Int?
}

enum TipMath {
    /// Backend cap on the QR amount (contract §5, `amountCents` 1…9 999 999). Pey documents no maximum.
    static let maxTotalCents = 9_999_999

    /// Round half up: floor((subtotal × bp + 5000) / 10000). Mirrors `sales_tip_math_chk`.
    static func tipCents(subtotalCents: Int, basisPoints: Int) -> Int {
        guard subtotalCents > 0, basisPoints > 0 else { return 0 }
        let (product, overflow) = subtotalCents.multipliedReportingOverflow(by: basisPoints)
        guard !overflow else { return Int.max }
        return (product + 5000) / 10000
    }

    static func breakdown(subtotalCents: Int, choice: TipChoice) -> TipBreakdown {
        let tip: Int
        switch choice {
        case .none: tip = 0
        case .preset(let p): tip = tipCents(subtotalCents: subtotalCents, basisPoints: p * 100)
        case .customPercent(let bp): tip = tipCents(subtotalCents: subtotalCents, basisPoints: bp)
        case .customAmount(let c): tip = c
        }
        let (total, overflow) = subtotalCents.addingReportingOverflow(tip)
        return TipBreakdown(subtotalCents: subtotalCents, tipCents: tip, totalCents: overflow ? Int.max : total)
    }

    /// "12.5" / "12,5" / "15" → basis points. Rejects empty, negative, zero, non-numeric and > 2 decimals.
    static func parsePercent(_ text: String) -> Int? {
        let t = text.replacingOccurrences(of: ",", with: ".").replacingOccurrences(of: "%", with: "")
            .trimmingCharacters(in: .whitespaces)
        guard !t.isEmpty, t.allSatisfy({ $0.isASCII && ($0.isNumber || $0 == ".") }),
              t.filter({ $0 == "." }).count <= 1 else { return nil }
        let parts = t.split(separator: ".", omittingEmptySubsequences: false)
        guard let whole = Int(parts[0].isEmpty ? "0" : String(parts[0])), whole <= 1_000_000 else { return nil }
        var frac = 0
        if parts.count == 2 {
            guard parts[1].count <= 2 else { return nil }
            frac = Int(String(parts[1]).padding(toLength: 2, withPad: "0", startingAt: 0)) ?? 0
        }
        let bp = whole * 100 + frac
        return bp > 0 ? bp : nil
    }

    /// "$25" / "25.50" → centavos via `Money.parse` (decimal, never floating point). Rejects ≤ 0 and > 2 decimals.
    static func parseAmount(_ text: String) -> Int? {
        let t = text.replacingOccurrences(of: ",", with: "").trimmingCharacters(in: .whitespaces)
        if let dot = t.firstIndex(of: "."), t.distance(from: dot, to: t.endIndex) > 3 { return nil }
        guard t.allSatisfy({ $0.isASCII && ($0.isNumber || $0 == "." || $0 == "$") }),
              let c = Money.parse(t), c > 0 else { return nil }
        return c
    }

    static func percentLabel(basisPoints bp: Int) -> String {
        let whole = bp / 100, frac = bp % 100
        if frac == 0 { return "\(whole)%" }
        return frac % 10 == 0 ? "\(whole).\(frac / 10)%" : String(format: "%d.%02d%%", whole, frac)
    }
}

struct TipBreakdown: Equatable, Sendable {
    var subtotalCents: Int
    var tipCents: Int
    var totalCents: Int
    var exceedsLimit: Bool { totalCents > TipMath.maxTotalCents }
}
