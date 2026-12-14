import SwiftUI

struct OnboardingFlow: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        @Bindable var app = app
        NavigationStack(path: $app.onboardingPath) {
            Color.clear
                .navigationDestination(for: OnboardingStep.self) { step in
                    Group {
                        switch step {
                        case .signupDetails: EmailSignupView()
                        case .business: BusinessView()
                        case .shopify: OnlineStoreConnectionView(onboarding: true)
                        case .bankAccount:
                            if app.canConnectPey { MerchantPeyKeyView() } else { BankAccountView() }
                        case .existingPeyAccount:
                            if app.canConnectPey { MerchantPeyKeyView() } else { ExistingPeyAccountView() }
                        case .review: ReviewAccountView()
                        case .pendingActivation: PendingActivationView()
                        case .submissionUnconfirmed: SubmissionUnconfirmedView()
                        case .accountExists(let p, let masked): AccountExistsView(provider: p, maskedEmail: masked)
                        case .notifications: NotificationsPermissionView()
                        case .login: EmailLoginView()
                        case .confirmEmail: ConfirmEmailPendingView()
                        case .forgotPassword: ForgotPasswordView()
                        case .resetPassword: ResetPasswordView()
                        }
                    }
                    .toolbar(.hidden, for: .navigationBar)
                    .background(CB.bg)
                    // Swipe only when back is a plain pop onto a real step: never onto the blank root, never over
                    // 03 or a submitted step (their headers hide back).
                    .guardedBack { app.onboardingSwipeAllowed(for: step) }
                }
                .toolbar(.hidden, for: .navigationBar)
        }
    }
}

extension AppModel {
    /// The visible "Atrás" on onboarding steps. The decision (and the swipe rule built on it) is
    /// `onboardingBackDecision` in Navigation/BackNavigation.swift.
    func onboardingBack() {
        switch onboardingBackDecision {
        case .stay: return
        case .pop: onboardingPath.removeLast()
        case .exit(let next):
            onboardingPath = []
            route = next
        }
    }
}

// MARK: 03 · ¿Dónde recibes tus cobros?

struct BankAccountView: View {
    @Environment(AppModel.self) private var app
    @FocusState private var focus: OnboardingField?
    @State private var showErrors = false

    var body: some View {
        @Bindable var app = app
        VStack(spacing: 0) {
            // First run (right after sign-up): no back; "Lo haré después" below is the way to Caja.
            OnboardingNav(progress: app.progress(.bankAccount), showBack: !app.activationFirstRun) { app.onboardingBack() }
            ScrollViewReader { scroll in
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Text("¿Dónde recibes\ntus cobros?").type(.titleXL).accessibilityAddTraits(.isHeader)
                    if app.correctingBankAccount {
                        // 05c: neutral reason note under the title; generic copy (PEY's wording is undocumented, §4).
                        InlineNote(text: app.correctionNeedsNewClabe
                                   ? "No pudimos completar la activación. Para continuar, registra una cuenta diferente."
                                   : "No pudimos completar la activación. Revisa los datos y escribe la CLABE de nuevo.", isError: false)
                    }
                    VStack(alignment: .leading, spacing: 20) {
                        VStack(alignment: .leading, spacing: 8) {
                            FieldLabel(text: "La cuenta está a nombre de")
                            // Paper c-eeysqb: the same segmented control as Ajustes · Apariencia.
                            Segmented(options: AccountEntity.allCases, selection: $app.bank.entity, title: \.label) {
                                app.haptics.play(.selection)
                            }
                            .accessibilityIdentifier("bank.entity")
                        }
                        PillField(label: app.bank.entity.holderLabel, text: $app.bank.holder,
                                  contentType: app.bank.entity == .person ? .name : .organizationName, autocap: .words,
                                  error: showErrors ? app.bank.holderError : nil, focus: $focus, field: .holder) { focus = .clabe }
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        // 05a: local check on 18 digits (no error while typing fewer). 05b: PEY's known rejection.
                        PillField(label: "CLABE · 18 dígitos", text: clabeBinding, placeholder: "Ingresa tu CLABE",
                                  keyboard: .numberPad, autocap: .never,
                                  error: clabeErrorText,
                                  focus: $focus, field: .clabe)
                        // Live: bank name under the field (text only). Demo: only "Usar CLABE Demo" (Paper FO1).
                        if !(app.isDemo || app.isCloudDemo), let bank = CLABE.bankName(app.bank.clabe), clabeErrorText == nil {
                            Text(bank).type(.label, CB.textSecondary).padding(.leading, 20)
                        }
                        if app.isDemo || app.isCloudDemo {
                            // Paper FO1 (user edit): demo builds only, an inline accent link under the field. Absent in live.
                            TextLink(title: "Usar CLABE Demo", token: .label, leadingAligned: true) {
                                app.bank.clabe = "012180015826225713"
                                focus = nil
                                app.haptics.play(.selection)
                            }
                            .padding(.leading, 20)
                            .accessibilityLabel("Usar CLABE de prueba, 012180015826225713")
                            .accessibilityIdentifier("bank.demoCLABE")
                        }
                    }
                    .id(OnboardingField.clabe)
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
                .padding(.bottom, 32) // the CLABE error always clears the bottom CTA (designer P1)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: clabeErrorText) { _, error in
                if error != nil { withAnimation { scroll.scrollTo(OnboardingField.clabe, anchor: .bottom) } }
            }
            .task {
                // After first layout, so a returning 05b error is visible even on 375×667. Also when a CLABE is
                // already entered (back from 05, or reopening activation): the field sits below the fold, under the
                // opaque CTA, so without this the merchant sees the label and no value. Runs on each appearance.
                guard clabeErrorText != nil || !app.bank.clabe.isEmpty else { return }
                try? await Task.sleep(for: .milliseconds(250))
                withAnimation { scroll.scrollTo(OnboardingField.clabe, anchor: .bottom) }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in
                if focus == .clabe { withAnimation { scroll.scrollTo(OnboardingField.clabe, anchor: .bottom) } }
            }
            }
        }
        .onAppear { if ScreenshotScenario.wantsKeyboard { focus = .clabe } }
        .bottomCTA {
            VStack(spacing: 22) {
                HStack(spacing: 9) {
                    Glyph(name: "icon-status-lock-small", size: 17, color: CB.textSecondary)
                    Text("Integración segura con").type(.caption, CB.textSecondary)
                    Image("brand-pey-logo").resizable().scaledToFit().frame(width: 44, height: 20)
                        .accessibilityLabel("Pey")
                }
                .frame(height: 28)
                .accessibilityElement(children: .combine)
                VStack(spacing: 16) {
                    PrimaryButton(title: "Revisar cuenta", enabled: app.bank.isValid && !refusedAgain) {
                        focus = nil
                        app.onboardingPath.append(.review)
                    }
                    .simultaneousGesture(TapGesture().onEnded { if !app.bank.isValid { showErrors = true; app.haptics.play(.warning) } })
                    // No timing promise here: the provider contract documents no activation SLA.
                    if app.activationFirstRun {
                        StrongLink(title: "Lo haré después") { focus = nil; app.skipActivation() }
                            .accessibilityIdentifier("bank.later")
                            .accessibilityHint("Podrás agregar productos. Los cobros seguirán deshabilitados.")
                    }
                }
            }
        }
    }

    private var clabeErrorText: String? {
        app.bankServerError ?? ((showErrors || CLABE.digits(app.bank.clabe).count == 18) ? app.bank.clabeError : nil)
    }

    private var refusedAgain: Bool { app.refusedClabe.map { $0 == CLABE.digits(app.bank.clabe) } ?? false }

    private var clabeBinding: Binding<String> {
        Binding(get: { ReviewAccountView.grouped(CLABE.digits(app.bank.clabe), masked: false) },
                set: {
                    let next = String(CLABE.digits($0).prefix(18))  // display grouping (4-4-4-4-2) is ignored here
                    if next != app.bank.clabe { app.bankServerError = nil } // editing clears the refusal note…
                    app.bank.clabe = next
                    if let refused = app.refusedClabe, next == refused {  // …but the refused CLABE never becomes valid again
                        app.bankServerError = "Esta CLABE ya no se puede usar. Usa una cuenta diferente."
                    }
                })
    }
}

// MARK: 04 · Revisa tu cuenta

struct ReviewAccountView: View {
    @Environment(AppModel.self) private var app
    @State private var loading = false
    @State private var error: String?

    var body: some View {
        @Bindable var app = app
        VStack(spacing: 0) {
            OnboardingNav(progress: app.progress(.review), showBack: !loading) { app.onboardingBack() }
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Revisa tu cuenta").type(.titleXL).accessibilityAddTraits(.isHeader)
                        Text(app.registrationAvailable ? "Aquí recibirás tus pagos con CoDi." : "La activación de cobros aún no está disponible para tu cuenta.").type(.subtitle, CB.textSecondary)
                    }
                    accountCard

                    if app.registrationAvailable {
                    // Paper FR1 (user's own copy, authoritative): pey mark, timing line, one-line body.
                    VStack(alignment: .leading, spacing: 8) {
                        Image("brand-pey-logo").resizable().scaledToFit().frame(width: 40, height: 18)
                            .accessibilityLabel("Pey")
                        Text("Puede tardar hasta 5 días hábiles.").type(.noteStrong)
                        Text("Pey registra tu cuenta con Banxico.").type(.fine, CB.textBanner)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                    .padding(16)
                    .background(RoundedRectangle(cornerRadius: 20).fill(CB.fieldFill))

                    } else {
                        Text("Puedes preparar tus productos. No enviaremos tus datos bancarios.")
                            .type(.bodyLong, CB.textSecondary)
                    }
                    ErrorText(text: error)
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
                .padding(.bottom, 24) // Account details and timing information scroll above the consent/actions.
            }
        }
        // Paper c-tcs9uf: the shared dithering shader as a top band that fades into the page (decorative only).
        .background(alignment: .top) {
            CoBoDitheringBackdrop(intensity: 0.75, fadeStart: 0.05, fadeEnd: 1)
                .frame(height: 360)
                .ignoresSafeArea(edges: .top)
        }
        .bottomCTA {
            VStack(spacing: 20) {
                if app.registrationAvailable {
                // Paper 7DH-0 consent: checkbox + label are one target; only the box shows the pressed fill.
                Button { app.bank.ownershipConfirmed.toggle(); app.haptics.play(.selection) } label: {
                    HStack(alignment: .top, spacing: 12) {
                        Checkbox(checked: app.bank.ownershipConfirmed)
                        Text("Confirmo que soy titular o representante autorizado y autorizo el registro de esta cuenta para recibir pagos.")
                            .type(.fine, CB.textMuted).multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(minHeight: 44, alignment: .top)
                    .contentShape(Rectangle())
                }
                .buttonStyle(ConsentButtonStyle())
                .disabled(loading)
                .accessibilityIdentifier("review.consent")
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isToggle)
                .accessibilityValue(app.bank.ownershipConfirmed ? "Activado" : "Desactivado")

                }
                VStack(spacing: 4) {
                    if app.registrationAvailable {
                    PrimaryButton(title: "Iniciar activación",
                                  enabled: app.registrationAvailable && app.bank.ownershipConfirmed && app.bank.isValid
                                      && app.refusedClabe != CLABE.digits(app.bank.clabe), loading: loading,
                                  loadingTitle: "Enviando solicitud…") { submit() }
                    } else {
                        PrimaryButton(title: "Continuar con mis productos") { app.skipActivation() }
                    }
                    TextLink(title: "Editar datos") { app.onboardingBack() }
                        .disabled(loading)
                }
            }
        }
    }

    static func grouped(_ digits: String, masked: Bool) -> String { BankAccountCard.grouped(digits, masked: masked) }

    /// Account summary (shared with Tu perfil › Datos de la cuenta): bank + type, legal holder, revealable CLABE.
    private var accountCard: some View {
        let clabe = CLABE.digits(app.bank.clabe)
        return BankAccountCard(bankName: CLABE.bankName(clabe), entity: app.bank.entity, holder: app.bank.holder,
                               clabe: .full(clabe)) { app.haptics.play(.selection) }
            .accessibilityIdentifier("review.accountCard")
    }

    private func submit() {
        guard !loading else { return }
        loading = true; error = nil
        Task {
            defer { loading = false }
            do {
                try await app.submitBankAccount()
            } catch let e as ServiceError where e.isAmbiguous {
                // Unknown outcome: AppModel already moved to 07a. Nothing to retry here, by design.
            } catch ServiceError.providerRejected {
                // 05b: AppModel returned to 05 with the field error.
            } catch ServiceError.bankAccountLocked {
                error = ServiceError.bankAccountLocked.errorDescription
                app.haptics.play(.error)
            } catch {
                self.error = error.localizedDescription
                app.haptics.play(.error)
            }
        }
    }
}

// MARK: 05 · Todo listo por tu parte

struct PendingActivationView: View {
    @Environment(AppModel.self) private var app
    @State private var preparing = false
    var body: some View {
        VStack(spacing: 0) {
            OnboardingNav(progress: app.progress(.pendingActivation), showBack: false) {}
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HeroSquare(glyph: "icon-status-clock", circle: true)
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Todo listo por tu parte.").type(.titleXL).accessibilityAddTraits(.isHeader)
                        Text("Tu solicitud está en revisión. Puedes empezar a organizar tus productos mientras se activa tu cuenta.")
                            .type(.subtitle, CB.textSecondary)
                    }
                    ActivationStatusCard()
                    Text("Verás el estado en Caja. Los cobros se habilitarán cuando tu cuenta esté activa.")
                        .type(.bodyLong, CB.textSecondary)
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
            }
        }
        .bottomCTA {
            PrimaryButton(title: app.interactiveCommerceDemo ? "Simular activación y continuar" : "Preparar mis productos", loading: preparing, loadingTitle: "Preparando…") {
                preparing = true
                Task { await app.finishActivationRequest(); preparing = false }
            }
            Text("Puedes preparar tu caja mientras activamos los cobros.").type(.fine, CB.textSecondary).multilineTextAlignment(.center)
        }
    }
}

// MARK: 07a · Tu solicitud está por confirmar (Paper 6X4-2)

/// The submit got no answer. Re-sending could register the CLABE twice, so there is no retry and no edit.
struct SubmissionUnconfirmedView: View {
    @Environment(AppModel.self) private var app
    var body: some View {
        VStack(spacing: 0) {
            OnboardingNav(progress: app.progress(.pendingActivation), showBack: false) {}
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HeroSquare(glyph: "icon-status-clock", circle: true)
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Tu solicitud está por confirmar.").type(.titleXL).accessibilityAddTraits(.isHeader)
                        Text("No recibimos confirmación de Pey. Para no registrar tu cuenta dos veces, no la enviaremos de nuevo.")
                            .type(.subtitle, CB.textSecondary)
                    }
                    VStack(alignment: .leading, spacing: 16) {
                        Text("\(app.merchant?.businessName ?? app.signup.business) · \(CLABE.last4(app.bank.clabe))").type(.cardTitle)
                        HStack(spacing: 10) {
                            Glyph(name: "icon-status-clock", size: 18, color: CB.iconProduct)
                            Text("Solicitud por confirmar").type(.body, CB.textSecondary)
                        }
                        Rectangle().fill(CB.outline).frame(height: 1)
                        Text("No la envíes de nuevo.").type(.body, CB.textTertiary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
                    .background(RoundedRectangle(cornerRadius: 24).fill(CB.fieldFill))
                    .accessibilityElement(children: .combine)
                    Text("Mientras tanto, puedes preparar tus productos. Los cobros seguirán deshabilitados.")
                        .type(.bodyLong, CB.textSecondary)
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
            }
        }
        .bottomCTA {
            // No support link: no support channel is configured yet (release gap), so no dead action ships.
            PrimaryButton(title: "Ir a Caja") { app.enterMain() }
        }
    }
}

/// Reused by 05 and the pending sheet. Maps server activation state into Paper's card rows.
struct ActivationStatusCard: View {
    @Environment(AppModel.self) private var app
    var body: some View {
        let m = app.merchant
        VStack(alignment: .leading, spacing: 16) {
            Text("\(m?.businessName ?? "Mi negocio") · \(m?.bankAccount?.clabeLast4 ?? "")").type(.cardTitle)
            HStack(spacing: 10) {
                Glyph(name: "icon-checkmark-small", size: 18, color: CB.iconProduct)
                Text(statusLine).type(.body, CB.textSecondary)
            }
            Rectangle().fill(CB.outline).frame(height: 1)
            Text(nextLine).type(.body, CB.textTertiary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
        .background(RoundedRectangle(cornerRadius: 24).fill(CB.fieldFill))
        .accessibilityElement(children: .combine)
    }

    private var statusLine: String {
        switch app.merchant?.activation {
        case .processing: return "Registro en proceso"
        case .submissionUnknown: return "Revisando tu solicitud"
        case .active: return "Cuenta activa"
        case .error: return "Necesita revisión"
        default: return "Solicitud recibida"
        }
    }
    private var nextLine: String {
        switch app.merchant?.activation {
        case .active: return app.paymentsEnabled ? "Ya puedes cobrar con CoDi" : "Los cobros todavía no están habilitados"
        case .error: return "Consulta el motivo del registro"
        default: return "Siguiente: registro con Banxico"
        }
    }
}

// MARK: 06 · ¿Te avisamos cuando puedas cobrar?

struct NotificationsPermissionView: View {
    @Environment(AppModel.self) private var app
    @State private var asking = false
    var body: some View {
        VStack(spacing: 0) {
            OnboardingNav(progress: 0) { app.onboardingBack() }
            VStack(alignment: .leading, spacing: 22) {
                HeroSquare(glyph: "icon-status-bell")
                VStack(alignment: .leading, spacing: 12) {
                    Text("¿Te avisamos cuando\npuedas cobrar?").type(.titleXL).accessibilityAddTraits(.isHeader)
                    Text("Activa las notificaciones para saber cuándo tu cuenta esté lista.").type(.subtitle, CB.textSecondary)
                }
                Spacer()
            }
            .frame(maxWidth: .infinity, alignment: .leading)   // Pass3 F1: 20pt gutter like other screens
            .padding(.horizontal, CB.gutter)
            .padding(.top, 24)
        }
        .bottomCTA {
            VStack(spacing: 4) {
                PrimaryButton(title: "Activar notificaciones", loading: asking, loadingTitle: "Activando…") {
                    asking = true
                    Task { await app.requestPush(); asking = false }
                }
                TextLink(title: "Ahora no") { app.enterMain() }
                    .disabled(asking)
            }
        }
    }
}

// MARK: Live · Confirma tu correo (only when the project requires confirmation) [NOT IN PAPER]

/// Paper 09 / 09a / 09b / 09c (756-2, 76D-2, 77K-2, 78R-2). Every "sent" claim and the resend are gated on real email
/// delivery (`capabilities.emailDelivery`, build flag before sign-in). The resend uses the entered email with the anon
/// key, so it works without a session; its answer is generic, so the copy never says the account exists.
struct ConfirmEmailPendingView: View {
    @Environment(AppModel.self) private var app
    @State private var sending = false
    @State private var error: String?

    private var delivery: Bool { app.emailDeliveryAvailable }
    private var blocked: Bool { app.confirmContext != .afterSignup }

    var body: some View {
        VStack(spacing: 0) {
            OnboardingNav(progress: 0, showBack: !sending, swipeBack: false) { backToLogin() }
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Glyph(name: "icon-mail-row", size: 34, color: CB.inkStrong)
                        .frame(width: 76, height: 76)
                        .background(Circle().fill(CB.surface))
                    VStack(alignment: .leading, spacing: 12) {
                        Text(title)
                            .type(.titleXL).accessibilityAddTraits(.isHeader)
                        Text(subtitle).type(.subtitle, CB.textSecondary)
                    }
                    if let error { InlineNote(text: error) }
                    card
                    Text(blocked ? "Después de confirmar, regresa a esta app e inicia sesión."
                                 : "Puede tardar unos minutos. Después de confirmar, regresa a esta app.")
                        .type(.bodyLong, CB.textSecondary)
                        .opacity(delivery ? 1 : 0)
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
            }
        }
        .bottomCTA {
            VStack(spacing: 12) {
                if blocked && delivery {
                    PrimaryButton(title: app.resendCooldown > 0 ? resendTitle : "Reenviar enlace",
                                  enabled: app.resendCooldown == 0, loading: sending, loadingTitle: "Enviando…") { resend() }
                        .accessibilityIdentifier("confirm.resend")
                    StrongLink(title: returnTitle) { backToLogin() }
                } else {
                    PrimaryButton(title: delivery ? "Ya lo confirmé · Iniciar sesión" : "Volver a iniciar sesión") { backToLogin() }
                    if delivery {
                        StrongLink(title: resendTitle, loading: sending, loadingTitle: "Enviando…") { resend() }
                            .disabled(app.resendCooldown > 0)
                            .accessibilityIdentifier("confirm.resend")
                    }
                }
            }
        }
        .onAppear {
            if ScreenshotScenario.wants("confirm-resend-error") {
                error = "No pudimos reenviar el correo. Revisa tu conexión e inténtalo de nuevo."
            }
        }
    }

    private var title: String {
        switch app.confirmContext {
        case .resendRequest: return "Enlace de confirmación"
        case .signInBlocked, .social: return "Confirma tu correo para entrar."
        case .afterSignup: return delivery ? "Revisa tu correo." : "Confirma tu correo."
        }
    }

    private var subtitle: String {
        if !delivery {
            // Confirmation is required but this project sends no email: never claim one went out.
            return "Tu cuenta pide confirmar el correo, pero el envío de correos todavía no está habilitado, así que no te enviamos nada."
        }
        if app.confirmContext == .resendRequest {
            return "Pide otro enlace si tu cuenta todavía necesita confirmar este correo."
        }
        return blocked ? "Para iniciar sesión, primero confirma tu correo con el enlace de confirmación."
                       : "Si la cuenta se creó, enviamos un enlace de confirmación a tu correo."
    }

    private var resendTitle: String {
        if app.resendCooldown > 0 {
            return "Reenviar en \(app.resendCooldown / 60):\(String(format: "%02d", app.resendCooldown % 60))"
        }
        return sending ? "Enviando…" : "Reenviar correo"
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(app.loginEmail).type(.cardTitle)
            if delivery || blocked {
                HStack(spacing: 10) {
                    // 09b: check glyph once a new link was requested (designer P3).
                    Glyph(name: app.resendRequested ? "icon-checkmark-small" : "icon-mail-row", size: 18, color: CB.iconProduct)
                    Text(app.resendRequested ? "Pedimos un nuevo enlace" : (blocked && app.confirmContext != .resendRequest ? "Correo sin confirmar" : "Enlace de confirmación"))
                        .type(.body, CB.textSecondary)
                }
            }
            if delivery {
                Rectangle().fill(CB.outline).frame(height: 1)
                Text(app.resendRequested ? "Si la cuenta lo necesita, llegará en unos minutos."
                     : (blocked ? "¿No tienes el enlace? Pide uno nuevo." : "¿No llegó? Revisa tu carpeta de spam."))
                    .type(.body, CB.textTertiary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
        .background(RoundedRectangle(cornerRadius: 24).fill(CB.fieldFill))
        .accessibilityElement(children: .combine)
    }

    private var returnTitle: String {
        if case .social = app.confirmContext { return "Volver al inicio" }
        return "Volver a iniciar sesión"
    }

    private func backToLogin() {
        if case .social = app.confirmContext {
            app.loginEmail = ""
            app.onboardingPath = []
            app.route = .welcome
            return
        }
        app.loginAfterConfirmation = true
        app.onboardingPath = [.login]
    }

    private func resend() {
        guard !sending, app.resendCooldown == 0 else { return }
        sending = true; error = nil
        Task {
            defer { sending = false }
            do { try await app.resendConfirmation() }
            catch ServiceError.network {
                error = "No pudimos reenviar el correo. Revisa tu conexión e inténtalo de nuevo."
                app.haptics.play(.error)
            } catch {
                self.error = error.localizedDescription
                app.haptics.play(.warning)
            }
        }
    }
}

/// Neutral note (v2 "Info note card"): radius 18, padding 16, 14/20.
struct InfoNote: View {
    let text: String
    var body: some View {
        Text(text).type(.note, CB.textSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(16)
            .background(RoundedRectangle(cornerRadius: 18).fill(CB.fieldFill))
            .onAppear { UIAccessibility.post(notification: .announcement, argument: text) }
    }
}

// MARK: Live · Recupera tu acceso (no Paper frame: built from the sign-in, 09, 09c and 09d grammar)

/// Forgot password. Gated on `passwordReset` (server capability, else the public build flag): when off it only
/// says so and returns to sign-in, never implying an email went out. Volcano answers the same for every email,
/// so the "sent" state never says the account exists. The email link opens CoBo's `/reset` page, where the new
/// password is chosen; pasting that link in the app ("Ya tengo un enlace") is the in-app alternative.
struct ForgotPasswordView: View {
    @Environment(AppModel.self) private var app
    @FocusState private var focus: OnboardingField?
    @State private var email = ""
    @State private var loading = false
    @State private var sent = false
    @State private var cooldown = 0
    @State private var cooldownTask: Task<Void, Never>?
    @State private var error: String?

    private var available: Bool { app.passwordResetAvailable }

    var body: some View {
        VStack(spacing: 0) {
            OnboardingNav(progress: 0, showBack: !loading, showMode: false) { app.onboardingBack() }
            ScrollView {
                VStack(alignment: .leading, spacing: sent ? 20 : 24) {
                    if sent {
                        Glyph(name: "icon-mail-row", size: 34, color: CB.inkStrong)
                            .frame(width: 76, height: 76)
                            .background(Circle().fill(CB.surface))
                    }
                    VStack(alignment: .leading, spacing: 12) {
                        Text(sent ? "Revisa tu correo." : "Recupera tu acceso.").type(.titleXL).accessibilityAddTraits(.isHeader)
                        Text(subtitle).type(.subtitle, CB.textSecondary)
                    }
                    if let error { InlineNote(text: error) }
                    if sent { sentCard }
                    else if available {
                        PillField(label: "Correo electrónico", text: $email, keyboard: .emailAddress, contentType: .username,
                                  autocap: .never, focus: $focus, field: .email) { submit() }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading) // off state has no full-width child (review F1)
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
                .padding(.bottom, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
        }
        .bottomCTA {
            VStack(spacing: 12) {
                if !available {
                    PrimaryButton(title: "Volver a iniciar sesión") { backToLogin() }
                } else if sent {
                    PrimaryButton(title: "Volver a iniciar sesión") { backToLogin() }
                    StrongLink(title: resendTitle, loading: loading, loadingTitle: "Enviando…") { submit() }
                        .disabled(cooldown > 0)
                        .accessibilityIdentifier("forgot.resend")
                } else {
                    PrimaryButton(title: "Enviar enlace", enabled: EmailRule.isValid(email), loading: loading, loadingTitle: "Enviando…") { submit() }
                        .accessibilityIdentifier("forgot.send")
                    StrongLink(title: "Ya tengo un enlace") { focus = nil; app.onboardingPath.append(.resetPassword) }
                        .disabled(loading)
                }
            }
        }
        .onAppear {
            if email.isEmpty { email = app.loginEmail }
            #if DEBUG
            if ScreenshotScenario.wants("forgot-error") {
                error = "No pudimos enviar el enlace. Revisa tu conexión e inténtalo de nuevo."
            }
            if ScreenshotScenario.wants("forgot-sent") { submit() }
            if ScreenshotScenario.wantsKeyboard { focus = .email }
            #endif
        }
        .onDisappear { cooldownTask?.cancel() }
    }

    private var subtitle: String {
        if !available { return "La recuperación por correo todavía no está disponible." }
        return sent ? "Si hay una cuenta con este correo, te enviamos un enlace para crear una contraseña nueva."
                    : "Te enviaremos un enlace para crear una contraseña nueva."
    }

    private var resendTitle: String {
        if cooldown > 0 { return "Reenviar en \(cooldown / 60):\(String(format: "%02d", cooldown % 60))" }
        return loading ? "Enviando…" : "Reenviar enlace"
    }

    /// Paper 09 card: email, mail row, divider, spam hint.
    private var sentCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(LiveService.normalized(email)).type(.cardTitle)
            HStack(spacing: 10) {
                Glyph(name: "icon-mail-row", size: 18, color: CB.iconProduct)
                Text("Enlace para crear tu contraseña").type(.body, CB.textSecondary)
            }
            Rectangle().fill(CB.outline).frame(height: 1)
            Text("¿No llegó? Revisa tu carpeta de spam.").type(.body, CB.textTertiary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
        .background(RoundedRectangle(cornerRadius: 24).fill(CB.fieldFill))
        .accessibilityElement(children: .combine)
    }

    private func backToLogin() {
        focus = nil
        if EmailRule.isValid(email) { app.loginEmail = LiveService.normalized(email) }
        app.onboardingPath = [.login]
    }

    private func submit() {
        guard available, EmailRule.isValid(email), !loading, cooldown == 0 else { return }
        loading = true; error = nil; focus = nil
        Task {
            defer { loading = false }
            do {
                try await app.requestPasswordReset(email: email)
                sent = true
                startCooldown()
            } catch ServiceError.network {
                error = "No pudimos enviar el enlace. Revisa tu conexión e inténtalo de nuevo."
                app.haptics.play(.error)
            } catch {
                self.error = error.localizedDescription
                app.haptics.play(.warning)
            }
        }
    }

    private func startCooldown() {
        cooldownTask?.cancel()
        cooldown = 60
        cooldownTask = Task {
            while !Task.isCancelled, cooldown > 0 {
                try? await Task.sleep(for: .seconds(1))
                if !Task.isCancelled { cooldown -= 1 }
            }
        }
    }
}

/// In-app reset: paste the email link (or its code) and choose the new password. The link is checked on device
/// (`RecoveryLink`) before anything is sent. Success revokes every session (Volcano) and returns to sign-in.
struct ResetPasswordView: View {
    @Environment(AppModel.self) private var app
    @FocusState private var focus: OnboardingField?
    @State private var link = ""
    @State private var password = ""
    @State private var loading = false
    @State private var showErrors = false
    @State private var error: String?
    @State private var passwordError: String?

    private var linkProblem: String? {
        RecoveryLink.token(from: link) == nil ? "Pega el enlace completo de tu correo." : nil
    }
    private var ready: Bool { linkProblem == nil && app.passwordPolicy.problem(password) == nil }

    var body: some View {
        VStack(spacing: 0) {
            OnboardingNav(progress: 0, showBack: !loading, showMode: false) { app.onboardingBack() }
            ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Crea una contraseña nueva.").type(.titleXL).accessibilityAddTraits(.isHeader)
                        Text("Pega el enlace de tu correo y elige tu contraseña nueva.").type(.subtitle, CB.textSecondary)
                    }
                    if let error { InlineNote(text: error) }
                    PillField(label: "Enlace del correo", text: $link, keyboard: .URL, autocap: .never,
                              error: showErrors && !link.isEmpty ? linkProblem : nil,
                              focus: $focus, field: .recoveryToken) { focus = .password }
                        .id(OnboardingField.recoveryToken)
                    PasswordPillField(label: "Contraseña nueva", text: $password, contentType: .newPassword,
                                      hint: app.passwordPolicy.hint,
                                      error: passwordError ?? (showErrors ? app.passwordPolicy.problem(password) : nil),
                                      focus: $focus) { submit() }
                        .id(OnboardingField.password)
                }
                .frame(maxWidth: .infinity, alignment: .leading) // off state has no full-width child (review F1)
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
                .padding(.bottom, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
            // Keep the whole focused pill (and its hint) above the keyboard / password AutoFill sheet.
            .onChange(of: focus) { _, field in
                guard let field else { return }
                let target: OnboardingField = field == .revealedPassword ? .password : field
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(350))
                    withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(target, anchor: .bottom) }
                }
            }
            }
        }
        .bottomCTA {
            PrimaryButton(title: "Guardar contraseña", enabled: ready, loading: loading, loadingTitle: "Guardando…") { submit() }
                .simultaneousGesture(TapGesture().onEnded { if !ready { showErrors = true } })
                .accessibilityIdentifier("reset.save")
        }
        .task { await app.loadPasswordPolicy() }
        .onChange(of: password) { _, _ in passwordError = nil }
        .onChange(of: link) { _, _ in if error != nil { error = nil } }
        .onAppear {
            #if DEBUG
            if ScreenshotScenario.wants("reset-link") { focus = .recoveryToken; return }
            if ScreenshotScenario.wants("reset-filled") || ScreenshotScenario.wantsKeyboard {
                link = "https://cobo.example/reset#reset_url=" + "https%3A%2F%2Fvolcano.dev%2Fauth%2Freset%3Ftoken%3D"
                    + DemoService.simulatedRecoveryToken
            }
            if ScreenshotScenario.wantsKeyboard { focus = .password }
            #endif
        }
    }

    private func submit() {
        guard ready, !loading else { showErrors = true; return }
        loading = true; error = nil; passwordError = nil; focus = nil
        Task {
            defer { loading = false }
            do {
                try await app.resetPassword(link: link, newPassword: password)
                password = ""; link = ""
            } catch ServiceError.passwordRejected(let message) {
                passwordError = message
                app.haptics.play(.warning)
            } catch ServiceError.network {
                error = "No pudimos comprobar el resultado. Intenta entrar con tu contraseña nueva; si no funciona, inténtalo de nuevo."
                app.haptics.play(.error)
            } catch {
                self.error = error.localizedDescription
                app.haptics.play(.error)
            }
        }
    }
}


/// Existing portal accounts require verified association by an operator. This view performs GET only.
struct MerchantPeyKeyView: View {
    @Environment(AppModel.self) private var app
    @State private var key = ""
    @State private var confirmed = false
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Conecta tu cuenta de Pey").type(.titleXL).accessibilityAddTraits(.isHeader)
                Text("En el portal de Pey, abre Desarrollador y copia la llave live vinculada a la cuenta CoDi de tu negocio.")
                SecureField("Llave de Pey (sk_live_…)", text: $key)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().textFieldStyle(.roundedBorder)
                    .privacySensitive().accessibilityIdentifier("pey.apiKey")
                Toggle("Confirmo que la cuenta CoDi vinculada es de mi negocio y autorizo a CoBo a generar y consultar mis cobros.", isOn: $confirmed)
                if let error { Text(error).foregroundStyle(CB.error) }
                Button(saving ? "Validando…" : "Conectar mi cuenta") {
                    let submitted = key.trimmingCharacters(in: .whitespacesAndNewlines)
                    key = ""
                    saving = true
                    error = nil
                    Task {
                        defer { saving = false }
                        do { try await app.connectPey(submitted) }
                        catch { self.error = error.localizedDescription }
                    }
                }.buttonStyle(.borderedProminent).disabled(saving || !confirmed || !key.hasPrefix("sk_live_"))
                Button("Volver a mi tienda") { app.skipActivation() }.disabled(saving)
            }.padding(CB.gutter)
        }.onDisappear { key = "" }
    }
}

struct ExistingPeyAccountView: View {
    @Environment(AppModel.self) private var app
    var body: some View {
        VStack(spacing: 0) {
            OnboardingNav(progress: 0, showBack: false) {}
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    HeroSquare(glyph: "icon-status-clock", circle: true)
                    Text("Tu cuenta en Pey").type(.titleXL).accessibilityAddTraits(.isHeader)
                    Text("Si ya registraste tu cuenta en Pey, no la registres otra vez.")
                        .type(.subtitle, CB.textSecondary)
                    SurfaceCard {
                        Text("Vinculación por verificar").type(.cardTitle)
                        Text("CoBo necesita una revisión asistida para asociar esa cuenta a tu negocio. Aquí todavía no podemos confirmar su estado.")
                            .type(.bodyLong, CB.textSecondary)
                    }
                    Text("No hemos enviado otra solicitud ni iniciado una revisión. Puedes seguir preparando tus productos.")
                        .type(.bodyLong, CB.textSecondary)
                    if app.activationFetchFailed {
                        InlineNote(text: "No pudimos consultar el estado. Inténtalo de nuevo.")
                    }
                    StrongLink(title: "Actualizar estado", loading: app.activationRetrying, loadingTitle: "Consultando…") {
                        Task {
                            await app.retryActivationStatus()
                            if app.merchant?.bankAccount != nil { app.skipActivation() }
                        }
                    }
                    .accessibilityHint("Solo consulta CoBo. No registra ni modifica tu cuenta en Pey.")
                }
                .padding(.horizontal, CB.gutter).padding(.vertical, 24)
            }
        }
        .bottomCTA {
            PrimaryButton(title: "Continuar con mis productos") { app.skipActivation() }
        }
    }
}
