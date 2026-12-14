import SwiftUI

// Interaction states (Paper p-8-0 "Interaction audit · Button states": 7BN-0 buttons, 7DH-0 small controls,
// 7DI-0 key pressed, 7HH-0 creating QR, 7J4-0 zero amount, 7KX-0 rules). Values from get_jsx.
//
// Rules: pressed is an immediate fill change (optional 98% scale, removed with Reduce Motion), 100–150 ms.
// Release outside cancels (system Button behavior). Loading keeps width + position, shows a spinner and a verb, and
// ignores repeat taps. Disabled shows no pressed response. Selected is a persistent state with a non-color cue.

extension CB {
    static let primaryPressed = Color(light: 0x333333, dark: 0xCFCFD2)
    /// Soft surfaces: secondary-loading/disabled fill, Persona/Empresa idle, icon circles.
    static let soft = Color(light: 0xF5F5F5, dark: 0x1C1C1E)
    /// Pressed soft surfaces, text actions, secondary pressed; also the disabled primary fill.
    static let softPressed = Color(light: 0xE7E7E7, dark: 0x2E2E31)
    /// Keypad key and icon circle while the finger is down.
    static let keyPressed = Color(light: 0xD6D6D6, dark: 0x3A3A3D)
    static let disabledFill = Color(light: 0xE7E7E7, dark: 0x2A2A2D)
    /// Disabled label (≈5.7:1 on white, ≈4.8:1 on #E7E7E7).
    static let disabledInk = Color(light: 0x666666, dark: 0x939398) // dark ≥ 4.5:1 on #2A2A2D (review T4)
    /// Locked keypad digit / unavailable icon glyph.
    static let lockedInk = Color(light: 0x888888, dark: 0x7C7C82)
    /// Google label: #111111 in both themes (on white in light, on #F2F2F2 in dark).
    static let googleInk = Color(hex: 0x111111)
    static let secondaryBorder = Color(light: 0xD6D6D6, dark: 0x3A3A3D)
    /// Secondary idle fill: white in light, #1C1C1E in dark (Paper p-9-0).
    static let secondaryFill = Color(light: 0xFFFFFF, dark: 0x1C1C1E)
    static let secondaryBorderPressed = Color(light: 0xBDBDBD, dark: 0x4A4A4E)
}

/// The kind of control. Each maps to one fill/border table (Paper 7BN-0 / 7DH-0).
enum ControlRole: Equatable {
    /// Black capsule CTA.
    case primary
    /// White, 1 pt outline (Google, edit, retry, gallery).
    case secondary
    /// No fill until pressed (links, "Lo haré después", rows, tab items).
    case text
    /// Soft circle (back, profile, inventory, add).
    case icon
    /// Cobro rápido keypad key.
    case key
    /// Product tile / icon tile.
    case tile
    /// Persistent choice (Persona/Empresa, sales filters, tips). Selected = Talavera accent fill + check.
    case choice(selected: Bool)
    /// No fill of its own: the label draws its pressed state from `controlPressed` (quick-charge circle).
    case bare
    /// Google sign-in: the 7BN secondary in light; light-filled #F2F2F2 with #111111 label in dark (Paper D01).
    case google
}

struct ControlAppearance: Equatable {
    var fill: Color
    var border: Color?
    /// Label color for controls whose label is drawn by the shared components.
    var ink: Color
}

enum ControlPhase: Equatable { case normal, pressed, loading, disabled }

extension ControlAppearance {
    /// Single source of truth for every state. `base` overrides the idle fill where a screen keeps its Paper surface
    /// (e.g. Caja inventory circle #F7F7F7). Loading wins over disabled; disabled never shows a pressed response.
    static func resolve(_ role: ControlRole, _ phase: ControlPhase, base: Color? = nil) -> ControlAppearance {
        switch role {
        case .primary:
            switch phase {
            case .normal, .loading: return .init(fill: CB.inkStrong, border: nil, ink: CB.onPrimary)
            case .pressed: return .init(fill: CB.primaryPressed, border: nil, ink: CB.onPrimary)
            case .disabled: return .init(fill: CB.disabledFill, border: nil, ink: CB.disabledInk)
            }
        case .google:
            switch phase {
            case .normal: return .init(fill: Color(light: 0xFFFFFF, dark: 0xF2F2F2), border: Color(light: 0xD6D6D6, dark: 0xF2F2F2), ink: CB.googleInk)
            case .pressed: return .init(fill: Color(light: 0xE7E7E7, dark: 0xCFCFD2), border: Color(light: 0xBDBDBD, dark: 0xCFCFD2), ink: CB.googleInk)
            case .loading: return .init(fill: Color(light: 0xF5F5F5, dark: 0xF2F2F2), border: Color(light: 0xD6D6D6, dark: 0xF2F2F2), ink: CB.googleInk)
            case .disabled: return .init(fill: Color(light: 0xF5F5F5, dark: 0x2A2A2D), border: Color(light: 0xE7E7E7, dark: 0x2A2A2D), ink: CB.disabledInk)
            }
        case .secondary:
            switch phase {
            case .normal: return .init(fill: base ?? CB.secondaryFill, border: CB.secondaryBorder, ink: CB.inkStrong)
            case .pressed: return .init(fill: CB.softPressed, border: CB.secondaryBorderPressed, ink: CB.inkStrong)
            case .loading: return .init(fill: CB.soft, border: CB.secondaryBorder, ink: CB.inkStrong)
            case .disabled: return .init(fill: CB.soft, border: CB.softPressed, ink: CB.disabledInk)
            }
        case .text:
            switch phase {
            case .normal, .loading: return .init(fill: .clear, border: nil, ink: CB.inkStrong)
            case .pressed: return .init(fill: CB.softPressed, border: nil, ink: CB.inkStrong)
            case .disabled: return .init(fill: .clear, border: nil, ink: CB.disabledInk)
            }
        case .icon:
            switch phase {
            case .normal, .loading: return .init(fill: base ?? CB.soft, border: nil, ink: CB.inkStrong)
            // An accent-filled icon control (active Ventas filter) darkens/lightens within the accent so its
            // onAccent glyph keeps ≥ 10:1; other icon controls use the neutral pressed fill.
            case .pressed: return .init(fill: base == CB.accent ? CB.accentPressed : CB.keyPressed, border: nil, ink: CB.inkStrong)
            case .disabled: return .init(fill: base ?? CB.soft, border: nil, ink: CB.lockedInk)
            }
        case .key:
            switch phase {
            case .normal, .loading: return .init(fill: CB.fieldFill, border: CB.keyBorder, ink: CB.ink)
            case .pressed: return .init(fill: CB.keyPressed, border: CB.keyBorder, ink: CB.ink)
            case .disabled: return .init(fill: CB.fieldFill, border: CB.keyBorder, ink: CB.lockedInk)
            }
        case .tile:
            switch phase {
            case .normal, .loading, .disabled: return .init(fill: base ?? CB.surface, border: nil, ink: CB.ink)
            case .pressed: return .init(fill: CB.softPressed, border: nil, ink: CB.ink)
            }
        case .bare:
            return .init(fill: .clear, border: nil, ink: phase == .disabled ? CB.disabledInk : CB.inkStrong)
        case .choice(let selected):
            switch (selected, phase) {
            case (true, .pressed): return .init(fill: CB.accentPressed, border: nil, ink: CB.onAccent)
            case (true, _): return .init(fill: CB.accent, border: nil, ink: CB.onAccent)
            case (false, .pressed): return .init(fill: CB.softPressed, border: nil, ink: CB.inkStrong)
            case (false, .disabled): return .init(fill: CB.soft, border: nil, ink: CB.disabledInk)
            case (false, _): return .init(fill: base ?? CB.soft, border: nil, ink: CB.inkStrong)
            }
        }
    }

    static func phase(pressed: Bool, enabled: Bool, loading: Bool) -> ControlPhase {
        if loading { return .loading }
        if !enabled { return .disabled }
        return pressed ? .pressed : .normal
    }
}

// MARK: Environment: lets a label draw its own pressed details (checkbox fill, quick-charge circle).

private struct ControlPressedKey: EnvironmentKey { static let defaultValue = false }
private struct ControlPhaseKey: EnvironmentKey { static let defaultValue = ControlPhase.normal }
private struct ForcedPressKey: EnvironmentKey { static let defaultValue = false }
private struct ForcedReduceMotionKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    /// True while the finger is down on an enabled, non-loading control.
    var controlPressed: Bool {
        get { self[ControlPressedKey.self] }
        set { self[ControlPressedKey.self] = newValue }
    }
    var controlPhase: ControlPhase {
        get { self[ControlPhaseKey.self] }
        set { self[ControlPhaseKey.self] = newValue }
    }
    /// DEBUG design QA only (states gallery): render a control as if the finger were down. Ignored in Release.
    var debugForcePressed: Bool {
        get { self[ForcedPressKey.self] }
        set { self[ForcedPressKey.self] = newValue }
    }
    /// DEBUG design QA only: render as if Reduce Motion were on. Ignored in Release.
    var debugForceReduceMotion: Bool {
        get { self[ForcedReduceMotionKey.self] }
        set { self[ForcedReduceMotionKey.self] = newValue }
    }
}

enum ControlMotion {
    /// 120 ms fill transition (spec: 100–150 ms).
    static let fill = Animation.easeOut(duration: 0.12)
    static let pressScale: CGFloat = 0.98
    /// 150 ms cross-fade between a label and its loading verb. Opacity only, so it stays under Reduce Motion.
    static let swap = Animation.easeOut(duration: 0.15)
    /// Selected ↔ unselected fill for persistent choices. Nil with Reduce Motion (the check glyph shifts layout).
    static func selection(reduceMotion: Bool) -> Animation? { reduceMotion ? nil : .easeOut(duration: 0.15) }
}

/// One ButtonStyle for every role. The fill/border sit behind the label in `radius` (≥ height/2 = capsule).
struct StateButtonStyle: ButtonStyle {
    var role: ControlRole
    var radius: CGFloat = 999
    var loading = false
    /// Overrides the environment (e.g. a CTA that looks unavailable but still validates on tap).
    var enabled: Bool? = nil
    var base: Color? = nil
    /// Optional 98% scale; never with Reduce Motion.
    var scales = true

    func makeBody(configuration: Configuration) -> some View {
        StateBody(configuration: configuration, style: self)
    }

    private struct StateBody: View {
        let configuration: Configuration
        let style: StateButtonStyle
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
        @Environment(\.debugForcePressed) private var forcePressed
        @Environment(\.debugForceReduceMotion) private var forceReduceMotion

        private var reduceMotion: Bool {
            #if DEBUG
            return systemReduceMotion || forceReduceMotion
            #else
            return systemReduceMotion
            #endif
        }

        private var pressed: Bool {
            #if DEBUG
            return configuration.isPressed || forcePressed
            #else
            return configuration.isPressed
            #endif
        }

        var body: some View {
            let enabled = (style.enabled ?? true) && isEnabled
            let phase = ControlAppearance.phase(pressed: pressed, enabled: enabled, loading: style.loading)
            let look = ControlAppearance.resolve(style.role, phase, base: style.base)
            let shape = RoundedRectangle(cornerRadius: style.radius, style: .continuous)
            configuration.label
                .environment(\.controlPressed, phase == .pressed)
                .environment(\.controlPhase, phase)
                .background(shape.fill(look.fill))
                .overlay { if let border = look.border { shape.strokeBorder(border, lineWidth: 1) } }
                .contentShape(shape)
                .scaleEffect(phase == .pressed && style.scales && !reduceMotion ? ControlMotion.pressScale : 1)
                .animation(ControlMotion.fill, value: phase)
        }
    }
}

/// 18 pt ring spinner (Paper 7BN: 2 pt stroke, 25% track). Decorative: the verb next to it carries the meaning.
struct RingSpinner: View {
    var color: Color = CB.onPrimary
    var size: CGFloat = 18
    var body: some View {
        // Capped at 60 fps: a 2 pt ring gains nothing from 120 Hz redraws while a request is in flight.
        TimelineView(.animation(minimumInterval: 1 / 60)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            let angle = (t.truncatingRemainder(dividingBy: 0.9) / 0.9) * 360
            ZStack {
                Circle().stroke(color.opacity(0.25), lineWidth: 2)
                Circle().trim(from: 0, to: 0.25)
                    .stroke(color, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                    .rotationEffect(.degrees(angle - 90))
            }
            .padding(1)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Spinner + verb, used inside any loading control so the control keeps its width and position.
struct LoadingLabel: View {
    let verb: String
    var token: TypeToken = .button
    var color: Color = CB.onPrimary
    var body: some View {
        HStack(spacing: 10) {
            RingSpinner(color: color)
            Text(verb).type(token, color).lineLimit(1).minimumScaleFactor(0.7)
        }
    }
}

/// Consent row: no row fill; the checkbox inside reads `controlPressed` (Paper 7DH-0: pressed box #E7E7E7).
struct ConsentButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        ConsentBody(configuration: configuration)
    }
    private struct ConsentBody: View {
        let configuration: Configuration
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.debugForcePressed) private var forcePressed
        var body: some View {
            #if DEBUG
            let pressed = configuration.isPressed || forcePressed
            #else
            let pressed = configuration.isPressed
            #endif
            configuration.label
                .environment(\.controlPressed, pressed && isEnabled)
                .opacity(isEnabled ? 1 : 0.6)
        }
    }
}
