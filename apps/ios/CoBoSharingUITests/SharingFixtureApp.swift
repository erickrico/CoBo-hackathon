// Isolated simulator UI-test host only. Never included by the production project.
import SwiftUI

final class SharingFixtureProtocol: URLProtocol {
    static var attempts = 0
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.attempts += 1
        let args = ProcessInfo.processInfo.arguments
        let error = args.contains("share-auth") ? "UNAUTHENTICATED" :
            (args.contains("share-retry") && Self.attempts == 1 ? "TEMPORARY_ERROR" : nil)
        let status = error == "UNAUTHENTICATED" ? 401 : (error != nil ? 500 : 200)
        let expiry = Date().addingTimeInterval(args.contains("share-expiry") ? 3 : 300)
        let formatter = ISO8601DateFormatter()
        let url = "https://www.cobo.run/p/" + String(repeating: "U", count: 43)
        let payload: [String: Any] = error.map { ["error": ["code": $0]] } ??
            ["share": ["url": url, "expiresAt": formatter.string(from: expiry), "status": "pending"]]
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
            httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: payload))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@main
struct SharingFixtureApp: App {
    @State private var app: AppModel
    init() {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SharingFixtureProtocol.self]
        let live = LiveService(baseURL: URL(string: "https://fixture-ledger.invalid")!, anonKey: "test-anon",
            session: InMemorySessionStore(AuthSession(accessToken: "test-token", refreshToken: nil, expiresAt: nil)),
            http: URLSession(configuration: config), env: [:])
        let model = AppModel(setup: .live(live))
        model.charge = ActiveCharge(sale: Sale(id: "11111111-1111-4111-8111-111111111111",
            totalCents: 18500, status: .awaitingPayment, source: .quick, items: [],
            qr: ChargeQR(qrString: "UI TEST QR", expiresAt: Date().addingTimeInterval(600)), createdAt: Date()), origin: .quick)
        _app = State(initialValue: model)
    }
    var body: some Scene {
        WindowGroup {
            ChargeView().environment(app).task {
                if ProcessInfo.processInfo.arguments.contains("share-paid") {
                    try? await Task.sleep(for: .seconds(5))
                    app.charge?.sale.status = .paid
                }
            }
        }
    }
}
