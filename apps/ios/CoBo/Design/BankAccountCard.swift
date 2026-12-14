import SwiftUI

/// Receiving-account card shared by 1.06 "Revisa tu cuenta" and Tu perfil › "Datos de la cuenta" (Paper FNU
/// c-uhg91c). Shows the bank, the account type, the LEGAL holder and the CLABE.
///
/// * Bank identity: the name derived from the CLABE prefix, as text. No bank logos are bundled
///   and none are fetched (Paper c-oal86d): unknown banks read "Cuenta CLABE".
/// * CLABE: `.full` is masked 4-4-4-4-2 with a "Mostrar" reveal of all 18 digits; `.last4` (what the server keeps
///   after registration) is masked only and has no reveal.
/// * Shine (Paper c-quqo3k, GEN-0): a clipped 115° specular band and ≤ ±4° Y / ±2° X tilt that follow the device attitude through
///   `TiltParallax`. Runs only while visible, active, without Reduce Motion or Low Power; otherwise a still
///   highlight at rest. Text never moves relative to the card and hit targets stay put (the tilt is visual only).
struct BankAccountCard: View {
    enum Clabe: Equatable {
        case full(String)   // 18 digits, revealable
        case last4(String)  // stored accounts: masked only
    }

    let bankName: String?
    let entity: AccountEntity
    let holder: String
    let clabe: Clabe
    var onReveal: () -> Void = {}

    @State private var reveal = false
    @State private var parallax = TiltParallax()
    @State private var visible = false
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// Largest card rotation at full tilt (Paper GEN-0): ±4° around Y, ±2° around X.
    static let maxRotation: Double = 4
    static let maxRotationX: Double = 2

    var body: some View {
        let tilt = parallax.tilt
        content
            .padding(.horizontal, 21).padding(.vertical, 18)
            .background(RoundedRectangle(cornerRadius: 24).fill(LinearGradient(
                colors: [Color(light: 0xFFFFFF, dark: 0x26262A), CB.fieldFill], startPoint: .top, endPoint: .bottom)))
            .overlay { Self.shine(tilt: tilt).clipShape(RoundedRectangle(cornerRadius: 24)).allowsHitTesting(false) }
            .overlay(RoundedRectangle(cornerRadius: 24).stroke(CB.outline, lineWidth: 1))
            .shadow(color: .black.opacity(0.18), radius: 24, x: -tilt.width * 6, y: 12 - tilt.height * 4)
            .rotation3DEffect(.degrees(Double(tilt.width) * Self.maxRotation), axis: (x: 0, y: 1, z: 0), perspective: 0.6)
            .rotation3DEffect(.degrees(Double(-tilt.height) * Self.maxRotationX), axis: (x: 1, y: 0, z: 0), perspective: 0.6)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("bankAccountCard")
            .onAppear { visible = true; sync() }
            .onDisappear { visible = false; sync() }
            .onChange(of: scenePhase) { _, _ in sync() }
            .onChange(of: reduceMotion) { _, _ in sync() }
            .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
                lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
                sync()
            }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 10) {
                Text(bankName ?? "Cuenta CLABE").type(.rowTitle)
                Spacer(minLength: 8)
                Text(entity.label).type(.captionMedium, CB.accent)
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .background(Capsule().fill(Color(light: 0xE8EDFB, dark: 0x262C4D)))
            }
            .accessibilityElement(children: .combine)
            VStack(alignment: .leading, spacing: 6) {
                Text("Titular").type(.label, CB.textTertiary)
                Text(holder).type(.titleS).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 18)
            .accessibilityElement(children: .combine)
            HStack(alignment: .lastTextBaseline, spacing: 12) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("CLABE").type(.label, CB.textTertiary)
                    Text(clabeText).type(.rowValue).monospacedDigit()
                        .lineLimit(1).minimumScaleFactor(0.7)
                        .contentTransition(.numericText())
                        .accessibilityLabel(clabeAccessibility)
                }
                Spacer(minLength: 0)
                if case .full = clabe {
                    Button {
                        withAnimation(.easeOut(duration: 0.2)) { reveal.toggle() }
                        onReveal()
                    } label: {
                        Label(reveal ? "Ocultar" : "Mostrar", systemImage: reveal ? "eye.slash" : "eye")
                            .type(.bodyMedium, CB.accent)
                            .padding(.horizontal, 12).frame(minHeight: 44)
                    }
                    .buttonStyle(StateButtonStyle(role: .text, radius: 16, scales: false))
                    .padding(.trailing, -12)
                    .accessibilityIdentifier("review.revealClabe")
                    .accessibilityLabel(reveal ? "Ocultar CLABE" : "Mostrar CLABE completa")
                }
            }
            .padding(.top, 18)
        }
    }

    private var clabeText: String {
        switch clabe {
        case .full(let d): return Self.grouped(d, masked: !reveal)
        case .last4(let l): return "•••• •••• •••• ••" + String(l.prefix(2)) + " " + String(l.suffix(2))
        }
    }

    private var clabeAccessibility: String {
        switch clabe {
        case .full(let d) where reveal: return d.map(String.init).joined(separator: " ")
        case .full(let d): return "Terminación \(CLABE.last4(d))"
        case .last4(let l): return "Terminación \(l)"
        }
    }

    /// 4-4-4-4-2 grouping (Paper R4); masked keeps only the last four digits visible: "•••• •••• •••• ••77 71".
    static func grouped(_ digits: String, masked: Bool) -> String {
        let chars = Array(digits.prefix(18))
        var out = ""
        for (i, c) in chars.enumerated() {
            if i > 0 && i % 4 == 0 { out += " " }
            out.append(masked && i < chars.count - 4 ? "•" : c)
        }
        return out
    }

    /// Where the shine band sits along its 115° axis (0...1): 0.545 at rest (Paper band 45–64%), sliding toward
    /// the left (−) or right (+) edge with the Y tilt. Input is clamped.
    static func shineOffset(tilt: CGSize) -> Double {
        0.545 + 0.35 * min(1, max(-1, Double(tilt.width)))
    }

    /// Paper FQI shine: white ≤ 7% and accent 10% in a band, never more than 10% white over text.
    private static func shine(tilt: CGSize) -> some View {
        let c = shineOffset(tilt: tilt)
        let a = 115.0 * .pi / 180
        // 115° CSS angle → start/end unit points for the gradient axis.
        let dx = sin(a) * 0.5, dy = -cos(a) * 0.5
        return LinearGradient(stops: [
            .init(color: .clear, location: max(0, c - 0.12)),
            .init(color: Color.white.opacity(0.07), location: max(0, c - 0.04)),
            .init(color: CB.accent.opacity(0.10), location: min(1, c + 0.03)),
            .init(color: .clear, location: min(1, c + 0.12)),
        ], startPoint: UnitPoint(x: 0.5 - dx, y: 0.5 - dy), endPoint: UnitPoint(x: 0.5 + dx, y: 0.5 + dy))
    }

    /// One place decides whether the sensor runs; anything else returns the card to rest.
    private func sync() {
        let runs = WelcomeMotion.runsAmbient(reduceMotion: reduceMotion, lowPower: lowPower,
                                             active: scenePhase == .active, visible: visible)
        if runs { parallax.start() } else { parallax.stop() }
    }
}
