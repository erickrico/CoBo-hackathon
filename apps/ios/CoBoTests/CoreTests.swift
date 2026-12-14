import XCTest
@testable import CoBo

final class ValidationTests: XCTestCase {
    func testClabeCheckDigit() {
        XCTAssertNil(CLABE.validate("002010077777777771"))
        XCTAssertEqual(CLABE.validate("002010077777777772"), .checksum)
        XCTAssertEqual(CLABE.validate("12345"), .length)
        XCTAssertEqual(CLABE.bankName("002010077777777771"), "Citibanamex")
        XCTAssertEqual(CLABE.last4("002 010 0777 7777 7771"), "7771")
    }

    func testPhoneFormatting() {
        XCTAssertEqual(PhoneMX.formatted("5512345678"), "55 1234 5678")
        XCTAssertTrue(PhoneMX.isValid("55 1234 5678"))
        XCTAssertEqual(PhoneMX.e164("55 1234 5678"), "+525512345678")
    }

    func testMoney() {
        XCTAssertEqual(Money.short(18500), "$185")
        XCTAssertEqual(Money.full(18500), "$185.00")
        XCTAssertEqual(Money.short(4550), "$45.50")
        XCTAssertEqual(Money.parse("$45.00 MXN"), 4500)
        XCTAssertEqual(Money.short(123456700), "$1,234,567")
    }

    func testAmountEntry() {
        var e = AmountEntry()
        XCTAssertFalse(e.press("⌫"))
        e.press("1"); e.press("8"); e.press("5")
        XCTAssertEqual(e.cents, 18500)
        XCTAssertTrue(e.press("."))
        XCTAssertFalse(e.press("."))
        e.press("5"); e.press("0")
        XCTAssertFalse(e.press("1"), "max two decimals")
        XCTAssertEqual(e.cents, 18550)
        XCTAssertEqual(e.display, "$185.50")
    }

    func testCartRespectsStock() {
        var cart = Cart()
        let p = Product(id: "a", name: "Calcetines", priceCents: 4500, stock: 1, icon: .sock, quickAccess: true)
        XCTAssertTrue(cart.add(p))
        XCTAssertFalse(cart.add(p))
        XCTAssertEqual(cart.total(in: [p]), 4500)
    }

    func testUnknownIconFallsBackToBox() throws {
        let icon = try JSONDecoder().decode([ProductIcon].self, from: Data(#"["mystery","taco"]"#.utf8))
        XCTAssertEqual(icon, [.box, .taco])
    }

    /// Pending-payments contract v1.1 §3a adds a LOCAL `cancelled`; anything unknown still fails safe to review.
    func testSaleStatusDecodingIncludesLocalCancelOnly() throws {
        let s = try JSONDecoder().decode([SaleStatus].self,
                                         from: Data(#"["awaiting_payment","PAID","creation_unknown","cancelled","refunded"]"#.utf8))
        XCTAssertEqual(s, [.awaitingPayment, .paid, .creationUnknown, .cancelled, .creationUnknown])
        XCTAssertFalse(SaleStatus.cancelled.isPollable)
    }
}

final class ServiceFactoryTests: XCTestCase {
    func testLiveWithoutConfigIsMisconfiguredNotDemo() {
        let setup = ServiceFactory.make(config: .init(mode: "live", baseURL: nil, anonKey: ""), demoStore: .memory)
        guard case .misconfigured = setup else { return XCTFail("live without URL must not fall back to demo") }
        let empty = ServiceFactory.make(config: .init(mode: "", baseURL: nil, anonKey: ""), demoStore: .memory)
        guard case .misconfigured = empty else { return XCTFail("missing mode must be explicit") }
    }

    func testNoServiceOffersPhoneOTP() {
        let live = LiveService(baseURL: URL(string: "https://example.invalid")!, anonKey: "anon", session: InMemorySessionStore(), env: [:])
        XCTAssertEqual(live.authMethod, .emailPassword)
        XCTAssertEqual(DemoService(store: .memory).authMethod, .emailPassword, "v2: the demo has no phone + code flow either")
    }

    func testLiveMapsNotAvailableHonestly() {
        let live = LiveService(baseURL: URL(string: "https://example.invalid")!, anonKey: "anon", session: InMemorySessionStore(), env: [:])
        let body = Data(#"{"error":{"code":"NOT_AVAILABLE","message":"Phone OTP not available","retryable":false,"details":null}}"#.utf8)
        if case .notConfigured = live.mapError(status: 501, data: body) {} else { XCTFail() }
        let pd = Data(#"{"error":{"code":"PAYMENTS_DISABLED","message":"x","retryable":false,"details":null}}"#.utf8)
        XCTAssertEqual(live.mapError(status: 409, data: pd), .paymentsDisabled)
    }
}

/// DEMO service behaviour (deterministic fixture; nothing here is a real payment).
final class DemoServiceTests: XCTestCase {
    private func activeDemo() async throws -> DemoService {
        let d = DemoService(store: .memory)
        _ = try await d.signUp(email: "rico@ejemplo.com", password: DemoFixture.password)
        _ = try await d.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar Luna", email: "rico@ejemplo.com"))
        _ = try await d.submitBankAccount(holderName: "Ricardo", clabe: "002010077777777771", entity: .person, idempotencyKey: "k", acknowledgeUnknownPrevious: false)
        return d
    }

    func testWrongPasswordRejected() async throws {
        let d = DemoService(store: .memory)
        _ = try await d.signUp(email: "rico@ejemplo.com", password: DemoFixture.password)
        await d.logout()
        do { _ = try await d.signIn(email: "rico@ejemplo.com", password: "otra frase equivocada"); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .invalidCredentials) }
    }

    func testPaymentsDisabledUntilActive() async throws {
        let d = try await activeDemo()
        do { _ = try await d.createSale(SaleRequest(idempotencyKey: "s", items: [], amountCents: 100, concept: nil)); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .paymentsDisabled) }
    }

    func testIdempotentSaleAndSnapshotAndStockOnce() async throws {
        let d = try await activeDemo()
        await d.demoSetBankStatus(.active)
        await d.demoSeedProducts()
        let socks = try await d.listProducts().first { $0.name == "Calcetines" }!
        let req = SaleRequest(idempotencyKey: "same", items: [SaleItem(productId: socks.id, name: "", unitPriceCents: 1, quantity: 2)], amountCents: nil, concept: nil)
        let a = try await d.createSale(req)
        let b = try await d.createSale(req)
        XCTAssertEqual(a.id, b.id, "same key must not create a second QR")
        XCTAssertEqual(a.items.first?.unitPriceCents, 4500, "server snapshots the catalog price, not the client's")
        XCTAssertTrue(a.isDemo)
        XCTAssertTrue(a.qr?.qrString?.contains("NO-ES-CODI") == true)

        // price change after sale does not alter the snapshot
        let draft = ProductDraft(name: "Calcetines", priceText: "99", stockText: "8", icon: .sock, quickAccess: false)
        _ = try await d.saveProduct(id: socks.id, draft)
        let after = try await d.getSale(id: a.id)
        XCTAssertEqual(after.items.first?.unitPriceCents, 4500)

        await d.demoSimulatePayment(saleId: a.id)
        await d.demoSimulatePayment(saleId: a.id) // duplicate notification
        let stock = try await d.listProducts().first { $0.id == socks.id }!.stock
        XCTAssertEqual(stock, 6, "stock decremented exactly once, only after confirmed payment")
    }
}

@MainActor
final class AppModelHapticsTests: XCTestCase {
    func testSuccessHapticOnlyOnceAfterConfirmedPayment() async throws {
        let haptics = RecordingHaptics()
        let demo = DemoService(store: .memory)
        let app = AppModel(setup: .demo(demo), haptics: haptics, defaults: UserDefaults(suiteName: "test-\(UUID())")!)
        _ = try await demo.signUp(email: "rico@ejemplo.com", password: DemoFixture.password)
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar Luna", email: "r@e.com"))
        _ = try await demo.submitBankAccount(holderName: "R", clabe: "002010077777777771", entity: .person, idempotencyKey: "k", acknowledgeUnknownPrevious: false)
        await demo.demoSetBankStatus(.active)
        await app.refreshMerchant()

        try await app.startCharge(SaleRequest(idempotencyKey: "x", items: [], amountCents: 18500, concept: nil), origin: .quick)
        XCTAssertFalse(haptics.events.contains(.paymentConfirmed), "creating a QR is not a payment")
        let id = app.charge!.sale.id
        await app.pollOnce(saleId: id)
        XCTAssertFalse(haptics.events.contains(.paymentConfirmed))

        await app.demoSimulatePayment()
        await app.pollOnce(saleId: id)
        XCTAssertEqual(haptics.events.filter { $0 == .paymentConfirmed }.count, 1)

        app.leaveCharge()
        XCTAssertNil(app.charge)
    }

    func testLeavingChargeKeepsSalePending() async throws {
        let demo = DemoService(store: .memory)
        let app = AppModel(setup: .demo(demo), haptics: RecordingHaptics(), defaults: UserDefaults(suiteName: "test-\(UUID())")!)
        _ = try await demo.signUp(email: "rico@ejemplo.com", password: DemoFixture.password)
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "B", email: "r@e.com"))
        _ = try await demo.submitBankAccount(holderName: "R", clabe: "002010077777777771", entity: .person, idempotencyKey: "k", acknowledgeUnknownPrevious: false)
        await demo.demoSetBankStatus(.active)
        await app.refreshMerchant()
        try await app.startCharge(SaleRequest(idempotencyKey: "y", items: [], amountCents: 100, concept: nil), origin: .quick)
        let id = app.charge!.sale.id
        app.leaveCharge()
        let sale = try await demo.getSale(id: id)
        XCTAssertEqual(sale.status, .awaitingPayment)
    }
}

enum DemoFixture { static let password = "una frase larga y segura" }
