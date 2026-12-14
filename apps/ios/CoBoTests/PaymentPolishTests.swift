import XCTest
import UIKit
@testable import CoBo

@MainActor
final class PaymentPolishTests: XCTestCase {
    private let shareURL = "https://www.cobo.run/p/" + String(repeating: "A", count: 43)

    private func pendingShareSale(now: Date) -> Sale {
        Sale(id: "11111111-1111-4111-8111-111111111111", totalCents: 18500,
             status: .awaitingPayment, source: .quick, items: [],
             qr: ChargeQR(qrString: "raw-bank-qr-not-a-url", expiresAt: now.addingTimeInterval(600)), createdAt: now)
    }

    private func shareService(base: String = "https://approved-ledger.example", token: String? = "merchant-token") -> LiveService {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let store = InMemorySessionStore(token.map { AuthSession(accessToken: $0, refreshToken: nil, expiresAt: nil) })
        return LiveService(baseURL: URL(string: base)!, anonKey: "anon", session: store,
                           http: URLSession(configuration: config), env: [:])
    }

    func testMerchantKeyGoesOnlyToAuthenticatedPilotAfterCheckingLiveMode() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let http = URLSession(configuration: config)
        let store = InMemorySessionStore(AuthSession(accessToken: "merchant-token", refreshToken: nil, expiresAt: nil))
        let service = LiveService(baseURL: URL(string: "https://auth.example")!,
                                  applicationURL: URL(string: "https://pilot.example/api")!,
                                  anonKey: "anon", session: store, http: http, photoHTTP: http, paymentMode: .live)
        defer { StubURLProtocol.handle { _ in .http(500, "{}") } }
        StubURLProtocol.handle { call in
            let connect = call.path.hasSuffix("/pey-account-connect/invoke")
            XCTAssertEqual(call.request.url?.host, "pilot.example")
            XCTAssertEqual(call.auth, "Bearer merchant-token")
            if connect {
                XCTAssertEqual(call.payload?["apiKey"] as? String, "sk_live_fixture")
                XCTAssertEqual(call.payload?["ownershipConfirmed"] as? Bool, true)
                XCTAssertEqual(call.payload?["expectedPaymentMode"] as? String, "live")
            } else {
                XCTAssertTrue(call.path.hasSuffix("/merchant-me/invoke"))
                XCTAssertNil(call.payload?["apiKey"])
            }
            let response = #"{"merchant":{"id":"m","fullName":"Ana","businessName":"Flor"},"capabilities":{"paymentMode":"live","providerEnvironment":"production","merchantPeyAvailable":true,"merchantPeyConnected":\#(connect)}}"#
            return .http(200, response)
        }
        let merchant = try await service.connectPey(apiKey: "sk_live_fixture")
        XCTAssertTrue(merchant.capabilities.merchantPeyConnected)
        XCTAssertEqual(StubURLProtocol.calls.count, 2)
    }

    func testShareURLRejectsEveryUnapprovedShape() {
        XCTAssertEqual(LiveService.validatedPaymentShareURL(shareURL)?.absoluteString, shareURL)
        for value in [shareURL.replacingOccurrences(of: "https:", with: "http:"),
                      shareURL.replacingOccurrences(of: "www.cobo.run", with: "cobo.run"),
                      shareURL.replacingOccurrences(of: "www.cobo.run", with: "www.cobo.run.evil.test"),
                      shareURL.replacingOccurrences(of: "www.cobo.run", with: "user@www.cobo.run"),
                      shareURL + "?qr=secret", shareURL + "#fragment", shareURL + "/", shareURL + "A",
                      String(shareURL.dropLast()), "raw-bank-qr-not-a-url", "https://example.invalid/cobo-demo"] {
            XCTAssertNil(LiveService.validatedPaymentShareURL(value), value)
        }
    }

    func testRealShareUsesAuthenticatedSameSaleAndServerURLOnly() async throws {
        let service = shareService()
        let url = shareURL
        StubURLProtocol.handle { _ in .http(200, "{\"share\":{\"url\":\"\(url)\",\"expiresAt\":\"2099-01-01T00:00:00.000Z\",\"status\":\"pending\"}}") }
        let link = try await service.shareSale(id: "existing-sale")
        XCTAssertEqual(link.url.absoluteString, shareURL)
        XCTAssertEqual(link.saleId, "existing-sale")
        let call = try XCTUnwrap(StubURLProtocol.calls.first)
        XCTAssertEqual(call.path, "/functions/sales-share/invoke")
        XCTAssertEqual(call.auth, "Bearer merchant-token")
        XCTAssertEqual(call.payload?["saleId"] as? String, "existing-sale")
        XCTAssertEqual(call.payload?.count, 1)
        XCTAssertEqual(StubURLProtocol.calls.count, 1, "Must not create a charge or call a provider")
    }

    func testSharingRequiresAuthAndSecureConfiguredAPI() async {
        for (service, expected) in [(shareService(token: nil), ServiceError.unauthorized),
                                    (shareService(base: "http://insecure.example"), .notConfigured("Compartir requiere una API HTTPS configurada."))] {
            StubURLProtocol.handle { _ in .http(500, "{}") }
            do { _ = try await service.shareSale(id: "existing"); XCTFail("Expected refusal") }
            catch { XCTAssertEqual(error as? ServiceError, expected) }
            XCTAssertTrue(StubURLProtocol.calls.isEmpty)
        }
    }

    func testSharingMapsContractErrorsAndNeverFallsBack() async {
        let cases: [(Int, String, ServiceError)] = [(409, "SHARE_NOT_PAYABLE", .shareNotPayable),
            (503, "SHARING_NOT_CONFIGURED", .sharingNotConfigured), (404, "NOT_FOUND", .notFound),
            (429, "RATE_LIMITED", .rateLimited(retryAfter: nil)), (401, "UNAUTHENTICATED", .unauthorized)]
        for (status, code, expected) in cases {
            StubURLProtocol.handle { _ in .http(status, "{\"error\":{\"code\":\"\(code)\"}}") }
            do { _ = try await shareService().shareSale(id: "existing"); XCTFail("Expected error") }
            catch { XCTAssertEqual(error as? ServiceError, expected) }
            XCTAssertEqual(StubURLProtocol.calls.count, 1)
        }
    }

    func testSharingRejectsMalformedOrExpiredServerLink() async {
        for (url, expiry, status) in [("https://evil.test/p/token", "2099-01-01T00:00:00Z", "pending"),
                                     (shareURL, "2000-01-01T00:00:00Z", "pending"),
                                     (shareURL, "2099-01-01T00:00:00Z", "paid")] {
            StubURLProtocol.handle { _ in .http(200, "{\"share\":{\"url\":\"\(url)\",\"expiresAt\":\"\(expiry)\",\"status\":\"\(status)\"}}") }
            do { _ = try await shareService().shareSale(id: "existing"); XCTFail("Invalid link accepted") }
            catch { XCTAssertTrue(error is ServiceError) }
        }
    }

    func testSharePresentationRetryReturnAndExpiryPreserveSale() async {
        let now = Date()
        let sale = pendingShareSale(now: now)
        let snapshot = sale
        let link = PaymentShareLink(saleId: sale.id, url: URL(string: shareURL)!, expiresAt: sale.qr!.expiresAt!)
        let state = PaymentSharePresentation()
        await state.load(sale: sale, now: { now }) { throw ServiceError.network }
        XCTAssertEqual(state.state, .failed(.network))
        await state.load(sale: sale, now: { now }) {
            XCTAssertEqual(state.state, .loading)
            return link
        }
        XCTAssertEqual(state.state, .ready(link))
        state.invalidate() // Regresar al pago / interactive dismissal
        XCTAssertEqual(state.state, .unavailable)
        XCTAssertEqual(sale, snapshot)
        XCTAssertFalse(link.isUsable(for: sale, now: link.expiresAt))
        var paid = sale; paid.status = .paid
        XCTAssertFalse(link.isUsable(for: paid, now: now))
        var another = sale; another.id = "different-sale"
        XCTAssertFalse(link.isUsable(for: another, now: now))
        var demo = sale; demo.isDemo = true
        XCTAssertFalse(link.isUsable(for: demo, now: now))
        let extended = PaymentShareLink(saleId: sale.id, url: link.url, expiresAt: link.expiresAt.addingTimeInterval(1))
        XCTAssertFalse(extended.isUsable(for: sale, now: now), "Sharing cannot extend the existing QR lifetime")
    }

    func testDismissalAndExpiryRejectLateShareResponse() async {
        let now = Date()
        let sale = pendingShareSale(now: now)
        let link = PaymentShareLink(saleId: sale.id, url: URL(string: shareURL)!, expiresAt: sale.qr!.expiresAt!)
        let state = PaymentSharePresentation()
        await state.load(sale: sale, now: { now }) { state.invalidate(); return link }
        XCTAssertEqual(state.state, .unavailable)
        var clock = now
        await state.load(sale: sale, now: { clock }) { clock = link.expiresAt; return link }
        XCTAssertEqual(state.state, .unavailable)
        await state.load(sale: sale, now: { now }) { throw ServiceError.unauthorized }
        XCTAssertEqual(state.state, .failed(.unauthorized))
    }

    func testSharePreviewNeverExposesRealOrInactiveCharges() {
        let now = Date()
        var sale = Sale(id: "fixture", totalCents: 18500, status: .awaitingPayment, source: .quick,
                        items: [], qr: ChargeQR(qrString: "DEMO", expiresAt: now.addingTimeInterval(600)),
                        createdAt: now, isDemo: true)
        XCTAssertTrue(PaymentLinkPreview.isAvailable(sale: sale, demoControlsAvailable: true, now: now))
        XCTAssertFalse(PaymentLinkPreview.isAvailable(sale: sale, demoControlsAvailable: false, now: now))
        sale.isDemo = false
        XCTAssertFalse(PaymentLinkPreview.isAvailable(sale: sale, demoControlsAvailable: true, now: now))
        sale.isDemo = true
        for status in [SaleStatus.paid, .expired, .creating, .creationUnknown, .creationFailed] {
            sale.status = status
            XCTAssertFalse(PaymentLinkPreview.isAvailable(sale: sale, demoControlsAvailable: true, now: now))
        }
        sale.status = .awaitingPayment
        sale.qr?.expiresAt = now
        XCTAssertFalse(PaymentLinkPreview.isAvailable(sale: sale, demoControlsAvailable: true, now: now))
        sale.qr?.expiresAt = nil
        XCTAssertFalse(PaymentLinkPreview.isAvailable(sale: sale, demoControlsAvailable: true, now: now))
        XCTAssertEqual(PaymentLinkPreview.url.host, "example.invalid")
        XCTAssertTrue(PaymentLinkPreview.message.contains("no válido para pagar"))
    }

    func testReferenceCheckHoldsThenShrinksBeforeSettledReceipt() {
        XCTAssertEqual(PaymentSealGeometry.diameter(elapsed: 0), 274)
        XCTAssertEqual(PaymentSealGeometry.diameter(elapsed: 1), 274)
        XCTAssertEqual(PaymentSealGeometry.diameter(elapsed: 1.475), 207, accuracy: 0.001)
        XCTAssertEqual(PaymentSealGeometry.diameter(elapsed: 2.3), 140)
        XCTAssertEqual(PaymentSealGeometry.diameter(elapsed: 2.9), 75)
        XCTAssertEqual(PaymentSealGeometry.diameter(elapsed: nil), 75)
    }

    func testThreeSecondContractAndAccessibilityBypass() {
        XCTAssertTrue(PaymentCelebrationTiming.showsCelebration(elapsed: 2.99, reduceMotion: false, active: true))
        XCTAssertFalse(PaymentCelebrationTiming.showsCelebration(elapsed: 3, reduceMotion: false, active: true))
        XCTAssertFalse(PaymentCelebrationTiming.showsCelebration(elapsed: 0, reduceMotion: true, active: true))
        XCTAssertFalse(PaymentCelebrationTiming.showsCelebration(elapsed: 0.5, reduceMotion: false, active: false))
    }

    func testHapticEnvelopeRisesAndDropsLateOrBackgroundBeats() {
        let beats = PaymentHapticEnvelope.beats
        for i in 1..<beats.count { XCTAssertGreaterThan(beats[i].intensity, beats[i - 1].intensity) }
        XCTAssertTrue(PaymentHapticEnvelope.canPlay(scheduled: 0.4, elapsed: 0.41, active: true))
        XCTAssertFalse(PaymentHapticEnvelope.canPlay(scheduled: 0.4, elapsed: 0.8, active: true))
        XCTAssertFalse(PaymentHapticEnvelope.canPlay(scheduled: 0.4, elapsed: 0.41, active: false))
    }

    func testNonpaidCorrectionCancelsPresentationHapticsAndLateAnnouncement() async throws {
        let playback = PaymentCelebrationPlayback()
        var announcements = 0
        var beats: [CGFloat] = []
        let haptics = SystemHaptics(paymentImpactHandler: { beats.append($0) })
        // Unit-only correction fixtures; no production simulator/provider capability is added.
        for correction in [SaleStatus.creationUnknown, .creationFailed, .expired] {
            haptics.play(.paymentConfirmed)
            playback.transition(before: .awaitingPayment, after: .paid, permitted: true, active: true,
                                reduceMotion: false, haptics: haptics) { announcements += 1 }
            XCTAssertNotNil(playback.start)
            playback.transition(before: .paid, after: correction, permitted: false, active: true,
                                reduceMotion: false, haptics: haptics) { announcements += 1 }
            XCTAssertNil(playback.start, "Nonpaid status must immediately own the screen again")
        }
        try await Task.sleep(for: .milliseconds(3200))
        XCTAssertNil(playback.start)
        XCTAssertEqual(beats, [0.4, 0.4, 0.4], "All delayed success beats must be cancelled")
        XCTAssertEqual(announcements, 0, "No late receipt/actions announcement after correction")
    }

    func testPlaybackSettlesOnceAfterThreeSecondsAndDuplicateCannotRestartTimer() async throws {
        let playback = PaymentCelebrationPlayback()
        let haptics = RecordingHaptics()
        var completions = 0
        playback.transition(before: .awaitingPayment, after: .paid, permitted: true, active: true,
                            reduceMotion: false, haptics: haptics) { completions += 1 }
        let start = playback.start
        try await Task.sleep(for: .milliseconds(500))
        playback.transition(before: .paid, after: .paid, permitted: false, active: true,
                            reduceMotion: false, haptics: haptics) { completions += 1 }
        XCTAssertEqual(playback.start, start)
        XCTAssertEqual(completions, 0)
        try await Task.sleep(for: .milliseconds(2700))
        XCTAssertNil(playback.start)
        XCTAssertEqual(completions, 1)
    }

    func testPlaybackBypassesReducedBackgroundAndUnpermittedTransitions() {
        let playback = PaymentCelebrationPlayback()
        let haptics = RecordingHaptics()
        for (permitted, active, reduced) in [(true, true, true), (true, false, false), (false, true, false)] {
            playback.transition(before: .awaitingPayment, after: .paid, permitted: permitted, active: active,
                                reduceMotion: reduced, haptics: haptics) { XCTFail("No delayed completion") }
            XCTAssertNil(playback.start)
        }
    }

    func testPaymentCrescendoCancellationDropsRemainingBeats() async throws {
        var beats: [CGFloat] = []
        let haptics = SystemHaptics(paymentImpactHandler: { beats.append($0) })
        haptics.play(.paymentConfirmed)
        XCTAssertEqual(beats, [0.4])
        haptics.cancelPaymentFeedback()
        try await Task.sleep(for: .milliseconds(1600))
        XCTAssertEqual(beats, [0.4])
    }

    func testBackgroundCancelsAndDoesNotReplayHapticsOnForeground() async throws {
        var beats: [CGFloat] = []
        let haptics = SystemHaptics(paymentImpactHandler: { beats.append($0) })
        haptics.play(.paymentConfirmed)
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        try await Task.sleep(for: .milliseconds(1600))
        XCTAssertEqual(beats, [0.4])
    }

    func testDisabledPaymentStaysSilentAndKeepsGuard() async throws {
        let haptics = RecordingHaptics()
        let app = AppModel(setup: .demo(DemoService(store: .memory)), haptics: haptics)
        do {
            try await app.startCharge(SaleRequest(idempotencyKey: "disabled", items: [], amountCents: 18500, concept: nil), origin: .quick)
            XCTFail("Must remain blocked")
        } catch { XCTAssertEqual(error as? ServiceError, .paymentsDisabled) }
        XCTAssertTrue(haptics.events.isEmpty)
        XCTAssertNil(app.charge)
    }

    func testFreshVisiblePaymentSurvivesCatalogAndDuplicateUpdates() async throws {
        let defaults = UserDefaults(suiteName: "payment-polish-\(UUID())")!
        let haptics = RecordingHaptics()
        let demo = DemoService(store: .memory)
        let app = AppModel(setup: .demo(demo), haptics: haptics, defaults: defaults)
        _ = try await demo.signUp(email: "polish@example.com", password: DemoFixture.password)
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar Luna", email: "polish@example.com"))
        _ = try await demo.submitBankAccount(holderName: "R", clabe: "002010077777777771", entity: .person,
                                           idempotencyKey: "bank", acknowledgeUnknownPrevious: false)
        await demo.demoSetBankStatus(.active)
        await app.refreshMerchant()
        try await app.startCharge(SaleRequest(idempotencyKey: "payment", items: [], amountCents: 18500, concept: nil), origin: .quick)
        var sale = try XCTUnwrap(app.charge?.sale)
        let count = haptics.events.count
        for status in [SaleStatus.creationFailed, .creationUnknown, .expired, .awaitingPayment] {
            app.paidMotionSaleID = sale.id // simulate a stale permit from a prior UI update
            sale.status = status
            app.applySaleUpdate(sale)
            XCTAssertNil(app.paidMotionSaleID)
            XCTAssertEqual(haptics.events.count, count)
        }
        sale.status = .paid
        // A catalog response races the visible checkout's payment read-back.
        app.sales = [sale]
        app.applySaleUpdate(sale)
        XCTAssertEqual(app.paidMotionSaleID, sale.id)
        XCTAssertEqual(haptics.events.filter { $0 == .paymentConfirmed }.count, 1)
        app.applySaleUpdate(sale)
        XCTAssertEqual(app.paidMotionSaleID, sale.id, "Duplicate read-back must preserve the unclaimed event")
        app.paidMotionSaleID = nil // presentation claims once
        sale.status = .awaitingPayment
        app.applySaleUpdate(sale)
        sale.status = .paid
        app.applySaleUpdate(sale)
        XCTAssertNil(app.paidMotionSaleID, "A stale state regression cannot replay a paid sale")
        XCTAssertEqual(haptics.events.filter { $0 == .paymentConfirmed }.count, 1)
        app.leaveCharge()
    }
}
