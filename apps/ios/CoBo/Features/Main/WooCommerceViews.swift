import SwiftUI

struct StoreDisconnectSheet: View {
    let provider: String
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var submitting = false
    @State private var checkingStatus = false
    private var isShopify: Bool { provider == "shopify" }
    private var count: Int { isShopify ? app.shopify.productCount : (app.woocommerce.importedCount ?? app.woocommerce.productCount) }
    private var pending: Int { isShopify ? app.shopify.pendingSalesCount : app.woocommerce.pendingSalesCount }
    private var error: String? { isShopify ? app.shopifyError : app.woocommerceError }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("¿Desconectar y vaciar Caja?").type(.titleM)
                Text("Se eliminará todo el catálogo de CoBo, incluidos tus productos propios. Tu tienda en línea no cambia. Podrás conectar Shopify o WooCommerce desde cero.").type(.bodyLong, CB.textSecondary)
                VStack(alignment: .leading, spacing: 16) {
                    Label("Tus ventas pagadas se conservan", systemImage: "checkmark").type(.body)
                    Label("Se eliminan todos los productos y categorías de CoBo", systemImage: "trash").type(.body)
                    Label(count == 1 ? "1 variante de la tienda dejará de estar disponible" : "\(count) variantes de la tienda dejarán de estar disponibles", systemImage: "pause").type(.body)
                }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
                    .background(CB.surface, in: RoundedRectangle(cornerRadius: 18))
                if pending > 0 {
                    Text("\(pending) ventas por enviar. Resuélvelas antes de cambiar de tienda; el pago ya recibido se conserva.").type(.bodyLong, CB.pendingInk)
                }
                ErrorText(text: app.disconnectBlock(provider: provider)?.message ?? error)
                if app.disconnectBlock(provider: provider) != nil || error != nil || pending > 0 {
                    TextLink(title: checkingStatus ? "Revisando estado…" : "Revisar estado") {
                        checkingStatus = true
                        Task { await app.refreshDisconnectStatus(); checkingStatus = false }
                    }.disabled(submitting || checkingStatus)
                }
                Button(role: .destructive) {
                    submitting = true
                    Task {
                        if isShopify { await app.disconnectShopify() } else { await app.disconnectWooCommerce() }
                        submitting = false
                        if error == nil { dismiss() }
                    }
                } label: {
                    Group {
                        if submitting { LoadingLabel(verb: "Desconectando…") }
                        else { Text("Desconectar tienda").type(.button, CB.error) }
                    }.frame(maxWidth: .infinity, minHeight: 56)
                }.buttonStyle(StateButtonStyle(role: .secondary, radius: 28, loading: submitting, base: CB.error.opacity(0.14)))
                    .disabled(submitting || checkingStatus)
                TextLink(title: "Cancelar") { dismiss() }.disabled(submitting || checkingStatus)
            }.padding(CB.gutter)
        }.presentationBackground(CB.bg).presentationDragIndicator(.visible)
            .presentationDetents([.medium, .large]).interactiveDismissDisabled(submitting)
    }
}

struct OnlineStoreConnectionView: View {
    var onboarding = false
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var selectedWoo = false
    @State private var showShopify = false
    @State private var address = ""
    @State private var shopifyAddress = ""
    @State private var enteringWooAddress = false

    var body: some View {
        Group {
            if showShopify || app.hasShopifyBinding {
                ShopifyConnectionView(onboarding: onboarding, domainDraft: $shopifyAddress,
                                      onChooseProvider: app.hasShopifyBinding ? nil : {
                    showShopify = false
                    app.shopifyError = nil
                })
            } else if app.hasWooCommerceBinding && ((app.woocommerce.state == "connecting" && app.woocommerce.storeUrl != nil) || app.woocommerce.canSell || (!onboarding && app.woocommerce.storeUrl != nil && !app.woocommerceConnectionIncomplete)) {
                WooCommerceConnectionView(onboarding: onboarding)
            } else if selectedWoo {
                wooSetup
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        if !onboarding {
                            HStack { Spacer(); Button("Listo") { dismiss() }.frame(minHeight: 44) }
                        }
                        Text("¿Ya vendes\nen línea?").type(.titleXL)
                            .padding(.top, onboarding ? 32 : 8)
                            .accessibilityAddTraits(.isHeader)
                        VStack(alignment: .leading, spacing: 12) {
                            Label("Productos, fotos y variantes en Caja", systemImage: "checkmark")
                                .type(.caption, CB.textSecondary)
                            Label("Actualiza existencias con tus ventas pagadas", systemImage: "checkmark")
                                .type(.caption, CB.textSecondary)
                            Label("Tu tienda en línea sigue igual", systemImage: "checkmark")
                                .type(.caption, CB.textSecondary)
                        }
                        VStack(spacing: 16) {
                            providerCard("Shopify", asset: "brand-shopify-wordmark", tint: Color(red: 0.58, green: 0.75, blue: 0.27)) {
                                selectedWoo = false; showShopify = true
                                app.woocommerceError = nil
                            }.disabled(app.hasWooCommerceBinding || app.woocommerceBusy || app.shopifyBusy)
                                .accessibilityIdentifier("onlineStore.shopify")
                            providerCard("WooCommerce", asset: "brand-woocommerce-wordmark", tint: Color(red: 0.53, green: 0.24, blue: 1)) {
                                selectedWoo = true
                                app.shopifyError = nil
                            }.disabled(app.hasShopifyBinding || app.woocommerceBusy || app.shopifyBusy)
                                .accessibilityIdentifier("onlineStore.woocommerce")
                        }.padding(.top, 12)
                        OutlineButton(title: "Empezar sin tienda en línea") {
                            if onboarding { app.skipShopifyOnboarding() } else { dismiss() }
                        }.disabled(app.woocommerceBusy || app.shopifyBusy)
                            .padding(.top, 8)
                        if !selectedWoo { ErrorText(text: app.woocommerceError) }
                        ErrorText(text: app.shopifyError)
                    }.padding(CB.gutter)
                }
                .scrollDismissesKeyboard(.interactively)
                .background(alignment: .top) { CoBoDitheringBackdrop(intensity: 0.35).frame(height: 300).allowsHitTesting(false) }
                .background(CB.bg)
            }
        }
        .task {
            await app.refreshShopify(); await app.refreshWooCommerce()
            if let bound = app.woocommerce.storeUrl { address = bound; selectedWoo = true }
            else if let pending = app.woocommerce.pendingStoreUrl {
                address = pending; selectedWoo = true; app.woocommerceConnectionIncomplete = true
            }
            if fixture, let scenario = ScreenshotScenario.name {
                selectedWoo = scenario != "woocommerce-choice"
                address = scenario == "woocommerce-address-error" ? "mitienda" : scenario == "woocommerce-closed" ? "tutienda.com/tienda" : (app.interactiveCommerceDemo ? "tutienda.com" : "")
            }
            // Interactive demo: prefill so "Conectar tienda (demo)" is usable without a static scenario.
            if app.interactiveCommerceDemo && address.isEmpty { address = "tutienda.com" }
        }
        .onChange(of: app.commerceReleased) { _, released in
            if released { showShopify = false; selectedWoo = false; address = "" }
        }
        .onChange(of: app.woocommerceConnectionIncomplete) { _, incomplete in if incomplete { selectedWoo = true } }
        .onChange(of: app.woocommerce.storeUrl) { _, bound in if let bound { address = bound; selectedWoo = true } }
        .task(id: app.woocommerceConnectionIncomplete) {
            guard app.woocommerceConnectionIncomplete, !fixture else { return }
            let generation = app.sessionGeneration
            for _ in 0..<10 {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                guard !Task.isCancelled, generation == app.sessionGeneration else { return }
                await app.refreshWooCommerce()
                if app.woocommerce.canSell || (app.woocommerce.state == "connecting" && app.woocommerce.storeUrl != nil) { return }
            }
        }
        .presentationBackground(CB.bg)
    }

    private var wooSetup: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                HStack {
                    Button {
                        selectedWoo = false
                        app.woocommerceError = nil
                    } label: {
                        Label("Cambiar tienda", systemImage: "chevron.left").type(.bodyMedium, CB.accent)
                    }.disabled(app.woocommerceBusy).frame(minHeight: 44)
                    Spacer()
                    if !onboarding { Button("Listo") { dismiss() }.frame(minHeight: 44) }
                }
                Text("¿Ya vendes\nen WooCommerce?").type(.titleXL)
                    .padding(.top, 24).accessibilityAddTraits(.isHeader)
                Text("Trae tus productos, precios, fotos y existencias. Cobra en persona con CoBo.")
                    .type(.bodyLong, CB.textSecondary)
                VStack(alignment: .leading, spacing: 14) {
                    wooBenefit("Tu catálogo listo en Caja, sin capturarlo")
                    wooBenefit("Registra en WooCommerce tus ventas pagadas")
                    wooBenefit("Tu tienda en línea sigue igual")
                }.padding(.vertical, 8)
                Text("Te indicamos si una venta necesita revisión en WooCommerce.").type(.fine, CB.textSecondary)
                if enteringWooAddress || !address.isEmpty || app.woocommerceConnectionIncomplete {
                    WooCommerceAddressField(address: $address, locked: app.hasWooCommerceBinding)
                } else {
                    PrimaryButton(title: "Conectar mi tienda") { enteringWooAddress = true }
                    ErrorText(text: app.woocommerceError)
                }
                if onboarding {
                    TextLink(title: "Empezar sin WooCommerce") { app.skipShopifyOnboarding() }
                    Text("Puedes conectarla después en Ajustes.").type(.fine, CB.textSecondary)
                        .frame(maxWidth: .infinity)
                }
            }.padding(CB.gutter)
        }
        .scrollDismissesKeyboard(.interactively)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CB.bg)
    }

    private func wooBenefit(_ text: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "checkmark").foregroundStyle(CB.accent).accessibilityHidden(true)
            Text(text).type(.body)
        }
    }

    private var fixture: Bool { app.demo != nil && ScreenshotScenario.name?.hasPrefix("woocommerce-") == true }

    private func providerCard(_ title: String, asset: String, tint: Color, selected: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 16) {
                Image(asset).resizable().scaledToFit()
                    .frame(width: title == "Shopify" ? 132 : 116, height: 38)
                    .accessibilityHidden(true)
                Spacer(minLength: 0)
                Image(systemName: selected ? "chevron.up" : "arrow.up.right")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(.white.opacity(0.9))
                    .frame(width: 32, height: 32)
                    .background(tint.opacity(0.2), in: Circle())
            }
            .padding(20)
            .frame(maxWidth: .infinity, minHeight: 88, alignment: .leading)
            .background {
                RoundedRectangle(cornerRadius: 24)
                    .fill(LinearGradient(colors: [tint.opacity(0.16), Color(white: 0.08)], startPoint: .topLeading, endPoint: .bottomTrailing))
                    .background(Color(white: 0.08), in: RoundedRectangle(cornerRadius: 24))
            }
            .overlay(RoundedRectangle(cornerRadius: 24).strokeBorder(tint.opacity(0.35), lineWidth: 1))
            .contentShape(RoundedRectangle(cornerRadius: 24))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityHint(selected ? "Ocultar dirección de la tienda" : "Conectar tu tienda")
    }

}

private struct WooCommerceAddressField: View {
    @Binding var address: String
    var locked = false
    @Environment(AppModel.self) private var app
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Dirección de tu tienda").type(.label)
            TextField("tutienda.com", text: $address)
                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                .disabled(locked || app.woocommerceBusy)
                .padding(14).background(CB.fieldFill, in: RoundedRectangle(cornerRadius: 14))
                .overlay { RoundedRectangle(cornerRadius: 14).stroke(app.woocommerceError == nil ? CB.accent : CB.error, lineWidth: 1) }
                .accessibilityIdentifier("woocommerce.address")
            if let error = app.woocommerceError { Text(error).type(.fine, CB.error) }
            else { Text(app.interactiveCommerceDemo ? "Conexión simulada: usaremos productos de ejemplo, sin acceder a una tienda real." : "Entrarás a tu tienda como administrador para aprobar el acceso.").type(.fine, CB.textSecondary) }
            if app.woocommerceConnectionIncomplete {
                Text("No terminaste la conexión").type(.bodyMedium)
                Text("Si ya aprobaste en tu tienda, lo veremos aquí en unos segundos.").type(.fine, CB.textSecondary)
            }
            PrimaryButton(title: app.interactiveCommerceDemo ? "Conectar tienda (demo)" : (locked ? "Reconectar tienda" : "Conectar tienda"),
                          enabled: !address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, loading: app.woocommerceBusy, loadingTitle: "Abriendo tu tienda…") {
                Task { await app.connectWooCommerce(address: address) }
            }.accessibilityIdentifier("woocommerce.connect")
        }
    }
}

struct WooCommerceConnectionView: View {
    var onboarding = false
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var address = ""
    @State private var confirmDisconnect = false
    @State private var importTimedOut = false
    @State private var pollRound = 0
    private var importing: Bool { (app.woocommerce.state == "connecting" || app.pendingStoreImport == "woocommerce") && app.woocommerce.storeUrl != nil }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                if !onboarding { HStack { Text("WooCommerce").type(.navTitle); Spacer(); Button("Listo") { dismiss() } } }
                if app.completedStoreImport == "woocommerce" {
                    StoreImportSuccessContent(provider: "woocommerce") { finish() }
                } else if importing {
                    Text("Trayendo tu catálogo").type(.titleXL).padding(.top, onboarding ? 44 : 16)
                    Text("Desde \(storeAddress)").type(.bodyLong, CB.textSecondary)
                    Text(app.woocommerce.importedCount.map(String.init) ?? "—").font(.system(size: 64, weight: .medium)).monospacedDigit()
                    Text("productos importados").type(.body, CB.textSecondary)
                    WooCommerceImportBar()
                    StoreImportProductPreview(provider: "woocommerce")
                    StoreImportDetails(shopify: false)
                    if importTimedOut {
                        // Polling ended without a terminal state: say so, keep the import, offer a manual check.
                        Text("Está tardando más de lo normal. Revisa de nuevo para conocer el estado de la importación.").type(.bodyLong, CB.pendingInk)
                            .accessibilityIdentifier("woocommerce.import.slow")
                        PrimaryButton(title: "Revisar de nuevo", loading: app.woocommerceBusy) { importTimedOut = false; pollRound += 1 }
                            .accessibilityIdentifier("woocommerce.import.retry")
                    } else {
                        Text("Revisa el estado en Ajustes › WooCommerce.").type(.fine, CB.textSecondary)
                    }
                    if app.woocommerceError != nil && !importTimedOut { PrimaryButton(title: "Revisar estado") { refresh() } }
                    TextLink(title: "Ir a Caja mientras se importa") { finish() }
                    Text("Salir de esta pantalla no cancela la importación.").type(.fine, CB.textSecondary)
                } else if !app.hasWooCommerceBinding {
                    if app.commerceReleased {
                        PrimaryButton(title: "Elegir otra tienda") { app.sheet = .onlineStore }
                    } else {
                        WooCommerceAddressField(address: $address)
                    }
                } else {
                    ConnectedStoreCard(provider: "WooCommerce", name: app.woocommerce.storeName ?? "Mi tienda",
                                       address: storeAddress, status: app.woocommerce.connectionLabel,
                                       connected: app.woocommerce.canSell && app.woocommerceStatusVerified,
                                       lastSyncedAt: app.woocommerce.lastSyncedAt)
                    StoreCatalogSummary(products: app.products.filter(\.isWooCommerceManaged),
                                        fallbackVariants: app.woocommerce.importedCount ?? app.woocommerce.productCount,
                                        pendingSales: app.woocommerce.pendingSalesCount)
                    if app.woocommerce.unavailableCount > 0 {
                        metric("Variantes no disponibles", app.woocommerce.unavailableCount)
                    }
                    if app.woocommerce.canSell {
                        PrimaryButton(title: "Actualizar ahora", loading: app.woocommerceBusy) { refresh() }
                        if onboarding { TextLink(title: "Continuar") { finish() } }
                    } else {
                        Text("Reconecta la misma tienda. Tus ventas pagadas se conservan; no vuelvas a cobrar al cliente.").type(.bodyLong, CB.pendingInk)
                        WooCommerceAddressField(address: $address, locked: true)
                    }
                    if !onboarding {
                        if app.woocommerce.state == "disconnected" && !app.commerceReleased {
                            Text("El servidor aún no confirma que puedas cambiar de proveedor. Puedes reconectar la misma tienda o revisar de nuevo.").type(.fine, CB.textSecondary)
                            TextLink(title: "Revisar estado") { Task { await app.refreshShopify(); await app.refreshWooCommerce() } }
                        }
                        StoreDisconnectButton { confirmDisconnect = true }.disabled(app.woocommerceBusy)
                        Text("Para revocar también la llave en tu tienda, ve a WooCommerce › Ajustes › Avanzado › REST API.").type(.fine, CB.textSecondary)
                    }
                }
                if let issue = app.woocommerce.issueMessage { Text(issue).type(.bodyLong, CB.pendingInk) }
                if importing || app.woocommerce.canSell { ErrorText(text: app.woocommerceError) }
            }.padding(CB.gutter)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
            .background { if importing || app.completedStoreImport == "woocommerce" { StoreImportBackdrop() } }
            .background(CB.bg).presentationBackground(CB.bg).presentationDragIndicator(.visible)
            .task { await app.refreshWooCommerce(); address = app.woocommerce.storeUrl ?? app.woocommerce.pendingStoreUrl ?? "" }
            .task(id: pollRound) {
                if app.demo != nil && ScreenshotScenario.name?.hasPrefix("woocommerce-") == true { return }
                guard importing else { return }
                switch await app.pollWooCommerceImport() {
                case .ready: break
                case .timedOut: importTimedOut = true
                case .stopped: break
                }
            }
            .onChange(of: app.woocommerce.state) { _, state in
                if state == "connecting" { pollRound += 1 }
            }
            .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await app.refreshWooCommerce() } } }
        .sheet(isPresented: $confirmDisconnect) {
            StoreDisconnectSheet(provider: "woocommerce").environment(app)
        }
    }
    private var storeAddress: String { (app.woocommerce.storeUrl ?? "tu tienda").replacingOccurrences(of: "https://", with: "") }
    private func metric(_ title: String, _ count: Int) -> some View { HStack { Text(title).type(.body); Spacer(); Text(String(count)).type(.bodyMedium) } }
    private func finish() { app.finishStoreImport() }
    private func refresh() {
        guard !app.woocommerceBusy else { return }
        Task {
            let generation = app.sessionGeneration
            app.woocommerceBusy = true
            await app.refreshWooCommerce(importCatalog: true)
            if generation == app.sessionGeneration {
                app.woocommerceBusy = false
                if importing { importTimedOut = false; pollRound += 1 }
            }
        }
    }
}

struct WooCommerceImportBar: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var moving = false
    var body: some View {
        GeometryReader { geometry in
            Capsule().fill(CB.surface)
                .overlay(alignment: .leading) {
                    Capsule().fill(CB.accent).frame(width: geometry.size.width * 0.28)
                        .offset(x: reduceMotion ? geometry.size.width * 0.36 : moving ? geometry.size.width * 0.72 : 0)
                        .opacity(reduceMotion && moving ? 0.4 : 1)
                }
        }.frame(height: 6).accessibilityLabel("Importando catálogo")
            .onAppear { withAnimation(.easeInOut(duration: 1.4).repeatForever(autoreverses: true)) { moving = true } }
    }
}

struct WooCommerceSyncIndicator: View {
    let sale: Sale
    @Environment(AppModel.self) private var app
    @State private var refreshing = false
    var body: some View {
        if sale.status == .paid, let sync = sale.woocommerceSync {
            VStack(spacing: 8) {
                Label(sync.title, systemImage: sync.isSynced ? "checkmark.circle" : sync.isSending ? "arrow.triangle.2.circlepath" : "exclamationmark.circle")
                    .type(.caption, sync.isSynced ? CB.chipPaidInk : CB.pendingInk)
                    .padding(12).background(CB.surface, in: Capsule())
                if !sync.isSynced {
                    Text(sync.detail).type(.fine, CB.textSecondary)
                    Text("No vuelvas a cobrar al cliente.").type(.fine, CB.textSecondary)
                    if sync.needsConnection {
                        TextLink(title: "Revisar conexión") { app.sheet = .woocommerce }
                    } else if sync.state == "unknown" {
                    TextLink(title: refreshing ? "Revisando…" : "Revisar estado") {
                        Task {
                            refreshing = true
                            await app.refreshWooCommerce(importCatalog: true, showImportNotice: false)
                            await app.pollOnce(saleId: sale.id)
                            refreshing = false
                        }
                    }.disabled(refreshing)
                    }
                }
            }.accessibilityIdentifier("woocommerce.sale.\(sync.state)")
                .task(id: sale.id) {
                    if sale.isDemo, ScreenshotScenario.name?.hasPrefix("woocommerce-") == true { return }
                    let generation = app.sessionGeneration
                    for _ in 0..<60 {
                        let latest = app.sales.first { $0.id == sale.id } ?? sale
                        guard latest.woocommerceSync?.isSending == true else { return }
                        do { try await Task.sleep(for: .seconds(5)) } catch { return }
                        guard !Task.isCancelled, generation == app.sessionGeneration else { return }
                        await app.pollOnce(saleId: sale.id)
                    }
                }
        }
    }
}
