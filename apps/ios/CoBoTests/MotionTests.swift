import XCTest
import SwiftUI
import UIKit
@testable import CoBo

final class MotionTests: XCTestCase {
    private var defaults: UserDefaults!
    private var suite: String!

    override func setUp() {
        suite = "motion-tests-\(UUID())"
        defaults = UserDefaults(suiteName: suite)!
    }
    override func tearDown() { defaults.removePersistentDomain(forName: suite) }

    private func event(_ before: SaleStatus? = .awaitingPayment, after: SaleStatus = .paid,
                       foreground: Bool = true, visible: Bool = true,
                       account: String = "merchant", ledger: String = "demo", sale: String = "sale") -> Bool {
        PaidMotionGate.consume(account: account, ledger: ledger, saleID: sale, before: before,
            after: after, foreground: foreground, visible: visible, defaults: defaults)
    }

    func testConfirmedTransitionOnceAcrossDuplicateReopenAndRelaunch() {
        XCTAssertTrue(event())
        XCTAssertFalse(event(.paid))
        XCTAssertFalse(event(nil))
        defaults = UserDefaults(suiteName: suite)!
        XCTAssertFalse(event())
        XCTAssertTrue(event(sale: "next-sale"))
    }

    func testRestoredAndBackgroundPaymentsAreConsumedSilently() {
        XCTAssertFalse(event(nil))
        XCTAssertFalse(event())
        XCTAssertFalse(event(foreground: false, sale: "background"))
        XCTAssertFalse(event(sale: "background"))
        XCTAssertFalse(event(visible: false, sale: "offscreen"))
        XCTAssertFalse(event(sale: "offscreen"))
        XCTAssertFalse(event(.paid, sale: "already-paid"))
    }

    func testLedgerAndAccountAreIndependentAndFailuresNeverCelebrate() {
        for status in [SaleStatus.creating, .awaitingPayment, .expired, .creationFailed, .creationUnknown] {
            XCTAssertFalse(event(after: status))
        }
        XCTAssertTrue(event())
        XCTAssertTrue(event(account: "another"))
        XCTAssertTrue(event(ledger: "live"))
    }

    func testAnnouncementUsesSnapshotTotalAndTip() {
        XCTAssertEqual(PaidMotionGate.announcement(total: 21275, tip: 2775),
            "Pago recibido. Total 212 pesos con 75 centavos. Incluye 27 pesos con 75 centavos de propina.")
        XCTAssertEqual(PaidMotionGate.announcement(total: 18500, tip: 0),
            "Pago recibido. Total 185 pesos con 0 centavos.")
    }

    // MARK: Payment result follows the app theme (Paper c-df50be)

    func testPaidPayoffUsesCurrentThemeNeverInverted() {
        for style in [UIUserInterfaceStyle.light, .dark] {
            let page = rgb(PaidMotionPalette.page, style)!
            let check = rgb(PaidMotionPalette.check, style)!
            let sweep = rgb(PaidMotionPalette.sweep, style)!
            // Same tokens the rest of the app uses in that appearance.
            XCTAssertEqual(page, rgb(CB.bg, style))
            XCTAssertEqual(check, rgb(CB.accent, style)) // Option A: the paid check is the Talavera accent
            XCTAssertGreaterThan(contrast(check, page), 7, "check must read clearly on the \(style.rawValue) page")
            XCTAssertNotEqual(sweep, page, "sweep must be visible")
            XCTAssertLessThan(contrast(sweep, page), contrast(check, page), "sweep never louder than the check")
        }
        // Light page stays light and dark stays dark: no inversion on confirmation.
        XCTAssertEqual(rgb(PaidMotionPalette.page, .light), 0xFFFFFF)
        XCTAssertEqual(rgb(PaidMotionPalette.page, .dark), 0x0C0C0D)
    }

    private func contrast(_ a: UInt32, _ b: UInt32) -> Double {
        func lum(_ c: UInt32) -> Double {
            func ch(_ v: UInt32) -> Double { let s = Double(v) / 255; return s <= 0.03928 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4) }
            return 0.2126 * ch(c >> 16 & 0xFF) + 0.7152 * ch(c >> 8 & 0xFF) + 0.0722 * ch(c & 0xFF)
        }
        let (l1, l2) = (lum(a), lum(b))
        return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
    }

    // MARK: Welcome loop (Paper c-k0rniw)

    func testWelcomeStillIsSettledAndEntranceStartsHidden() {
        XCTAssertEqual(WelcomeMotion.frame(elapsed: nil), .settled)
        let first = WelcomeMotion.frame(elapsed: 0)
        XCTAssertEqual(first.tiles, 0); XCTAssertEqual(first.seal, 0); XCTAssertEqual(first.receipt, 0)
    }

    func testEntranceHandsOffToLoopWithoutJump() {
        let before = WelcomeMotion.frame(elapsed: WelcomeMotion.entrance - 0.001)
        let after = WelcomeMotion.frame(elapsed: WelcomeMotion.entrance)
        XCTAssertEqual(before.tiles, 1, accuracy: 0.01)
        XCTAssertEqual(before.seal, 1, accuracy: 0.02)
        XCTAssertEqual(after, .settled)
    }

    func testLoopIsSeamlessAndActuallyLoops() {
        let p = WelcomeMotion.period
        // Same pose one full cycle later (after the drift has ramped in).
        for t in stride(from: 1.5, to: 1.5 + p, by: 0.37) {
            let a = WelcomeMotion.loop(t), b = WelcomeMotion.loop(t + p)
            XCTAssertEqual(a.leftFloat, b.leftFloat, accuracy: 0.001)
            XCTAssertEqual(a.seal, b.seal, accuracy: 0.001)
            XCTAssertEqual(a.receipt, b.receipt, accuracy: 0.001)
        }
        // End of a cycle meets its start.
        let end = WelcomeMotion.loop(2 * p - 0.0001), start = WelcomeMotion.loop(2 * p)
        XCTAssertEqual(end.leftFloat, start.leftFloat, accuracy: 0.01)
        XCTAssertEqual(end.seal, start.seal, accuracy: 0.001)
        // Each cycle re-tells the story: the seal lifts and the receipt redraws, then both return.
        XCTAssertEqual(WelcomeMotion.loop(p + 4.6).seal, 0, accuracy: 0.001)
        XCTAssertLessThan(WelcomeMotion.loop(p + 4.7).receipt, 1)
        XCTAssertEqual(WelcomeMotion.loop(p + 6.0).seal, 1, accuracy: 0.001)
        XCTAssertEqual(WelcomeMotion.loop(p + 6.0).receipt, 1, accuracy: 0.001)
    }

    func testLoopDriftStaysSubtle() {
        for t in stride(from: 0, to: 3 * WelcomeMotion.period, by: 0.05) {
            let f = WelcomeMotion.loop(t)
            for v in [f.leftFloat, f.rightFloat, f.cardFloat] {
                XCTAssertLessThanOrEqual(abs(v), WelcomeMotion.floatAmplitude + 0.0001)
            }
            XCTAssertTrue((0...1).contains(f.seal) && (0...1).contains(f.receipt))
        }
    }

    func testAmbientMotionPolicy() {
        XCTAssertTrue(WelcomeMotion.runsAmbient(reduceMotion: false, lowPower: false, active: true, visible: true))
        XCTAssertFalse(WelcomeMotion.runsAmbient(reduceMotion: true, lowPower: false, active: true, visible: true))
        XCTAssertFalse(WelcomeMotion.runsAmbient(reduceMotion: false, lowPower: true, active: true, visible: true))
        XCTAssertFalse(WelcomeMotion.runsAmbient(reduceMotion: false, lowPower: false, active: false, visible: true))
        XCTAssertFalse(WelcomeMotion.runsAmbient(reduceMotion: false, lowPower: false, active: true, visible: false))
    }

    // MARK: Tilt parallax (Paper c-z7a1ql)

    func testFirstSampleBecomesRestPosition() {
        var f = ParallaxFilter()
        XCTAssertEqual(f.update(pitch: 0.6, roll: -0.4), .zero)
        XCTAssertEqual(f.update(pitch: 0.6, roll: -0.4).width, 0, accuracy: 0.0001)
    }

    func testParallaxIsSmoothedAndCapped() {
        var f = ParallaxFilter()
        _ = f.update(pitch: 0, roll: 0)
        let first = f.update(pitch: 0, roll: 5) // wild sample
        XCTAssertGreaterThan(first.width, 0)
        XCTAssertLessThanOrEqual(first.width, ParallaxFilter.smoothing + 0.0001, "low-pass: no jump")
        var last = first
        for _ in 0..<200 { last = f.update(pitch: -5, roll: 5) }
        XCTAssertLessThanOrEqual(abs(last.width), 1); XCTAssertLessThanOrEqual(abs(last.height), 1)
        for depth in [0.0, 0.2, 0.5, 1, 3] as [CGFloat] {
            let o = ParallaxFilter.offset(CGSize(width: 4, height: -4), depth: depth)
            XCTAssertLessThanOrEqual(abs(o.width), ParallaxFilter.maxOffset)
            XCTAssertLessThanOrEqual(abs(o.height), ParallaxFilter.maxOffset)
        }
        XCTAssertEqual(ParallaxFilter.offset(CGSize(width: 1, height: 1), depth: 0), .zero)
    }

    func testHeldTiltSlowlyRecentres() {
        var f = ParallaxFilter()
        _ = f.update(pitch: 0, roll: 0)
        var t = CGSize.zero
        for _ in 0..<30 { t = f.update(pitch: 0, roll: 0.2) }   // ~1 s
        let peak = t.width
        for _ in 0..<600 { t = f.update(pitch: 0, roll: 0.2) }  // ~20 s held
        XCTAssertGreaterThan(peak, 0.2)
        XCTAssertLessThan(t.width, peak / 4)
    }

    func testNonFiniteSamplesAreIgnored() {
        var f = ParallaxFilter()
        _ = f.update(pitch: 0, roll: 0)
        XCTAssertEqual(f.update(pitch: .nan, roll: .infinity), .zero)
    }

    @MainActor
    func testUnavailableSensorNeverStarts() {
        let source = FakeTilt(available: false)
        let p = TiltParallax(source: source)
        p.start()
        XCTAssertFalse(p.running); XCTAssertEqual(source.starts, 0)
        p.ingest(pitch: 1, roll: 1)
        XCTAssertEqual(p.tilt, .zero)
    }

    @MainActor
    func testStartIsIdempotentAndStopReleasesSensorAndRecentres() {
        let source = FakeTilt(available: true)
        let p = TiltParallax(source: source)
        p.start(); p.start()
        XCTAssertEqual(source.starts, 1)
        source.emit(0, 0)
        for _ in 0..<20 { source.emit(0.1, 0.3) }
        XCTAssertNotEqual(p.tilt, .zero)
        p.stop()
        XCTAssertEqual(source.stops, 1); XCTAssertFalse(p.running); XCTAssertEqual(p.tilt, .zero)
        source.emit(0.3, 0.3) // late sample after stop is dropped
        XCTAssertEqual(p.tilt, .zero)
        p.stop()
        XCTAssertEqual(source.stops, 1)
    }

    // MARK: Shared control transitions

    func testSelectionTransitionRespectsReduceMotion() {
        XCTAssertNil(ControlMotion.selection(reduceMotion: true))
        XCTAssertNotNil(ControlMotion.selection(reduceMotion: false))
    }
}

private final class FakeTilt: TiltSource {
    let isAvailable: Bool
    private(set) var starts = 0, stops = 0
    private var handler: ((Double, Double) -> Void)?
    init(available: Bool) { isAvailable = available }
    func start(_ sample: @escaping (Double, Double) -> Void) { starts += 1; handler = sample }
    func stop() { stops += 1 }
    func emit(_ pitch: Double, _ roll: Double) { handler?(pitch, roll) }
}

final class BankAccountCardMotionTests: XCTestCase {
    func testShineFollowsTiltWithinTheCardAndRestsAtThePaperBand() {
        XCTAssertEqual(BankAccountCard.shineOffset(tilt: .zero), 0.545, accuracy: 0.0001, "rest pose B")
        XCTAssertEqual(BankAccountCard.shineOffset(tilt: CGSize(width: -9, height: 0)), 0.195, accuracy: 0.0001, "clamped, left edge")
        XCTAssertEqual(BankAccountCard.shineOffset(tilt: CGSize(width: 9, height: 0)), 0.895, accuracy: 0.0001, "clamped, right edge")
        XCTAssertEqual(BankAccountCard.maxRotation, 4)
        XCTAssertEqual(BankAccountCard.maxRotationX, 2)
    }
}
