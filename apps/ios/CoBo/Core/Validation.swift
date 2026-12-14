import Foundation

enum CLABE {
    /// Banxico participant codes for display only. Unknown codes are NOT rejected on device:
    /// the backend/Pey decide whether the bank is enabled for CoDi.
    static let banks: [String: String] = [
        "002": "Citibanamex", "006": "Bancomext", "009": "Banobras", "012": "BBVA", "014": "Santander",
        "019": "Banjército", "021": "HSBC", "030": "Bajío", "036": "Inbursa", "042": "Mifel",
        "044": "Scotiabank", "058": "Banregio", "059": "Invex", "060": "Bansi", "062": "Afirme",
        "072": "Banorte", "106": "Bank of America", "112": "Bmonex", "127": "Banco Azteca",
        "130": "Compartamos", "132": "Multiva", "136": "Intercam", "137": "BanCoppel",
        "138": "Uala", "140": "Consubanco", "143": "CIBanco", "145": "Bbase", "147": "Bankaool",
        "148": "PagaTodo", "150": "Inmobiliario", "151": "Donde", "152": "Bancrea", "155": "ICBC",
        "156": "Sabadell", "166": "Banco del Bienestar", "167": "Hey Banco", "638": "Nu México",
        "646": "STP", "659": "ASP Integra", "710": "Klar", "722": "Mercado Pago", "728": "Spin by OXXO",
    ]

    static func digits(_ s: String) -> String { s.filter(\.isNumber) }

    enum Problem: Equatable { case length, checksum }

    static func validate(_ raw: String) -> Problem? {
        let d = digits(raw)
        guard d.count == 18 else { return .length }
        return checkDigit(for: String(d.prefix(17))) == Int(String(d.last!)) ? nil : .checksum
    }

    /// Banxico algorithm: weights 3,7,1 repeating; sum (d*w mod 10); check = (10 - sum mod 10) mod 10.
    static func checkDigit(for seventeen: String) -> Int? {
        let ds = seventeen.compactMap { $0.wholeNumberValue }
        guard ds.count == 17 else { return nil }
        let weights = [3, 7, 1]
        let sum = ds.enumerated().reduce(0) { $0 + ($1.element * weights[$1.offset % 3]) % 10 }
        return (10 - sum % 10) % 10
    }

    static func bankName(_ raw: String) -> String? {
        let d = digits(raw)
        guard d.count >= 3 else { return nil }
        return banks[String(d.prefix(3))]
    }

    static func last4(_ raw: String) -> String { String(digits(raw).suffix(4)) }

    /// "002 010 0777 7777 7771" grouping for readability while typing.
    static func formatted(_ raw: String) -> String {
        let d = Array(digits(raw).prefix(18))
        var out = ""
        for (i, c) in d.enumerated() {
            if [3, 6, 10, 14].contains(i) { out += " " }
            out.append(c)
        }
        return out
    }

    static func masked(last4: String) -> String { "•••• •••• •••• •• \(last4)" }
}

enum PhoneMX {
    static func digits(_ s: String) -> String { String(s.filter(\.isNumber).prefix(10)) }
    static func isValid(_ s: String) -> Bool { digits(s).count == 10 }
    /// "55 1234 5678"
    static func formatted(_ s: String) -> String {
        let d = Array(digits(s))
        var out = ""
        for (i, c) in d.enumerated() {
            if i == 2 || i == 6 { out += " " }
            out.append(c)
        }
        return out
    }
    static func e164(_ s: String) -> String { "+52" + digits(s) }
}

enum EmailRule {
    static func isValid(_ s: String) -> Bool {
        let t = s.trimmingCharacters(in: .whitespaces)
        guard let at = t.firstIndex(of: "@"), at != t.startIndex else { return false }
        let domain = t[t.index(after: at)...]
        return domain.contains(".") && !domain.hasPrefix(".") && !domain.hasSuffix(".") && !t.contains(" ")
    }
}

/// Extracts the Volcano recovery token (32 random bytes, 64 hex characters) from what the merchant pastes:
/// the bare code, the CoBo email link (`https://<cobo>/reset#reset_url=<encoded Volcano ResetURL>`) or a
/// Volcano link with a single `?token=`. Anything else is rejected on device and never sent.
/// Mirrors the web landing's envelope rules (apps/landing/lib/auth-pages.mjs `resetScript`).
enum RecoveryLink {
    static func isToken(_ s: Substring) -> Bool {
        s.count == 64 && s.allSatisfy { $0.isASCII && $0.isHexDigit }
    }

    static func token(from raw: String) -> String? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 4096 else { return nil }
        if isToken(Substring(text)) { return text.lowercased() }
        guard let url = URLComponents(string: text), ["https", "http"].contains(url.scheme?.lowercased() ?? ""),
              url.user == nil, url.password == nil else { return nil }
        if let fragment = url.percentEncodedFragment, !fragment.isEmpty {
            // CoBo envelope: exactly one reset_url, no query on the outer link, no nested fragment.
            guard url.percentEncodedQuery == nil else { return nil }
            var outer = URLComponents(); outer.percentEncodedQuery = fragment
            let items = outer.queryItems ?? []
            guard items.count == 1, items[0].name == "reset_url", let inner = items[0].value,
                  let innerURL = URLComponents(string: inner), innerURL.fragment == nil else { return nil }
            return token(fromQuery: innerURL)
        }
        return token(fromQuery: url)
    }

    private static func token(fromQuery url: URLComponents) -> String? {
        guard ["https", "http"].contains(url.scheme?.lowercased() ?? ""), url.user == nil, url.password == nil else { return nil }
        let values = (url.queryItems ?? []).filter { $0.name == "token" }.compactMap(\.value)
        guard values.count == 1, isToken(Substring(values[0])) else { return nil }
        return values[0].lowercased()
    }
}
