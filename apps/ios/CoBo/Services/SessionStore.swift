import Foundation
import Security

/// Persists the CoBo backend session (never Pey credentials).
protocol SessionStoring: Sendable {
    func load() -> AuthSession?
    func save(_ session: AuthSession) throws
    func clear()
}

/// Keychain-backed: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, not synced, not in backups.
final class KeychainSessionStore: SessionStoring, @unchecked Sendable {
    private let service = "mx.cobo.session"
    private let account = "default"

    private var baseQuery: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    func load() -> AuthSession? {
        var q = baseQuery
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder.cobo.decode(AuthSession.self, from: data)
    }

    func save(_ session: AuthSession) throws {
        let data = try JSONEncoder.cobo.encode(session)
        SecItemDelete(baseQuery as CFDictionary)
        var q = baseQuery
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(q as CFDictionary, nil)
        guard status == errSecSuccess else { throw ServiceError.server("No se pudo guardar la sesión (\(status)).") }
    }

    func clear() { SecItemDelete(baseQuery as CFDictionary) }
}

final class InMemorySessionStore: SessionStoring, @unchecked Sendable {
    private var session: AuthSession?
    private let lock = NSLock()
    init(_ s: AuthSession? = nil) { session = s }
    func load() -> AuthSession? { lock.withLock { session } }
    func save(_ s: AuthSession) throws { lock.withLock { session = s } }
    func clear() { lock.withLock { session = nil } }
}

extension JSONDecoder {
    static let cobo: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let c = try decoder.singleValueContainer()
            if let n = try? c.decode(Double.self) {
                // Accept unix seconds or ms.
                return Date(timeIntervalSince1970: n > 10_000_000_000 ? n / 1000 : n)
            }
            let s = try c.decode(String.self)
            let f = ISO8601DateFormatter()
            f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = f.date(from: s) { return date }
            f.formatOptions = [.withInternetDateTime]
            if let date = f.date(from: s) { return date }
            throw DecodingError.dataCorruptedError(in: c, debugDescription: "Bad date \(s)")
        }
        return d
    }()
}

extension JSONEncoder {
    static let cobo: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e
    }()
}
