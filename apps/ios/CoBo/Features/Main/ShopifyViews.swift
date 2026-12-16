import SwiftUI

struct ShopifyConnectionView: View {
    var onboarding = false
    var domainDraft: Binding<String>? = nil
    var onChooseProvider: (() -> Void)? = nil
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var domain = ""
    @State private var enteringDomain = false
    @State private var importing = false
    @State private var confirmDisconnect = false
    @State private var importTimedOut = false
    @State private var pollRound = 0

    private var connected: Bool { app.shopify.canSell && app.shopifyStatusVerified }
    private var showsImport: Bool { importing || app.shopifyImporting || app.pendingStoreImport == "shopify" || app.shopify.state == "connecting" }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                if !onboarding || (onChooseProvider != nil && !showsImport && !app.hasShopifyBinding) {
                    HStack {
                        if let onChooseProvider, !showsImport, !app.hasShopifyBinding {
                            Button(action: onChooseProvider) {
                                Label("Cambiar tienda", systemImage: "chevron.left").type(.bodyMedium, CB.accent)
                            }.disabled(app.shopifyBusy).frame(minHeight: 44)
                        } else { Text("Shopify").type(.navTitle) }
                        Spacer()
                        if !onboarding { Button("Listo") { dismiss() }.frame(minHeight: 44) }
                    }
                }
                if app.completedStoreImport == "shopify" {
                    StoreImportSuccessContent(provider: "shopify") { finishImport() }
                } else if showsImport {
                    importContent
                } else if app.hasShopifyBinding && !onboarding {
                    settingsContent
                } else {
                    choiceContent
                }
                ErrorText(text: app.shopifyError)
                if let issue = app.shopify.issueMessage { Text(issue).type(.bodyLong, CB.pendingInk) }
            }
            .padding(CB.gutter)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background {
            if showsImport || app.completedStoreImport == "shopify" {
                StoreImportBackdrop()
            } else if onboarding {
                CoBoDitheringBackdrop(intensity: 0.7).frame(height: 300).frame(maxHeight: .infinity, alignment: .top)
            }
        }
        .background(CB.bg)
        .presentationBackground(CB.bg)
        .presentationDragIndicator(.visible)
        .task {
            if domain.isEmpty { domain = domainDraft?.wrappedValue ?? "" }
            if !domain.isEmpty { enteringDomain = true }
            await app.refreshShopify()
            if domain.isEmpty { domain = app.shopify.shopDomain ?? app.shopify.pendingShopDomain ?? (app.interactiveCommerceDemo ? "tienda.myshopify.com" : "") }
        }
        .onChange(of: domain) { _, value in domainDraft?.wrappedValue = value }
        .task(id: pollRound) {
            if app.demo != nil && ScreenshotScenario.wants("shopify-import-preview") { return }
            guard app.shopify.state == "connecting" else { return }
            switch await app.pollShopifyImport() {
            case .ready: await imported()
            case .timedOut: importTimedOut = true
            case .stopped: break
            }
        }
        .onChange(of: app.shopify.state) { _, state in
            if state == "connecting" { pollRound += 1 }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await app.refreshShopify() } }
        }
        .sheet(isPresented: $confirmDisconnect) {
            StoreDisconnectSheet(provider: "shopify").environment(app)
        }
    }

    private var choiceContent: some View {
        VStack(alignment: .leading, spacing: 24) {
            Text("¿Ya vendes\nen Shopify?").type(.titleXL).padding(.top, onboarding && onChooseProvider == nil ? 110 : 24)
                .accessibilityAddTraits(.isHeader)
            Text("Trae tus productos, precios, fotos y existencias. Cobra en persona con CoBo.").type(.bodyLong, CB.textSecondary)
            VStack(alignment: .leading, spacing: 14) {
                benefit("Tu catálogo listo en Caja, sin capturarlo")
                benefit("Registra en Shopify tus ventas pagadas")
                benefit("Tu tienda en línea sigue igual")
            }
            .padding(.vertical, 8)
            Text("Te indicamos si una venta necesita revisión en Shopify.").type(.fine, CB.textSecondary)
            if app.commerceReleased && !onboarding {
                TextLink(title: "Elegir Shopify o WooCommerce") { app.sheet = .onlineStore }
            }
            if enteringDomain { domainField }
            PrimaryButton(title: app.interactiveCommerceDemo ? "Conectar mi tienda (demo)" : "Conectar mi tienda", loading: app.shopifyBusy, loadingTitle: "Abriendo Shopify…") {
                if !enteringDomain { enteringDomain = true } else { connect() }
            }.accessibilityIdentifier("shopify.connect")
            if onboarding {
                TextLink(title: "Empezar sin Shopify") { app.skipShopifyOnboarding() }
                    .accessibilityIdentifier("shopify.skip")
                Text("Puedes conectarla después en Ajustes.").type(.fine, CB.textSecondary)
                    .frame(maxWidth: .infinity)
            }
        }
    }

    private var domainField: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Dirección de tu tienda").type(.label)
            TextField("tu-tienda.myshopify.com", text: $domain)
                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                .padding(16).background(CB.fieldFill, in: RoundedRectangle(cornerRadius: 16))
                .accessibilityLabel("Dirección de tu tienda Shopify")
            Text(app.interactiveCommerceDemo ? "Conexión simulada con productos de ejemplo." : "Pega el enlace completo o escribe el dominio. Shopify te pedirá autorización.").type(.fine, CB.textSecondary)
        }
    }

    private func benefit(_ title: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "checkmark").foregroundStyle(CB.accent).accessibilityHidden(true)
            Text(title).type(.body)
        }
    }

    private var importContent: some View {
        VStack(alignment: .leading, spacing: 24) {
            Text("Trayendo tu catálogo").type(.titleXL).padding(.top, onboarding ? 44 : 16)
            if let location = app.shopify.location {
                Text("Desde \(location.name), tu ubicación principal.").type(.bodyLong, CB.textSecondary)
            }
            Text("\(app.shopify.productCount)").font(.system(size: 64, weight: .medium)).monospacedDigit()
            Text(app.interactiveCommerceDemo ? "productos de ejemplo importados" : "variantes reportadas por Shopify").type(.body, CB.textSecondary)
            WooCommerceImportBar()
            StoreImportProductPreview(provider: "shopify")
            StoreImportDetails(shopify: true)
            if importTimedOut {
                Text("Está tardando más de lo normal. Revisa de nuevo para conocer el estado real.").type(.bodyLong, CB.pendingInk)
                PrimaryButton(title: "Revisar de nuevo") { importTimedOut = false; pollRound += 1 }
            }
            if !app.shopifyBusy, app.shopify.shopDomain == nil, let pendingDomain = app.shopify.pendingShopDomain {
                TextLink(title: "Volver a autorizar Shopify") {
                    domain = pendingDomain
                    connect()
                }
            }
            if !app.shopifyBusy, app.shopifyError != nil || app.shopify.issueMessage != nil {
                PrimaryButton(title: "Reintentar importación") { refreshImport() }
                TextLink(title: app.shopify.productCount > 0 ? "Ir a Caja" : "Seguir sin Shopify") { finishImport() }
            }
            TextLink(title: "Ir a Caja mientras se importa") { finishImport() }
            Text("Salir de esta pantalla no cancela la importación. Puedes revisar su estado en Ajustes.").type(.bodyLong, CB.textSecondary)
        }
    }

    private var settingsContent: some View {
        VStack(alignment: .leading, spacing: 24) {
            ConnectedStoreCard(provider: "Shopify", name: app.shopify.shopName ?? "Mi tienda",
                               address: app.shopify.shopDomain ?? "", status: app.shopify.connectionLabel,
                               connected: connected, lastSyncedAt: app.shopify.lastSyncedAt)
            HStack(spacing: 12) {
                Image(systemName: "mappin.and.ellipse").foregroundStyle(CB.accent).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Ubicación principal").type(.caption, CB.textSecondary)
                    Text(app.shopify.location?.name ?? "Por confirmar").type(.bodyMedium)
                }
                Spacer()
                Image(systemName: "lock").foregroundStyle(CB.textSecondary).accessibilityHidden(true)
            }.padding(16).background(CB.surface, in: RoundedRectangle(cornerRadius: 18))
                .accessibilityElement(children: .combine)
            StoreCatalogSummary(products: app.products.filter(\.isShopifyManaged),
                                fallbackVariants: app.shopify.productCount, pendingSales: app.shopify.pendingSalesCount)
            if !connected {
                Text("Reconecta para actualizar existencias y enviar tus ventas pagadas. No vuelvas a cobrar al cliente.")
                    .type(.bodyLong, CB.pendingInk)
                domainField
                PrimaryButton(title: "Reconectar", loading: app.shopifyBusy) { connect() }
            }
            if connected {
                PrimaryButton(title: "Actualizar ahora", loading: app.shopifyBusy, loadingTitle: "Actualizando…") { refreshImport() }
            }
            if app.commerceReleased {
                PrimaryButton(title: "Elegir otra tienda") { app.sheet = .onlineStore }
            }
            if app.shopify.state == "disconnected" && !app.commerceReleased {
                Text("El servidor aún no confirma que puedas cambiar de proveedor. Puedes reconectar la misma tienda o revisar de nuevo.").type(.fine, CB.textSecondary)
                TextLink(title: "Revisar estado") { Task { await app.refreshShopify(); await app.refreshWooCommerce() } }
            }
            StoreDisconnectButton { confirmDisconnect = true }
                .disabled(app.shopifyBusy)
        }
    }

    private func connect() {
        if let normalized = ShopifyDomain.normalize(domain) { domain = normalized }
        Task {
            await app.connectShopify(domain: domain)
            if app.interactiveCommerceDemo { importing = false; return }
            guard app.shopifyStatusVerified else { return }
            if connected && app.shopifyError == nil { await imported() }
            else if app.shopify.state == "connecting" { importing = true }
        }
    }
    private func refreshImport() {
        guard !app.shopifyBusy else { return }
        importing = true
        Task {
            let generation = app.sessionGeneration
            app.shopifyBusy = true
            await app.refreshShopify(importCatalog: true)
            guard generation == app.sessionGeneration else { return }
            app.shopifyBusy = false
            if connected && app.shopifyError == nil { await imported() }
            else if app.shopify.state == "connecting" { importTimedOut = false; pollRound += 1 }
        }
    }
    private func imported() async {
        // An authoritative successful refresh, never the browser redirect, completes onboarding.
        app.shopifyImporting = false
        importing = false
    }
    private func finishImport() {
        app.shopifyImporting = false
        importing = false
        app.finishStoreImport()
    }
}

struct ShopifySyncIndicator: View {
    let sale: Sale
    @Environment(AppModel.self) private var app
    @State private var showConnection = false
    var body: some View {
        if sale.status == .paid, let sync = sale.shopifySync {
            VStack(spacing: 8) {
                Label(sync.title, systemImage: sync.isSynced ? "checkmark.circle" : sync.needsAttention ? "exclamationmark.circle" : "arrow.triangle.2.circlepath")
                    .type(.caption, sync.isSynced ? CB.chipPaidInk : CB.pendingInk)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(CB.surface, in: Capsule())
                if !sync.isSynced {
                    Text("El pago ya está completo. No vuelvas a cobrar al cliente.").type(.fine, CB.textSecondary)
                    if sync.needsAttention {
                        if sync.needsConnection {
                            TextLink(title: "Revisar conexión") { showConnection = true }
                        } else {
                            Text(sync.attentionMessage).type(.fine, CB.textSecondary)
                        }
                    } else {
                        Text("Reintento automático").type(.fine, CB.textSecondary)
                    }
                }
            }.accessibilityIdentifier("shopify.sale.\(sync.state)")
                .sheet(isPresented: $showConnection) { ShopifyConnectionView().environment(app) }
                .task(id: sale.id) {
                    if sale.isDemo, ScreenshotScenario.name?.hasPrefix("shopify-") == true { return }
                    let generation = app.sessionGeneration
                    while !Task.isCancelled && generation == app.sessionGeneration {
                        let latest = app.sales.first { $0.id == sale.id } ?? sale
                        guard latest.shopifySync?.isSynced == false, latest.shopifySync?.needsAttention == false else { return }
                        do { try await Task.sleep(for: .seconds(5)) } catch { return }
                        guard !Task.isCancelled else { return }
                        await app.pollOnce(saleId: sale.id)
                    }
                }
        }
    }
}

struct ShopifyVariantSheet: View {
    let product: Product
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var selectedID: String?
    @State private var selectedOptions: [String: String] = [:]
    @State private var quantity = 1
    @State private var loading = true
    @State private var error: String?
    private var variants: [Product] { app.products.filter { $0.catalogGroupID == product.catalogGroupID } }
    private var selected: Product? { variants.first { $0.id == selectedID } }
    private var optionNames: [String] {
        var seen = Set<String>()
        return variants.flatMap { $0.external?.options.map(\.name) ?? [] }.filter { seen.insert($0).inserted }
    }
    private func optionValues(_ name: String) -> [String] {
        var seen = Set<String>()
        return variants.flatMap { $0.external?.options.filter { $0.name == name }.map(\.value) ?? [] }
            .filter { seen.insert($0).inserted }
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 16) {
                    ProductImage(product: selected ?? product, size: 64)
                    VStack(alignment: .leading, spacing: 8) {
                        Text(product.displayTitle).type(.titleM)
                        Text(Money.full((selected ?? product).priceCents)).type(.body)
                    }
                }
                if selected == nil { Text("Elige una variante").type(.body, CB.textSecondary) }
                if loading { ProgressView("Cargando variantes…") }
                ForEach(optionNames, id: \.self) { name in
                    VStack(alignment: .leading, spacing: 10) {
                        Text(name).type(.bodyMedium)
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 72))], alignment: .leading, spacing: 10) {
                            ForEach(optionValues(name), id: \.self) { value in
                                let available = variants.contains { p in
                                    p.external?.options.contains(where: { $0.name == name && $0.value == value }) == true
                                        && app.canAddImported(p) && (p.stock ?? 0) > app.cart.quantity(of: p.id)
                                }
                                Button {
                                    selectedOptions[name] = value; quantity = 1
                                    selectedID = variants.first { p in
                                        optionNames.allSatisfy { key in
                                            p.external?.options.contains(where: { $0.name == key && $0.value == selectedOptions[key] }) == true
                                        }
                                    }?.id
                                } label: {
                                    Text(value).type(.body).frame(maxWidth: .infinity, minHeight: 44)
                                }.buttonStyle(StateButtonStyle(role: .choice(selected: selectedOptions[name] == value), radius: 22))
                                    .disabled(!available).accessibilityLabel("\(name): \(value)\(available ? "" : ", agotado")")
                            }
                        }
                    }
                }
                if optionNames.isEmpty {
                ForEach(variants) { variant in
                    Button { selectedID = variant.id; quantity = 1 } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(variant.variantLabel.isEmpty ? variant.name : variant.variantLabel).type(.body)
                                Text(variant.stock.map { $0 == 0 ? "Agotado" : "Quedan \($0)" } ?? "Existencias por confirmar")
                                    .type(.caption, CB.textSecondary)
                            }
                            Spacer()
                            Text(Money.full(variant.priceCents)).type(.body)
                            if selectedID == variant.id { Image(systemName: "checkmark").foregroundStyle(CB.accent) }
                        }.padding(14).frame(minHeight: 52)
                    }.buttonStyle(StateButtonStyle(role: .secondary, radius: 18, base: CB.surface))
                        .disabled(!app.canAddImported(variant) || (variant.stock ?? 0) <= app.cart.quantity(of: variant.id))
                }
                }
                ForEach(variants.filter { app.cart.quantity(of: $0.id) > 0 }) { variant in
                        HStack {
                            Text("\(variant.variantLabel) · \(app.cart.quantity(of: variant.id)) en el carrito").type(.caption)
                            Spacer()
                            Button("Quitar uno") { app.removeFromCart(variant) }.frame(minHeight: 44)
                        }
                }
                ErrorText(text: error)
                if let selected {
                    Text(selected.stock.map { $0 == 0 ? "Agotado" : "Quedan \($0) · última sincronización" } ?? "Existencias por confirmar").type(.caption, CB.textSecondary)
                    HStack(spacing: 12) {
                        quantityButton("minus", label: "Quitar uno", enabled: quantity > 1) { quantity -= 1 }
                        Text("\(quantity)").type(.bodyMedium).monospacedDigit().frame(minWidth: 24)
                        quantityButton("plus", label: "Agregar uno", enabled: quantity < (selected.stock ?? 0) - app.cart.quantity(of: selected.id)) { quantity += 1 }
                    }.frame(maxWidth: .infinity)
                    PrimaryButton(title: "Agregar · \(Money.full(selected.priceCents * quantity))", enabled: !loading && error == nil && app.canAddImported(selected) && (selected.stock ?? 0) >= app.cart.quantity(of: selected.id) + quantity) {
                        for _ in 0..<quantity { app.addToCart(selected) }
                        dismiss()
                    }
                } else if selectedOptions.count == optionNames.count && !optionNames.isEmpty {
                    Text("Esta combinación está agotada").type(.body, CB.pendingInk)
                }
            }.padding(CB.gutter)
        }.presentationBackground(CB.bg).presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
            .task {
                do {
                    // Fetch every page so a group spanning pagination never silently loses a variant.
                    if let service = app.service {
                        let generation = app.sessionGeneration
                        let fresh = try await service.listProducts()
                        guard generation == app.sessionGeneration else { return }
                        app.reconcileShopifyCatalog(fresh)
                    }
                } catch { self.error = "No pudimos cargar todas las variantes. Vuelve a abrir el producto." }
                loading = false
            }
    }

    private func quantityButton(_ symbol: String, label: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: symbol).frame(width: 44, height: 44) }
            .buttonStyle(StateButtonStyle(role: .secondary, radius: 22)).disabled(!enabled).accessibilityLabel(label)
    }
}

struct ShopifyProductDetails: View {
    let product: Product
    @Environment(AppModel.self) private var app
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                PushedHeader(title: "Producto") { app.mainPath.removeLast() }
                ProductImage(product: product, size: 160)
                Text(product.displayTitle).type(.titleM)
                Text(product.variantLabel).type(.body, CB.textSecondary)
                Text(Money.full(product.priceCents)).type(.titleM)
                Text(product.stock.map { "\($0) disponibles" } ?? "Existencias por confirmar").type(.body)
                Label("Administrado en \(product.providerName)", systemImage: "lock").type(.bodyMedium)
                Text("Edita el precio, las fotos, las variantes y las existencias desde \(product.providerName).").type(.bodyLong, CB.textSecondary)
            }.padding(CB.gutter)
        }
    }
}

/// The same account-card treatment for either connected commerce provider.
struct ConnectedStoreCard: View {
    let provider: String
    let name: String
    let address: String
    let status: String
    let connected: Bool
    let lastSyncedAt: Date?

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(alignment: .top, spacing: 12) {
                Label(provider, systemImage: "bag").type(.bodyMedium, CB.textSecondary)
                Spacer(minLength: 0)
                Text(status).type(.fine, connected ? CB.chipPaidInk : CB.pendingInk)
                    .padding(.horizontal, 11).padding(.vertical, 7)
                    .background(connected ? CB.chipPaidBg : CB.pendingBg, in: Capsule())
            }
            VStack(alignment: .leading, spacing: 7) {
                Text(name).type(.titleM).fixedSize(horizontal: false, vertical: true)
                Text(address).type(.caption, CB.textSecondary).textSelection(.enabled)
            }
            if let lastSyncedAt {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.triangle.2.circlepath").accessibilityHidden(true)
                    Text("Actualizada hace")
                    Text(lastSyncedAt, style: .relative)
                }.type(.fine, CB.textSecondary)
            }
        }
        .padding(.horizontal, 21).padding(.vertical, 22)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 24).fill(LinearGradient(
            colors: [Color(light: 0xFFFFFF, dark: 0x26262A), CB.fieldFill],
            startPoint: .topLeading, endPoint: .bottomTrailing)))
        .overlay {
            LinearGradient(stops: [.init(color: .clear, location: 0.35),
                                   .init(color: .white.opacity(0.05), location: 0.49),
                                   .init(color: CB.accent.opacity(0.07), location: 0.56),
                                   .init(color: .clear, location: 0.68)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
                .clipShape(RoundedRectangle(cornerRadius: 24)).allowsHitTesting(false)
        }
        .overlay(RoundedRectangle(cornerRadius: 24).stroke(CB.outline, lineWidth: 1))
        .shadow(color: .black.opacity(0.16), radius: 20, x: 0, y: 10)
    }
}

struct StoreCatalogSummary: View {
    let products: [Product]
    let fallbackVariants: Int
    let pendingSales: Int

    private var catalogLabel: String {
        guard !products.isEmpty else {
            return fallbackVariants > 0 ? "\(fallbackVariants) variantes importadas" : "Sin productos importados"
        }
        let count = Product.groupedForCaja(products).count
        let productLabel = count == 1 ? "1 producto" : "\(count) productos"
        let variantLabel = products.count == 1 ? "1 variante" : "\(products.count) variantes"
        return "\(productLabel) · \(variantLabel)"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(catalogLabel).type(.body, CB.textSecondary)
            if pendingSales > 0 {
                Text(pendingSales == 1 ? "1 venta pagada por sincronizar" : "\(pendingSales) ventas pagadas por sincronizar")
                    .type(.caption, CB.pendingInk)
            }
        }
    }
}

struct StoreDisconnectButton: View {
    let action: () -> Void

    var body: some View {
        Button(role: .destructive, action: action) {
            Text("Desconectar tienda").type(.button, CB.error)
                .frame(maxWidth: .infinity, minHeight: 56)
        }.buttonStyle(StateButtonStyle(role: .secondary, radius: 28))
    }
}

/// Shared completion moment for both store providers. It describes the imported catalog,
/// while payment availability remains governed by the merchant's verified activation state.
struct StoreImportSuccessContent: View {
    let provider: String
    let continueToCaja: () -> Void
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var appeared = false

    private var catalog: [Product] {
        Product.groupedForCaja(app.products.filter { $0.external?.source == provider })
    }
    private var providerName: String { provider == "shopify" ? "Shopify" : "WooCommerce" }

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            ZStack {
                Circle().fill(CB.accent.opacity(0.09)).frame(width: 220, height: 220)
                if catalog.isEmpty {
                    Image(systemName: "bag").font(.system(size: 72, weight: .light)).foregroundStyle(CB.accent)
                }
                HStack(spacing: -12) {
                    ForEach(Array(catalog.prefix(3).enumerated()), id: \.element.id) { index, product in
                        ProductImage(product: product, size: 80)
                            .padding(12)
                            .background(CB.surface, in: RoundedRectangle(cornerRadius: 24))
                            .rotationEffect(.degrees(Double(index - 1) * 9))
                            .offset(y: index == 1 ? -12 : 8)
                    }
                }
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 48)).foregroundStyle(CB.accent)
                    .background(CB.bg, in: Circle())
                    .offset(y: 94)
            }
            .frame(maxWidth: .infinity).padding(.top, 28).padding(.bottom, 16)
            .scaleEffect(appeared || reduceMotion ? 1 : 0.9)
            .opacity(appeared ? 1 : 0)
            .accessibilityHidden(true)
            Text(catalog.isEmpty ? "Tu tienda está conectada" : "¡Tu tienda ya está aquí!")
                .type(.titleXL).accessibilityAddTraits(.isHeader)
            Text(catalog.isEmpty
                 ? "Conectamos \(providerName). Cuando tengas productos disponibles, actualiza el catálogo desde Ajustes."
                 : "\(catalog.count) productos de \(providerName), con sus variantes, ya están en Caja.")
                .type(.bodyLong, CB.textSecondary)
            if app.demo != nil {
                Text("Catálogo de ejemplo · conexión simulada").type(.fine, CB.pendingInk)
            } else if !app.paymentsEnabled {
                Text("Tu catálogo está listo. Activa los cobros para recibir pagos.").type(.bodyLong, CB.textSecondary)
            } else if !catalog.isEmpty {
                Text("Elige tus productos y prepara tu primera venta.").type(.bodyLong, CB.textSecondary)
            }
            PrimaryButton(title: "Ir a Caja", action: continueToCaja)
                .accessibilityIdentifier("commerce.import.continue")
        }
        .accessibilityIdentifier("commerce.import.success")
        .onAppear {
            withAnimation(.easeOut(duration: reduceMotion ? 0 : 0.45)) { appeared = true }
        }
    }
}

struct StoreImportDetails: View {
    let shopify: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label("Productos y precios", systemImage: "tag")
            Label("Tallas, colores y opciones", systemImage: "square.stack")
            Label("Fotos", systemImage: "photo")
            Label(shopify ? "Existencias de esta ubicación" : "Existencias", systemImage: "shippingbox")
        }.type(.body, CB.textSecondary)
    }
}

/// Full-viewport shader: the top fades to transparency rather than exposing a rectangular backfill.
struct StoreImportBackdrop: View {
    var body: some View {
        CoBoDitheringBackdrop(intensity: 0.4, fadeStart: 0, fadeEnd: 0)
            .mask {
                LinearGradient(stops: [.init(color: .clear, location: 0),
                                       .init(color: .clear, location: 0.3),
                                       .init(color: .black.opacity(0.35), location: 0.6),
                                       .init(color: .black, location: 1)],
                               startPoint: .top, endPoint: .bottom)
            }
            .ignoresSafeArea()
            .allowsHitTesting(false)
    }
}

/// Only renders products actually present in the local catalog snapshot. No generated progress or fixtures.
struct StoreImportProductPreview: View {
    let provider: String
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var products: [Product] {
        Array(Product.groupedForCaja(app.products.filter { $0.external?.source == provider }).prefix(6))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if products.isEmpty {
                HStack(spacing: 16) {
                    Image(systemName: "photo.on.rectangle.angled")
                        .font(.system(size: 28, weight: .light)).foregroundStyle(CB.accent)
                        .frame(width: 64, height: 72)
                        .background(CB.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 18))
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Tu catálogo, en camino").type(.bodyMedium)
                        Text("Verás tus productos aquí cuando estén disponibles.").type(.fine, CB.textSecondary)
                    }
                }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
                    .background(CB.surface.opacity(0.8), in: RoundedRectangle(cornerRadius: 24))
            } else {
                Text("Ya en tu catálogo").type(.caption, CB.textSecondary)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: 12) {
                        ForEach(products) { product in
                            VStack(alignment: .leading, spacing: 8) {
                                ProductImage(product: product, size: 96)
                                    .background(CB.surface, in: RoundedRectangle(cornerRadius: 24))
                                Text(product.displayTitle).type(.fine).lineLimit(2)
                            }.frame(width: 96, alignment: .leading)
                                .transition(.opacity.combined(with: .scale(scale: reduceMotion ? 1 : 0.95)))
                        }
                    }.padding(.vertical, 4)
                }
            }
        }
        .animation(.easeOut(duration: reduceMotion ? 0 : 0.3), value: products.map(\.id))
        .accessibilityIdentifier("commerce.import.products")
    }
}
