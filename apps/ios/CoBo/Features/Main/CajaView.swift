import SwiftUI

private extension View {
    @ViewBuilder func cajaDiagnosticGeometry(_ region: CajaDiagnosticRegion, app: AppModel) -> some View {
        #if DEBUG
        if let recorder = app.cajaDiagnostics {
            self.onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { recorder.geometry(region, $0) }
        } else { self }
        #else
        self
        #endif
    }
    @ViewBuilder func cajaDiagnosticTile(app: AppModel) -> some View {
        #if DEBUG
        if let recorder = app.cajaDiagnostics {
            self.onAppear { recorder.tile(true) }.onDisappear { recorder.tile(false) }
        } else { self }
        #else
        self
        #endif
    }
    @ViewBuilder func cajaDiagnosticScroll(app: AppModel) -> some View {
        #if DEBUG
        if #available(iOS 18.0, *), let recorder = app.cajaDiagnostics {
            self.onScrollGeometryChange(for: CGSize.self) { CGSize(width: $0.contentOffset.y, height: $0.contentSize.height) }
                action: { _, value in recorder.scroll(offset: value.width, contentHeight: value.height) }
        } else { self }
        #else
        self
        #endif
    }
}

struct CajaView: View {
    @Binding var compactNavigation: Bool

    init(compactNavigation: Binding<Bool> = .constant(false)) {
        _compactNavigation = compactNavigation
    }
    /// Selected carts use the secondary cancel action, with no raised tab-bar overhang.
    static var pillBottom: CGFloat { 8 }
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var dynamicType
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var dismissedReleaseNotice = false
    @State private var query = ""
    @State private var charging = false
    @State private var chargeError: String?
    @State private var stockChanged: [Product] = []
    @State private var tip = TipSelection()
    @State private var showCustomTip = false
    @State private var showTipSheet = false
    @State private var failedRequest: SaleRequest?
    @State private var filter = CajaCatalogFilter.quickAccess
    @State private var catalogResults = CatalogResults()
    @State private var categoryRailWidth: CGFloat = 0
    @State private var categoryRailStart: CGFloat = 0
    @State private var categoryRailEnd: CGFloat = 0
    @State private var catalogOverlapsCart = false
    @State private var cartActionsTop: CGFloat = 0
    @State private var headerPinned = false
    @State private var appliedScenario = false
    @State private var catalogRefreshRevision = 0
    @State private var catalogLoadFinished = false
    @State private var importWaitElapsed = false

    private struct CatalogLoadKey: Hashable {
        let query: CatalogQuery
        let revision: Int
        let refresh: Int
    }

    private var catalogLoadKey: CatalogLoadKey {
        CatalogLoadKey(query: catalogQuery, revision: app.catalogRevision, refresh: catalogRefreshRevision)
    }
    private var hasCatalogProducts: Bool { app.products.contains(where: app.displayInCaja) }
    private var storeImporting: Bool {
        app.shopifyBusy || app.woocommerceBusy || app.shopifyImporting
            || app.shopify.state == "connecting" || app.woocommerce.state == "connecting"
    }

    private var catalogQuery: CatalogQuery { filter.request(search: query) }

    private var tipsOn: Bool { (app.merchant?.tipsOn ?? false) && !app.hasWooCommerceCart }
    private var breakdown: TipBreakdown {
        TipMath.breakdown(subtotalCents: app.cart.total(in: app.products), choice: tipsOn ? tip.choice : .none)
    }

    private var searching: Bool { !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        VStack(spacing: 0) {
            // Paper 8.02: the clock sits immediately left of Inventario (8 pt) only while something is pending;
            // both sides widen together so "Caja" stays centered. Fades in/out over 200 ms.
            TabHeader(title: "Caja", sideWidth: app.showsPendingClock ? 96 : 44) {
                HStack(spacing: 8) {
                    if app.showsPendingClock {
                        PendingClockButton().transition(.opacity)
                    }
                    CircleIconButton(glyph: "icon-header-productos-box", fill: CB.fieldFill, glyphSize: 22, label: "Inventario") {
                        app.mainPath = [.quickAccess]
                    }
                }
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: app.showsPendingClock)
            }
            // The activation banner already carries the GET-only retry line; avoid a second retry card.
            if app.isOffline, !(app.activationFetchFailed && app.activationBanner != nil) {
                OfflineBanner { Task { await app.refreshMerchant() } }.padding(.bottom, 8)
            }
            ZStack(alignment: .bottom) {
                ScrollView {
                    // C01 rhythm: ~12–16pt between groups so the category names clear the Cobrar bar at 390pt.
                    // Search + chips are a pinned section header: they stay put while the product grid scrolls under them.
                    // The gutter is per item (not on the stack): a pinned header clips to its own frame, so the chip
                    // rail must span the full width to run under the screen edge with its fades.
                    LazyVStack(alignment: .leading, spacing: 14, pinnedViews: [.sectionHeaders]) {
                        greeting
                            .frame(maxWidth: hasCatalogProducts ? .infinity : 560, alignment: .leading)
                            .frame(maxWidth: .infinity)
                            .padding(.horizontal, CB.gutter)
                        if let pending = app.pendingLiveCharge {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("Cobro pendiente de revisión").type(.section)
                                let subtotal = pending.request.amountCents ?? pending.request.items.reduce(0) { $0 + $1.quantity * $1.unitPriceCents }
                                let savedTip = pending.request.tip?.amountCents
                                    ?? TipMath.tipCents(subtotalCents: subtotal, basisPoints: pending.request.tip?.basisPoints ?? 0)
                                let cents = subtotal + savedTip
                                Text(Money.full(cents) + (pending.saleId == nil ? " · Si el primer intento no llegó, reintentar puede generar el QR original." : " · Revisa esta venta antes de crear otro QR.")).type(.bodyLong, CB.textSecondary)
                                StrongLink(title: pending.saleId == nil ? "Reintentar el cobro original" : "Ver estado de la venta",
                                           loading: app.chargeInFlight,
                                           loadingTitle: pending.saleId == nil ? "Reintentando…" : "Consultando…") {
                                    Task {
                                        do { try await app.resumePendingCharge() }
                                        catch { chargeError = error.localizedDescription }
                                    }
                                }
                            }
                            .padding(.horizontal, CB.gutter)
                        }
                        if app.merchant?.emailVerified == false, app.emailVerificationAvailable {
                            EmailReminderCard().padding(.horizontal, CB.gutter)
                        }
                        if !hasCatalogProducts {
                            catalogEmptyContent
                                .frame(maxWidth: 560)
                                .frame(maxWidth: .infinity)
                                .padding(.horizontal, CB.gutter)
                        } else {
                            Section {
                                catalogGrid
                                    .padding(.horizontal, CB.gutter)
                            } header: { stickyHeader }
                        }
                    }
                    .padding(.top, 16)
                    .cajaDiagnosticGeometry(.content, app: app)
                    .onGeometryChange(for: Bool.self) { $0.frame(in: .global).maxY > cartActionsTop + 1 } action: {
                        catalogOverlapsCart = $0
                    }
                    .padding(.bottom, app.cart.isEmpty ? TabBar.overhang + 24 : 20)
                }
                .coordinateSpace(name: "caja.scroll")
                .refreshable {
                    await app.loadCatalog()
                    guard !Task.isCancelled else { return }
                    await app.refreshConnectedStoreCatalog()
                    guard !Task.isCancelled else { return }
                    catalogRefreshRevision += 1
                }
                .scrollBounceBehavior(.always, axes: .vertical)
                .modifier(CompactNavigationOnScroll(compact: $compactNavigation, active: app.tab == .caja && app.cart.isEmpty))
                .scrollDismissesKeyboard(.immediately)
                .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
                .disabled(charging)
                .cajaDiagnosticGeometry(.viewport, app: app)
                .cajaDiagnosticScroll(app: app)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if !app.cart.isEmpty {
                    // Paper p-A-0 C01/C11 (c-qpzvcv): the catalog stays as approved; the tip is one line attached to
                    // the charge pill instead of a Subtotal/Propina/Total block pushing the catalog down.
                    VStack(spacing: 8) {
                        if tipsOn { tipLine }
                        if app.hasWooCommerceCart { Text("WooCommerce · sin propina · cobra estos productos por separado").type(.fine, CB.textSecondary) }
                        if let error = app.cartCompatibilityError { Text(error).type(.fine, CB.pendingInk).padding(.horizontal, CB.gutter) }
                        cartPill
                        Button { app.cart.clear() } label: {
                            Text("Cancelar compra").type(.buttonRegular)
                                .frame(maxWidth: .infinity, minHeight: 48)
                        }
                        .buttonStyle(StateButtonStyle(role: .secondary, radius: 28, scales: false))
                        .accessibilityIdentifier("caja.clearCart")
                        .accessibilityHint("Vacía los productos de esta compra; conserva tu catálogo.")
                        .disabled(charging)
                    }
                    .padding(.horizontal, CB.gutter).padding(.top, 8).padding(.bottom, Self.pillBottom)
                    .background(CB.bg)
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: {
                        cartActionsTop = $0
                    }
                    .overlay(alignment: .top) {
                        // Fade only the catalog above the sticky actions, never the buttons.
                        // Excluding scroll padding from catalogBottom clears the fade at the end.
                        if cartActionsTop > 0, catalogOverlapsCart,
                           !catalogResults.products.isEmpty {
                            LinearGradient(colors: [CB.bg.opacity(0), CB.bg], startPoint: .top, endPoint: .bottom)
                                .frame(height: 24)
                                .offset(y: -24)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
                }
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.24), value: app.cart.isEmpty)
        .sheet(isPresented: $showCustomTip) {
            CustomTipSheet(subtotalCents: breakdown.subtotalCents, initial: tip.lastCustom) { tip.apply($0) }
                .environment(app)
        }
        .sheet(isPresented: $showTipSheet) {
            CartTipSheet(tip: $tip, subtotalCents: breakdown.subtotalCents).environment(app)
        }
        .sheet(isPresented: Binding(get: { !stockChanged.isEmpty }, set: { if !$0 { stockChanged = [] } })) {
            VStack(alignment: .leading, spacing: 20) {
                Text("Algunos productos cambiaron").type(.titleM)
                Text("Revisa estos productos antes de crear el código de cobro.").type(.bodyLong, CB.textSecondary)
                ForEach(stockChanged) { p in
                    Text("\(p.displayTitle) · \(p.variantLabel) · \(p.stock.map { "Quedan \($0)" } ?? "No disponible")").type(.body)
                }
                PrimaryButton(title: "Quitar del carrito") {
                    stockChanged.forEach { app.removeFromCart($0, all: true) }
                    stockChanged = []; failedRequest = nil
                }
                TextLink(title: "Revisar carrito") { stockChanged = []; failedRequest = nil }
            }.padding(CB.gutter).presentationBackground(CB.bg).presentationDetents([.medium, .large])
        }
        .task(id: storeImporting) {
            importWaitElapsed = false
            guard storeImporting else { return }
            do { try await Task.sleep(for: .seconds(20)) } catch { return }
            guard !Task.isCancelled else { return }
            importWaitElapsed = true
        }
        .task(id: catalogLoadKey) {
            #if DEBUG
            catalogResults.diagnosticIsCaja = true
            captureCajaDiagnostics(.loadTaskStarted)
            #endif
            catalogLoadFinished = false
            await catalogResults.load(catalogQuery, app: app)
            if !Task.isCancelled { catalogLoadFinished = true }
            #if DEBUG
            captureCajaDiagnostics(.loadTaskEnded)
            #endif
        }
        .task(id: scenePhase) {
            #if DEBUG
            guard app.cajaDiagnostics != nil, scenePhase == .active else { return }
            while !Task.isCancelled {
                captureCajaDiagnostics(nil)
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
            }
            #endif
        }
        .task(id: app.shopifyImportNotice) {
            guard app.shopifyImportNotice != nil else { return }
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            app.shopifyImportNotice = nil
        }
        .onChange(of: app.commerceGeneration) { _, _ in
            filter = .quickAccess; query = ""
            catalogResults = CatalogResults()
            catalogRefreshRevision += 1
        }
        .onChange(of: app.mainPath) { _, path in
            if path.isEmpty { catalogRefreshRevision += 1 }
        }
        .onChange(of: app.cart.isEmpty) { _, empty in
            if empty { tip = TipSelection(); failedRequest = nil; app.cartCompatibilityError = nil }
        }
        .onAppear {
            #if DEBUG
            app.cajaDiagnostics?.set(.viewVisible, 1)
            captureCajaDiagnostics(.appeared)
            #endif
            // Appearance is a data lifecycle event even after the one-time QA setup has run.
            // Reload when returning from navigation/presentation with the same query and path.
            catalogRefreshRevision += 1
            guard !appliedScenario else { return }
            appliedScenario = true
            if ScreenshotScenario.wants("search-empty") { query = "zapatos" }
            #if DEBUG
            if ScreenshotScenario.wants("category-sticky") { filter = .all }
            if ScreenshotScenario.wants("category-browse") {
                if let category = app.categories.first { filter = .category(category) }
            }
            switch ScreenshotScenario.name {
            case "tip-cart-preset": tip.apply(.preset(15))
            case "tip-cart-amount": tip.apply(.customAmount(cents: 2500))
            case "tip-cart-percent": tip.apply(.customPercent(basisPoints: 1250))
            case "tip-cart-custom-amount", "tip-cart-custom-percent", "tip-cart-invalid": showCustomTip = true
            case "tip-cart-sheet": tip.apply(.preset(15)); showTipSheet = true
            default: break
            }
            #endif
        }
        .onDisappear {
            #if DEBUG
            app.cajaDiagnostics?.set(.viewVisible, 0)
            captureCajaDiagnostics(.disappeared)
            #endif
        }
        .alert("Revisa el cobro", isPresented: Binding(get: { chargeError != nil }, set: { if !$0 { chargeError = nil } })) {
            Button("Entendido", role: .cancel) {}
        } message: { Text(chargeError ?? "") }
    }

    private var greeting: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(app.merchant.map { "Hola, \($0.firstName)" } ?? "Hola").type(.titleL).accessibilityAddTraits(.isHeader)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let banner = app.activationBanner { ActivationBannerView(banner: banner).padding(.bottom, 8) }
            if let notice = app.shopifyImportNotice {
                Label(notice, systemImage: "checkmark.circle").type(.caption, CB.chipPaidInk)
                    .padding(12).background(CB.surface, in: Capsule()).accessibilityIdentifier("shopify.import.ready")
                    .transition(.opacity)
            }
            if (app.commerceReleased && !dismissedReleaseNotice && (app.shopify.shopDomain != nil || app.woocommerce.storeUrl != nil)) || (!app.commerceReleased && app.hasShopifyBinding && app.shopifyStatusVerified && app.shopify.state == "disconnected" && app.shopify.shopDomain != nil)
                || (!app.commerceReleased && app.hasWooCommerceBinding && app.woocommerceStatusVerified && app.woocommerce.state == "disconnected" && app.woocommerce.storeUrl != nil) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text(app.commerceReleased ? "Tienda desconectada" : "Tu tienda está pausada").type(.bodyMedium)
                        Spacer()
                        if app.commerceReleased {
                            Button { dismissedReleaseNotice = true } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                                .accessibilityLabel("Cerrar aviso")
                        }
                    }
                    Text(app.commerceReleased ? "Los productos de la tienda se archivaron. Tus productos locales y ventas se conservan." : "Los productos importados están pausados. Reconecta la misma tienda para volver a cobrarlos.").type(.caption, CB.textSecondary)
                    if !app.commerceReleased || app.products.contains(where: { !$0.isImported }) {
                        TextLink(title: app.commerceReleased ? "Conectar otra tienda" : "Reconectar o revisar estado", leadingAligned: true) { app.sheet = .onlineStore }
                    }
                }.padding(16).background(CB.surface, in: RoundedRectangle(cornerRadius: 18))
                    .accessibilityIdentifier("store.disconnected")
            } else if app.hasShopifyBinding && app.shopifyStatusVerified && app.shopify.state == "needs_attention" {
                TextLink(title: "Revisar conexión con Shopify", leadingAligned: true) { app.sheet = .shopify }
            }
            if let store = app.emptyConnectedStore, hasCatalogProducts, !storeImporting,
               !catalogResults.loading, catalogResults.error == nil,
               app.shopifyError == nil, app.woocommerceError == nil {
                // Connected, but nothing to sell yet: persistent and actionable (same card pattern as below).
                VStack(alignment: .leading, spacing: 8) {
                    Text("\(store) no tiene productos listos para cobrar").type(.bodyMedium)
                    Text("Revisa en tu tienda que tengan precio, existencias y estén publicados. Mientras, puedes agregar productos en CoBo.").type(.caption, CB.textSecondary)
                    TextLink(title: app.shopifyBusy || app.woocommerceBusy ? "Actualizando…" : "Actualizar catálogo", leadingAligned: true) {
                        Task { await app.refreshConnectedStoreCatalog() }
                    }.disabled(app.shopifyBusy || app.woocommerceBusy)
                }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
                    .background(CB.surface, in: RoundedRectangle(cornerRadius: 18)).accessibilityIdentifier("store.import.empty")
            }
            if app.products.contains(where: \.isWooCommerceManaged), app.woocommerceStatusVerified,
               app.woocommerce.state == "needs_attention" {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Tu tienda WooCommerce necesita atención").type(.bodyMedium)
                    Text("Tus productos locales siguen disponibles. Las ventas pagadas se conservan.").type(.caption, CB.textSecondary)
                    TextLink(title: "Revisar conexión", leadingAligned: true) { app.sheet = .woocommerce }
                }.padding(16).background(CB.surface, in: RoundedRectangle(cornerRadius: 18))
            }
        }.animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: app.shopifyImportNotice)
    }

    @ViewBuilder private var catalogEmptyContent: some View {
        if storeImporting {
            catalogStatus(
                title: importWaitElapsed ? "Tu catálogo tarda más de lo esperado" : "Preparando tu catálogo",
                message: importWaitElapsed
                    ? "Aún no recibimos productos. Desliza hacia abajo para actualizar o revisa la conexión de tu tienda."
                    : "Estamos consultando los productos de tu tienda. Aparecerán aquí cuando estén listos.",
                loading: !importWaitElapsed
            ) {
                TextLink(title: importWaitElapsed ? "Revisar conexión" : "Ver importación", leadingAligned: true) { app.sheet = .onlineStore }
            }
        } else if catalogResults.loading || !catalogLoadFinished {
            catalogStatus(title: "Cargando tu catálogo", message: "Un momento, estamos consultando tus productos.", loading: true) { EmptyView() }
        } else if let error = catalogResults.error {
            catalogStatus(title: "No pudimos cargar tu catálogo", message: error) {
                CajaEmptyAction(title: "Reintentar") { catalogRefreshRevision += 1 }
            }
        } else if app.isOffline && !app.catalogLoaded {
            catalogStatus(title: "Tu catálogo está pendiente", message: "Revisa tu conexión para consultar tus productos.") {
                CajaEmptyAction(title: "Reintentar") { Task { await app.loadCatalog(); catalogRefreshRevision += 1 } }
            }
        } else if !app.catalogLoaded {
            catalogStatus(title: "Tu catálogo está pendiente", message: "No pudimos confirmar todos tus productos. Vuelve a consultar el catálogo para continuar.") {
                CajaEmptyAction(title: "Reintentar") { Task { await app.loadCatalog(); catalogRefreshRevision += 1 } }
            }
        } else if app.hasShopifyBinding || app.hasWooCommerceBinding {
            connectedEmptyState
        } else {
            CajaCatalogWelcome(
                paymentsEnabled: app.paymentsEnabled,
                addProduct: { app.mainPath = [.productEditor(nil)] },
                connectShopify: { app.sheet = .shopify },
                connectWooCommerce: { app.sheet = .woocommerce }
            )
        }
    }

    private var connectedEmptyState: some View {
        let error = app.hasShopifyBinding ? app.shopifyError : app.woocommerceError
        let verified = app.hasShopifyBinding ? app.shopifyStatusVerified : app.woocommerceStatusVerified
        let canSell = app.hasShopifyBinding ? app.shopify.canSell : app.woocommerce.canSell
        return catalogStatus(
            title: error != nil || !verified ? "Revisa la conexión de tu tienda" : canSell ? "Tu tienda está conectada" : "Tu tienda está pausada",
            message: error ?? (canSell && verified
                ? "Aún no hay productos listos para cobrar. Revisa que estén publicados, tengan precio y existencias en tu tienda."
                : "Consulta el estado de la conexión para continuar con tu catálogo.")
        ) {
            CajaEmptyAction(title: canSell && verified && error == nil ? "Actualizar catálogo" : "Revisar conexión") {
                if canSell && verified && error == nil {
                    Task { await app.refreshConnectedStoreCatalog(); catalogRefreshRevision += 1 }
                } else { app.sheet = .onlineStore }
            }
            TextLink(title: "Agregar producto en CoBo", leadingAligned: true) { app.mainPath = [.productEditor(nil)] }
        }
        .accessibilityIdentifier("store.import.empty")
    }

    private func catalogStatus<Actions: View>(title: String, message: String, loading: Bool = false,
                                              @ViewBuilder actions: () -> Actions) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            if loading { ProgressView().tint(CB.accent).accessibilityLabel("Actualizando catálogo") }
            Text(title).type(.titleS).fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
            Text(message).type(.bodyLong, CB.textMuted).fixedSize(horizontal: false, vertical: true)
            actions()
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(CB.surface, in: RoundedRectangle(cornerRadius: 24))
        .padding(.top, 10)
        .accessibilityIdentifier(loading ? "caja.catalog.loading" : "caja.catalog.status")
    }

    /// Pinned search + category chips. The fade under it appears only while products have actually scrolled
    /// beneath the header (real overflow), matching the existing bottom and rail fades; it never takes touches.
    private var stickyHeader: some View {
        VStack(alignment: .leading, spacing: 14) {
            SearchField(text: $query, placeholder: "Buscar productos").padding(.horizontal, CB.gutter)
            if searching {
                Text("Resultados en todas las categorías · Al borrar: \(filter.title)")
                    .type(.caption, CB.textSecondary)
                    .padding(.horizontal, CB.gutter)
                    .accessibilityIdentifier("caja.searchScope")
            } else { categoryRail }
        }
        .padding(.top, 8)
        .padding(.bottom, 6)
        .background(CB.bg)
        .onGeometryChange(for: Bool.self) { $0.frame(in: .named("caja.scroll")).minY <= 1 } action: {
            headerPinned = $0
        }
        .overlay(alignment: .bottom) {
            if headerPinned, !catalogResults.products.isEmpty {
                LinearGradient(colors: [CB.bg, CB.bg.opacity(0)], startPoint: .top, endPoint: .bottom)
                    .frame(height: 20)
                    .offset(y: 20)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .zIndex(1)
        .accessibilityIdentifier("caja.stickyHeader")
    }

    private var catalogGrid: some View {
        VStack(alignment: .leading, spacing: 16) {
            LazyVGrid(columns: dynamicType.isAccessibilitySize
                      ? [GridItem(.flexible(), alignment: .top)]
                      : [GridItem(.flexible(), spacing: 12, alignment: .top), GridItem(.flexible(), spacing: 12, alignment: .top)], spacing: 20) {
                ForEach(Product.groupedForCaja(catalogResults.products.filter { app.displayInCaja($0) && (!$0.isWooCommerceManaged || $0.external?.available == true || app.isImportedPaused($0)) })) { p in ProductTile(product: p).cajaDiagnosticTile(app: app) }
            }
            .cajaDiagnosticGeometry(.grid, app: app)
            CatalogResultsFooter(results: catalogResults, query: catalogQuery)
            if !searching && filter == .quickAccess && catalogResults.products.isEmpty && !catalogResults.loading && catalogResults.error == nil {
                TextLink(title: "Elegir productos de acceso rápido", leadingAligned: true) { app.mainPath = [.quickAccess] }
            }
            if let error = app.categoryError {
                Text(error).type(.bodyLong, CB.textSecondary)
                TextLink(title: "Reintentar categorías", leadingAligned: true) { Task { await app.loadCategories() } }
            }
        }
    }

    #if DEBUG
    private func captureCajaDiagnostics(_ event: CajaDiagnostics.Event?) {
        guard let recorder = app.cajaDiagnostics else { return }
        recorder.sample(query: catalogQuery, results: catalogResults, app: app)
        recorder.set(.loadFinished, catalogLoadFinished ? 1 : 0)
        recorder.set(.taskCancelled, Task.isCancelled ? 1 : 0)
        switch filter {
        case .quickAccess: recorder.set(.filterKind, 0)
        case .all: recorder.set(.filterKind, 1)
        case .category: recorder.set(.filterKind, 2)
        case .uncategorized: recorder.set(.filterKind, 3)
        }
        if let event { recorder.record(event) }
    }
    #endif

    /// Fade only edges with real overflow, into the same background as Caja. Neither overlay
    /// intercepts touches; the first chip is fully clear at the start, and trailing padding lets
    /// the last chip scroll fully clear at the end.
    private var categoryRail: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                categoryChip("Acceso rápido", glyph: "icon-tab-cobro-rapido-bolt", id: "favorites", selected: filter == .quickAccess) {
                    filter = .quickAccess
                }
                categoryChip("Todas", glyph: ProductIcon.box.assetName, id: "all", selected: filter == .all) {
                    filter = .all
                }
                if app.categoriesAvailable {
                    ForEach(app.categories) { item in
                        categoryChip(item.name, glyph: item.icon.assetName, id: item.id, selected: filter == .category(item)) {
                            filter = .category(item)
                        }
                    }
                    if app.uncategorizedCount > 0 {
                        categoryChip("Sin categoría", glyph: ProductIcon.box.assetName, id: "uncategorized", selected: filter == .uncategorized) {
                            filter = .uncategorized
                        }
                    }
                }
            }
            .padding(.leading, CB.gutter)
            .padding(.trailing, 24)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("caja.categoryRail")) } action: {
                categoryRailStart = $0.minX
                categoryRailEnd = $0.maxX
            }
        }
        .coordinateSpace(name: "caja.categoryRail")
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { categoryRailWidth = $0 }
        .overlay(alignment: .leading) {
            if categoryRailStart < -1 { // content (including its gutter inset) has scrolled left
                LinearGradient(colors: [CB.bg, CB.bg.opacity(0)], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 20)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .overlay(alignment: .trailing) {
            // ~40pt so a chip cut by the screen edge dissolves into the background instead of a hard clip.
            if categoryRailEnd > categoryRailWidth + 1 {
                LinearGradient(colors: [CB.bg.opacity(0), CB.bg], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 40)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .accessibilityIdentifier("caja.categories")
    }

    private func categoryChip(_ title: String, glyph: String, id: String, selected: Bool = false,
                              action: @escaping () -> Void) -> some View {
        Button { app.haptics.play(.selection); action() } label: {
            HStack(spacing: 6) {
                Glyph(name: glyph, size: 18, color: selected ? CB.accent : CB.textSecondary)
                Text(title).type(.label, selected ? CB.inkStrong : CB.textSecondary).fixedSize()
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
        }
        .buttonStyle(StateButtonStyle(role: .secondary, radius: 24, base: CB.surface, scales: false))
        .overlay(Capsule().strokeBorder(selected ? CB.accent : CB.outline, lineWidth: 1).allowsHitTesting(false))
        .accessibilityIdentifier("category.\(id)")
        .accessibilityAddTraits(selected ? [.isSelected] : [])
        .accessibilityHint("Filtra los productos aquí en Caja.")
    }

    /// "Propina · 15% · $27.75   Cambiar" — one tappable line; the full chooser and breakdown live in a sheet.
    private var tipLine: some View {
        Button { app.haptics.play(.selection); showTipSheet = true } label: {
            HStack(spacing: 8) {
                Text(tip.choice == .none ? "Sin propina" : breakdown.exceedsLimit ? TipCopy.limit : TipCopy.tipLine(breakdown, choice: tip.choice))
                    .type(.label, breakdown.exceedsLimit ? CB.error : CB.textSecondary)
                    .lineLimit(2)
                Spacer(minLength: 8)
                Text(tip.choice == .none ? "Agregar" : "Cambiar").type(.linkStrong, CB.accent)
            }
            .padding(.horizontal, 4)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(StateButtonStyle(role: .text, radius: 14, scales: false))
        .disabled(charging)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge) // same cap as the Cobrar pill it belongs to
        .accessibilityLabel(tip.choice == .none ? "Sin propina" : "Propina \(Money.full(breakdown.tipCents)), total \(Money.full(breakdown.totalCents))")
        .accessibilityHint("Elige o cambia la propina de este cobro")
        .accessibilityIdentifier("caja.tip")
    }

    private var cartPill: some View {
        let n = app.cart.count
        let total = breakdown.totalCents
        let enabled = app.paymentsEnabled && !breakdown.exceedsLimit
        return Button {
            guard !charging else { return }
            guard !breakdown.exceedsLimit else { return }
            guard enabled else { app.haptics.play(.selection); app.showPaymentAvailability(); return }
            charging = true
            let request = CartChargeRequest.make(cart: app.cart, products: app.products,
                                                 tip: tip.wire(tipsEnabled: tipsOn), retry: failedRequest)
            Task {
                defer { charging = false }
                do { try await app.startCharge(request, origin: .cart); failedRequest = nil }
                catch ServiceError.paymentsDisabled {}
                catch let changed as ShopifyStockChange { failedRequest = nil; stockChanged = changed.products }
                catch ServiceError.productUnavailable {
                    failedRequest = nil
                    await app.loadCatalog()
                    stockChanged = app.products.filter { app.cart.quantity(of: $0.id) > 0 && ($0.stock ?? Int.max) < app.cart.quantity(of: $0.id) }
                    if stockChanged.isEmpty { chargeError = "Un producto cambió. Revisa el carrito antes de cobrar." }
                }
                catch { failedRequest = request; chargeError = error.localizedDescription }
            }
        } label: {
            HStack {
                if charging {
                    LoadingLabel(verb: "Creando código…", token: .buttonRegular) // same pill, same width (Paper 7BN wait)
                    Spacer()
                } else {
                    let ink = enabled ? CB.onPrimary : CB.disabledInk
                    Text(dynamicType.isAccessibilitySize ? "Cobrar · \(n)" : "Cobrar · \(n) \(n == 1 ? "producto" : "productos")")
                        .type(.buttonRegular, ink).lineLimit(1).minimumScaleFactor(0.7)
                    Spacer()
                    Text("\(Money.short(total)) →").type(.buttonRegular, ink)
                }
            }
            .padding(.horizontal, 20)
            .frame(height: 50)
        }
        // Locked charging still answers the tap (it explains why), so it keeps a pressed state on the
        // unavailable palette (#E7E7E7 / #666666 instead of #BBBBBB + white, which failed contrast).
        .buttonStyle(StateButtonStyle(role: enabled ? .primary : .choice(selected: false), radius: 28, loading: charging,
                                      base: enabled ? nil : CB.disabledFill))
        .allowsHitTesting(!charging && !breakdown.exceedsLimit)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
        .accessibilityIdentifier("caja.charge")
        .accessibilityLabel(charging ? "Creando código" : "Cobrar \(n) productos, total \(Money.short(total)) pesos")
        .accessibilityHint(app.paymentsEnabled ? "Crea un cobro con QR" : "Cobros no disponibles. Consulta el estado de activación.")
    }
}

/// Empty catalog actions use the shared primary style, with wrapping labels at every Dynamic Type size.
private struct CajaEmptyAction: View {
    let title: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title).type(.button, CB.onPrimary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 20).padding(.vertical, 16)
                .frame(maxWidth: .infinity, minHeight: 56)
        }
        .buttonStyle(StateButtonStyle(role: .primary, radius: 28))
    }
}

/// Matches the store picker wordmarks and surfaces without repeating its full onboarding flow.
private struct CajaCatalogWelcome: View {
    let paymentsEnabled: Bool
    let addProduct: () -> Void
    let connectShopify: () -> Void
    let connectWooCommerce: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicType

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: 12) {
                Text("Tu próxima venta\nempieza aquí").type(.titleM)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                Text("Agrega tu primer producto y tenlo a mano para cobrar.")
                    .type(.bodyLong, CB.textMuted).fixedSize(horizontal: false, vertical: true)
                CajaEmptyAction(title: "Agregar producto", action: addProduct)
                    .accessibilityIdentifier("caja.addFirstProduct")
                    .accessibilityHint("Abre el formulario para crear un producto en CoBo.")
                if paymentsEnabled {
                    Label("Cuenta lista para cobrar", systemImage: "checkmark.circle")
                        .type(.caption, CB.chipPaidInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Rectangle().fill(CB.divider).frame(height: 1).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 12) {
                Text("¿Ya vendes en línea?").type(.section).accessibilityAddTraits(.isHeader)
                Text("Trae tus productos, fotos y variantes.").type(.bodyLong, CB.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
                let layout = dynamicType.isAccessibilitySize
                    ? AnyLayout(VStackLayout(spacing: 12)) : AnyLayout(HStackLayout(spacing: 12))
                layout {
                    provider("Shopify", asset: "brand-shopify-wordmark", tint: Color(hex: 0x95BF47), action: connectShopify)
                    provider("WooCommerce", asset: "brand-woocommerce-wordmark", tint: Color(hex: 0x873EFF), action: connectWooCommerce)
                }
            }
        }
        .padding(.top, 12)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("caja.catalog.welcome")
    }

    private func provider(_ name: String, asset: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 18) {
                Image(asset).resizable().scaledToFit()
                    .frame(width: 112, height: 32, alignment: .leading)
                    .accessibilityHidden(true)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("Conectar").type(.bodyMedium, .white)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Image(systemName: "arrow.up.right").font(.system(size: 13, weight: .medium))
                        .foregroundStyle(.white).accessibilityHidden(true)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                RoundedRectangle(cornerRadius: 20)
                    .fill(LinearGradient(colors: [tint.opacity(0.16), Color(white: 0.08)], startPoint: .topLeading, endPoint: .bottomTrailing))
                    .background(Color(white: 0.08), in: RoundedRectangle(cornerRadius: 20))
            }
            .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(tint.opacity(0.35), lineWidth: 1))
            .contentShape(RoundedRectangle(cornerRadius: 20))
        }
        .buttonStyle(StateButtonStyle(role: .text, radius: 20))
        .accessibilityLabel("Conectar \(name)")
        .accessibilityHint("Abre la conexión de tu tienda para importar su catálogo.")
        .accessibilityIdentifier("caja.connect.\(name.lowercased())")
    }
}

/// Quick-access tile 169×94 r20 #F6F6F6; badge "+" or count; selected → 1pt #BBBBBB border.
struct ProductTile: View {
    let product: Product
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var showVariants = false
    private var variants: [Product] { app.products.filter { $0.catalogGroupID == product.catalogGroupID } }
    private var multipleVariants: Bool { product.isImported && variants.count > 1 }

    var body: some View {
        let q = multipleVariants ? variants.reduce(0) { $0 + app.cart.quantity(of: $1.id) } : app.cart.quantity(of: product.id)
        VStack(alignment: .leading, spacing: 10) {
            ZStack(alignment: .bottomTrailing) {
                Button {
                    if multipleVariants { showVariants = true } else { app.addToCart(product) }
                } label: {
                    GeometryReader { geometry in
                        Group {
                            if product.hasPhoto {
                                ProductImage(product: product, size: geometry.size.width, fallbackSize: 48)
                            } else {
                                ProductImage(product: product, size: 48)
                            }
                        }
                        .frame(width: geometry.size.width, height: geometry.size.height)
                        .contentShape(Rectangle())
                    }
                }
                .buttonStyle(StateButtonStyle(role: .text, radius: 20, scales: false))
                .disabled(multipleVariants
                          ? q == 0 && !variants.contains { app.canAddImported($0) && ($0.stock ?? 0) > app.cart.quantity(of: $0.id) }
                          : !app.canAddImported(product) || (product.stock.map { q >= $0 } ?? false))
                .accessibilityLabel(multipleVariants ? "Elegir variante de \(product.displayTitle)" : "Agregar uno de \(product.displayTitle)")

                if multipleVariants {
                    Button { showVariants = true } label: {
                        Group {
                            if q > 0 { Text(String(q)).font(.system(size: 17, weight: .semibold)).monospacedDigit() }
                            else { Image(systemName: "plus") }
                        }
                        .frame(minWidth: 44, minHeight: 44)
                        .foregroundStyle(q > 0 ? CB.onPrimary : CB.inkStrong)
                        .background(q > 0 ? CB.inkStrong : CB.bg.opacity(0.96), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(q == 0 && !variants.contains { app.canAddImported($0) && ($0.stock ?? 0) > app.cart.quantity(of: $0.id) })
                    .accessibilityLabel(q > 0 ? "\(q) en el carrito. Revisar variantes de \(product.displayTitle)" : "Elegir variante de \(product.displayTitle)")
                    .padding(8)
                } else {
                    ProductQuantityControls(product: product)
                        .background(CB.bg.opacity(0.96), in: Capsule())
                        .padding(8)
                }
            }
            .aspectRatio(1, contentMode: .fit)
            .frame(maxWidth: .infinity)
            .background(CB.surface, in: RoundedRectangle(cornerRadius: 20))
            .clipShape(RoundedRectangle(cornerRadius: 20))
            .opacity(app.isImportedPaused(product) ? 0.55 : 1)
            .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(q > 0 ? CB.accent : .clear, lineWidth: 1))
            .contextMenu {
                Button(product.isImported ? "Ver producto" : "Editar producto") { app.mainPath = [.productEditor(product.id)] }
            }
            // Pass3 F4: stack name and price at accessibility sizes instead of crowding one row.
            let labels = dynamicType.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 4))
            labels {
                if dynamicType.isAccessibilitySize { Text(product.displayTitle).type(.tileName) }
                else { Text(product.displayTitle).type(.tileName).lineLimit(2, reservesSpace: true) }
                if !dynamicType.isAccessibilitySize { Spacer(minLength: 4) }
                Text(Money.short(product.priceCents)).type(.body)
            }
            if let label = app.importedAvailabilityLabel(product) {
                Text(label).type(.caption, app.isImportedPaused(product) ? CB.pendingInk : CB.textSecondary)
            } else if !multipleVariants, !product.isImported, !product.variantLabel.isEmpty {
                Text(product.variantLabel).type(.caption, CB.textSecondary)
            }
            else {
                Text(" ").type(.caption).accessibilityHidden(true)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(product.displayTitle), \(Money.short(product.priceCents)) pesos\(q > 0 ? ", \(q) en el cobro" : "")")
        .sheet(isPresented: $showVariants) { ShopifyVariantSheet(product: product).environment(app) }
        .onAppear {
            if app.demo != nil && ScreenshotScenario.wants("woocommerce-variants") && product.id == "woo-43" { showVariants = true }
        }

    }
}

/// Product thumbnail. Photos are private (contract §4.1), so they load through `AppModel.photo(for:)`
/// (authenticated URLSession + per-user cache), never `AsyncImage(url:)`. While loading it shows the
/// neutral surface; if the photo can't be loaded it falls back to the product's icon.
struct ProductImage: View {
    let product: Product
    var size: CGFloat
    var fallbackSize: CGFloat? = nil
    @Environment(AppModel.self) private var app
    @State private var loaded: (key: String, image: UIImage)?
    @State private var failedKey: String?

    private var key: String { "\(product.id)|\(product.photoPath ?? "local")" }

    var body: some View {
        let image = loaded?.key == key ? loaded?.image : (product.hasPhoto ? app.cachedPhoto(for: product) : nil)
        Group {
            if product.hasPhoto, let image {
                Image(uiImage: image).resizable().scaledToFill()
                    .frame(width: size, height: size).clipShape(RoundedRectangle(cornerRadius: size * 0.25))
                    .transition(.opacity)
            } else if product.hasPhoto, failedKey != key {
                RoundedRectangle(cornerRadius: size * 0.25).fill(CB.surface)
                    .frame(width: size, height: size)
                    .accessibilityHidden(true)
            } else {
                // Icon (or fallback when a photo could not be loaded); half-size inside a photo-sized slot.
                Glyph(name: product.icon.assetName, size: fallbackSize ?? (product.hasPhoto ? size * 0.5 : size), color: CB.iconProduct)
                    .frame(width: size, height: size)
            }
        }
        .animation(.easeOut(duration: 0.18), value: loaded?.key)
        .task(id: key) {
            guard product.hasPhoto else { return }
            if let img = await app.photo(for: product) { loaded = (key, img); failedKey = nil }
            else if !Task.isCancelled { failedKey = key }
        }
    }
}

struct ProductRow<Trailing: View>: View {
    let product: Product
    let meta: String
    @ViewBuilder var trailing: Trailing
    var body: some View {
        HStack(spacing: 12) {
            ProductImage(product: product, size: product.hasPhoto ? 52 : 26)
                .frame(width: 52, height: 52)
                .background(RoundedRectangle(cornerRadius: 16).fill(CB.surface))
                .clipShape(RoundedRectangle(cornerRadius: 16))
            VStack(alignment: .leading, spacing: 6) {
                Text(product.name).type(.rowTitle)
                if !meta.isEmpty { Text(meta).type(.caption, CB.textTertiary) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(Money.short(product.priceCents)).type(.body).frame(minWidth: 42, alignment: .leading)
            trailing
        }
        .frame(minHeight: 72)
        .overlay(alignment: .bottom) { Rectangle().fill(CB.divider).frame(height: 1) }
        .contentShape(Rectangle())
    }
}

struct CreateProductRow: View {
    var title = "Crear nuevo producto"
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Text("+").type(.init(size: 24, lineHeight: 30, weight: .regular, trackingEm: 0, relativeTo: .title2))
                Text(title).type(.rowTitle)
                Spacer()
                Text("→").type(.buttonRegular)
            }
            .padding(.horizontal, 18)
            .frame(minHeight: 52)
        }
        .buttonStyle(StateButtonStyle(role: .secondary, radius: 28, base: CB.bg))
    }
}

struct EmailReminderCard: View {
    @Environment(AppModel.self) private var app
    @State private var sent = false
    @State private var sending = false
    @State private var error: String?
    var body: some View {
        ReminderCard {
            Text("Verifica tu correo").type(.bodyMedium)
            Text("Abre el enlace que enviamos a \(app.merchant?.email ?? "") para recibir avisos por email.")
                .type(.captionLong, CB.textSecondary)
            HStack(spacing: 0) {
                TextLink(title: sent ? "Enlace enviado" : "Reenviar enlace", token: .label, color: CB.ink,
                         loading: sending, loadingTitle: "Enviando…", leadingAligned: true) {
                    sending = true
                    Task {
                        defer { sending = false }
                        do { try await app.service?.resendEmailVerification(); sent = true; error = nil }
                        catch { self.error = error.localizedDescription }  // never "enviado" on failure
                    }
                }
                .disabled(sent)
                if app.emailChangeAvailable {
                    Text("·").type(.label)
                    TextLink(title: "Cambiar correo", token: .label, color: CB.ink) { app.sheet = .verifyEmail }
                }
            }
            ErrorText(text: error)
        }
    }
}

/// Caja activation banner (Paper p-7-2: 04, 08, 08a, 08b). 350 wide, radius 20, padding 16, gap 8; title 15/21 500,
/// body 14/20 #737373, last line 14/22 500. Only "not started" has an action; pending is never a "check again" button.
/// After a failed status read the cached banner stays and only its last line becomes a GET-only "Reintentar".
struct ActivationBannerView: View {
    @Environment(AppModel.self) private var app
    let banner: ActivationBanner

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).type(.bannerTitle)
            Text(message).type(.note, CB.textBanner).fixedSize(horizontal: false, vertical: true)
            lastLine
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(RoundedRectangle(cornerRadius: 20).fill(background))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("caja.banner.\(String(describing: banner))")
    }

    @ViewBuilder private var lastLine: some View {
        if app.activationFetchFailed {
            Button { Task { await app.retryActivationStatus() } } label: {
                HStack(spacing: 8) {
                    Text(banner == .statusUnavailable ? "Reintentar" : "No pudimos actualizar el estado · Reintentar").type(.bannerAction)
                    if app.activationRetrying { ProgressView().tint(CB.ink).controlSize(.small) }
                }
                .padding(.horizontal, 8)
                .frame(minHeight: 44, alignment: .leading)
            }
            .buttonStyle(StateButtonStyle(role: .text, radius: 14, loading: app.activationRetrying, scales: false))
            .padding(.leading, -8)
            .allowsHitTesting(!app.activationRetrying)
            .accessibilityHint("Vuelve a consultar el estado. No envía nada de nuevo.")
        } else if banner == .existingAccount {
            TextLink(title: "Ver estado →", leadingAligned: true) { app.showExistingPeyAccount() }
        } else if banner == .notStarted {
            Button { app.haptics.play(.selection); app.beginActivation() } label: {
                Text("Activar cobros →").type(.bannerAction).padding(.horizontal, 8).frame(minHeight: 44, alignment: .leading)
            }
            .buttonStyle(StateButtonStyle(role: .text, radius: 14, scales: false))
            .padding(.leading, -8)
            .accessibilityIdentifier("caja.activate")
        } else if banner == .needsReview, app.canCorrectBankAccount {
            Button { app.haptics.play(.selection); app.beginCorrection() } label: {
                Text("Corregir datos →").type(.bannerAction).padding(.horizontal, 8).frame(minHeight: 44, alignment: .leading)
            }
            .buttonStyle(StateButtonStyle(role: .text, radius: 14, scales: false))
            .padding(.leading, -8)
            .accessibilityIdentifier("caja.correct")
        } else if banner == .inReview || banner == .processing {
            Text("El estado se actualiza automáticamente.").type(.bannerAction)
        } else if banner == .confirming {
            Text("Puedes seguir preparando tus productos.").type(.note, CB.textBanner)
        }
        // 08b (and 08a without `recovery.canCorrect`): no action. No re-send; no support channel exists yet.
    }

    private var business: String { app.merchant?.businessName ?? "tu negocio" }

    private var title: String {
        switch banner {
        case .existingAccount: return "Cuenta en Pey por verificar"
        case .paymentsUnavailable: return "Cobros aún no disponibles"
        case .notStarted: return "Activa los cobros de \(business)"
        case .inReview: return "Activación en revisión"
        case .processing: return "Registro en proceso"
        case .confirming: return "Solicitud por confirmar"
        case .needsReview: return "Activación no completada"
        case .statusUnavailable: return "No pudimos consultar el estado"
        }
    }

    private var message: String {
        switch banner {
        case .existingAccount: return "Tu cuenta requiere una revisión asistida. No la registres otra vez."
        case .paymentsUnavailable: return "Tu cuenta está activa, pero los cobros todavía no están habilitados. Puedes preparar tus productos."
        case .notStarted: return "Puedes agregar productos. Para cobrar, primero activa tu cuenta."
        case .inReview, .processing:
            return "Sigue preparando tus productos. Los cobros estarán disponibles al aprobarse tu cuenta."
        case .confirming: return "No recibimos confirmación del registro. No la envíes de nuevo."
        case .needsReview:
            return app.canCorrectBankAccount ? "No pudimos completar la activación. Para continuar, registra una cuenta diferente."
                                             : "No pudimos completar la activación."
        case .statusUnavailable: return "Revisa tu conexión e inténtalo de nuevo."
        }
    }

    private var background: Color {
        switch banner {
        case .notStarted: return CB.benefitCircle   // Paper 04: #F5F5F5
        case .existingAccount, .paymentsUnavailable: return CB.fieldFill
        case .statusUnavailable: return CB.fieldFill // Paper 08c: #F7F7F7
        case .confirming: return CB.fieldFill       // Paper 08b: #F7F7F7
        case .inReview, .processing: return CB.pendingBg
        case .needsReview: return CB.errorBg
        }
    }
}

/// Cart tip chooser opened from the line above the charge pill. Reuses the p-9-0 tip components unchanged
/// (TipRow, TipBreakdownLines, CustomTipSheet); only where they appear in Caja changed.
struct CartTipSheet: View {
    @Binding var tip: TipSelection
    let subtotalCents: Int
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var showCustom = false
    @Environment(\.dynamicTypeSize) private var dynamicType

    var body: some View {
        let b = tip.breakdown(subtotalCents: subtotalCents)
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                // AX sizes: "Listo" sits on its own row so the title never splits "(opcional" / ")".
                let header = dynamicType.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0)) : AnyLayout(HStackLayout())
                header {
                    Text("Propina (opcional)").type(.navTitle).accessibilityAddTraits(.isHeader)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)
                        .layoutPriority(1)
                    Button { dismiss() } label: {
                        Text("Listo").type(.bodyMedium, CB.inkStrong).padding(.horizontal, 8).frame(minHeight: 44)
                    }
                    .buttonStyle(StateButtonStyle(role: .text, radius: 14, scales: false))
                    .padding(.trailing, -8)
                }
                TipRow(selection: $tip, onCustom: { showCustom = true }) { app.haptics.play(.selection) }
                TipBreakdownLines(subtotalCents: b.subtotalCents, tipCents: b.tipCents, totalCents: b.totalCents)
                if b.exceedsLimit { Text(TipCopy.limit).type(.label, CB.error) }
            }
            .padding(CB.gutter)
        }
        .background(CB.raised)
        .presentationBackground(CB.raised)
        // SE + accessibility sizes: medium cut off the Total line, so open full height there.
        .presentationDetents(dynamicType.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
        .sheet(isPresented: $showCustom) {
            CustomTipSheet(subtotalCents: subtotalCents, initial: tip.lastCustom) { tip.apply($0) }.environment(app)
        }
    }
}
