import SwiftUI

// MARK: Buttons (states: Design/States.swift, Paper p-8-0)

struct PrimaryButton: View {
    let title: String
    var enabled: Bool = true
    var loading: Bool = false
    /// Paper 7BN "WAIT": spinner + explicit verb ("Creando código…"). Falls back to the title.
    var loadingTitle: String? = nil
    var height: CGFloat = 56
    var trailingGlyph: String? = nil
    var leadingGlyph: String? = nil
    var leadingPlus: Bool = false
    var validatesOnTap = false
    let action: () -> Void

    var body: some View {
        let ink = enabled || loading ? CB.onPrimary : CB.disabledInk
        Button {
            guard !loading else { return } // repeat taps while working are ignored
            action()
        } label: {
            ZStack {
                if loading {
                    LoadingLabel(verb: loadingTitle ?? title)
                } else {
                    HStack(spacing: 10) {
                        if let leadingGlyph { Glyph(name: leadingGlyph, size: 20, color: ink) }
                        if leadingPlus { Text("+").type(.init(size: 22, lineHeight: 28, weight: .medium, trackingEm: 0, relativeTo: .title3), ink) }
                        Text(title).type(.button, ink).lineLimit(1).minimumScaleFactor(0.7).monospacedDigit()
                        if let trailingGlyph { Glyph(name: trailingGlyph, size: 20, color: ink).opacity(enabled ? 1 : 0.4) }
                    }
                }
            }
            .animation(ControlMotion.swap, value: loading)
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: height)
        }
        .buttonStyle(StateButtonStyle(role: .primary, loading: loading, enabled: enabled))
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .disabled(!enabled && !validatesOnTap)
        .allowsHitTesting(!loading)
        .accessibilityLabel(loading ? (loadingTitle ?? title) : title)
        .accessibilityHint(validatesOnTap && !enabled ? "Completa los datos para continuar" : "")
    }
}

/// Paper 7BN secondary: white + 1 pt #D6D6D6; pressed #E7E7E7/#BDBDBD; loading #F5F5F5; disabled #F5F5F5/#E7E7E7.
struct OutlineButton: View {
    let title: String
    var loading = false
    var loadingTitle: String? = nil
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled
    var body: some View {
        Button {
            guard !loading else { return }
            action()
        } label: {
            Group {
                if loading { LoadingLabel(verb: loadingTitle ?? title, color: CB.inkStrong) }
                else { Text(title).type(.button, isEnabled ? CB.inkStrong : CB.disabledInk).lineLimit(1).minimumScaleFactor(0.7) }
            }
            .animation(ControlMotion.swap, value: loading)
            .frame(maxWidth: .infinity, minHeight: 56)
        }
        .buttonStyle(StateButtonStyle(role: .secondary, loading: loading))
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .allowsHitTesting(!loading)
    }
}

/// Small text link with a padded ≥44pt hit area; pressed shows the #E7E7E7 capsule behind it (Paper 7BN text action).
struct TextLink: View {
    let title: String
    var token: TypeToken = .fine
    var color: Color = CB.accent
    var loading = false
    var loadingTitle: String? = nil
    /// Left-aligned links keep their text on the gutter; the pressed capsule bleeds into it.
    var leadingAligned = false
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled
    var body: some View {
        Button {
            guard !loading else { return }
            action()
        } label: {
            Group {
                if loading { LoadingLabel(verb: loadingTitle ?? title, token: token, color: color) }
                else { Text(title).type(token, isEnabled ? color : CB.disabledInk).multilineTextAlignment(.center) }
            }
            .animation(ControlMotion.swap, value: loading)
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
        }
        .buttonStyle(StateButtonStyle(role: .text, loading: loading, scales: false))
        .padding(.leading, leadingAligned ? -12 : 0)
        .allowsHitTesting(!loading)
    }
}

struct CircleIconButton: View {
    let glyph: String
    var fill: Color = CB.soft
    var glyphSize: CGFloat = 23
    var label: String
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled
    var body: some View {
        Button(action: action) {
            Glyph(name: glyph, size: glyphSize, color: isEnabled ? CB.inkStrong : CB.lockedInk)
                .frame(width: 44, height: 44)
        }
        .buttonStyle(StateButtonStyle(role: .icon, radius: 22, base: fill))
        .accessibilityLabel(label)
    }
}

// MARK: Navigation row (64pt under the system status bar)

struct NavRow<Leading: View, Center: View, Trailing: View>: View {
    @ViewBuilder var leading: Leading
    @ViewBuilder var center: Center
    @ViewBuilder var trailing: Trailing
    var body: some View {
        HStack(spacing: 20) {
            leading.frame(minWidth: 44, alignment: .leading)
            center.frame(maxWidth: .infinity)
            trailing.frame(minWidth: 44, alignment: .trailing)
        }
        .padding(.horizontal, CB.gutter)
        .frame(height: 64)
    }
}

/// Back circle + 4-segment onboarding progress (filled count may be 0 = hidden).
struct OnboardingNav: View {
    var progress: Int = 0
    /// Paper v2 activation uses 2 segments (05 → 1, 06/07 → 2).
    var segments: Int = AppModel.activationSegments
    var showBack: Bool = true
    /// Account-recovery screens move no money, so they carry no DEMO / DEMO NUBE marker (welcome build 5 rule).
    var showMode: Bool = true
    /// Whether an edge swipe is the same as `back` here. False where back is not a one-step pop.
    var swipeBack: Bool = true
    let back: () -> Void
    @Environment(AppModel.self) private var app
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.backChannel) private var backChannel

    var body: some View {
        let _ = backChannel?.update(enabled: showBack && isEnabled, allowsSwipe: swipeBack, perform: back)
        HStack(spacing: 20) {
            if showBack {
                CircleIconButton(glyph: "icon-nav-back", label: "Atrás", action: back)
            } else {
                Color.clear.frame(width: 44, height: 44)
            }
            if progress > 0 {
                HStack(spacing: 6) {
                    ForEach(1...max(segments, 1), id: \.self) { i in
                        RoundedRectangle(cornerRadius: 4).fill(i <= progress ? CB.inkStrong : CB.line).frame(height: 4)
                    }
                }
                .accessibilityElement()
                .accessibilityLabel("Paso \(min(progress, segments)) de \(segments)")
            } else {
                Spacer()
            }
            if showMode { ModeTag() }
        }
        .padding(.horizontal, CB.gutter)
        .frame(height: 64)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

// MARK: Demo marker (spec §6.8)

struct DemoTag: View {
    /// `.local`: on-device fixture (DemoService). `.cloud`: real Volcano backend running PEY_MODE=demo.
    /// `.sandbox`: backend reports Pey's sandbox (`providerEnvironment: "sandbox"`). Live code path, never money.
    enum Kind { case local, cloud, sandbox }
    var kind: Kind = .local
    private var text: String {
        switch kind {
        case .local: return "DEMO"
        case .cloud: return "DEMO NUBE"
        case .sandbox: return "SANDBOX"
        }
    }
    private var spoken: String {
        switch kind {
        case .local: return "Modo demostración: no se mueve dinero"
        case .cloud: return "Demo en la nube: pagos simulados, no se mueve dinero"
        case .sandbox: return "Sandbox de pagos: sin dinero real"
        }
    }
    var body: some View {
        Text(text).type(.demoTag, CB.demoTagInk)
            .lineLimit(1)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(Capsule().fill(CB.demoTagBg))
            .fixedSize()
            .accessibilityLabel(spoken)
            .accessibilityIdentifier(kind == .sandbox ? "mode.sandbox" : "mode.demo")
    }
}

/// Persistent full-width notice on signed-in surfaces of a Pey sandbox backend (contract "Provider environment":
/// "SANDBOX — sin dinero real"). The header tag stays compact; this strip carries the complete wording.
struct SandboxStrip: View {
    var body: some View {
        Text("Sandbox · sin dinero real").type(.label, CB.pendingInk)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, minHeight: 28)
            .padding(.horizontal, CB.gutter)
            .background(CB.pendingBg.ignoresSafeArea(edges: .top))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Sandbox de pagos: sin dinero real")
            .accessibilityIdentifier("sandbox.strip")
    }
}


/// The right marker for the current service: local demo, Pey sandbox, cloud demo, or nothing.
struct ModeTag: View {
    @Environment(AppModel.self) private var app
    /// Surfaces under the persistent `SandboxStrip` (tab root, pushed screens, onboarding, charge cover) skip the
    /// compact tag: it would repeat the strip and squeeze the header. Sheets have no strip and pass false.
    var underSandboxStrip = true
    var body: some View {
        if app.isSandbox {
            if !(underSandboxStrip && app.showsSandboxStrip) { DemoTag(kind: .sandbox) }
        }
        else if app.isDemo { DemoTag(kind: .local) }
        else if app.isCloudDemo { DemoTag(kind: .cloud) }
    }
}

// MARK: Fields

struct FieldLabel: View {
    let text: String
    var body: some View { Text(text).type(.label, CB.textSecondary) }
}

struct ErrorText: View {
    let text: String?
    /// Non-field errors announce themselves; field errors are read through their field (one announcement per submit).
    var announce = true
    var body: some View {
        if let text {
            Text(text).type(.label, CB.error)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isStaticText)
                .onAppear { if announce { UIAccessibility.post(notification: .announcement, argument: text) } }
        }
    }
}

/// Onboarding pill field: #F7F7F7, h56, r28, padding-x 20, no border.
struct PillField: View {
    let label: String
    @Binding var text: String
    var placeholder: String = ""
    var prefix: String? = nil
    var keyboard: UIKeyboardType = .default
    var contentType: UITextContentType? = nil
    var autocap: TextInputAutocapitalization = .sentences
    var error: String? = nil
    var focus: FocusState<OnboardingField?>.Binding
    var field: OnboardingField
    var voiceOverFocus: AccessibilityFocusState<OnboardingField?>.Binding? = nil
    var onSubmit: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FieldLabel(text: label)
            HStack(spacing: 16) {
                if let prefix { Text(prefix).type(.input, CB.textSecondary) }
                TextField("", text: $text, prompt: Text(placeholder).foregroundStyle(CB.textSecondary))
                    .type(.input)
                    .keyboardType(keyboard)
                    .textContentType(contentType)
                    .textInputAutocapitalization(autocap)
                    .autocorrectionDisabled()
                    .focused(focus, equals: field)
                    .submitLabel(.next)
                    .onSubmit(onSubmit)
                    .accessibilityLabel(label)
                    .accessibilityHint(error.map { "Error: \($0)" } ?? "")
                    .onboardingVoiceOverFocus(voiceOverFocus, field: field)
            }
            .padding(.horizontal, 20)
            .frame(minHeight: 56)
            .background(RoundedRectangle(cornerRadius: 28).fill(CB.fieldFill))
            // Onboarding v2 §3: 1.5 pt #B3261E border inside the pill; no layout shift.
            .overlay(RoundedRectangle(cornerRadius: 28).strokeBorder(CB.error, lineWidth: 1.5).opacity(error == nil ? 0 : 1))
            .contentShape(Rectangle())
            .onTapGesture { focus.wrappedValue = field }
            ErrorText(text: error, announce: false) // field-linked: read via the field's hint
        }
    }
}

enum OnboardingField: Hashable {
    case name, business, email, holder, clabe, concept, productName, price, stock, search
    case password, revealedPassword, recoveryToken
}

/// PillField for passwords: same pill, secure entry with a "Mostrar/Ocultar" toggle. Never autocorrected or logged.
struct PasswordPillField: View {
    let label: String
    @Binding var text: String
    var contentType: UITextContentType = .password
    var hint: String? = nil
    var error: String? = nil
    var focus: FocusState<OnboardingField?>.Binding
    var field: OnboardingField = .password
    var voiceOverFocus: AccessibilityFocusState<OnboardingField?>.Binding? = nil
    /// false when the screen shows the error elsewhere (e.g. above the CTA); VoiceOver still reads it on the field.
    var showsErrorBelow = true
    var onSubmit: () -> Void = {}
    @State private var revealed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FieldLabel(text: label)
            HStack(spacing: 12) {
                ZStack {
                    input(SecureField("", text: $text), field: field, visible: !revealed)
                    input(TextField("", text: $text), field: .revealedPassword, visible: revealed)
                }
                Button(revealed ? "Ocultar" : "Mostrar") {
                    revealed.toggle()
                    focus.wrappedValue = revealed ? .revealedPassword : field
                }
                    .buttonStyle(.plain).type(.label, CB.textSecondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .accessibilityLabel(revealed ? "Ocultar contraseña" : "Mostrar contraseña")
            }
            .padding(.leading, 20).padding(.trailing, 12)
            .frame(minHeight: 56)
            .background(RoundedRectangle(cornerRadius: 28).fill(CB.fieldFill))
            .overlay(RoundedRectangle(cornerRadius: 28).strokeBorder(CB.error, lineWidth: 1.5).opacity(error == nil ? 0 : 1))
            .contentShape(Rectangle())
            .onTapGesture { focus.wrappedValue = revealed ? .revealedPassword : field }
            if let error, showsErrorBelow { ErrorText(text: error, announce: false) }
            else if let hint { Text(hint).type(.label, CB.textTertiary).padding(.leading, 20) }
        }
        .onChange(of: focus.wrappedValue) { _, value in
            if value == field, revealed {
                focus.wrappedValue = .revealedPassword
                if let voiceOverFocus, voiceOverFocus.wrappedValue == field {
                    voiceOverFocus.wrappedValue = .revealedPassword
                }
            }
        }
    }

    private func input(_ input: some View, field: OnboardingField, visible: Bool) -> some View {
        input
            .type(.input)
            .textContentType(contentType)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .focused(focus, equals: field)
            .submitLabel(.go)
            .onSubmit(onSubmit)
            .accessibilityLabel(label)
            .accessibilityHint(error.map { "Error: \($0)" } ?? hint ?? "")
            .onboardingVoiceOverFocus(voiceOverFocus, field: field)
            .opacity(visible ? 1 : 0)
            .allowsHitTesting(visible)
            .accessibilityHidden(!visible)
    }
}

private extension View {
    @ViewBuilder
    func onboardingVoiceOverFocus(_ focus: AccessibilityFocusState<OnboardingField?>.Binding?,
                                  field: OnboardingField) -> some View {
        if let focus { accessibilityFocused(focus, equals: field) } else { self }
    }
}

/// Product form field: 1pt #DDDDDD border, r16, h54, padding-x 16.
struct BorderedField: View {
    let label: String
    @Binding var text: String
    var placeholder: String = ""
    var keyboard: UIKeyboardType = .default
    var error: String? = nil
    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            FieldLabel(text: label)
            TextField("", text: $text, prompt: Text(placeholder).foregroundStyle(CB.textSecondary))
                .type(.input)
                .keyboardType(keyboard)
                .autocorrectionDisabled()
                .padding(.horizontal, 16)
                .frame(minHeight: 54)
                .background(RoundedRectangle(cornerRadius: 16).stroke(CB.outline, lineWidth: 1))
                .accessibilityLabel(label)
            ErrorText(text: error)
        }
    }
}

struct SearchField: View {
    @Binding var text: String
    var placeholder = "Buscar producto"
    @FocusState private var focused: Bool
    var body: some View {
        HStack(spacing: 12) {
            Glyph(name: "icon-search", size: 20, color: CB.textMuted).accessibilityHidden(true)
            // The field itself spans the capsule height, so the focusable/tappable element is the whole 50pt row,
            // not only the text line; taps on the icon or capsule padding focus it too.
            TextField("", text: $text, prompt: Text(placeholder).foregroundStyle(CB.textMuted))
                .type(.body)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused($focused)
                .frame(maxWidth: .infinity, minHeight: 50)
                .accessibilityLabel(placeholder)
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(CB.lockedInk)
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(StateButtonStyle(role: .text, scales: false))
                .padding(.trailing, -12)
                .accessibilityLabel("Borrar búsqueda")
            }
        }
        .padding(.horizontal, 18)
        .frame(minHeight: 50)
        .background(RoundedRectangle(cornerRadius: 26).fill(CB.surface))
        .contentShape(RoundedRectangle(cornerRadius: 26))
        .onTapGesture { focused = true }
    }
}

// MARK: Segmented (track #F3F3F3 r26 h48 p4, thumb white r22) — view switcher (Íconos | Foto)

struct Segmented<T: Hashable>: View {
    let options: [T]
    @Binding var selection: T
    let title: (T) -> String
    var boldUnselected: Bool = false
    /// Optional SF Symbol shown before each label (Tu perfil › Apariencia).
    var icon: ((T) -> String)? = nil
    var onChange: () -> Void = {}
    @Namespace private var ns
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 4) {
            ForEach(options, id: \.self) { opt in
                let on = opt == selection
                Button {
                    guard !on else { return }
                    withAnimation(reduceMotion ? nil : .spring(response: 0.3)) { selection = opt }
                    onChange()
                } label: {
                    HStack(spacing: 6) {
                        if let icon {
                            Image(systemName: icon(opt)).font(.system(size: 14, weight: .medium))
                                .foregroundStyle(on ? CB.accent : CB.ink).accessibilityHidden(true)
                        }
                        Text(title(opt)).type(on || boldUnselected ? .bodyMedium : .body, on ? CB.accent : CB.ink)
                    }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background {
                            // Thumb keeps the Paper 40pt look (2pt inset) inside a 44pt hit target.
                            if on { RoundedRectangle(cornerRadius: 22).fill(CB.segmentThumb).padding(.vertical, 2)
                                    .matchedGeometryEffect(id: "thumb", in: ns) }
                        }
                        .contentShape(Rectangle())
                }
                // Pressing an unselected segment darkens it; the selected thumb does not react (no false state).
                .buttonStyle(StateButtonStyle(role: .text, radius: 22, enabled: !on, scales: false))
                .accessibilityAddTraits(on ? [.isSelected, .isButton] : .isButton)
            }
        }
        // Track stays 48pt (Paper p4); segments are 44pt tall: 2pt vertical padding, thumb inset by 2 more.
        .padding(.horizontal, 4).padding(.vertical, 2)
        .frame(height: 48)
        .background(RoundedRectangle(cornerRadius: 26).fill(CB.segmentTrack))
    }
}

/// Persistent single choice (Paper 7DH-0 "Persona / Empresa", sales filters). Idle #F5F5F5, pressed #E7E7E7,
/// selected #111111 with a white "✓ label" (the check is the non-color cue); pressing the selected one → #333333.
struct ChoicePills<T: Hashable>: View {
    let options: [T]
    @Binding var selection: T
    let title: (T) -> String
    var height: CGFloat = 48
    var token: TypeToken = .rowValue
    var fillsWidth = true
    var onChange: () -> Void = {}
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 8) {
            ForEach(options, id: \.self) { opt in
                let on = opt == selection
                Button {
                    guard !on else { return }
                    selection = opt
                    onChange()
                } label: {
                    HStack(spacing: 6) {
                        if on { Glyph(name: "icon-checkmark-small", size: 14, color: CB.onAccent) }
                        Text(title(opt)).type(token, on ? CB.onAccent : CB.inkStrong).lineLimit(1).minimumScaleFactor(0.8)
                    }
                    .padding(.horizontal, 16)
                    .frame(maxWidth: fillsWidth ? .infinity : nil, minHeight: height)
                }
                .buttonStyle(StateButtonStyle(role: .choice(selected: on), scales: false))
                .animation(ControlMotion.selection(reduceMotion: reduceMotion), value: on)
                .frame(minHeight: 44)
                .accessibilityLabel(title(opt))
                .accessibilityAddTraits(on ? [.isSelected, .isButton] : .isButton)
            }
        }
    }
}

// MARK: Cards

struct SurfaceCard<Content: View>: View {
    var padding: CGFloat = 20
    var spacing: CGFloat = 10
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: spacing) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(padding)
            .background(RoundedRectangle(cornerRadius: 24).fill(CB.fieldFill))
    }
}

/// White card with 1pt #E6E6E6 border (email reminder / offline banner).
struct ReminderCard<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 8) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 14).padding(.horizontal, 16)
            .background(RoundedRectangle(cornerRadius: 18).stroke(CB.reminderBorder, lineWidth: 1))
    }
}

struct OfflineBanner: View {
    let retry: () -> Void
    var body: some View {
        ReminderCard {
            Text("Sin conexión").type(.bodyMedium)
            Text("Guardamos tus datos. Reintenta cuando vuelvas a tener señal.").type(.captionLong, CB.textSecondary)
            TextLink(title: "Reintentar", token: .label, color: CB.inkStrong, leadingAligned: true, action: retry)
        }
        .padding(.horizontal, CB.gutter)
    }
}

struct HeroSquare: View {
    let glyph: String
    var circle: Bool = false
    var body: some View {
        Glyph(name: glyph, size: 34)
            .frame(width: circle ? 76 : 80, height: circle ? 76 : 80)
            .background(RoundedRectangle(cornerRadius: circle ? 38 : 26).fill(CB.surface))
    }
}

/// Paper 7DH-0 consent: 22 pt, r5, 1.5 pt #111111 stroke; pressed #E7E7E7 fill; checked #111111 + white check.
/// Reads the pressed state of the enclosing `StateButtonStyle` so the whole row is one tap target.
struct Checkbox: View {
    let checked: Bool
    var size: CGFloat = 22
    var radius: CGFloat = 5
    @Environment(\.controlPressed) private var pressed
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: radius).fill(checked ? (pressed ? CB.primaryPressed : CB.inkStrong) : (pressed ? CB.softPressed : CB.bg))
            RoundedRectangle(cornerRadius: radius).strokeBorder(checked && pressed ? CB.primaryPressed : CB.inkStrong, lineWidth: 1.5)
            if checked { Glyph(name: "icon-checkmark-small", size: size * 0.7, color: CB.onPrimary) }
        }
        .frame(width: size, height: size)
        .animation(ControlMotion.fill, value: pressed)
    }
}

/// Custom black toggle 48×28 (spec: no green system toggle). Pressed: the row gets the text-action fill.
struct BlackToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        ToggleBody(configuration: configuration)
    }

    private struct ToggleBody: View {
        let configuration: Configuration
        @Environment(\.accessibilityReduceMotion) private var reduceMotion
        var body: some View {
            Button { configuration.isOn.toggle() } label: {
                HStack(spacing: 14) {
                    configuration.label
                    Spacer(minLength: 0)
                    ZStack(alignment: configuration.isOn ? .trailing : .leading) {
                        Capsule().fill(configuration.isOn ? CB.accent : CB.outline).frame(width: 48, height: 28)
                        Circle().fill(configuration.isOn ? CB.onAccent : CB.knob).frame(width: 22, height: 22).padding(3)
                    }
                    .animation(reduceMotion ? nil : .spring(response: 0.25), value: configuration.isOn)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(StateButtonStyle(role: .text, radius: 14, scales: false))
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isToggle)
            .accessibilityValue(configuration.isOn ? "Activado" : "Desactivado")
        }
    }
}

// MARK: Bottom CTA container (pinned above keyboard / home indicator)

extension View {
    func bottomCTA<C: View>(@ViewBuilder _ content: () -> C) -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 16) { content() }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 12)
                .padding(.bottom, 16) // Minimum clearance above the safe-area edge, including home-button devices.
                .background(CB.bg)
        }
    }
}
