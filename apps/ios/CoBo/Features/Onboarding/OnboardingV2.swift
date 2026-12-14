import SwiftUI

// Onboarding v2 (Paper p-7-2 "Onboarding v2 · Google + Apple"). Values from get_jsx/get_computed_styles:
// 390 artboard, 20 pt gutter, Inter, pill CTAs h56 r30, fields h56 r28 #F7F7F7 (CB.fieldFill).

// MARK: 01 · Bienvenida (01a Conectando, 01b Error, 01d Solo correo)

struct WelcomeView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showEmailEntry = false

    var body: some View {
        GeometryReader { geo in
            ScrollView {
                content(size: geo.size, safeArea: geo.safeAreaInsets)
                    .background(alignment: .top) {
                        // Move decoration with the content so scrolling large text
                        // never carries it into a fixed, high-contrast noise field.
                        CoBoDitheringBackdrop(fadeStart: 65.0 / 482.0,
                                              fadeEnd: (65.0 + 422.0 * 0.7956) / 482.0,
                                              respondsToTilt: true)
                            .frame(height: typeSize.isAccessibilitySize ? 250 : min(482,
                                (geo.size.height + geo.safeAreaInsets.top + geo.safeAreaInsets.bottom) * 482 / 844))
                            .offset(y: -geo.safeAreaInsets.top - 3)
                    }
            }
            .scrollBounceBehavior(.basedOnSize)
            .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
        }
        .task { if !app.socialProvidersLoaded { await app.loadSocialProviders() } }
        .sheet(isPresented: $showEmailEntry) {
            WelcomeEmailEntry { email in
                app.loginEmail = email
                app.signup.email = email
                showEmailEntry = false
                app.beginLogin()
            }
        }
    }

    private func content(size: CGSize, safeArea: EdgeInsets) -> some View {
        let fullHeight = size.height + safeArea.top + safeArea.bottom
        let headerTop = typeSize.isAccessibilitySize ? 128 : max(180, fullHeight * 375 / 844 - safeArea.top)
        return VStack(alignment: .leading, spacing: 0) {
            Text("CoBo")
                .font(.custom("Newsreader16pt-Italic", size: 34, relativeTo: .largeTitle))
                .tracking(-1.7)
                .foregroundStyle(CB.ink)
                .accessibilityLabel("CoBo")
            VStack(alignment: .leading, spacing: 12) {
                Text("Tu negocio,\nlisto para cobrar.")
                    .type(TypeToken(size: 34, lineHeight: 38, weight: .semibold, trackingEm: -0.05, relativeTo: .largeTitle))
                    .accessibilityAddTraits(.isHeader)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Tus productos y cobros, en un solo lugar.").type(.subtitle, CB.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 32)
            options
        }
        .padding(.horizontal, CB.gutter)
        .padding(.top, headerTop)
        .padding(.bottom, max(16, 50 - safeArea.bottom))
        .frame(minHeight: size.height, alignment: .top)
    }

    @ViewBuilder private var options: some View {
        VStack(spacing: 12) {
            if let error = app.socialError {
                InlineNote(text: error).transition(.opacity)
            }
            if !app.socialProvidersLoaded {
                ProgressView().tint(CB.inkStrong).frame(height: 56).accessibilityLabel("Cargando opciones de acceso")
            }
            if !app.socialProviders.contains(.google) {
                PrimaryButton(title: "Continuar con correo", leadingGlyph: "icon-status-mail") { showEmailEntry = true }
                    .accessibilityIdentifier("welcome.email")
            } else {
                SocialButton(provider: .google, connecting: app.socialInFlight == .google) {
                    guard app.socialInFlight == nil else { return } // repeat taps while connecting are ignored
                    Task { await app.signIn(with: .google) }
                }
                .disabled(app.socialInFlight != nil && app.socialInFlight != .google)
                Button { app.socialError = nil; showEmailEntry = true } label: {
                    HStack(spacing: 12) {
                        Glyph(name: "icon-status-mail", size: 20).accessibilityHidden(true)
                        Text("Continuar con correo").type(.button)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity, minHeight: 56)
                }
                    .buttonStyle(StateButtonStyle(role: .secondary))
                    .disabled(app.socialInFlight != nil)
                    .accessibilityIdentifier("welcome.email")
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: app.socialError)
    }
}

/// No account-existence lookup: both new and returning people enter the same secure flow.
/// Existing password sign-in and explicit signup remain on the next screen.
private struct WelcomeEmailEntry: View {
    let continueWithEmail: (String) -> Void
    @State private var email = ""
    @FocusState private var focused: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    Text("Continúa con tu correo.").type(.titleXL).accessibilityAddTraits(.isHeader)
                    Text("En el siguiente paso puedes iniciar sesión o crear tu cuenta.")
                        .type(.subtitle, CB.textSecondary)
                    TextField("Correo electrónico", text: $email)
                        .textContentType(.username).keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .type(.body).padding(20).background(Capsule().fill(CB.fieldFill))
                        .focused($focused).submitLabel(.continue)
                        .accessibilityIdentifier("welcome.emailEntry")
                        .onSubmit { proceed() }
                    PrimaryButton(title: "Continuar", enabled: EmailRule.isValid(email)) { proceed() }
                }.padding(CB.gutter)
            }
            .background(CB.bg)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Volver") { dismiss() } } }
        }
    }

    private func proceed() {
        guard EmailRule.isValid(email) else { return }
        focused = false
        continueWithEmail(email.trimmingCharacters(in: .whitespacesAndNewlines))
    }
}

/// Google: Paper 7BN secondary (white, 1 pt #D6D6D6; pressed #E7E7E7/#BDBDBD). While connecting the G stays, an 18 pt
/// ring spinner and "Conectando…" follow it on #F5F5F5 (01a / 7BN loading); other options become unavailable.
/// Apple: #080808 with the Apple logo (not offered in the current UI).
struct SocialButton: View {
    let provider: SocialProvider
    let connecting: Bool
    let action: () -> Void

    private var dark: Bool { provider == .apple }

    var body: some View {
        Button {
            guard !connecting else { return }
            action()
        } label: {
            SocialLabel(provider: provider, connecting: connecting)
                .frame(maxWidth: .infinity, minHeight: 56)
        }
        .buttonStyle(dark ? StateButtonStyle(role: .primary, loading: connecting, base: nil)
                          : StateButtonStyle(role: .google, loading: connecting))
        .allowsHitTesting(!connecting)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .accessibilityLabel(connecting ? "Conectando con \(provider.displayName)" : provider.buttonTitle)
        .accessibilityIdentifier("welcome.\(provider.rawValue)")
    }
}

private struct SocialLabel: View {
    let provider: SocialProvider
    let connecting: Bool
    @Environment(\.isEnabled) private var isEnabled
    private var dark: Bool { provider == .apple }
    var body: some View {
        let ink: Color = dark ? .white : (isEnabled || connecting ? CB.googleInk : CB.disabledInk)
        HStack(spacing: 8) {
            if provider == .google {
                Image("brand-google-g").resizable().scaledToFit().frame(width: 20, height: 20)
            } else {
                Image(systemName: "apple.logo").resizable().scaledToFit().frame(width: 20, height: 24)
                    .foregroundStyle(.white)
            }
            if connecting { RingSpinner(color: ink) }
            Text(connecting ? "Conectando…" : provider.buttonTitle).type(.button, ink)
                .lineLimit(1).minimumScaleFactor(0.7)
        }
        .padding(.horizontal, 16)
    }
}

/// 14/18 500 black text button, h44 (Paper "Continuar con correo", "Lo haré después", "Usar otra cuenta").
/// Pressed: #E7E7E7 capsule (7BN text action). Loading: ink ring spinner + verb. Disabled: #666666 text.
struct StrongLink: View {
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
                if loading { LoadingLabel(verb: loadingTitle ?? title, token: .linkStrong, color: CB.ink) }
                else {
                    Text(title).type(.linkStrong, isEnabled ? CB.ink : CB.disabledInk).multilineTextAlignment(.center)
                        .monospacedDigit() // cooldown countdowns keep their width
                }
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 44)
        }
        .buttonStyle(StateButtonStyle(role: .text, loading: loading, scales: false))
        .allowsHitTesting(!loading)
    }
}

/// Inline note (01b): radius 18, padding 16, gap 10, 19 pt alert glyph, 14/20 text.
struct InlineNote: View {
    let text: String
    var isError = true
    /// Neutral notes may swap the alert for another glyph (e.g. a check after a password reset).
    var glyph = "icon-status-alert"
    /// 01b / 09c: bold first line + secondary second line. A single string splits at the first ". ".
    private var lines: (String, String?) {
        guard isError, let r = text.range(of: ". ") else { return (text, nil) }
        return (String(text[..<r.lowerBound]) + ".", String(text[r.upperBound...]))
    }
    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Glyph(name: glyph, size: 19, color: isError ? CB.error : CB.inkStrong)
            VStack(alignment: .leading, spacing: 2) {
                Text(lines.0).type(isError ? .noteStrong : .note)
                if let second = lines.1 { Text(second).type(.note, CB.textBanner) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(16)
        .background(RoundedRectangle(cornerRadius: 18).fill(isError ? CB.errorBg : CB.fieldFill))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(isError ? "Error: \(text)" : text)
        .onAppear { UIAccessibility.post(notification: .announcement, argument: text) }
    }
}

// MARK: Alternativa · Iniciar con correo (Paper 6DT-2)

struct EmailLoginView: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(AppModel.self) private var app
    @FocusState private var focus: OnboardingField?
    @State private var loading = false
    @State private var error: String?

    private var ready: Bool { EmailRule.isValid(app.loginEmail) && !app.loginPassword.isEmpty }
    private var compactFooter: Bool { focus != nil || typeSize >= .xxxLarge }

    var body: some View {
        @Bindable var app = app
        VStack(spacing: 0) {
            OnboardingNav(progress: 0, showBack: !loading) { app.onboardingBack() }
            if app.isOffline { OfflineBanner { app.isOffline = false; submit() } }
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Entra con tu correo.").type(.titleXL).accessibilityAddTraits(.isHeader)
                        Text(app.loginAfterConfirmation ? "Después de confirmar, entra aquí." : "Usa el correo de tu cuenta CoBo.")
                            .type(.subtitle, CB.textSecondary)
                    }
                    if let notice = app.authNotice {
                        InlineNote(text: notice, isError: false, glyph: "icon-checkmark-small")
                    }
                    VStack(alignment: .leading, spacing: 24) {
                        PillField(label: "Correo electrónico", text: $app.loginEmail, keyboard: .emailAddress, contentType: .username,
                                  autocap: .never, focus: $focus, field: .email) { focus = .password }
                        PasswordPillField(label: "Contraseña", text: $app.loginPassword, contentType: .password,
                                          error: error, focus: $focus) { submit() }
                    }
                    if compactFooter { supportingActions }
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
                .padding(.bottom, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
            VStack(spacing: 4) {
                PrimaryButton(title: "Iniciar sesión", enabled: ready, loading: loading, loadingTitle: "Iniciando sesión…") { submit() }
                if !compactFooter { supportingActions }
            }
            .padding(.horizontal, CB.gutter)
            .padding(.top, 12)
            .padding(.bottom, 16)
            .background(CB.bg)
        }
        .onAppear {
            if ScreenshotScenario.wants("live-login-error") { submit() }
            if app.loginEmail.isEmpty { focus = .email }
            else if ScreenshotScenario.wantsKeyboard { focus = .password }
        }
        .onChange(of: app.loginPassword) { _, new in if !new.isEmpty { error = nil } }
    }

    private var supportingActions: some View {
        VStack(spacing: 0) {
            if app.emailDeliveryAvailable && EmailRule.isValid(app.loginEmail) {
                // 09d (Paper 79Y-2)
                StrongLink(title: "Reenviar correo de confirmación") {
                    focus = nil
                    app.requestConfirmationFromLogin()
                }
            }
            if !app.loginAfterConfirmation {
                StrongLink(title: "Crear cuenta con correo") { focus = nil; app.beginSignup() }
            }
            TextLink(title: "¿Olvidaste tu contraseña?") { focus = nil; app.onboardingPath.append(.forgotPassword) }
        }
        .frame(maxWidth: .infinity)
        .disabled(loading)
    }

    private func submit() {
        guard ready, !loading else { return }
        loading = true; error = nil; focus = nil
        Task {
            defer { loading = false }
            do { try await app.logInWithEmail() }
            catch ServiceError.network { app.isOffline = true }
            catch {
                self.error = error.localizedDescription
                app.loginPassword = ""
                app.haptics.play(.error)
                UIAccessibility.post(notification: .announcement, argument: self.error)
            }
        }
    }
}

// MARK: Alternativa · Crear cuenta con correo (Paper 6I1-2)

struct EmailSignupView: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(AppModel.self) private var app
    @FocusState private var focus: OnboardingField?
    @AccessibilityFocusState(for: .voiceOver) private var voiceOverFocus: OnboardingField?
    @State private var showErrors = false
    @State private var loading = false
    @State private var submitError: String?

    var body: some View {
        @Bindable var app = app
        VStack(spacing: 0) {
            OnboardingNav(progress: 0, showBack: !loading) { app.onboardingBack() }
            if app.isOffline { OfflineBanner { submitError = nil; app.isOffline = false } }
            ScrollViewReader { scroll in
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("Crea tu cuenta.").type(.titleXL).accessibilityAddTraits(.isHeader)
                            Text("Tu correo y una contraseña para entrar.").type(.subtitle, CB.textSecondary)
                        }
                        PillField(label: "Tu nombre", text: $app.signup.name, contentType: .name, autocap: .words,
                                  error: showErrors ? app.signup.nameError : nil, focus: $focus, field: .name,
                                  voiceOverFocus: $voiceOverFocus) { focus = .email }
                        PillField(label: "Correo electrónico", text: $app.signup.email, keyboard: .emailAddress,
                                  contentType: .username, autocap: .never,
                                  error: showErrors ? app.signup.emailError : nil, focus: $focus, field: .email,
                                  voiceOverFocus: $voiceOverFocus) { focus = .password }
                        VStack(alignment: .leading, spacing: 8) {
                            PasswordPillField(label: "Contraseña", text: $app.signupPassword, contentType: .newPassword,
                                              error: showErrors ? app.signupPasswordError : nil, focus: $focus,
                                              voiceOverFocus: $voiceOverFocus) { submit() }
                                .id(OnboardingField.password)
                            if !(showErrors && app.signupPasswordError != nil) {
                                Text("Usa al menos \(app.passwordPolicy.minLength) caracteres.").type(.legalHint, CB.textBanner)
                            }
                        }
                        ErrorText(text: submitError, announce: false)
                        if typeSize >= .xxxLarge, focus == nil { supportingActions }
                    }
                    .padding(.horizontal, CB.gutter)
                    .padding(.top, 24)
                    .padding(.bottom, 16)
                }
                .scrollDismissesKeyboard(.interactively)
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in
                    if focus == .password || focus == .revealedPassword {
                        scroll.scrollTo(OnboardingField.password, anchor: .bottom)
                    }
                }
            }
            VStack(spacing: 4) {
                PrimaryButton(title: "Crear cuenta", enabled: ready, loading: loading, loadingTitle: "Creando cuenta…", validatesOnTap: true) { submit() }
                if !compactFooter { supportingActions }
            }
            .padding(.horizontal, CB.gutter)
            .padding(.top, 12)
            .padding(.bottom, 16)
            .background(CB.bg)
        }
        .onAppear {
            if ScreenshotScenario.wants("live-signup-errors") { showErrors = true }
            if ScreenshotScenario.wants("live-signup-submit") { submit() }
            if ScreenshotScenario.wantsKeyboard { focus = .password }
        }
    }

    private var compactFooter: Bool { focus != nil || typeSize >= .xxxLarge }
    private var ready: Bool { app.signup.accountValid && app.signupPasswordError == nil }

    private var supportingActions: some View {
        VStack(spacing: 4) {
            StrongLink(title: "Ya tengo cuenta · Iniciar sesión") {
                focus = nil
                app.loginEmail = app.signup.email
                app.onboardingPath = [.login]
            }
            Text("Al crear tu cuenta aceptas los Términos y el Aviso de privacidad.")
                .type(.captionLong, CB.textBanner).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .disabled(loading)
    }

    /// Inline errors; VoiceOver hears only the FIRST one and focus moves to that field.
    private func revealErrors() {
        showErrors = true
        app.haptics.play(.warning)
        let checks: [(OnboardingField, String?)] = [
            (.name, app.signup.nameError), (.email, app.signup.emailError), (.password, app.signupPasswordError),
        ]
        if let (field, message) = checks.first(where: { $0.1 != nil }), let message {
            focus = field
            voiceOverFocus = field
            UIAccessibility.post(notification: .announcement, argument: message)
        }
    }

    private func submit() {
        guard ready else { revealErrors(); return }
        guard !loading else { return }
        loading = true; submitError = nil; focus = nil
        Task {
            defer { loading = false }
            do { try await app.createAccountWithEmail() }
            catch ServiceError.network { app.isOffline = true }
            catch {
                submitError = error.localizedDescription; app.haptics.play(.error)
                UIAccessibility.post(notification: .announcement, argument: submitError)
            }
        }
    }
}

// MARK: 02a · Tu nombre (profile completion; "Tu negocio" was removed, Paper c-qw08a4)

/// Signed in without a profile. The business display name is defaulted (editable later in Tu perfil), so this
/// screen only asks the REQUIRED full name when the identity gave none (contract: never derived from the email).
/// With a name it just saves the profile (loading, or an error with retry) and continues to 05.
struct BusinessView: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(AppModel.self) private var app
    @FocusState private var focus: OnboardingField?
    @AccessibilityFocusState(for: .voiceOver) private var voiceOverFocus: OnboardingField?
    /// Decided once on appear, so the field does not vanish while the person types their name.
    @State private var asksName: Bool?
    @State private var loading = false
    @State private var submitError: String?

    private var needsName: Bool { asksName ?? (app.signup.nameError != nil) }

    var body: some View {
        @Bindable var app = app
        VStack(spacing: 0) {
            // Root of a signed-in account without a profile: leaving is "Cambiar cuenta" (explicit sign-out).
            OnboardingNav(progress: 0, showBack: false) {}
            if app.isOffline { OfflineBanner { submitError = nil; app.isOffline = false } }
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(needsName ? "Hola." : "Preparando tu cuenta…").type(.titleXL)
                            .accessibilityAddTraits(.isHeader)
                        if needsName {
                            Text("¿Cómo te llamas?").type(.subtitle, CB.textBanner)
                        }
                    }
                    if needsName {
                        PillField(label: "Tu nombre", text: $app.signup.name, placeholder: "Nombre y apellido",
                                  contentType: .name, autocap: .words,
                                  error: submitError != nil ? app.signup.nameError : nil, focus: $focus, field: .name,
                                  voiceOverFocus: $voiceOverFocus) { submit() }
                    } else if loading {
                        ProgressView().tint(CB.textSecondary)
                    }
                    ErrorText(text: submitError.flatMap { $0.isEmpty ? nil : $0 })
                    if typeSize >= .xxxLarge { accountLine.padding(.top, 8) }
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
                .padding(.bottom, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            VStack(spacing: 20) {
                if focus == nil && typeSize < .xxxLarge { accountLine }
                if needsName || (submitError != nil && !loading) {
                    PrimaryButton(title: needsName ? "Continuar" : "Reintentar", enabled: app.signup.nameError == nil,
                                  loading: loading, loadingTitle: "Guardando…") { submit() }
                        .accessibilityIdentifier("business.continue")
                }
            }
            .padding(.horizontal, CB.gutter)
            .padding(.top, 12)
            .padding(.bottom, 16)
            .background(CB.bg)
        }
        .onAppear {
            if asksName == nil { asksName = app.signup.nameError != nil }
            if ScreenshotScenario.wantsKeyboard, needsName { focus = .name }
        }
        .task {
            // Static screenshots pause here; the interactive demo must complete profile setup.
            if !needsName && (ScreenshotScenario.name == nil || app.interactiveCommerceDemo) { submit() }
        }
    }

    /// Paper G8Q (user edit): one centred line, "Sesión iniciada como … · **Cambiar cuenta**" (explicit sign-out).
    private var accountLine: some View {
        var line = AttributedString("Sesión iniciada como \(app.accountUser?.email ?? app.signup.email) · ")
        var action = AttributedString("Cambiar cuenta")
        action.link = URL(string: "cobo-action:sign-out")
        action.inlinePresentationIntent = .stronglyEmphasized
        line.append(action)
        return Text(line)
            .type(.legalHint, CB.textBanner).multilineTextAlignment(.center)
            .tint(CB.ink)
            .environment(\.openURL, OpenURLAction { _ in
                if !loading { Task { await app.signOut() } }
                return .handled
            })
            .frame(maxWidth: .infinity)
            .accessibilityAction(named: "Cambiar cuenta") { if !loading { Task { await app.signOut() } } }
    }

    private func submit() {
        guard app.signup.nameError == nil else {
            submitError = ""
            app.haptics.play(.warning)
            focus = .name; voiceOverFocus = .name
            UIAccessibility.post(notification: .announcement, argument: app.signup.nameError)
            return
        }
        guard !loading else { return }
        loading = true; submitError = nil; focus = nil
        Task {
            defer { loading = false }
            do { try await app.completeProfile() }
            catch ServiceError.network { app.isOffline = true; submitError = "" }
            catch {
                submitError = error.localizedDescription; app.haptics.play(.error)
                UIAccessibility.post(notification: .announcement, argument: submitError)
            }
        }
    }
}

// MARK: 01c · Cuenta existente · Verifica acceso (Paper 6R3-2)

/// The provider's email matches an account created another way. Nothing is linked or merged.
struct AccountExistsView: View {
    @Environment(AppModel.self) private var app
    let provider: SocialProvider
    let maskedEmail: String?

    var body: some View {
        VStack(spacing: 0) {
            OnboardingNav(progress: 0) { useAnotherAccount() }
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Glyph(name: "icon-status-key", size: 34)
                        .frame(width: 76, height: 76)
                        .background(Circle().fill(CB.surface))
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Ya tienes una cuenta.").type(.titleXL).accessibilityAddTraits(.isHeader)
                        Text("Hay una cuenta con este correo. Inicia sesión con tu correo y contraseña para continuar.")
                            .type(.subtitle, CB.textSecondary)
                    }
                    VStack(alignment: .leading, spacing: 16) {
                        if let maskedEmail { Text(maskedEmail).type(.cardTitle) }
                        HStack(spacing: 10) {
                            Glyph(name: "icon-mail-row", size: 18, color: CB.iconProduct)
                            Text("Creada con correo y contraseña").type(.body, CB.textSecondary)
                        }
                        Rectangle().fill(CB.outline).frame(height: 1)
                        Text("\(provider.displayName) no está vinculado a esta cuenta").type(.body, CB.textTertiary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
                    .background(RoundedRectangle(cornerRadius: 24).fill(CB.fieldFill))
                    .accessibilityElement(children: .combine)
                    Text("Por seguridad, no unimos cuentas solo porque el correo coincide.").type(.bodyLong, CB.textSecondary)
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
            }
        }
        .bottomCTA {
            VStack(spacing: 12) {
                PrimaryButton(title: "Iniciar sesión con correo") { app.onboardingPath = [.login] }
                StrongLink(title: "Usar otra cuenta") { useAnotherAccount() }
            }
        }
    }

    private func useAnotherAccount() {
        app.loginEmail = ""
        app.onboardingPath = []
        app.route = .welcome
    }
}
