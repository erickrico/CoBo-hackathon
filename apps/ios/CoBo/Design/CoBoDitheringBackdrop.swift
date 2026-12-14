import SwiftUI

/// Shared decorative Paper simplex/4x4 flow. Draw behind content, never on a QR
/// surface. `phase` is an offset in seconds; `intensity` is applied exactly once.
/// Fade coordinates are normalized to the view height; equal endpoints disable it.
struct CoBoDitheringBackdrop: View {
    var phase: Double = 0
    var intensity: Double = 1
    var isVisible: Bool = true
    var fadeStart: Double = 0
    var fadeEnd: Double = 0.7956
    var respondsToTilt: Bool = false

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var visible = false
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    @State private var clock = CoBoDitheringClock()
    @State private var parallax = TiltParallax()

    private var running: Bool {
        CoBoDitheringClock.shouldRun(visible: visible && isVisible, active: scenePhase == .active,
                                    reduceMotion: reduceMotion, lowPower: lowPower, intensity: intensity)
    }

    var body: some View {
        GeometryReader { geometry in
            if isVisible && intensity > 0 {
                TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: !running)) { context in
                    let seconds = reduceMotion || lowPower ? phase : phase + clock.elapsed(at: context.date)
                    // Paper's black backfill also fades into the actual page.
                    // Light appearance uses white backfill for an intentional adaptation.
                    Rectangle().fill(Color(light: 0xFFFFFF, dark: 0x000000))
                        .colorEffect(ShaderLibrary.coboDithering(
                            .float2(geometry.size), .float(seconds), .float(intensity),
                            .float(fadeStart), .float(fadeEnd),
                            .float2(ParallaxFilter.offset(parallax.tilt, depth: 0.5))))
                }
            }
        }
        .accessibilityHidden(true)
        .allowsHitTesting(false)
        .onAppear { visible = true; sync() }
        .onDisappear { visible = false; sync() }
        .onChange(of: running) { _, _ in sync() }
        .onChange(of: respondsToTilt) { _, _ in sync() }
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
            sync()
        }
    }

    private func sync() {
        clock.setRunning(running, at: Date())
        if running && respondsToTilt { parallax.start() } else { parallax.stop() }
    }
}

/// Accumulated visible time avoids a phase jump or replay after backgrounding.
/// No timers, tasks or polling: TimelineView owns the bounded render schedule.
struct CoBoDitheringClock {
    private(set) var accumulated: TimeInterval = 0
    private(set) var started: Date?

    static func shouldRun(visible: Bool, active: Bool, reduceMotion: Bool,
                          lowPower: Bool, intensity: Double) -> Bool {
        visible && active && !reduceMotion && !lowPower && intensity > 0
    }

    func elapsed(at date: Date) -> TimeInterval {
        accumulated + (started.map { max(0, date.timeIntervalSince($0)) } ?? 0)
    }

    mutating func setRunning(_ running: Bool, at date: Date) {
        if running {
            if started == nil { started = date }
        } else if started != nil {
            accumulated = elapsed(at: date)
            started = nil
        }
    }
}
