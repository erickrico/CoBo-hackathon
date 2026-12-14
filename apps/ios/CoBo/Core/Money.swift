import Foundation

/// Money is always handled as integer centavos (MXN) to avoid floating point drift.
enum Money {
    private static let locale = Locale(identifier: "es_MX")

    /// "$185" for whole pesos, "$185.50" otherwise. Used on tiles, totals and the QR screen.
    static func short(_ cents: Int) -> String {
        if cents % 100 == 0 {
            return "$" + grouped(cents / 100)
        }
        return full(cents)
    }

    /// Always two decimals: "$185.00". Used on the paid confirmation.
    static func full(_ cents: Int) -> String {
        let pesos = cents / 100
        let rest = abs(cents % 100)
        return "$" + grouped(pesos) + "." + String(format: "%02d", rest)
    }

    static func grouped(_ value: Int) -> String {
        let f = NumberFormatter()
        f.locale = locale
        f.numberStyle = .decimal
        f.groupingSeparator = ","
        f.maximumFractionDigits = 0
        return f.string(from: NSNumber(value: value)) ?? String(value)
    }

    /// Parses user input like "45", "45.5", "$45.00 MXN" into centavos.
    static func parse(_ text: String) -> Int? {
        let cleaned = text
            .replacingOccurrences(of: "MXN", with: "")
            .replacingOccurrences(of: "$", with: "")
            .replacingOccurrences(of: ",", with: "")
            .trimmingCharacters(in: .whitespaces)
        guard !cleaned.isEmpty, let decimal = Decimal(string: cleaned, locale: Locale(identifier: "en_US_POSIX")) else { return nil }
        let cents = NSDecimalNumber(decimal: decimal * 100).rounding(accordingToBehavior: nil).intValue
        return cents >= 0 ? cents : nil
    }
}

/// Keypad entry for Cobro rápido. Pure value type so it is unit-testable.
struct AmountEntry: Equatable {
    private(set) var text: String = ""
    static let maxCents = 9_999_999_99 // $9,999,999.99 hard UI cap; backend enforces real limits.

    var cents: Int { Money.parse(text) ?? 0 }
    var isZero: Bool { cents == 0 }

    /// Returns false when the key was rejected (no change), so callers can skip haptics.
    @discardableResult
    mutating func press(_ key: String) -> Bool {
        switch key {
        case "⌫":
            guard !text.isEmpty else { return false }
            text.removeLast()
            return true
        case ".":
            guard !text.contains(".") else { return false }
            text = text.isEmpty ? "0." : text + "."
            return true
        default:
            guard key.count == 1, key.first?.isNumber == true else { return false }
            if let dot = text.firstIndex(of: ".") , text.distance(from: dot, to: text.endIndex) > 2 { return false }
            if text == "0" { text = key; return true }
            let candidate = text + key
            guard (Money.parse(candidate) ?? 0) <= AmountEntry.maxCents else { return false }
            text = candidate
            return true
        }
    }

    /// Display like the Paper board: "$185" or "$185.5" while typing.
    var display: String {
        if text.isEmpty { return "$0" }
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        let whole = Int(parts[0]) ?? 0
        var s = "$" + Money.grouped(whole)
        if parts.count > 1 { s += "." + parts[1] }
        return s
    }
}
