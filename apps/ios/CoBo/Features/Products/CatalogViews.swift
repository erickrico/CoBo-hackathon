import SwiftUI

/// Query-scoped results are separate from AppModel's retained product cache and cart.
@Observable @MainActor
final class CatalogResults {
    var products: [Product] = []
    var nextOffset: Int?
    var loading = false
    var error: String?
    private var revision = 0
    private var scope = CatalogQuery()

    func load(_ query: CatalogQuery, app: AppModel, more: Bool = false) async {
        #if DEBUG
        diagnosticApp = app
        #endif
        await load(query, more: more) { try await app.productPage($0) }
    }

    #if DEBUG
    @ObservationIgnored var diagnosticIsCaja = false
    @ObservationIgnored private weak var diagnosticApp: AppModel?
    private func diagnostic(_ event: CajaDiagnostics.Event, query: CatalogQuery, requestRevision: Int, error: Error? = nil) {
        guard diagnosticIsCaja, let app = diagnosticApp, let recorder = app.cajaDiagnostics else { return }
        recorder.sample(query: query, results: self, app: app)
        recorder.set(.requestRevision, requestRevision)
        recorder.set(.taskCancelled, Task.isCancelled ? 1 : 0)
        recorder.record(event, error: error.map(CajaDiagnostics.errorKind))
    }
    #endif

    func load(_ query: CatalogQuery, more: Bool = false,
              fetch: @MainActor (CatalogQuery) async throws -> CatalogPage) async {
        if more && loading { return }
        // A refresh of the visible scope keeps its last usable snapshot until replacement succeeds.
        // Changing a filter must still discard products from the previous scope.
        if !more {
            revision += 1
            if scope != query { products = []; nextOffset = nil }
            scope = query
        }
        let requestRevision = revision
        var request = scope
        if more { guard let nextOffset else { return }; request.offset = nextOffset }
        loading = true; error = nil
        #if DEBUG
        diagnostic(.queryStarted, query: request, requestRevision: requestRevision)
        #endif
        // SwiftUI cancels .task when a cover appears or its identity changes. Every exit, including
        // cancellation, must settle loading; an older request must never settle a newer one.
        defer { if requestRevision == revision { loading = false } }
        do {
            let page = try await fetch(request)
            #if DEBUG
            if requestRevision != revision { diagnostic(.queryStale, query: request, requestRevision: requestRevision) }
            else if Task.isCancelled { diagnostic(.queryCancelled, query: request, requestRevision: requestRevision) }
            #endif
            guard requestRevision == revision, !Task.isCancelled else { return }
            products = more ? CatalogCache.merging(page.products, into: products) : page.products
            nextOffset = page.nextOffset
            #if DEBUG
            diagnostic(.queryCompleted, query: request, requestRevision: requestRevision)
            #endif
        } catch {
            #if DEBUG
            diagnostic(requestRevision != revision ? .queryStale : Task.isCancelled || CajaDiagnostics.errorKind(error) == .cancellation ? .queryCancelled : .queryFailed,
                       query: request, requestRevision: requestRevision, error: error)
            #endif
            guard requestRevision == revision, !Task.isCancelled else { return }
            guard !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
            self.error = error.localizedDescription
        }
    }
}

struct ProductQuantityControls: View {
    let product: Product
    @Environment(AppModel.self) private var app
    var body: some View {
        let q = app.cart.quantity(of: product.id)
        HStack(spacing: 4) {
            if q > 0 {
                Button { app.removeFromCart(product) } label: {
                    Image(systemName: "minus").foregroundStyle(CB.inkStrong).frame(width: 44, height: 44)
                }
                .buttonStyle(StateButtonStyle(role: .secondary, radius: 22))
                .accessibilityLabel("Quitar uno de \(product.name)")
                .accessibilityHint(q == 1 ? "Quita este producto del cobro. Se conserva en tu catálogo." : "Reduce la cantidad del cobro.")
                .accessibilityIdentifier("quantity.minus.\(product.id)")
                Text("\(q)").type(.bodyMedium).monospacedDigit().frame(minWidth: 24)
                    .accessibilityLabel("\(q) en el cobro")
            }
            Button { app.addToCart(product) } label: {
                Image(systemName: "plus").foregroundStyle(q > 0 ? CB.onPrimary : CB.inkStrong).frame(width: 44, height: 44)
            }
            .buttonStyle(StateButtonStyle(role: q > 0 ? .primary : .secondary, radius: 22))
            .disabled(!app.canAddImported(product) || (product.stock.map { q >= $0 } ?? false))
            .accessibilityLabel("Agregar uno de \(product.name)")
            .accessibilityIdentifier("quantity.plus.\(product.id)")
        }
        .fixedSize(horizontal: true, vertical: false)
    }
}

struct CatalogProductRow: View {
    let product: Product
    @Environment(\.dynamicTypeSize) private var dynamicType
    var body: some View {
        let layout = dynamicType.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
            : AnyLayout(HStackLayout(spacing: 8))
        layout {
            ProductImage(product: product, size: 44).frame(width: 52, height: 52)
                .background(CB.surface, in: RoundedRectangle(cornerRadius: 16))
            VStack(alignment: .leading, spacing: 6) {
                Text(product.name).type(.rowTitle)
                Text(Money.short(product.priceCents)).type(.body, CB.textSecondary)
            }.frame(maxWidth: .infinity, alignment: .leading)
            ProductQuantityControls(product: product)
        }
        .padding(.vertical, 12)
        .overlay(alignment: .bottom) { Rectangle().fill(CB.divider).frame(height: 1) }
    }
}

struct CatalogResultsFooter: View {
    let results: CatalogResults
    let query: CatalogQuery
    @Environment(AppModel.self) private var app
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if results.loading { ProgressView("Cargando productos…").frame(minHeight: 44) }
            if let error = results.error {
                Text(error).type(.bodyLong, CB.textSecondary)
                TextLink(title: "Reintentar", leadingAligned: true) {
                    Task { await results.load(query, app: app, more: !results.products.isEmpty && results.nextOffset != nil) }
                }
            } else if results.nextOffset != nil {
                TextLink(title: "Cargar más productos", leadingAligned: true) {
                    Task { await results.load(query, app: app, more: true) }
                }.disabled(results.loading)
            } else if !results.loading && results.products.isEmpty {
                Text("No hay productos para esta búsqueda.").type(.bodyLong, CB.textSecondary)
            }
        }
    }
}

struct CategoryTile: View {
    let category: ProductCategory
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Glyph(name: category.icon.assetName, size: 44, color: CB.iconProduct)
                    Spacer()
                    Image(systemName: "chevron.right").frame(width: 44, height: 44)
                }
                .padding(12).frame(height: 94)
                .background(CB.surface, in: RoundedRectangle(cornerRadius: 20))
                Text(category.name).type(.tileName).fixedSize(horizontal: false, vertical: true)
                Text("Categoría · \(category.productCount) productos").type(.caption, CB.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(StateButtonStyle(role: .text, radius: 20, scales: false))
        .accessibilityLabel("Categoría \(category.name), \(category.productCount) productos")
        .accessibilityHint("Abre los productos de esta categoría")
        .accessibilityIdentifier("category.\(category.id)")
    }
}

struct CategoryDirectory: View {
    var selection: (ProductCategory?) -> Void
    var selectedId: String? = nil
    var picking = false
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var categories: [ProductCategory] = []
    @State private var nextOffset: Int?
    @State private var loading = false
    @State private var error: String?
    @State private var showCreate = false
    @State private var revision = 0
    @State private var draftId: String?
    @State private var draftCategory: ProductCategory?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    SearchField(text: $query, placeholder: "Buscar categoría")
                    if picking {
                        Button { showCreate = true } label: {
                            HStack(spacing: 12) {
                                Text("+").type(.init(size: 24, lineHeight: 30, weight: .regular, trackingEm: 0, relativeTo: .title2))
                                    .accessibilityHidden(true)
                                Text("Crear categoría").type(.rowTitle).fixedSize(horizontal: false, vertical: true)
                                Spacer()
                                Text("→").type(.buttonRegular).accessibilityHidden(true)
                            }
                            .padding(.horizontal, 18).padding(.vertical, 8)
                            .frame(minHeight: 52)
                        }
                        .buttonStyle(StateButtonStyle(role: .secondary, radius: 28, base: CB.bg))
                        .accessibilityIdentifier("category.create")
                    }
                    categoryRow(nil)
                    ForEach(categories) { category in categoryRow(category) }
                    if loading { ProgressView("Cargando categorías…") }
                    if let error {
                        ErrorText(text: error)
                        TextLink(title: "Reintentar", leadingAligned: true) { Task { await load(more: nextOffset != nil) } }
                    } else if nextOffset != nil {
                        TextLink(title: "Cargar más categorías", leadingAligned: true) { Task { await load(more: true) } }.disabled(loading)
                    }
                }.padding(CB.gutter)
            }
            .navigationTitle("Categorías").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancelar") { dismiss() } }
                if picking {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Listo") { selection(draftCategory); dismiss() }
                            .disabled(draftId != nil && draftCategory == nil)
                    }
                }
            }
            .onAppear {
                draftId = selectedId; draftCategory = app.categories.first { $0.id == selectedId }
                if ScreenshotScenario.wants("category-create") { showCreate = true }
            }
            .task(id: query) { await load(more: false) }
            .sheet(isPresented: $showCreate) {
                CategoryCreator { category in
                    draftCategory = category; draftId = category.id
                    categories = [category] + categories.filter { $0.id != category.id }
                }.environment(app)
            }
        }
        .presentationDragIndicator(.visible)
    }

    private func categoryRow(_ category: ProductCategory?) -> some View {
        Button {
            if picking { draftCategory = category; draftId = category?.id }
            else { selection(category); dismiss() }
        } label: {
            HStack(spacing: 12) {
                Glyph(name: (category?.icon ?? .box).assetName, size: 28, color: CB.iconProduct).frame(width: 44, height: 44)
                VStack(alignment: .leading, spacing: 4) {
                    Text(category?.name ?? "Sin categoría").type(.rowTitle)
                    Text("\(category?.productCount ?? app.uncategorizedCount) productos").type(.caption, CB.textSecondary)
                }.frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: picking && draftId == category?.id ? "checkmark" : "chevron.right").frame(width: 24)
            }.padding(.vertical, 8).frame(minHeight: 60)
        }.buttonStyle(StateButtonStyle(role: .text, radius: 16, scales: false))
    }

    private func load(more: Bool) async {
        guard let service = app.service as? any CategoryCatalogService else { return }
        if more && loading { return }
        if !more { revision += 1; nextOffset = nil; categories = [] }
        let current = revision; let q = query
        loading = true; error = nil
        do {
            let page = try await service.categoryPage(query: q, offset: more ? (nextOffset ?? 0) : 0)
            guard current == revision, !Task.isCancelled else { return }
            categories = more ? categories + page.categories.filter { c in !categories.contains { $0.id == c.id } } : page.categories
            nextOffset = page.nextOffset
            if draftCategory == nil { draftCategory = categories.first { $0.id == draftId } }
        } catch {
            guard current == revision, !Task.isCancelled else { return }
            self.error = error.localizedDescription
        }
        if current == revision { loading = false }
    }
}

/// Nueva categoría / Editar categoría. The top-right checkmark is the only save action; the keyboard's
/// primary "Listo" key runs the same guarded save, so neither can submit twice or submit an invalid name.
struct CategoryCreator: View {
    /// nil creates; an existing category is edited through `categories-upsert` with its id.
    var editing: ProductCategory? = nil
    var saved: (ProductCategory) -> Void
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var icon: ProductIcon = .bag
    @State private var saving = false
    @State private var error: String?
    @State private var loadedEditing = false
    @FocusState private var nameFocused: Bool

    /// Same rule as the server: whitespace collapses and the name keeps 1–80 characters.
    static func cleanName(_ raw: String) -> String { raw.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
    static func isValidName(_ raw: String) -> Bool { let clean = cleanName(raw); return !clean.isEmpty && clean.count <= 80 }

    private var canSave: Bool { !saving && Self.isValidName(name) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    // Same look as BorderedField, plus a focus binding (the keyboard's primary Done/Listo saves).
                    VStack(alignment: .leading, spacing: 9) {
                        FieldLabel(text: "Nombre de categoría")
                        TextField("", text: $name)
                            .type(.input)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .onSubmit { save() }
                            .focused($nameFocused)
                            .padding(.horizontal, 16)
                            .frame(minHeight: 54)
                            .background(RoundedRectangle(cornerRadius: 16).stroke(CB.outline, lineWidth: 1))
                            .accessibilityLabel("Nombre de categoría")
                            .accessibilityIdentifier("category.name")
                    }
                    Text("Ícono de categoría").type(.section)
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 64))], spacing: 12) {
                        ForEach(ProductIcon.pickerCategories.flatMap(\.icons)) { item in
                            Button { icon = item } label: {
                                Glyph(name: item.assetName, size: 32, color: CB.iconProduct)
                                    .frame(maxWidth: .infinity, minHeight: 64)
                                    .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(icon == item ? CB.accent : .clear, lineWidth: 2))
                            }.buttonStyle(StateButtonStyle(role: .tile, radius: 16))
                                .accessibilityLabel(item.categoryAndName)
                                .accessibilityAddTraits(icon == item ? .isSelected : [])
                        }
                    }
                    if editing == nil {
                        Text("La categoría se guarda en tu catálogo aunque después canceles el producto.").type(.bodyLong, CB.textSecondary)
                    }
                    ErrorText(text: error)
                }.padding(CB.gutter).disabled(saving)
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(editing == nil ? "Nueva categoría" : "Editar categoría").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancelar") { dismiss() }.disabled(saving) }
                if #available(iOS 26.0, *) {
                    ToolbarItem(placement: .confirmationAction) { saveAction }.sharedBackgroundVisibility(.hidden)
                } else {
                    ToolbarItem(placement: .confirmationAction) { saveAction }
                }
            }
            .onAppear {
                guard !loadedEditing else { return }
                loadedEditing = true
                if let editing { name = editing.name; icon = editing.icon }
                #if DEBUG
                if ScreenshotScenario.wants("category-create-filled") {
                    name = "Carros"
                    if ScreenshotScenario.wantsKeyboard { nameFocused = true }
                }
                #endif
            }
        }.interactiveDismissDisabled(saving)
    }

    /// Enabled: accent circle with an onAccent check (clearly actionable). Disabled: neutral fill and ink.
    @ViewBuilder private var saveAction: some View {
        if saving {
            ProgressView().frame(width: 44, height: 44)
                .accessibilityLabel(editing == nil ? "Creando categoría" : "Guardando categoría")
        } else {
            Button { save() } label: {
                Image(systemName: "checkmark")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(canSave ? CB.onAccent : CB.disabledInk)
                    .frame(width: 38, height: 38)
                    .background(Circle().fill(canSave ? CB.accent : CB.fieldFill))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!canSave)
            .accessibilityLabel(editing == nil ? "Crear categoría" : "Guardar categoría")
            .accessibilityIdentifier("category.save")
        }
    }

    private func save() {
        guard canSave, let service = app.service as? any CategoryCatalogService else { return }
        saving = true; error = nil
        Task {
            defer { saving = false }
            do {
                let category = try await service.saveCategory(id: editing?.id, name: Self.cleanName(name), icon: icon)
                await app.loadCategories(); saved(category); dismiss()
            } catch {
                self.error = error.localizedDescription
                app.haptics.play(.error)
            }
        }
    }
}

// MARK: Inventario › Categorías › detalle

/// One category: its name/icon, its products (each opens the product editor) and a visible "Editar" for the
/// category editor. "Agregar producto" opens the normal product creation with this category preselected.
struct CategoryDetailView: View {
    let categoryId: String
    @Environment(AppModel.self) private var app
    @State private var results = CatalogResults()
    @State private var editing: ProductCategory?

    private var category: ProductCategory? { app.categories.first { $0.id == categoryId } }
    private var query: CatalogQuery { CatalogQuery(categoryId: categoryId) }
    private var empty: Bool {
        results.products.isEmpty && !results.loading && results.error == nil && results.nextOffset == nil
    }

    var body: some View {
        VStack(spacing: 0) {
            PushedHeader(title: category?.name ?? "Categoría") {
                app.mainPath = MainDestination.popping(.categoryDetail(categoryId), from: app.mainPath)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let category { summary(category) }
                    else if !app.categoriesAvailable || app.categoryError != nil {
                        Text("No pudimos cargar esta categoría.").type(.bodyLong, CB.textSecondary)
                        TextLink(title: "Reintentar", leadingAligned: true) { Task { await reload() } }
                    }
                    CreateProductRow(title: "Agregar producto") { app.mainPath.append(.newProduct(categoryId: categoryId)) }
                        .accessibilityIdentifier("categoryDetail.addProduct")
                    if empty {
                        InventoryEmptyState(glyph: (category?.icon ?? .box).assetName, title: "Aún no hay productos aquí",
                                            message: "Agrega un producto en esta categoría o asígnala desde la edición de un producto.")
                    } else {
                        VStack(spacing: 0) {
                            ForEach(results.products) { p in
                                Button { app.mainPath.append(.productEditor(p.id)) } label: {
                                    ProductRow(product: p, meta: p.quickAccess ? "En acceso rápido" : (p.stock.map { "\($0) disponibles" } ?? "")) {
                                        Image(systemName: "chevron.right").foregroundStyle(CB.textSecondary).frame(width: 24)
                                    }
                                }
                                .buttonStyle(StateButtonStyle(role: .text, radius: 16, scales: false))
                                .accessibilityHint("Edita el producto")
                            }
                        }
                        CatalogResultsFooter(results: results, query: query)
                    }
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 16)
                .padding(.bottom, 24)
            }
        }
        .task { await reload() }
        .onChange(of: app.mainPath) { _, path in
            // Back from the product editor: membership, names and prices may have changed.
            if path.last == .categoryDetail(categoryId) { Task { await reload() } }
        }
        .sheet(item: $editing) { category in
            CategoryCreator(editing: category) { _ in }.environment(app) // saving reloads app.categories
        }
    }

    private func summary(_ category: ProductCategory) -> some View {
        HStack(spacing: 14) {
            Glyph(name: category.icon.assetName, size: 30, color: CB.iconProduct)
                .frame(width: 60, height: 60)
                .background(RoundedRectangle(cornerRadius: 18).fill(CB.surface))
            VStack(alignment: .leading, spacing: 4) {
                Text(category.name).type(.titleS).fixedSize(horizontal: false, vertical: true)
                Text("\(category.productCount) \(category.productCount == 1 ? "producto" : "productos")")
                    .type(.caption, CB.textSecondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button { editing = category } label: {
                Text("Editar").type(.button).padding(.horizontal, 16).frame(minHeight: 44)
            }
            .buttonStyle(StateButtonStyle(role: .secondary, radius: 22, scales: false))
            .accessibilityHint("Cambia el nombre o el ícono de la categoría")
            .accessibilityIdentifier("categoryDetail.edit")
        }
        .accessibilityElement(children: .contain)
    }

    private func reload() async {
        async let products: Void = results.load(query, app: app)
        async let categories: Void = app.loadCategories()
        _ = await (products, categories)
    }
}
