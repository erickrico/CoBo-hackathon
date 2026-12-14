import SwiftUI

struct MainSheetView: View {
    let sheet: MainSheet
    var body: some View {
        switch sheet {
        case .pendingStatus: PendingStatusSheet()
        case .readyToCharge: ReadyToChargeView()
        case .recovery: RecoveryView()
        case .verifyEmail: VerifyEmailView()
        case .emailConfirmed: EmailConfirmedView()
        case .profile: ProfileSheet()
        case .accountSummary: AccountSummarySheet()
        case .saleDetail(let id): SaleDetailSheet(saleId: id)
        case .pendingCharges: PendingChargesSheet()
        case .paymentAlerts: PaymentAlertsSheet()
        case .shopify: ShopifyConnectionView()
        case .woocommerce: WooCommerceConnectionView()
        case .onlineStore: OnlineStoreConnectionView()
        }
    }
}

/// Spec §6.4: reuses the 05 status card. No CTA.
struct PendingStatusSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize
    var body: some View {
        ScrollView {
        VStack(alignment: .leading, spacing: 20) {
            Text(app.merchant?.activation == .active ? "Cobros aún no disponibles" : "Activación en revisión").type(.titleS).accessibilityAddTraits(.isHeader)
            ActivationStatusCard()
            Text(app.activationNoticeLine).type(.bodyLong, CB.textSecondary)
            if app.merchant?.activation == .submissionUnknown {
                Text("No recibimos confirmación del registro. No la envíes de nuevo.")
                    .type(.fine, CB.textSecondary)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, CB.gutter)
        .padding(.top, 28)
        .padding(.bottom, 24)
        }
        .presentationBackground(CB.bg)
        .presentationDetents(typeSize >= .xxxLarge ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

/// Full-height status screens presented over Caja (08, Recuperación, email).
private struct StatusScreen<Card: View, Footer: View>: View {
    let glyph: String
    var circle = true
    let title: String
    let subtitle: String
    @ViewBuilder var card: Card
    @ViewBuilder var footer: Footer
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                CircleIconButton(glyph: "icon-nav-back", label: "Atrás") { dismiss() }
                Spacer()
                ModeTag(underSandboxStrip: false) // sheets cover the strip
            }
            .padding(.horizontal, CB.gutter).frame(height: 64)
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HeroSquare(glyph: glyph, circle: circle)
                    VStack(alignment: .leading, spacing: 12) {
                        Text(title).type(.titleXL).accessibilityAddTraits(.isHeader)
                        Text(subtitle).type(.subtitle, CB.textSecondary)
                    }
                    card
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 24)
            }
        }
        .bottomCTA { footer }
        .presentationDragIndicator(.hidden)
    }
}

// MARK: 08 · Listo para cobrar

struct ReadyToChargeView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        StatusScreen(glyph: "icon-status-check", title: "Listo para cobrar.", subtitle: "Tu cuenta ya puede recibir pagos con CoDi.") {
            SurfaceCard {
                Text("Mi cuenta de cobros · \(app.merchant?.bankAccount?.clabeLast4 ?? "")").type(.cardTitle)
                Text(app.merchant?.bankAccount?.holderName ?? "").type(.body, CB.textSecondary)
                Text("Activa").type(.label)
            }
            Text("Escribe un monto y muestra el QR a tu cliente.").type(.init(size: 15, lineHeight: 22, weight: .regular, trackingEm: 0, relativeTo: .subheadline), CB.textSecondary)
        } footer: {
            PrimaryButton(title: "Crear mi primer cobro") {
                dismiss()
                app.mainPath = [.quickCharge]
            }
        }
    }
}

// MARK: Recuperación · Revisar cuenta

struct RecoveryView: View {
    @Environment(AppModel.self) private var app
    var body: some View {
        StatusScreen(glyph: "icon-status-alert", title: "Tu cuenta necesita\nuna revisión.",
                     subtitle: "No pudimos completar el registro para recibir pagos.") {
            SurfaceCard {
                Text("Mi cuenta de cobros · \(app.merchant?.bankAccount?.clabeLast4 ?? "")").type(.cardTitle)
                Text(readableReason ?? "No pudimos completar la activación.")
                    .type(.bodyLong, CB.textSecondary)
            }
            Text("Tus datos de acceso siguen guardados.").type(.bodyLong, CB.textSecondary)
        } footer: {
            // No resubmit (needs an explicit backend capability) and no support action (no channel configured yet).
            PrimaryButton(title: "Ver datos de la cuenta") { app.sheet = .accountSummary }
        }
    }

    /// Onboarding v2 §4: never raw provider text, never blame Banxico without a source. PEY's wording is
    /// undocumented, so until the backend maps real values this is the generic copy.
    private var readableReason: String? { nil }
}

struct AccountSummarySheet: View {
    @Environment(AppModel.self) private var app
    var body: some View {
        let b = app.merchant?.bankAccount
        VStack(alignment: .leading, spacing: 20) {
            HStack(alignment: .center) {
                Text("Datos de la cuenta").type(.titleS)
                Spacer()
                if b?.status == .active {
                    Text("Activa").type(.captionMedium, CB.chipPaidInk)
                        .padding(.horizontal, 10).padding(.vertical, 5)
                        .background(Capsule().fill(CB.chipPaidBg))
                }
            }
            if b?.isDemo == true { Text("Cuenta de demostración").type(.caption, CB.pendingInk) }
            if let b {
                // Paper FNU c-uhg91c: the same card as 1.06. Only the last four digits are stored, so no reveal and
                // no bank name (the bank comes from the CLABE prefix, which the app no longer has).
                BankAccountCard(bankName: nil, entity: b.entity, holder: b.holderName, clabe: .last4(b.clabeLast4))
            }
            summaryRow("Alias", app.merchant?.businessName ?? "—")
                .padding(.horizontal, 20).padding(.vertical, 16)
                .background(RoundedRectangle(cornerRadius: 20).fill(CB.fieldFill))
                .accessibilityElement(children: .combine)
            Text("Para cambiar la cuenta, obtén ayuda. No se puede editar desde la app.").type(.fine, CB.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer()
        }
        .padding(CB.gutter).padding(.top, 8)
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
    }
    private func summaryRow(_ l: String, _ v: String) -> some View {
        HStack { Text(l).type(.label, CB.textTertiary); Spacer(); Text(v).type(.rowValue) }
    }
}

// MARK: Opcional · Revisa tu correo / Correo confirmado

struct VerifyEmailView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL
    @State private var remaining = 30
    @State private var editing = false
    @State private var newEmail = ""
    @State private var error: String?
    @State private var savingEmail = false

    var body: some View {
        StatusScreen(glyph: "icon-status-mail", circle: false, title: "Revisa tu correo.",
                     subtitle: "Confirma tu correo para recibir avisos por email. Puedes seguir usando la app mientras tanto.") {
            SurfaceCard {
                Text(app.merchant?.email ?? "").type(.cardTitle)
                Text("Abre el enlace que te enviamos. Volverás aquí sin perder tu avance.").type(.bodyLong, CB.textSecondary)
            }
            if remaining > 0 {
                Text("Reenviar enlace en 0:\(String(format: "%02d", remaining))").type(.body, CB.textSecondary)
            } else {
                TextLink(title: "Reenviar enlace", token: .body, color: CB.ink, leadingAligned: true) {
                    remaining = 30 // the cooldown starts on tap: no repeat sends while it runs
                    Task { try? await app.service?.resendEmailVerification() }
                }
            }
            if editing {
                HStack {
                    TextField("", text: $newEmail, prompt: Text("nuevo@correo.com"))
                        .type(.input).keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .padding(.horizontal, 20).frame(minHeight: 56)
                        .background(RoundedRectangle(cornerRadius: 28).fill(CB.fieldFill))
                    TextLink(title: "Guardar", token: .bodyMedium, color: CB.ink, loading: savingEmail, loadingTitle: "Guardando…") {
                        savingEmail = true
                        Task {
                            defer { savingEmail = false }
                            do { app.merchant = try await app.service?.changeEmail(newEmail); editing = false; error = nil; remaining = 30 }
                            catch { self.error = error.localizedDescription }
                        }
                    }
                }
                ErrorText(text: error)
            } else if app.emailChangeAvailable {
                TextLink(title: "Cambiar correo", token: .body, color: CB.ink, leadingAligned: true) {
                    editing = true; newEmail = app.merchant?.email ?? ""
                }
            }
            if app.isDemo {
                TextLink(title: "Marcar correo como verificado (demo)", token: .body, color: CB.pendingInk, leadingAligned: true) {
                    Task { await app.demoVerifyEmail(); app.sheet = .emailConfirmed }
                }
            }
        } footer: {
            PrimaryButton(title: "Abrir mi correo") {
                if let url = URL(string: "message://") { openURL(url) }
            }
        }
        .task {
            while remaining > 0 { try? await Task.sleep(for: .seconds(1)); remaining -= 1 }
        }
        .onChange(of: app.merchant?.emailVerified) { _, v in if v == true { app.sheet = .emailConfirmed } }
        .interactiveDismissDisabled(savingEmail) // the change-email request decides; no swipe-away mid-save
    }
}

struct EmailConfirmedView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        StatusScreen(glyph: "icon-status-check", circle: false, title: "Correo confirmado.",
                     subtitle: "Ya puedes recibir avisos en tu correo. Tu avance sigue guardado.") {
            SurfaceCard {
                Text(app.merchant?.businessName ?? "").type(.init(size: 17, lineHeight: 22, weight: .medium, trackingEm: 0, relativeTo: .headline))
                Text("\(app.merchant?.firstName ?? "") · \(app.merchant?.email ?? "")").type(.body, CB.textSecondary)
                // Live never verifies the phone (no SMS in Volcano): only the demo's simulated OTP may claim it.
                Text("Correo verificado").type(.label, CB.textSecondary)
            }
        } footer: {
            PrimaryButton(title: "Volver a mi caja") { dismiss(); app.tab = .caja }
        }
    }
}

// MARK: Profile (business identity, account, settings) + demo controls

struct ProfileSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @AppStorage(AppearanceSetting.storageKey) private var appearance: AppearanceSetting = .system
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var businessDraft = ""
    @State private var businessSaving = false
    @State private var businessError: String?
    @State private var nameDraft = ""
    @State private var nameSaving = false
    @State private var nameError: String?

    private var businessChanged: Bool {
        let t = businessDraft.trimmingCharacters(in: .whitespaces)
        return !t.isEmpty && t != app.merchant?.businessName
    }
    private var nameChanged: Bool {
        let t = nameDraft.trimmingCharacters(in: .whitespaces)
        return !t.isEmpty && t != app.merchant?.name
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
            List {
                // Business identity first (annotated review): the business mark + its editable display name. There is
                // no logo upload in the backend contract, so the mark is the business initials.
                Section {
                    HStack(spacing: 14) {
                        BusinessMark(name: businessDraft.isEmpty ? (app.merchant?.businessName ?? "") : businessDraft)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Nombre del negocio").type(.caption, CB.textSecondary)
                            HStack(spacing: 8) {
                                TextField("Nombre del negocio", text: $businessDraft)
                                    .type(.cardTitle)
                                    .textContentType(.organizationName)
                                    .textInputAutocapitalization(.sentences)
                                    .submitLabel(.done)
                                    .onSubmit { saveBusinessName() }
                                    .disabled(app.merchant == nil || businessSaving)
                                    .accessibilityIdentifier("settings.businessName")
                                if businessSaving { ProgressView() }
                                else if businessChanged {
                                    Button("Guardar") { saveBusinessName() }.buttonStyle(.borderless)
                                }
                            }
                        }
                    }
                    .padding(.vertical, 6)
                    if let businessError { Text(businessError).type(.label, CB.error) }
                } footer: {
                    // Paper c-qw08a4: display name only; the legal account holder is the bank step's own field.
                    Text("Así aparece tu negocio en CoBo. No cambia el titular de tu cuenta bancaria.")
                }
                // Cuenta de cobros: the shared 1.06 card (masked, last four only) with its status.
                Section {
                    if let b = app.merchant?.bankAccount {
                        BankAccountCard(bankName: nil, entity: b.entity, holder: b.holderName, clabe: .last4(b.clabeLast4))
                            .listRowInsets(EdgeInsets(top: 12, leading: 12, bottom: 12, trailing: 12))
                            .listRowBackground(Color.clear)
                        if b.isDemo == true { Text("Cuenta de demostración").type(.caption, CB.pendingInk) }
                    }
                    if app.merchant?.capabilities.merchantPeyConnected == true {
                        Label("Llave de Pey conectada", systemImage: "checkmark.circle")
                    } else if app.canConnectPey {
                        Button("Conectar mi cuenta de Pey") {
                            app.sheet = nil
                            app.showExistingPeyAccount()
                        }
                    } else if app.merchant?.activation == .needsBankAccount, !app.submissionUnconfirmed {
                        Button("Activar cobros") {
                            app.sheet = nil
                            app.beginActivation()
                        }
                    } else if app.merchant?.bankAccount == nil {
                        Button("Ver datos de la cuenta") { app.sheet = .accountSummary }
                    }
                } header: {
                    HStack {
                        Text("Cuenta de cobros")
                        Spacer()
                        statusChip
                    }
                } footer: {
                    if app.merchant?.bankAccount != nil {
                        // No unlink/replace in Pey's public API (contract §3): changes are assisted recovery.
                        Text("Para cambiar la cuenta, obtén ayuda. No se puede editar desde la app.")
                    }
                }
                Section {
                    let hasWooStore = app.hasWooCommerceBinding || app.woocommerce.pendingStoreUrl != nil
                    let hasShopifyStore = app.hasShopifyBinding || app.shopify.pendingShopDomain != nil
                    Button { app.sheet = hasWooStore ? .woocommerce : hasShopifyStore ? .shopify : .onlineStore } label: {
                        HStack {
                            Label(hasWooStore ? "WooCommerce" : hasShopifyStore ? "Shopify" : "Tienda en línea", systemImage: "bag")
                            Spacer()
                            Text(hasWooStore ? app.woocommerce.connectionLabel : hasShopifyStore ? app.shopify.connectionLabel : "Conectar").foregroundStyle(CB.textSecondary)
                            Image(systemName: "chevron.right")
                        }.frame(minHeight: 44)
                    }.accessibilityIdentifier("settings.shopify")
                }
                // Personal details, separate from the business.
                Section {
                    HStack(spacing: 8) {
                        Text("Nombre").accessibilityHidden(true)
                        TextField("Tu nombre", text: $nameDraft)
                            .multilineTextAlignment(.trailing)
                            .foregroundStyle(CB.textSecondary)
                            .textContentType(.name)
                            .textInputAutocapitalization(.words)
                            .submitLabel(.done)
                            .onSubmit { saveFullName() }
                            .disabled(app.merchant == nil || nameSaving)
                            .accessibilityIdentifier("settings.fullName")
                        if nameSaving { ProgressView() }
                        else if nameChanged {
                            Button("Guardar") { saveFullName() }.buttonStyle(.borderless)
                        }
                    }
                    if let nameError { Text(nameError).type(.label, CB.error) }
                    LabeledContent("Correo", value: app.merchant?.email ?? "")
                    // Legacy accounts only: a stored contact number is shown, never asked for or required.
                    if let phone = app.merchant?.phone, !phone.isEmpty {
                        LabeledContent("Teléfono", value: "+52 \(PhoneMX.formatted(phone))")
                    }
                } header: {
                    Text("Tus datos")
                }
                // Apariencia (Paper D08) with icons.
                Section {
                    // At accessibility sizes the three labels cannot fit one row: native menu picker (no truncation).
                    if dynamicType.isAccessibilitySize {
                        Picker("Apariencia", selection: $appearance) {
                            ForEach(AppearanceSetting.allCases) { Label($0.label, systemImage: $0.symbol).tag($0) }
                        }
                        .pickerStyle(.menu)
                        .accessibilityIdentifier("settings.appearance")
                        .id("settings-appearance")
                    } else {
                        Segmented(options: AppearanceSetting.allCases, selection: $appearance, title: \.label,
                                  icon: { $0.symbol }) {
                            app.haptics.play(.selection)
                        }
                        .padding(.vertical, 4)
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("settings.appearance")
                        .id("settings-appearance")
                    }
                } header: {
                    Text("Apariencia")
                }
                // Propinas (contract §3.2): server setting, off by default, not tied to a business type.
                Section {
                    Toggle(isOn: Binding(get: { app.merchant?.tipsOn ?? false },
                                         set: { on in Task { await app.setTipsEnabled(on) } })) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Pedir propina").type(.rowValue)
                            Text("Muestra 10%, 15%, 20% u otra cantidad al cobrar. Se suma al total del QR.")
                                .type(.caption, CB.textSecondary)
                        }
                    }
                    .disabled(app.merchant == nil || app.tipsSettingSaving)
                    .accessibilityIdentifier("settings.tips")
                    if let e = app.tipsSettingError { Text(e).type(.label, CB.error) }
                } header: {
                    Text("Propinas")
                }
                if app.isDemo {
                    Section {
                        Button("Activación: pendiente") { Task { await app.demoSetBank(.pending) } }
                        Button("Activación: en proceso") { Task { await app.demoSetBank(.processing) } }
                        Button("Activación: activa") { Task { dismiss(); await app.demoSetBank(.active) } }
                        Button("Activación: error") { Task { dismiss(); await app.demoSetBank(.error) } }
                        Button("Marcar correo verificado") { Task { await app.demoVerifyEmail() } }
                        Button("Cargar productos de ejemplo") { Task { await app.demoSeed(); dismiss() } }
                        #if DEBUG
                        if ScreenshotScenario.commercePreviewEnabled {
                            Button("Reiniciar onboarding demo") { Task { dismiss(); await app.restartCommerceOnboardingDemo() } }
                            Menu("Vistas de Shopify y WooCommerce") {
                                ForEach(["woocommerce-choice", "shopify-settings", "shopify-import-retry", "shopify-paid-synced", "woocommerce-settings", "woocommerce-catalog", "woocommerce-import", "woocommerce-paid-synced"], id: \.self) { scenario in
                                    Button(scenario.replacingOccurrences(of: "woocommerce", with: "WooCommerce").replacingOccurrences(of: "shopify", with: "Shopify").replacingOccurrences(of: "-", with: " · ")) {
                                        Task {
                                            dismiss()
                                            app.sheet = nil
                                            app.shopify = ShopifyState()
                                            app.woocommerce = WooCommerceState()
                                            app.shopifyImporting = false
                                            app.shopifyError = nil
                                            app.woocommerceError = nil
                                            UserDefaults.standard.set(scenario, forKey: ScreenshotScenario.commercePreviewRequestKey)
                                            try? await Task.sleep(for: .milliseconds(400))
                                            await ScreenshotScenario.applyIfRequested(app)
                                        }
                                    }
                                }
                            }
                            Text("Vistas de prueba: cambian los datos de muestra. No conectan tiendas reales.").type(.caption, CB.textSecondary)
                        }
                        #endif
                        Button("Reiniciar demo", role: .destructive) { Task { dismiss(); await app.demoReset() } }
                    } header: {
                        Text("Controles de demostración")
                    } footer: {
                        Text("Modo demo: datos locales de muestra. No se mueve dinero y ningún QR se puede pagar.")
                    }
                }
                if !app.isDemo && app.isCloudDemo {
                    Section {
                        if app.cloudDemoControlsAvailable {
                            Button("Activación: en proceso") { Task { await app.demoSetBank(.processing) } }
                            Button("Activación: activa") { Task { dismiss(); await app.demoSetBank(.active) } }
                            Button("Activación: error") { Task { dismiss(); await app.demoSetBank(.error) } }
                        } else {
                            Text("Registra una cuenta de cobro para usar los controles de prueba.").type(.label, CB.textSecondary)
                        }
                        if let e = app.demoError { Text(e).type(.label, CB.error) }
                    } header: {
                        Text("Demo en la nube")
                    } footer: {
                        Text("Cuenta real en el backend de prueba de CoBo (proveedor de pagos simulado). Los controles los autoriza el servidor solo para tu cuenta. No se mueve dinero y ningún QR se puede pagar.")
                    }
                }
                Section {
                    Button("Cerrar sesión", role: .destructive) { Task { dismiss(); await app.signOut() } }
                }
            }
            .onAppear {
                if businessDraft.isEmpty { businessDraft = app.merchant?.businessName ?? "" }
                if nameDraft.isEmpty { nameDraft = app.merchant?.name ?? "" }
            }
            .navigationTitle("Tu perfil")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                // Brand wordmark in place of the "Tu perfil" title (the sheet keeps it as its accessible name).
                ToolbarItem(placement: .principal) {
                    Text("CoBo")
                        .font(.custom("Newsreader16pt-Italic", size: 24, relativeTo: .title2))
                        .tracking(-1.2)
                        .foregroundStyle(CB.ink)
                        .accessibilityLabel("CoBo · Tu perfil")
                        .accessibilityAddTraits(.isHeader)
                }
                ToolbarItem(placement: .confirmationAction) { Button("Listo") { dismiss() } }
            }
            .task {
                if ScreenshotScenario.wantsScrolledToBottom {
                    try? await Task.sleep(for: .milliseconds(150))
                    proxy.scrollTo("settings-appearance", anchor: .top)
                }
            }
            }
        }
        .tint(CB.accent)
        .presentationDetents([.large])
    }

    private func saveBusinessName() {
        guard businessChanged, !businessSaving else { return }
        businessSaving = true; businessError = nil
        Task {
            defer { businessSaving = false }
            do { try await app.updateBusinessName(businessDraft) }
            catch { businessError = error.localizedDescription; app.haptics.play(.error) }
        }
    }

    private func saveFullName() {
        guard nameChanged, !nameSaving else { return }
        nameSaving = true; nameError = nil
        Task {
            defer { nameSaving = false }
            do { try await app.updateFullName(nameDraft) }
            catch { nameError = error.localizedDescription; app.haptics.play(.error) }
        }
    }

    private var statusChip: some View {
        let active = app.merchant?.activation == .active
        return Text(activationLabel).type(.captionMedium, active ? CB.chipPaidInk : CB.chipPendingInk)
            .textCase(nil)
            .padding(.horizontal, 10).padding(.vertical, 4)
            .background(Capsule().fill(active ? CB.chipPaidBg : CB.soft))
            .accessibilityLabel("Estado: \(activationLabel)")
    }

    private var activationLabel: String {
        switch app.merchant?.activation {
        case .active: return "Activa"
        case .processing: return "Registro en proceso"
        case .error: return "Necesita revisión"
        case .submissionUnknown: return "Revisando solicitud"
        case .needsBankAccount, .needsProfile: return "Sin registrar"
        default: return "Solicitud recibida"
        }
    }
}

/// Business mark for Tu perfil: initials of the display name on the accent tile. CoBo has no logo upload yet.
private struct BusinessMark: View {
    let name: String
    var body: some View {
        let parts = name.split(separator: " ").filter { !["de", "del", "la", "el", "y"].contains($0.lowercased()) }.prefix(2)
        let initials = parts.compactMap(\.first).map(String.init).joined().uppercased()
        Text(initials.isEmpty ? "?" : initials)
            .type(.titleS, CB.onAccent)
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
            .frame(width: 56, height: 56)
            .background(RoundedRectangle(cornerRadius: 18).fill(CB.accent))
            .accessibilityHidden(true)
    }
}
