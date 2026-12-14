import SwiftUI
import CoreMotion

/// A sale has one irreversible first-paid marker. Store by merchant, ledger and sale,
/// before dispatching feedback. Reopening/restoring an already-paid sale consumes it silently.
enum PaidMotionGate {
    static func consume(account: String, ledger: String, saleID: String, before: SaleStatus?,
                        after: SaleStatus, foreground: Bool, visible: Bool, defaults: UserDefaults) -> Bool {
        guard after == .paid else { return false }
        let identity = [account, ledger, saleID].map { Data($0.utf8).base64EncodedString() }.joined(separator: ".")
        let key = "cobo.motion.firstPaid.v1." + identity
        guard !defaults.bool(forKey: key) else { return false }
        defaults.set(true, forKey: key)
        return before != nil && before != .paid && foreground && visible
    }

    static func announcement(total: Int, tip: Int) -> String {
        func pesos(_ cents: Int) -> String { "\(cents / 100) pesos con \(cents % 100) centavos" }
        return "Pago recibido. Total \(pesos(total))." + (tip > 0 ? " Incluye \(pesos(tip)) de propina." : "")
    }
}

/// Time-driven drawing has no delayed callbacks: background/navigation immediately settles it.
private func progress(_ elapsed: Double, from: Double = 0, duration: Double) -> Double {
    let t = min(1, max(0, (elapsed - from) / duration))
    return 1 - pow(1 - t, 3)
}

// MARK: Welcome hero (Paper p-A-0 AC0-0): entrance, ambient loop, tilt parallax

/// Pure timeline for the welcome hero. `elapsed == nil` is the settled still (Reduce Motion, background,
/// Low Power, first frame for snapshots). The entrance lands exactly on the loop's t = 0 pose, and each loop
/// cycle ends where it starts, so nothing ever jumps.
enum WelcomeMotion {
    /// Entrance: product tiles slide in, receipt rises and its lines draw, then the paid seal lands.
    static let entrance: Double = 0.74
    /// One calm "product → receipt → paid" cycle. Long enough to read as ambient, never as a bounce.
    static let period: Double = 6.4
    /// Product tiles breathe at most this far (pt in the 350 × 294 artboard).
    static let floatAmplitude: CGFloat = 3

    struct Frame: Equatable {
        var tiles: Double = 1          // entrance fade/slide 0 → 1
        var receipt: Double = 1        // receipt lines drawn 0 → 1
        var receiptRise: Double = 1    // receipt card offset 0 → 1 (entrance only)
        var seal: Double = 1           // paid seal opacity / landing 0 → 1
        var leftFloat: CGFloat = 0
        var rightFloat: CGFloat = 0
        var cardFloat: CGFloat = 0

        static let settled = Frame()
    }

    static func frame(elapsed: Double?) -> Frame {
        guard let elapsed else { return .settled }
        if elapsed < entrance {
            return Frame(tiles: progress(elapsed, duration: 0.42),
                         receipt: progress(elapsed, from: 0.18, duration: 0.24),
                         receiptRise: progress(elapsed, from: 0.18, duration: 0.24),
                         seal: progress(elapsed, from: 0.42, duration: 0.3))
        }
        return loop(elapsed - entrance)
    }

    /// Ambient cycle. Tiles drift on offset sines (whole cycles, so seamless). Late in the cycle the seal
    /// lifts off, the receipt lines redraw (a new sale), and the seal lands again: the hero's story, quietly.
    static func loop(_ t: Double) -> Frame {
        let phase = t.truncatingRemainder(dividingBy: period) / period   // 0 ..< 1
        let wave = { (offset: Double) in CGFloat(sin(2 * .pi * (phase + offset))) }
        // The drift eases in over the first 1.2 s so the loop starts exactly on the entrance's last frame.
        let ramp = CGFloat(min(1, max(0, t / 1.2)))
        var f = Frame()
        f.leftFloat = -floatAmplitude * wave(0) * ramp
        f.rightFloat = floatAmplitude * wave(0.18) * ramp
        f.cardFloat = -1.5 * wave(0.09) * ramp
        let s = phase * period                                            // seconds into this cycle
        // 4.2–4.5 s seal lifts and lines clear; 4.5–5.1 s lines redraw; 5.3–5.75 s seal lands.
        let clear = 1 - progress(s, from: 4.2, duration: 0.3)
        f.receipt = s < 4.5 ? clear : progress(s, from: 4.5, duration: 0.6)
        f.seal = s < 5.3 ? clear : progress(s, from: 5.3, duration: 0.45)
        return f
    }

    /// Battery and accessibility policy shared by the loop and the tilt sensor.
    static func runsAmbient(reduceMotion: Bool, lowPower: Bool, active: Bool, visible: Bool) -> Bool {
        !reduceMotion && !lowPower && active && visible
    }
}

/// Normalised device tilt → bounded parallax. Pure, so it is unit tested without a sensor.
struct ParallaxFilter {
    /// Largest layer offset, in pt. Every layer is clamped to it.
    static let maxOffset: CGFloat = 8
    /// Tilt (radians) that reaches full deflection: ±20°.
    static let fullTilt: Double = 0.35
    /// Low-pass weight per 30 Hz sample (≈ 200 ms response).
    static let smoothing: Double = 0.16
    /// The rest position slowly follows how the phone is held, so a new grip re-centres within a few seconds.
    static let recentre: Double = 0.012

    private(set) var reference: (pitch: Double, roll: Double)?
    private(set) var tilt: CGSize = .zero   // each axis −1 ... 1

    mutating func update(pitch: Double, roll: Double) -> CGSize {
        guard pitch.isFinite, roll.isFinite else { return tilt }
        guard var ref = reference else { reference = (pitch, roll); return tilt }
        ref.pitch += (pitch - ref.pitch) * Self.recentre
        ref.roll += (roll - ref.roll) * Self.recentre
        reference = ref
        let target = CGSize(width: Self.clamp((roll - ref.roll) / Self.fullTilt),
                            height: Self.clamp((pitch - ref.pitch) / Self.fullTilt))
        tilt.width += (target.width - tilt.width) * Self.smoothing
        tilt.height += (target.height - tilt.height) * Self.smoothing
        return tilt
    }

    mutating func reset() { reference = nil; tilt = .zero }

    /// Offset for a layer at `depth` (0 = fixed background, 1 = nearest). Never exceeds `maxOffset`.
    static func offset(_ tilt: CGSize, depth: CGFloat) -> CGSize {
        let d = min(1, max(0, depth))
        return CGSize(width: clamp(tilt.width) * d * maxOffset, height: clamp(tilt.height) * d * maxOffset)
    }

    private static func clamp(_ v: Double) -> Double { min(1, max(-1, v)) }
    private static func clamp(_ v: CGFloat) -> CGFloat { min(1, max(-1, v)) }
}

/// Anything that can stream attitude samples (pitch, roll). Production: Core Motion; tests: a fake.
protocol TiltSource: AnyObject {
    var isAvailable: Bool { get }
    func start(_ sample: @escaping (_ pitch: Double, _ roll: Double) -> Void)
    func stop()
}

/// Device-motion attitude at 30 Hz on the main queue. No permission prompt: attitude is not activity data.
/// The simulator and devices without a gyroscope report unavailable, and the hero stays still.
final class CoreMotionTiltSource: TiltSource {
    private let manager = CMMotionManager()
    var isAvailable: Bool { manager.isDeviceMotionAvailable }
    func start(_ sample: @escaping (Double, Double) -> Void) {
        guard isAvailable, !manager.isDeviceMotionActive else { return }
        manager.deviceMotionUpdateInterval = 1 / 30
        manager.startDeviceMotionUpdates(to: .main) { motion, _ in
            guard let a = motion?.attitude else { return }
            sample(a.pitch, a.roll)
        }
    }
    func stop() { if manager.isDeviceMotionActive { manager.stopDeviceMotionUpdates() } }
}

/// Owns the sensor for one visible hero. Starting twice is a no-op; stopping always releases the sensor and
/// returns the layers to rest.
@MainActor @Observable
final class TiltParallax {
    private(set) var tilt: CGSize = .zero
    private(set) var running = false
    @ObservationIgnored private var filter = ParallaxFilter()
    @ObservationIgnored private let source: TiltSource

    init(source: TiltSource = CoreMotionTiltSource()) { self.source = source }

    var isAvailable: Bool { source.isAvailable }

    func start() {
        guard !running, source.isAvailable else { return }
        running = true
        filter.reset()
        source.start { [weak self] pitch, roll in
            MainActor.assumeIsolated { self?.ingest(pitch: pitch, roll: roll) }
        }
    }

    func stop() {
        guard running else { return }
        source.stop()
        running = false
        filter.reset()
        tilt = .zero
    }

    /// Internal for tests: one attitude sample.
    func ingest(pitch: Double, roll: Double) {
        guard running else { return }
        let next = filter.update(pitch: pitch, roll: roll)
        // Skip sub-0.1 pt changes so a phone lying still does not redraw the hero.
        if abs(next.width - tilt.width) * ParallaxFilter.maxOffset > 0.1
            || abs(next.height - tilt.height) * ParallaxFilter.maxOffset > 0.1 { tilt = next }
    }
}

struct WelcomeMotionHero: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var entrancePlayed = false
    @State private var start: Date?
    @State private var visible = false
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    @State private var parallax = TiltParallax()

    private var ambient: Bool {
        WelcomeMotion.runsAmbient(reduceMotion: reduceMotion, lowPower: lowPower,
                                  active: scenePhase == .active, visible: visible)
    }

    var body: some View {
        // 30 fps is plenty for ≤ 3 pt drift and halves the redraw cost on ProMotion screens.
        TimelineView(.animation(minimumInterval: 1 / 30, paused: start == nil)) { context in
            let f = WelcomeMotion.frame(elapsed: start.map { context.date.timeIntervalSince($0) })
            HeroArt(frame: f, tilt: parallax.tilt)
        }
        .accessibilityHidden(true).allowsHitTesting(false)
        .onAppear { visible = true; sync() }
        .onDisappear { visible = false; sync() }
        .onChange(of: scenePhase) { _, _ in sync() }
        .onChange(of: reduceMotion) { _, _ in sync() }
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
            sync()
        }
    }

    /// One place decides what runs. Anything that stops the motion settles it immediately (no delayed work).
    private func sync() {
        let active = scenePhase == .active && visible
        guard active, !reduceMotion else {
            start = nil
            parallax.stop()
            if active { entrancePlayed = true } // Reduce Motion: the still counts as the entrance
            return
        }
        if !entrancePlayed {
            entrancePlayed = true
            if start == nil { start = Date() }
        } else if ambient, start == nil {
            // Returning from background: resume the loop at its settled pose, never replay the entrance.
            start = Date().addingTimeInterval(-WelcomeMotion.entrance)
        } else if !ambient {
            start = nil
        }
        if ambient { parallax.start() } else { parallax.stop() }
        if !ambient, start != nil {
            // Low Power: let the 0.74 s entrance finish, then hold still.
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(WelcomeMotion.entrance))
                if !ambient { start = nil }
            }
        }
    }
}

/// The 350 × 294 artboard drawn for one frame. Depths: rings 0.2, card 0.5, tiles 0.85–1, seal 0.7.
private struct HeroArt: View {
    let frame: WelcomeMotion.Frame
    let tilt: CGSize

    var body: some View {
        let f = frame
        let ring = ParallaxFilter.offset(tilt, depth: 0.2)
        let card = ParallaxFilter.offset(tilt, depth: 0.5)
        let left = ParallaxFilter.offset(tilt, depth: 1)
        let right = ParallaxFilter.offset(tilt, depth: 0.85)
        let seal = ParallaxFilter.offset(tilt, depth: 0.7)
        GeometryReader { geo in
            ZStack {
                ZStack {
                    Circle().stroke(CB.line, lineWidth: 1).frame(width: 260, height: 260)
                    Circle().stroke(CB.line, lineWidth: 1).frame(width: 192, height: 192)
                }
                .position(x: 175 + ring.width, y: 147 + ring.height)
                product("icon-product-ropa-playera", width: 92, height: 106)
                    .rotationEffect(.degrees(-12)).opacity(f.tiles)
                    .position(x: 84 - 12 * (1 - f.tiles) + left.width,
                              y: 98 + 8 * (1 - f.tiles) + f.leftFloat + left.height)
                product("bag", width: 96, height: 110)
                    .rotationEffect(.degrees(12)).opacity(f.tiles)
                    .position(x: 259 + 12 * (1 - f.tiles) + right.width,
                              y: 180 + 8 * (1 - f.tiles) + f.rightFloat + right.height)
                VStack(spacing: 17) {
                    Glyph(name: "icon-bolt-hero", size: 48, color: CB.onPrimary)
                    VStack(spacing: 10) {
                        ReceiptLine(draw: f.receipt).frame(width: 64, height: 2)
                        ReceiptLine(draw: f.receipt).frame(width: 40, height: 2)
                    }
                }
                .frame(width: 120, height: 142)
                .background(RoundedRectangle(cornerRadius: 28).fill(CB.inkStrong))
                .position(x: 175 + card.width, y: 156 + 8 * (1 - f.receiptRise) + f.cardFloat + card.height)
                // Option A (Paper p-B-0 A1/A2): the paid seal is the hero's one accent moment.
                Glyph(name: "icon-paid-check", size: 18, color: CB.onAccent)
                    .frame(width: 38, height: 38).background(Circle().fill(CB.accent))
                    .scaleEffect(0.9 + 0.1 * f.seal)
                    .opacity(f.seal).position(x: 244 + seal.width, y: 70 + 4 * (1 - f.seal) + seal.height)
            }
            .frame(width: 350, height: 294)
            .scaleEffect(min(geo.size.width / 350, geo.size.height / 294), anchor: .topLeading)
            .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
        }
    }

    private func product(_ glyph: String, width: CGFloat, height: CGFloat) -> some View {
        Group {
            if glyph == "bag" { Image(systemName: "bag").font(.system(size: 46, weight: .ultraLight)).foregroundStyle(CB.ink) }
            else { Glyph(name: glyph, size: 52) }
        }
            .frame(width: width, height: height)
            .background(RoundedRectangle(cornerRadius: 22).fill(CB.surface))
            .overlay(RoundedRectangle(cornerRadius: 22).stroke(CB.line, lineWidth: 1))
    }
}

/// A receipt line drawn left to right.
private struct ReceiptLine: View {
    let draw: Double
    var body: some View {
        GeometryReader { geo in
            Capsule().fill(CB.onPrimary)
                .frame(width: geo.size.width * max(0, min(1, draw)))
                .opacity(draw > 0.01 ? 1 : 0)
        }
    }
}

/// Payment confirmation colours follow the app's own appearance (Sistema / Claro / Oscuro). Never an inverted
/// theme (Paper c-df50be). The check is the Talavera accent (Option A, Paper p-B-0 A7/A8): 7.45:1 on white,
/// 8.29:1 on #0C0C0D, and ≥ 5:1 over the passing sweep tone.
enum PaidMotionPalette {
    static let check = CB.accent
    static let page = CB.bg
    /// The sweep is a tone of the current page, visible in both themes but never louder than the check.
    static let sweep = CB.softPressed
}

enum PaymentCelebrationTiming {
    static let duration: Double = 3
    static func showsCelebration(elapsed: Double, reduceMotion: Bool, active: Bool) -> Bool {
        !reduceMotion && active && elapsed >= 0 && elapsed < duration
    }
}

enum PaymentSealGeometry {
    /// Hold the large check, shrink to the second reference pose, then yield to the receipt mark at 3s.
    static func diameter(elapsed: Double?) -> Double {
        guard let elapsed else { return 75 }
        let t = min(1, max(0, (elapsed - 1.05) / 0.85))
        let eased = t * t * (3 - 2 * t)
        let settle = min(1, max(0, (elapsed - 2.35) / 0.5))
        return 274 - 134 * eased - 65 * settle * settle * (3 - 2 * settle)
    }
}

/// Owns the temporary presentation, not payment truth. The service/model remains authoritative.
@MainActor @Observable
final class PaymentCelebrationPlayback {
    private(set) var start: Date?
    // Mutated only on MainActor; nonisolated access is solely for cancellation at exclusive deinit.
    @ObservationIgnored nonisolated(unsafe) private var task: Task<Void, Never>?

    func transition(before: SaleStatus, after: SaleStatus, permitted: Bool, active: Bool, reduceMotion: Bool,
                    haptics: HapticsPerforming, completion: @escaping () -> Void) {
        guard after == .paid else { stop(haptics: haptics); return }
        guard before != .paid, permitted,
              PaymentCelebrationTiming.showsCelebration(elapsed: 0, reduceMotion: reduceMotion, active: active) else { return }
        task?.cancel()
        start = Date()
        task = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(PaymentCelebrationTiming.duration)) } catch { return }
            guard let self else { return }
            self.start = nil
            completion()
        }
    }

    func stop(haptics: HapticsPerforming) {
        // An outgoing QR-only view must not cancel the fresh paid event's feedback.
        let wasPlaying = start != nil
        task?.cancel()
        task = nil
        start = nil
        if wasPlaying { haptics.cancelPaymentFeedback() }
    }

    deinit { task?.cancel() }
}

/// Only the stroke outside the white panel moves. QR modules, scale and quiet zone never animate.
struct QRIdleSurround: View {
    let active: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    private var animates: Bool { active && !reduceMotion && !lowPower }

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: !animates)) { context in
            let phase = animates ? context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 2.4) / 2.4 : 0
            RoundedRectangle(cornerRadius: 30)
                .strokeBorder(CB.accent.opacity(animates ? 0.35 + 0.45 * (1 + sin(phase * 2 * .pi)) / 2 : 0.55), lineWidth: 2)
                .padding(-7)
                .overlay {
                    if active {
                        RoundedRectangle(cornerRadius: 30)
                            .stroke(AngularGradient(colors: [.clear, .clear, CB.accent.opacity(0.2), CB.accent, .clear],
                                                    center: .center, startAngle: .degrees(phase * 360),
                                                    endAngle: .degrees(phase * 360 + 360)), lineWidth: 3)
                            .padding(-7)
                    }
                }
                .opacity(active ? 1 : 0)
        }
        .allowsHitTesting(false).accessibilityHidden(true)
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
    }
}

/// Talavera seal draws once and settles into the smaller receipt mark, without a spring bounce.
struct PaidMotionSeal: View {
    let start: Date?
    var compact = false
    var ringReach: CGFloat = 0
    var decorativeScale: CGFloat = 1
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 60, paused: start == nil || reduceMotion)) { context in
            let elapsed = reduceMotion ? 3 : start.map { context.date.timeIntervalSince($0) } ?? 3
            let draw = progress(elapsed, from: 0.12, duration: 0.7)
            let diameter = PaymentSealGeometry.diameter(elapsed: start == nil || reduceMotion ? nil : elapsed)
                * (compact ? 0.85 : 1) * decorativeScale
            ZStack {
                Circle().fill(PaidMotionPalette.check)
                PaidCheck().trim(from: 0, to: draw)
                    .stroke(CB.onAccent, style: StrokeStyle(lineWidth: min(9, max(4, diameter * 0.06)), lineCap: .round, lineJoin: .round))
                    .frame(width: min(70, diameter * 0.5), height: min(54, diameter * 0.386))
            }
                .frame(width: diameter, height: diameter)
                .background {
                    if start != nil && !reduceMotion && ringReach > 0 {
                        ZStack {
                            ForEach(0..<3) { index in
                                let p = progress(elapsed, from: Double(index) * 0.35, duration: 2.2)
                                Circle().stroke(CB.accent.opacity((1 - p) * 0.32), lineWidth: 2)
                                    .frame(width: 140 + ringReach * p, height: 140 + ringReach * p)
                            }
                        }
                        .frame(width: diameter, height: diameter)
                    } else {
                        Circle().stroke(CB.accent.opacity(0.12), lineWidth: 1)
                            .frame(width: diameter * 2.08, height: diameter * 2.08)
                        Circle().stroke(CB.accent.opacity(0.25), lineWidth: 1)
                            .frame(width: diameter * 1.68, height: diameter * 1.68)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: (compact ? 126 : start == nil ? 160 : 280) * decorativeScale)
        }
        .accessibilityHidden(true)
    }
}

private struct PaidCheck: Shape {
    func path(in rect: CGRect) -> Path {
        Path { p in
            p.move(to: CGPoint(x: 0, y: rect.height * 0.5))
            p.addLine(to: CGPoint(x: rect.width * 0.35, y: rect.height))
            p.addLine(to: CGPoint(x: rect.width, y: 0))
        }
    }
}
