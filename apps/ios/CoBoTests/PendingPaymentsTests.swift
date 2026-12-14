import XCTest
import UserNotifications
@testable import CoBo

// Asynchronous pending payments (docs/contracts/pending-payments.md, docs/design/pending-payments-paper.md).
// Demo-backed: the local fixture behaves like the server for creation, reads and simulated settlement.

private final class StubPush: PushPermissionRequesting {
    var status: UNAuthorizationStatus = .notDetermined
    var requested = 0
    func currentStatus() async -> UNAuthorizationStatus { status }
    func request() async -> Bool { requested += 1; status = .authorized; return true }
}

@MainActor
final class PendingPaymentsFlowTests: XCTestCase {
    private var demo: DemoService!
    private var haptics: RecordingHaptics!
    private var push: StubPush!
    private var defaults: UserDefaults!

    override func setUp() async throws {
        demo = DemoService(store: .memory)
        haptics = RecordingHaptics()
        push = StubPush()
        defaults = UserDefaults(suiteName: "pending-\(UUID())")!
        _ = try await demo.signUp(email: "rico@ejemplo.com", password: DemoFixture.password)
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar Luna", email: "r@e.com"))
        _ = try await demo.submitBankAccount(holderName: "R", clabe: "002010077777777771", entity: .person,
                                             idempotencyKey: "k", acknowledgeUnknownPrevious: false)
        await demo.demoSetBankStatus(.active)
        await demo.demoSeedProducts()
    }

    private func launchApp() async -> AppModel {
        let app = AppModel(setup: .demo(demo), haptics: haptics, push: push, defaults: defaults,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        await app.launch()
        await app.loadCatalog()
        app.stopPendingWatch() // tests drive refreshes explicitly
        app.sheet = nil // "Listo para cobrar" shows once per activation; not part of these flows
        return app
    }

    private func cartRequest(_ app: AppModel) -> SaleRequest {
        CartChargeRequest.make(cart: app.cart, products: app.products, tip: nil, retry: nil)
    }

    private func payCount() -> Int { haptics.events.filter { $0 == .paymentConfirmed }.count }

    // A (cart) → Seguir cobrando → B draft → A paid: A alone becomes paid; B's draft stays; no celebration.
    func testOldSalePaymentNeverTouchesNewDraft() async throws {
        let app = await launchApp()
        XCTAssertEqual(app.route, .main)
        let products = app.products.filter { ($0.stock ?? 99) > 2 }
        XCTAssertGreaterThan(products.count, 1)
        app.addToCart(products[0]); app.addToCart(products[0])
        try await app.startCharge(cartRequest(app), origin: .cart)
        let saleA = try XCTUnwrap(app.charge?.sale)
        XCTAssertEqual(saleA.status, .awaitingPayment)
        XCTAssertTrue(app.cart.isEmpty, "the checkout's draft is consumed exactly once, when its QR is confirmed")

        app.continueCharging()
        XCTAssertNil(app.charge)
        XCTAssertEqual(app.mainPath, [])
        XCTAssertEqual(app.tab, .caja)
        let stored = try await demo.getSale(id: saleA.id)
        XCTAssertEqual(stored.status, .awaitingPayment, "leaving never cancels")
        XCTAssertTrue(app.showsPendingClock)
        XCTAssertEqual(app.pendingCount, 1)

        app.addToCart(products[1])
        let draftB = app.cart
        await app.demoSimulatePayment(saleA)
        XCTAssertEqual(app.sales.first { $0.id == saleA.id }?.status, .paid)
        XCTAssertEqual(app.cart, draftB, "an older sale settling must never clear another customer's draft")
        XCTAssertNil(app.charge)
        XCTAssertNil(app.paidMotionSaleID)
        XCTAssertEqual(payCount(), 0, "no celebration for a sale that is not on screen")
        XCTAssertFalse(app.showsPendingClock)
        XCTAssertTrue(app.pending.recent.contains { $0.id == saleA.id && $0.status == .paid },
                      "the paid row moves to Recientes instead of vanishing")
    }

    // A → leave → B's QR on screen → A paid: B's QR and polling stay; A updates quietly.
    func testOldSalePaymentNeverReplacesVisibleQR() async throws {
        let app = await launchApp()
        try await app.startCharge(SaleRequest(idempotencyKey: "a", items: [], amountCents: 18500), origin: .quick)
        let saleA = try XCTUnwrap(app.charge?.sale)
        app.continueCharging()
        app.addToCart(app.products[0])
        try await app.startCharge(cartRequest(app), origin: .cart)
        let saleB = try XCTUnwrap(app.charge?.sale)
        XCTAssertNotEqual(saleA.id, saleB.id)

        await app.demoSimulatePayment(saleA)
        XCTAssertEqual(app.charge?.sale.id, saleB.id)
        XCTAssertEqual(app.charge?.sale.status, .awaitingPayment)
        XCTAssertEqual(payCount(), 0)
        XCTAssertNil(app.paidMotionSaleID)

        // The active sale keeps its existing celebration and haptics.
        await app.demoSimulatePayment()
        XCTAssertEqual(app.charge?.sale.status, .paid)
        XCTAssertEqual(app.paidMotionSaleID, saleB.id)
        XCTAssertEqual(payCount(), 1)
    }

    // Reopen the SAME charge (no create) over a draft; paid there → celebration, then Volver a Caja keeps the draft.
    func testReopenSameChargeKeepsDraft() async throws {
        let app = await launchApp()
        try await app.startCharge(SaleRequest(idempotencyKey: "a", items: [], amountCents: 9000), origin: .quick)
        let saleA = try XCTUnwrap(app.charge?.sale)
        app.continueCharging()
        app.addToCart(app.products[0])
        app.mainPath = [.quickAccess]
        let draft = app.cart
        let salesBefore = try await demo.listSales().count

        app.reopenCharge(saleA, fromPendingList: true)
        XCTAssertEqual(app.charge?.sale.id, saleA.id)
        XCTAssertEqual(app.charge?.sale.qr, saleA.qr, "same QR, never regenerated")
        XCTAssertTrue(app.charge?.reopened == true)
        let salesAfter = try await demo.listSales().count
        XCTAssertEqual(salesAfter, salesBefore, "reopening never creates a sale")

        await app.demoSimulatePayment()
        XCTAssertEqual(payCount(), 1, "the visible reopened sale keeps the existing success feedback")
        app.finishPaidCharge()
        XCTAssertNil(app.charge)
        XCTAssertEqual(app.cart, draft)
        XCTAssertEqual(app.mainPath, [.quickAccess], "a reopened sale never resets the current navigation")
    }

    // Termination/relaunch restores open sales from the server; the clock reappears.
    func testRelaunchRestoresOpenSales() async throws {
        let first = await launchApp()
        try await first.startCharge(SaleRequest(idempotencyKey: "a", items: [], amountCents: 100), origin: .quick)
        first.continueCharging()
        try await first.startCharge(SaleRequest(idempotencyKey: "b", items: [], amountCents: 200), origin: .quick)
        first.continueCharging()

        let relaunched = await launchApp()
        await relaunched.refreshPending(reconcile: true)
        XCTAssertEqual(relaunched.pendingCount, 2)
        XCTAssertTrue(relaunched.showsPendingClock)
        XCTAssertEqual(relaunched.pending.open.map(\.totalCents), [200, 100], "newest first, original amounts")
    }

    // Clock: absent with nothing pending, absent again once the QR window passes locally (never counted as payable).
    func testClockHidesForLocallyExpiredSales() async throws {
        let past = DemoService(store: .memory, clock: { Date().addingTimeInterval(-700) })
        demo = past
        try await setUpMerchant(past)
        let app = await launchApp()
        XCTAssertFalse(app.showsPendingClock)
        try await app.startCharge(SaleRequest(idempotencyKey: "old", items: [], amountCents: 100), origin: .quick)
        app.continueCharging()
        await app.refreshPending(reconcile: false)
        XCTAssertEqual(app.pending.open.count, 1, "the server still lists it until reconciliation")
        XCTAssertEqual(app.pendingCount, 0)
        XCTAssertFalse(app.showsPendingClock)
        let sale = try XCTUnwrap(app.pending.open.first)
        XCTAssertEqual(PendingDisplayState.of(sale, now: Date()), .expired)
    }

    // Swipe Cancelar: local cancel removes the row and the clock; the sale stays in Ventas; the draft is untouched.
    func testCancelRemovesPendingRowButKeepsSaleAndDraft() async throws {
        let app = await launchApp()
        try await app.startCharge(SaleRequest(idempotencyKey: "a", items: [], amountCents: 9000), origin: .quick)
        let saleA = try XCTUnwrap(app.charge?.sale)
        XCTAssertFalse(app.canCancel(saleA), "the visible QR is never cancelled from here")
        app.continueCharging()
        app.addToCart(app.products[0])
        let draft = app.cart
        XCTAssertTrue(app.canCancel(saleA))
        XCTAssertFalse(app.canCopyLink(saleA), "the local fixture has no real link: no fake copy")

        try await app.cancelPendingSale(saleA)
        XCTAssertEqual(app.sales.first { $0.id == saleA.id }?.status, .cancelled, "kept for Ventas, never deleted")
        XCTAssertNotNil(app.sales.first { $0.id == saleA.id }?.cancelledAt)
        XCTAssertEqual(app.pendingCount, 0)
        XCTAssertFalse(app.showsPendingClock)
        XCTAssertEqual(app.cart, draft)
        XCTAssertEqual(SaleStatusGroup(.cancelled), .notPaid)

        // A second cancel is refused locally (nothing to cancel) and changes nothing.
        do { try await app.cancelPendingSale(saleA); XCTFail("expected refusal") }
        catch { XCTAssertEqual(error as? ServiceError, .saleNotCancellable(nil)) }

        // A saved QR can still be paid: verified late payment shows Pagado (+ note), quietly, draft untouched.
        let cancelled = try XCTUnwrap(app.sales.first { $0.id == saleA.id })
        await app.demoSimulatePayment(cancelled)
        let paid = try XCTUnwrap(app.sales.first { $0.id == saleA.id })
        XCTAssertEqual(paid.status, .paid)
        XCTAssertTrue(paid.paidAfterCancel)
        XCTAssertEqual(PendingDisplayState.of(paid, now: Date()), .paid, "Pagado, not En revisión")
        XCTAssertEqual(payCount(), 0)
        XCTAssertEqual(app.cart, draft)
    }

    func testNewChargeWaitsForCoverDismissalBeforeResettingNavigation() async throws {
        let app = await launchApp()
        app.mainPath = [.quickCharge]
        app.tab = .ventas
        try await app.startCharge(SaleRequest(idempotencyKey: "transition", items: [], amountCents: 100), origin: .quick)
        await app.demoSimulatePayment()
        app.finishPaidCharge()
        XCTAssertNil(app.charge)
        XCTAssertEqual(app.mainPath, [.quickCharge], "do not pop the presenting stack during cover dismissal")
        XCTAssertEqual(app.tab, .ventas)
        app.chargeCoverDidDismiss()
        XCTAssertTrue(app.mainPath.isEmpty)
        XCTAssertEqual(app.tab, .caja)
        app.mainPath = [.quickAccess]
        app.chargeCoverDidDismiss()
        XCTAssertEqual(app.mainPath, [.quickAccess], "duplicate dismissal must not reset newer navigation")
    }

    func testPendingListReturnsOnlyAfterCoverDismissal() async throws {
        let app = await launchApp()
        try await app.startCharge(SaleRequest(idempotencyKey: "pending-transition", items: [], amountCents: 100), origin: .quick)
        let sale = try XCTUnwrap(app.charge?.sale)
        app.leaveCharge()
        app.reopenCharge(sale, fromPendingList: true)
        app.backFromCharge()
        XCTAssertNil(app.sheet)
        app.chargeCoverDidDismiss()
        XCTAssertEqual(app.sheet, .pendingCharges)
        let stored = try await demo.getSale(id: sale.id)
        XCTAssertEqual(stored.status, .awaitingPayment)
    }

    func testDismissingQRNeverCancels() async throws {
        let app = await launchApp()
        try await app.startCharge(SaleRequest(idempotencyKey: "a", items: [], amountCents: 100), origin: .quick)
        let id = try XCTUnwrap(app.charge?.sale.id)
        app.backFromCharge()
        XCTAssertNil(app.charge)
        let stored = try await demo.getSale(id: id)
        XCTAssertEqual(stored.status, .awaitingPayment)
        XCTAssertEqual(app.pendingCount, 1)
    }

    private func setUpMerchant(_ service: DemoService) async throws {
        _ = try await service.signUp(email: "rico@ejemplo.com", password: DemoFixture.password)
        _ = try await service.upsertProfile(SignupProfile(name: "Rico", businessName: "B", email: "r@e.com"))
        _ = try await service.submitBankAccount(holderName: "R", clabe: "002010077777777771", entity: .person,
                                                idempotencyKey: "k", acknowledgeUnknownPrevious: false)
        await service.demoSetBankStatus(.active)
    }

    // Notification tap opens the ORIGINAL sale over the current screen; cart and any visible QR stay.
    func testNotificationOpensOriginalSaleWithoutLosingDraft() async throws {
        let app = await launchApp()
        try await app.startCharge(SaleRequest(idempotencyKey: "a", items: [], amountCents: 100), origin: .quick)
        let saleA = try XCTUnwrap(app.charge?.sale)
        app.continueCharging()
        app.addToCart(app.products[0])
        let draft = app.cart

        app.handlePushRoute(.sale(saleA.id))
        XCTAssertEqual(app.sheet, .saleDetail(saleA.id))
        XCTAssertEqual(app.cart, draft)
        XCTAssertEqual(payCount(), 0)

        // With another QR on screen, the detail is presented by the checkout itself.
        app.sheet = nil
        try await app.startCharge(SaleRequest(idempotencyKey: "b", items: [], amountCents: 200), origin: .quick)
        let saleB = try XCTUnwrap(app.charge?.sale)
        app.handlePushRoute(.sale(saleA.id))
        XCTAssertEqual(app.charge?.sale.id, saleB.id)
        XCTAssertEqual(app.notificationSaleID, saleA.id)
        XCTAssertNil(app.sheet)

        // Unknown kinds open Ventas only when nothing else is up.
        app.leaveCharge(); app.notificationSaleID = nil
        app.handlePushRoute(.ventas)
        XCTAssertEqual(app.tab, .ventas)
    }

    func testNotificationBeforeMainIsDeferred() async throws {
        let app = AppModel(setup: .demo(demo), haptics: haptics, push: push, defaults: defaults,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        app.handlePushRoute(.sale("s-early"))
        XCTAssertNil(app.sheet)
        await app.launch()
        app.stopPendingWatch()
        XCTAssertEqual(app.sheet, .saleDetail("s-early"))
    }

    // 8.07: offered once after Seguir cobrando, only when the server said it can deliver; never otherwise.
    func testPaymentAlertsOfferedOnlyWhenDeliverable() async throws {
        let app = await launchApp()
        try await app.startCharge(SaleRequest(idempotencyKey: "a", items: [], amountCents: 100), origin: .quick)
        app.continueCharging()
        await app.offerPaymentAlertsIfUseful()
        XCTAssertNil(app.sheet, "the fixture never delivers, so it never asks")

        app.didReceivePushToken(Data([1, 2, 3]))
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(app.pushRegistration?.deliverable, false)
        XCTAssertFalse(app.pushDeliveryAvailable)
    }
}

final class PushRouteTests: XCTestCase {
    func testParsesContractPayload() {
        let info: [AnyHashable: Any] = ["aps": ["alert": ["title": "Pago recibido"]],
                                        "cobo": ["v": 1, "kind": "payment_received", "saleId": "3f2a-11", "route": "sale"]]
        XCTAssertEqual(PushRoute(userInfo: info), .sale("3f2a-11"))
        XCTAssertEqual(PushRoute(userInfo: ["cobo": ["v": 1, "kind": "activation_active", "route": "account"]]), .account)
        XCTAssertEqual(PushRoute(userInfo: ["cobo": ["v": 2, "kind": "payment_received", "saleId": "x", "route": "sale"]]), .ventas)
        XCTAssertEqual(PushRoute(userInfo: ["cobo": ["v": 1, "kind": "new_kind", "route": "elsewhere"]]), .ventas)
        XCTAssertEqual(PushRoute(userInfo: ["cobo": ["v": 1, "route": "sale", "saleId": "../../etc"]]), .ventas)
        XCTAssertNil(PushRoute(userInfo: ["aps": [:]]))
    }

    func testDisplayMappingAndBadge() {
        let now = Date()
        var s = Sale(id: "s", number: 1, totalCents: 100, status: .awaitingPayment, source: .quick, concept: nil, items: [],
                     qr: ChargeQR(qrString: "q", expiresAt: now.addingTimeInterval(60)), createdAt: now, paidAt: nil)
        XCTAssertEqual(PendingDisplayState.of(s, now: now), .pending)
        XCTAssertEqual(PendingDisplayState.of(s, now: now.addingTimeInterval(61)), .expired)
        s.status = .creationUnknown
        XCTAssertEqual(PendingDisplayState.of(s, now: now), .review)
        s.status = .paid
        XCTAssertEqual(PendingDisplayState.of(s, now: now), .paid)
        s.paymentIssues = ["duplicate_payment"]
        XCTAssertEqual(PendingDisplayState.of(s, now: now), .review)
        XCTAssertTrue(PendingPayments.attention([s], now: now).isEmpty, "a settled sale with issues is not pending")
        XCTAssertNil(PendingPayments.badge(0))
        XCTAssertEqual(PendingPayments.badge(3), "3")
        XCTAssertEqual(PendingPayments.badge(12), "9+")
    }
}

final class APNsEnvironmentTests: XCTestCase {
    private func profile(_ aps: String?) -> Data {
        let ent = aps.map { "<key>aps-environment</key><string>\($0)</string>" } ?? ""
        let xml = #"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Entitlements</key><dict>"# + ent + "</dict></dict></plist>"
        return Data([0x30, 0x82, 0x01]) + Data(xml.utf8) + Data([0x00, 0xA0])
    }

    func testReadsSignedEntitlement() {
        XCTAssertEqual(APNsEnvironment.entitlement(inProfile: profile("development")), .sandbox)
        XCTAssertEqual(APNsEnvironment.entitlement(inProfile: profile("production")), .production)
        XCTAssertNil(APNsEnvironment.entitlement(inProfile: profile(nil)))
        XCTAssertNil(APNsEnvironment.entitlement(inProfile: Data("garbage".utf8)))
    }
}
