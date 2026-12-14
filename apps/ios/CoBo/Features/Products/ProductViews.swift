import SwiftUI
import PhotosUI

extension MainDestination {
    /// Pops `screen` only while it is still on top. An async save that finishes after the user already left (back
    /// button, swipe) must not pop another screen, or crash on an empty path.
    static func popping(_ screen: MainDestination, from path: [MainDestination]) -> [MainDestination] {
        path.last == screen ? Array(path.dropLast()) : path
    }
}

// MARK: 05 · Inventario (Productos | Categorías)

enum InventorySegment: String, CaseIterable { case products = "Productos", categories = "Categorías" }

/// The Caja box button opens the whole catalog: every product (edit, create, choose quick-access favorites) and
/// every category (create, rename/re-icon through `categories-upsert`). Quick access is one property of a product,
/// not the screen's frame. List checkboxes select products for the bulk actions.
struct InventoryView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var segment: InventorySegment = .products
    // Productos
    @State private var query = ""
    @State private var catalogResults = CatalogResults()
    // Categorías
    @State private var categoryQuery = ""
    @State private var categories: [ProductCategory] = []
    @State private var categoryNextOffset: Int?
    @State private var categoriesLoading = false
    @State private var categoriesLoaded = false
    @State private var categoryError: String?
    @State private var categoryRevision = 0
    @State private var showNewCategory = false
    @State private var editingCategory: ProductCategory?
    // Drag reorder (full unfiltered list only)
    @State private var orderBeforeDrag: [ProductCategory]?
    @State private var reordering = false
    @State private var reorderError: String?
    // Bulk actions (Seleccionar)
    @State private var selecting = false
    @State private var bulkSelected: Set<String> = []
    @State private var bulkBusy = false
    @State private var bulkMessage: String?
    @State private var showMove = false
    @State private var confirmDelete = false
    @State private var showHidden = false
    @State private var hiddenResults = CatalogResults()

    /// Inventario lists what Caja shows; hidden products live in "Productos ocultos".
    private var productQuery: CatalogQuery { CatalogQuery(query: query.trimmingCharacters(in: .whitespacesAndNewlines), hidden: false) }
    private static let hiddenQuery = CatalogQuery(limit: 50, hidden: true)
    /// The server reports visibility (contract v0.8). Older servers ignore `hidden`, so hiding stays off there.
    private var hideSupported: Bool {
        app.categoriesAvailable && !catalogResults.products.isEmpty && catalogResults.products.allSatisfy { $0.hidden != nil }
    }
    private var categoryService: (any CategoryCatalogService)? { app.service as? any CategoryCatalogService }

    private var list: [Product] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        if app.categoriesAvailable { return catalogResults.products }
        return app.products.filter { q.isEmpty || $0.name.lowercased().contains(q) }
    }

    var body: some View {
        VStack(spacing: 0) {
            PushedHeader(title: "Inventario",
                         swipeBack: SwipeBackRule.quickAccess(saving: bulkBusy, selectedCount: bulkSelected.count)) {
                app.mainPath.removeAll()
            }
                .disabled(bulkBusy)
            Segmented(options: InventorySegment.allCases, selection: $segment, title: \.rawValue) {
                app.haptics.play(.selection)
            }
            .disabled(bulkBusy)
            .padding(.horizontal, CB.gutter)
            .padding(.top, 8)
            .accessibilityIdentifier("inventory.segment")
            if segment == .categories {
                // A native List: the system long-press reorder (lift, live gap, autoscroll, cancel) via onMove.
                List {
                    categoriesPane
                        .listRowInsets(EdgeInsets(top: 10, leading: CB.gutter, bottom: 10, trailing: CB.gutter))
                        .listRowSeparator(.hidden)
                        .listRowBackground(CB.bg)
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .background(CB.bg)
                .contentMargins(.top, 6, for: .scrollContent)
                .scrollDismissesKeyboard(.immediately)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 20) { productsPane }
                        .padding(.horizontal, CB.gutter)
                        .padding(.top, 16)
                        .padding(.bottom, 24)
                }
                .scrollDismissesKeyboard(.immediately)
            }
        }
        .task(id: productQuery) { await catalogResults.load(productQuery, app: app) }
        .task(id: categoryQuery) { await loadCategories(more: false) }
        .onChange(of: app.mainPath) { _, path in
            // Back from a product editor or category detail: edits and membership changes show here.
            guard path.last == .quickAccess else { return }
            Task { await catalogResults.load(productQuery, app: app); await loadCategories(more: false) }
        }
        .onAppear {
            if ScreenshotScenario.wants("category-inventory-categories") { segment = .categories }
            if ScreenshotScenario.wants("category-inventory-select") { selecting = true }
            if ScreenshotScenario.wants("category-create-filled") { segment = .categories; showNewCategory = true }
        }
        .sheet(isPresented: $showNewCategory) {
            CategoryCreator { _ in Task { await reloadAfterCategoryChange() } }.environment(app)
        }
        .sheet(item: $editingCategory) { category in
            CategoryCreator(editing: category) { _ in Task { await reloadAfterCategoryChange() } }.environment(app)
        }
        .sheet(isPresented: $showMove) {
            // Same picker as the product editor: "Sin categoría" first, then the merchant order; "Listo" applies.
            CategoryDirectory(selection: { category in runBulk(.move(category?.id)) }, picking: true).environment(app)
        }
        .sheet(isPresented: $showHidden, onDismiss: { Task { await reloadProducts() } }) {
            HiddenProductsSheet(results: hiddenResults, query: Self.hiddenQuery).environment(app)
        }
        .confirmationDialog(deleteTitle, isPresented: $confirmDelete, titleVisibility: .visible) {
            Button(deleteTitle, role: .destructive) { runBulk(.delete) }
            Button("Cancelar", role: .cancel) {}
        } message: {
            Text("Se quitan de tu inventario y de Caja. Tus ventas anteriores no cambian.")
        }
        .task { await hiddenResults.load(Self.hiddenQuery, app: app) }
        .bottomCTA {
            if segment == .products, selecting { bulkBar }
        }
    }

    // MARK: Productos

    @ViewBuilder private var productsPane: some View {
        SearchField(text: $query, placeholder: "Buscar producto")
        if !app.categoriesAvailable { Text("Solo productos guardados en este dispositivo").type(.caption, CB.textSecondary) }
        if !productsEmpty { selectionToolbar }
        if !selecting {
            CreateProductRow { app.mainPath.append(.productEditor(nil)) }
                .disabled(bulkBusy)
                .accessibilityIdentifier("inventory.createProduct")
        }
        if productsEmpty {
            InventoryEmptyState(glyph: "icon-product-merch-box", title: "Aún no tienes productos",
                                message: "Crea tu primer producto para venderlo desde Caja. Puedes marcarlo para acceso rápido.")
        } else {
            VStack(spacing: 0) {
                ForEach(list) { p in productRow(p) }
            }
            if app.categoriesAvailable {
                CatalogResultsFooter(results: catalogResults, query: productQuery)
            } else if list.isEmpty {
                Text("No hay productos para esta búsqueda.").type(.bodyLong, CB.textSecondary)
            }
        }
    }

    /// No products at all (not a search miss, not a failed or pending load).
    private var productsEmpty: Bool {
        guard productQuery.query.isEmpty else { return false }
        if app.categoriesAvailable {
            return catalogResults.products.isEmpty && !catalogResults.loading && catalogResults.error == nil
                && catalogResults.nextOffset == nil && app.catalogLoaded
        }
        return app.products.isEmpty && app.catalogLoaded
    }

    private func productRow(_ p: Product) -> some View {
        let already = p.quickAccess
        let on = bulkSelected.contains(p.id)
        return HStack(spacing: 4) {
            Button { app.mainPath.append(.productEditor(p.id)) } label: {
                HStack(spacing: 12) {
                    ProductImage(product: p, size: p.hasPhoto ? 52 : 26)
                        .frame(width: 52, height: 52)
                        .background(RoundedRectangle(cornerRadius: 16).fill(CB.surface))
                        .clipShape(RoundedRectangle(cornerRadius: 16))
                    VStack(alignment: .leading, spacing: 6) {
                        Text(p.name).type(.rowTitle)
                        let meta = selecting ? categoryName(p.categoryId) : already ? "En acceso rápido" : (p.stock.map { "\($0) disponibles" } ?? "")
                        if !meta.isEmpty { Text(meta).type(.caption, CB.textTertiary) }
                        if !p.variantLabel.isEmpty { Text(p.variantLabel).type(.caption, CB.textSecondary) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Text(Money.short(p.priceCents)).type(.body).frame(minWidth: 42, alignment: .leading)
                }
                .frame(minHeight: 72)
                .contentShape(Rectangle())
            }
            .buttonStyle(StateButtonStyle(role: .text, radius: 16, scales: false))
            .accessibilityHint("Edita el producto")
            .accessibilityIdentifier("inventory.product.\(p.id)")
            // The list checkbox always means selection, independently of quick-access status.
            Button {
                selecting = true; bulkMessage = nil
                if on { bulkSelected.remove(p.id) } else { bulkSelected.insert(p.id) }
                app.haptics.play(.selection)
            } label: {
                ZStack {
                    RoundedRectangle(cornerRadius: 8).fill(on ? CB.accent : CB.bg)
                    // 1.5 pt ink stroke like the consent box (Paper 7DH: #DDDDDD failed 3:1).
                    RoundedRectangle(cornerRadius: 8).strokeBorder(on ? CB.accent : CB.inkStrong,
                                                                   lineWidth: on ? 1 : 1.5)
                    if on { Text("✓").type(.buttonRegular, CB.onAccent) }
                }
                .frame(width: 26, height: 26)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(StateButtonStyle(role: .text, radius: 14, scales: false))
            .accessibilityLabel("\(on ? "Deseleccionar" : "Seleccionar") \(p.name), \(categoryName(p.categoryId))")
            .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
            .accessibilityIdentifier("inventory.select.\(p.id)")
            .disabled(p.isImported)
        }
        .disabled(bulkBusy)
        .overlay(alignment: .bottom) { Rectangle().fill(CB.divider).frame(height: 1) }
    }

    // MARK: Seleccionar · acciones en lote

    enum BulkAction: Equatable { case quickAccess, move(String?), hide, delete }

    private var deleteTitle: String {
        let n = bulkSelected.count
        return n == 1 ? "¿Eliminar 1 producto?" : "¿Eliminar \(n) productos?"
    }

    /// Normal: "Productos ocultos · n" (only when there are some) and "Seleccionar". Selecting: Cancelar · count · Todos.
    @ViewBuilder private var selectionToolbar: some View {
        HStack(spacing: 8) {
            if selecting {
                Button("Cancelar") { selecting = false; bulkSelected = []; bulkMessage = nil }
                    .disabled(bulkBusy)
                Spacer()
                Text(bulkSelected.count == 1 ? "1 seleccionado" : "\(bulkSelected.count) seleccionados")
                    .type(.label, CB.textSecondary).monospacedDigit()
                    .accessibilityIdentifier("inventory.selectedCount")
                Spacer()
                let all = Set(list.filter { !$0.isImported }.map(\.id))
                Button(bulkSelected.isSuperset(of: all) ? "Ninguno" : "Todos") {
                    bulkSelected = bulkSelected.isSuperset(of: all) ? [] : all
                    app.haptics.play(.selection)
                }
                .disabled(bulkBusy || list.isEmpty)
            } else {
                if hideSupported, !hiddenResults.products.isEmpty {
                    let n = hiddenResults.products.count
                    Button("Productos ocultos · \(hiddenResults.nextOffset == nil ? "\(n)" : "\(n)+")") { showHidden = true }
                        .accessibilityIdentifier("inventory.hiddenProducts")
                }
                Spacer()
                Button("Seleccionar") {
                    selecting = true; bulkMessage = nil
                    app.haptics.play(.selection)
                }
                .disabled(bulkBusy)
                .accessibilityIdentifier("inventory.select")
            }
        }
        .type(.bodyMedium, CB.inkStrong)
        .buttonStyle(StateButtonStyle(role: .text, radius: 14, scales: false))
        .frame(minHeight: 44)
    }

    private func categoryName(_ id: String?) -> String {
        guard let id else { return "Sin categoría" }
        return app.categories.first { $0.id == id }?.name ?? "Categoría"
    }

    /// Quick access plus catalog actions; partial failures remain selected for retry.
    @ViewBuilder private var bulkBar: some View {
        if let bulkMessage { Text(bulkMessage).type(.label, CB.textSecondary).frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("inventory.bulkMessage") }
        PrimaryButton(title: "Agregar a acceso rápido", enabled: !bulkSelected.isEmpty && !bulkBusy) {
            runBulk(.quickAccess)
        }
        .accessibilityIdentifier("inventory.bulk.quickAccess")
        if categoryService != nil {
            HStack(spacing: 8) {
                bulkButton("Mover", glyph: "folder", id: "move") { showMove = true }
                if hideSupported { bulkButton("Ocultar", glyph: "eye.slash", id: "hide") { runBulk(.hide) } }
                bulkButton("Eliminar", glyph: "trash", id: "delete", destructive: true) { confirmDelete = true }
            }
            .disabled(bulkSelected.isEmpty || bulkBusy)
        }
        if bulkBusy { ProgressView("Aplicando…").frame(minHeight: 24) }
    }

    private func bulkButton(_ title: String, glyph: String, id: String, destructive: Bool = false,
                            action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Image(systemName: glyph).font(.system(size: 18))
                Text(title).type(.label)
            }
            .foregroundStyle(bulkSelected.isEmpty ? CB.disabledInk : (destructive ? CB.error : CB.inkStrong))
            .frame(maxWidth: .infinity, minHeight: 56)
        }
        .buttonStyle(StateButtonStyle(role: .secondary, radius: 18, scales: false))
        .accessibilityIdentifier("inventory.bulk.\(id)")
    }

    /// One call per product through the existing quick-access / upsert / archive routes, so ownership is
    /// enforced by the server for each. Failures stay selected and are counted in the message.
    private func runBulk(_ action: BulkAction) {
        guard !bulkBusy, app.service != nil, action == .quickAccess || categoryService != nil else { return }
        let targets = list.filter { bulkSelected.contains($0.id) }
        guard !targets.isEmpty else { return }
        bulkBusy = true; bulkMessage = nil
        Task {
            var failed: [String: String] = [:]
            for p in targets {
                do {
                    guard !p.isImported else { throw ServiceError.validation("Este producto se administra en tu tienda en línea.") }
                    switch action {
                    case .quickAccess:
                        try await app.addToQuickAccess([p.id])
                    case .move(let categoryId):
                        guard let service = categoryService else { throw ServiceError.notConfigured("Categorías no disponibles.") }
                        var d = ProductDraft(p); d.categoryId = categoryId; d.categoryChanged = true
                        app.mergeProducts([try await service.saveProduct(id: p.id, d)])
                    case .hide:
                        guard let service = categoryService else { throw ServiceError.notConfigured("Categorías no disponibles.") }
                        var d = ProductDraft(p); d.hidden = true
                        app.mergeProducts([try await service.saveProduct(id: p.id, d)])
                    case .delete:
                        guard let service = categoryService else { throw ServiceError.notConfigured("Categorías no disponibles.") }
                        try await service.archiveProduct(id: p.id)
                        app.products.removeAll { $0.id == p.id }
                        app.removeFromCart(p, all: true)
                    }
                } catch { failed[p.id] = error.localizedDescription }
            }
            let done = targets.count - failed.count
            let (one, many): (String, String)
            switch action {
            case .quickAccess: (one, many) = ("agregó", "agregaron")
            case .move: (one, many) = ("movió", "movieron")
            case .hide: (one, many) = ("ocultó", "ocultaron")
            case .delete: (one, many) = ("eliminó", "eliminaron")
            }
            let suffix = action == .quickAccess ? " a acceso rápido" : ""
            let verb = done == 1 ? one : many
            if failed.isEmpty {
                bulkMessage = done == 1 ? "Se \(one) 1 producto\(suffix)." : "Se \(many) \(done) productos\(suffix)."
                bulkSelected = []
                app.haptics.play(.selection)
            } else {
                bulkMessage = "Se \(verb) \(done) de \(targets.count). \(failed.count) no se pudo: \(failed.values.first ?? "")"
                bulkSelected = Set(failed.keys) // only the failures stay selected for a retry
                app.haptics.play(.error)
            }
            await reloadProducts()
            bulkBusy = false
            await app.loadCategories() // counts per category changed
        }
    }

    private func reloadProducts() async {
        await catalogResults.load(productQuery, app: app)
        await hiddenResults.load(Self.hiddenQuery, app: app)
    }

    // MARK: Categorías

    @ViewBuilder private var categoriesPane: some View {
        if categoryService == nil {
            InventoryEmptyState(glyph: ProductIcon.box.assetName, title: "Categorías no disponibles",
                                message: "Este servidor todavía no permite categorías. Tus productos siguen disponibles.")
        } else {
            SearchField(text: $categoryQuery, placeholder: "Buscar categoría")
            CreateProductRow(title: "Crear categoría") { showNewCategory = true }
                .accessibilityIdentifier("inventory.createCategory")
            if categoriesLoaded, categories.isEmpty, categoryError == nil, !categoriesLoading {
                if categoryQuery.trimmingCharacters(in: .whitespaces).isEmpty {
                    InventoryEmptyState(glyph: ProductIcon.box.assetName, title: "Aún no tienes categorías",
                                        message: "Crea categorías para ordenar tus productos y filtrarlos en Caja.")
                } else {
                    Text("No hay categorías para esta búsqueda.").type(.bodyLong, CB.textSecondary)
                }
            }
            if let reorderError { ErrorText(text: reorderError) }
            ForEach(categories) { category in
                categoryRow(category)
                    .listRowInsets(EdgeInsets(top: 0, leading: CB.gutter, bottom: 0, trailing: CB.gutter))
                    .accessibilityAction(named: "Mover arriba") { moveCategory(category, by: -1) }
                    .accessibilityAction(named: "Mover abajo") { moveCategory(category, by: 1) }
            }
            .onMove(perform: canReorder ? moveCategories : nil)
            if categoriesLoading || reordering { ProgressView(reordering ? "Guardando orden…" : "Cargando categorías…").frame(minHeight: 44) }
            if let categoryError {
                Text(categoryError).type(.bodyLong, CB.textSecondary)
                TextLink(title: "Reintentar", leadingAligned: true) {
                    Task { await loadCategories(more: !categories.isEmpty && categoryNextOffset != nil) }
                }
            } else if categoryNextOffset != nil {
                TextLink(title: "Cargar más categorías", leadingAligned: true) { Task { await loadCategories(more: true) } }
                    .disabled(categoriesLoading)
            }
        }
    }

    private func categoryRow(_ category: ProductCategory) -> some View {
        Button { app.mainPath.append(.categoryDetail(category.id)) } label: {
            HStack(spacing: 12) {
                if canReorder {
                    Image(systemName: "line.3.horizontal")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CB.textSecondary)
                        .frame(width: 16)
                        .accessibilityHidden(true)
                }
                Glyph(name: category.icon.assetName, size: 26, color: CB.iconProduct)
                    .frame(width: 52, height: 52)
                    .background(RoundedRectangle(cornerRadius: 16).fill(CB.surface))
                VStack(alignment: .leading, spacing: 6) {
                    Text(category.name).type(.rowTitle)
                    Text("\(category.productCount) \(category.productCount == 1 ? "producto" : "productos")")
                        .type(.caption, CB.textTertiary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "chevron.right").foregroundStyle(CB.textSecondary).frame(width: 24)
            }
            .frame(minHeight: 72)
            .contentShape(Rectangle())
        }
        .buttonStyle(StateButtonStyle(role: .text, radius: 16, scales: false))
        .overlay(alignment: .bottom) { Rectangle().fill(CB.divider).frame(height: 1) }
        .accessibilityLabel("Categoría \(category.name), \(category.productCount) productos")
        .accessibilityHint("Abre la categoría con sus productos")
        .accessibilityIdentifier("inventory.category.\(category.id)")
    }

    private func loadCategories(more: Bool) async {
        guard let service = categoryService else { return }
        if more && categoriesLoading { return }
        if !more { categoryRevision += 1; categoryNextOffset = nil; categories = [] }
        let current = categoryRevision; let q = categoryQuery.trimmingCharacters(in: .whitespaces)
        categoriesLoading = true; categoryError = nil
        do {
            let page = try await service.categoryPage(query: q, offset: more ? (categoryNextOffset ?? 0) : 0)
            guard current == categoryRevision, !Task.isCancelled else { return }
            categories = more ? categories + page.categories.filter { c in !categories.contains { $0.id == c.id } } : page.categories
            categoryNextOffset = page.nextOffset
            categoriesLoaded = true
        } catch {
            guard current == categoryRevision, !Task.isCancelled else { return }
            categoryError = "No pudimos cargar las categorías. Intenta de nuevo."
        }
        if current == categoryRevision { categoriesLoading = false }
    }

    /// Every category carries a server order, and the list shown is the whole unfiltered list.
    private var orderSupported: Bool { categories.allSatisfy { $0.sortOrder != nil } }
    private var canReorder: Bool {
        orderSupported && categories.count > 1 && !reordering && !categoriesLoading && categoryError == nil
            && categoryNextOffset == nil && categoryQuery.trimmingCharacters(in: .whitespaces).isEmpty
    }

    /// System reorder: the List already animated the move; save it (or put it back on failure).
    private func moveCategories(from: IndexSet, to: Int) {
        guard canReorder else { return }
        orderBeforeDrag = categories
        categories.move(fromOffsets: from, toOffset: to)
        finishCategoryDrag()
    }

    /// VoiceOver alternative to dragging: one step, saved like a drop.
    private func moveCategory(_ category: ProductCategory, by step: Int) {
        guard canReorder, let i = categories.firstIndex(of: category) else { return }
        let j = i + step
        guard categories.indices.contains(j) else { return }
        orderBeforeDrag = categories
        categories.swapAt(i, j)
        finishCategoryDrag()
    }

    private func finishCategoryDrag() {
        guard let before = orderBeforeDrag else { return }
        orderBeforeDrag = nil
        let ids = categories.map(\.id)
        guard ids != before.map(\.id), let service = categoryService else { return }
        app.haptics.play(.selection) // drop
        reordering = true; reorderError = nil
        Task {
            defer { reordering = false }
            do {
                let saved = try await service.reorderCategories(ids: ids)
                if saved.map(\.id) == ids { categories = saved } else { await loadCategories(more: false) }
                await app.loadCategories() // Caja's chips follow the same order
            } catch {
                categories = before // never show an order that was not saved
                reorderError = "No se guardó el orden. \(error.localizedDescription)"
                app.haptics.play(.error)
            }
        }
    }

    private func reloadAfterCategoryChange() async {
        await loadCategories(more: false)
    }
}

/// Honest empty state for Inventario: says what is missing, no invented data or promises.
struct InventoryEmptyState: View {
    let glyph: String
    let title: String
    let message: String
    var body: some View {
        VStack(spacing: 14) {
            Glyph(name: glyph, size: 32, color: CB.textSecondary)
                .frame(width: 72, height: 72)
                .background(RoundedRectangle(cornerRadius: 22).fill(CB.fieldFill))
            Text(title).type(.section).multilineTextAlignment(.center)
            Text(message).type(.bodyLong, CB.textSecondary).multilineTextAlignment(.center).frame(maxWidth: 290)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 32)
        .accessibilityElement(children: .combine)
    }
}

// MARK: 06 · Nuevo producto

struct ProductEditorView: View {
    let productId: String?
    /// New product opened from a category detail: that category starts selected (still changeable).
    var presetCategoryId: String? = nil
    private var destination: MainDestination {
        if productId == nil, let presetCategoryId { return .newProduct(categoryId: presetCategoryId) }
        return .productEditor(productId)
    }
    @Environment(AppModel.self) private var app
    @State private var draft = ProductDraft()
    /// The draft as loaded; any difference is an unsaved edit that an edge swipe must not discard.
    @State private var baseline = ProductDraft()
    @State private var loaded = false
    @State private var saving = false
    @State private var error: String?
    @State private var showImagePicker = false
    @State private var showErrors = false
    /// Set after the first successful save, so retrying a failed photo never creates a second product.
    @State private var savedId: String?
    /// The photo shown in the editor: the product's current photo, or the newly picked one.
    @State private var shownPhoto: UIImage?
    @State private var loadingExisting = false
    @State private var photoProgress: Double?
    @State private var photoError: String?
    @State private var showCategoryPicker = false

    private var existing: Product? {
        guard let id = savedId ?? productId else { return nil }
        return app.products.first { $0.id == id }
    }
    private var hasPhoto: Bool { shownPhoto != nil || (loadingExisting && draft.photoChange == .keep) }

    var body: some View {
        VStack(spacing: 0) {
            PushedHeader(title: productId == nil ? "Nuevo producto" : "Editar producto",
                         swipeBack: SwipeBackRule.productEditor(saving: saving, dirty: draft != baseline,
                                                                photoPending: photoError != nil || photoProgress != nil)) { close() }
                .disabled(saving) // no leaving mid-save; the result decides where to go
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 12) {
                        imageRow
                        photoStatus
                    }
                    BorderedField(label: "Nombre", text: $draft.name, error: showErrors && draft.name.trimmingCharacters(in: .whitespaces).isEmpty ? "Escribe el nombre." : nil)
                    BorderedField(label: "Precio de venta", text: $draft.priceText, placeholder: "$0.00 MXN", keyboard: .decimalPad,
                                  error: showErrors && (draft.priceCents ?? 0) <= 0 ? "Escribe un precio mayor a $0." : nil)
                    BorderedField(label: "Existencias · opcional", text: $draft.stockText, keyboard: .numberPad)
                    DisclosureGroup("Talla y color · opcional") {
                        VStack(alignment: .leading, spacing: 16) {
                            BorderedField(label: "Talla", text: $draft.size, placeholder: "Ej. M, 28 o única",
                                          error: showErrors ? draft.sizeError : nil)
                                .accessibilityIdentifier("product.size")
                            BorderedField(label: "Color", text: $draft.color, placeholder: "Ej. Azul",
                                          error: showErrors ? draft.colorError : nil)
                                .accessibilityIdentifier("product.color")
                            Text("El precio y las existencias pertenecen a este producto. Crea productos separados para tallas o colores con existencias diferentes.")
                                .type(.fine, CB.textSecondary)
                        }.padding(.top, 12)
                    }.type(.bodyMedium).tint(CB.inkStrong)
                    if app.categoriesAvailable {
                        Button { showCategoryPicker = true } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text("Categoría").type(.label, CB.textSecondary)
                                    Text(draft.categoryId == nil ? "Sin categoría" : app.categories.first { $0.id == draft.categoryId }?.name ?? "Categoría asignada")
                                        .type(.rowTitle)
                                }
                                Spacer()
                                Image(systemName: "chevron.right").frame(width: 44, height: 44)
                            }.padding(.vertical, 8)
                        }.buttonStyle(StateButtonStyle(role: .text, radius: 16, scales: false)).disabled(saving)
                    } else {
                        Text("Categorías no disponibles por ahora.").type(.caption, CB.textSecondary)
                        TextLink(title: "Reintentar categorías", leadingAligned: true) { Task { await app.loadCategories() } }
                    }
                    Toggle(isOn: $draft.quickAccess) { Text("Mostrar en acceso rápido").type(.rowValue) }
                        .toggleStyle(BlackToggleStyle())
                        .padding(.vertical, 16)
                    if let error { Text(error).type(.label, CB.error) }
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 16)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .toolbar {
            // Price (decimalPad) and stock (numberPad) have no return key. "Listo" only hides the keyboard;
            // saving stays on "Guardar producto", so an incomplete product is never submitted from here.
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Listo") {
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                }
                .accessibilityIdentifier("productEditor.keyboardDone")
            }
        }
        .bottomCTA {
            PrimaryButton(title: "Guardar producto", enabled: true, loading: saving, loadingTitle: "Guardando…") { save() }
        }
        .navigationDestination(isPresented: $showImagePicker) {
            ProductImagePickerView(icon: $draft.icon, change: $draft.photoChange, shownPhoto: $shownPhoto,
                                   hasExistingPhoto: existing?.hasPhoto == true, loadingExisting: loadingExisting)
                .toolbar(.hidden, for: .navigationBar)
                .guardedBack() // back to the editor keeps the draft (bindings)
        }
        .sheet(isPresented: $showCategoryPicker) {
            CategoryDirectory(selection: { category in
                draft.categoryId = category?.id; draft.categoryChanged = true
                if let category, !app.categories.contains(where: { $0.id == category.id }) { app.categories.append(category) }
            }, selectedId: draft.categoryId, picking: true).environment(app)
        }
        .onAppear {
            load()
            if ScreenshotScenario.wants("icon-picker") || ScreenshotScenario.wants("photo-picker") { showImagePicker = true }
            if ScreenshotScenario.wants("category-picker") || ScreenshotScenario.wants("category-create") { showCategoryPicker = true }
        }
        .onChange(of: draft.photoChange) { _, _ in photoError = nil }
    }

    private var imageRow: some View {
        Button { showImagePicker = true } label: {
            HStack(spacing: 16) {
                ZStack {
                    if let shownPhoto {
                        Image(uiImage: shownPhoto).resizable().scaledToFill()
                    } else if hasPhoto {
                        ProgressView().tint(CB.textTertiary)
                    } else {
                        Glyph(name: draft.icon.assetName, size: 36, color: CB.iconProduct)
                    }
                }
                .frame(width: 88, height: 88)
                .background(RoundedRectangle(cornerRadius: 22).fill(CB.surface))
                .clipShape(RoundedRectangle(cornerRadius: 22))
                VStack(alignment: .leading, spacing: 7) {
                    Text(hasPhoto ? "Cambiar imagen" : "Cambiar ícono").type(.rowTitle)
                    Text(hasPhoto ? "Foto del producto" : draft.icon.categoryAndName).type(.label, CB.textTertiary)
                }
                Spacer()
                Text("›").type(.init(size: 22, lineHeight: 28, weight: .regular, trackingEm: 0, relativeTo: .title3), CB.textSecondary)
            }
            .padding(8)
        }
        .buttonStyle(StateButtonStyle(role: .text, radius: 28, scales: false))
        .padding(-8)
        .disabled(saving)
        .contextMenu {
            if hasPhoto { Button("Quitar foto", role: .destructive) { removePhoto() } }
        }
        .accessibilityActions {
            if hasPhoto { Button("Quitar foto") { removePhoto() } }
        }
    }

    @ViewBuilder private var photoStatus: some View {
        if let photoProgress {
            VStack(alignment: .leading, spacing: 8) {
                Text(photoProgress < 0.92 ? "Subiendo foto… \(Int(photoProgress * 100))%" : "Verificando foto…")
                    .type(.label, CB.textTertiary)
                ProgressView(value: photoProgress).tint(CB.inkStrong)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Subiendo foto, \(Int(photoProgress * 100)) por ciento")
        } else if let photoError {
            VStack(alignment: .leading, spacing: 4) {
                Text(photoError).type(.label, CB.error)
                HStack(spacing: 20) {
                    TextLink(title: "Reintentar foto", token: .bodyMedium, color: CB.inkStrong, loading: saving,
                             loadingTitle: "Guardando…", leadingAligned: true) { save() }
                    TextLink(title: "Salir sin cambiar la foto", token: .body, color: CB.textMuted) { close() }
                        .disabled(saving)
                }
            }
        }
    }

    private func removePhoto() {
        shownPhoto = nil
        draft.photoChange = existing?.hasPhoto == true ? .remove : .keep
    }

    private func load() {
        guard !loaded else { return }
        loaded = true
        savedId = productId
        if productId == nil, let presetCategoryId {
            draft.categoryId = presetCategoryId; draft.categoryChanged = true
            baseline = draft // preselection is not an unsaved edit
        }
        guard let id = productId, let p = app.products.first(where: { $0.id == id }) else { return }
        draft = ProductDraft(name: p.name, priceText: Money.full(p.priceCents).replacingOccurrences(of: "$", with: ""),
                             stockText: p.stock.map(String.init) ?? "", icon: p.icon, quickAccess: p.quickAccess)
        draft.categoryId = p.categoryId
        draft.size = p.size ?? ""; draft.color = p.color ?? ""
        baseline = draft
        guard p.hasPhoto else { return }
        if let cached = app.cachedPhoto(for: p) { shownPhoto = cached; return }
        loadingExisting = true
        Task {
            let img = await app.photo(for: p)
            loadingExisting = false
            if draft.photoChange == .keep { shownPhoto = img } // the user may already have picked/removed one
        }
    }

    private func save() {
        guard !saving else { return }
        guard draft.isValid else { showErrors = true; app.haptics.play(.warning); return }
        draft.attributesChanged = draft.size != baseline.size || draft.color != baseline.color
        saving = true; error = nil; photoError = nil
        Task {
            defer { saving = false; photoProgress = nil }
            let saved: Product
            do {
                saved = try await app.saveProduct(id: savedId, draft: draft)
                savedId = saved.id
            } catch {
                self.error = error.localizedDescription
                app.haptics.play(.error)
                return
            }
            if draft.photoChange != .keep {
                do {
                    if case .replace = draft.photoChange { photoProgress = 0 }
                    try await app.applyPhotoChange(draft.photoChange, to: saved) { _, fraction in
                        photoProgress = max(photoProgress ?? 0, fraction)
                    }
                    draft.photoChange = .keep
                } catch ServiceError.unauthorized {
                    return // signed out; the app routes to Welcome
                } catch {
                    let action = draft.photoChange == .remove ? "no se quitó la foto" : "la foto no se subió"
                    photoError = "El producto se guardó, pero \(action). \(error.localizedDescription)"
                    app.haptics.play(.error)
                    return
                }
            }
            close()
        }
    }

    /// Leaves this editor (identity = the destination it was pushed as), never another screen.
    private func close() {
        app.mainPath = MainDestination.popping(destination, from: app.mainPath)
    }
}

// MARK: 07/08 · Imagen del producto (Íconos | Foto)

enum ImageSource: String, CaseIterable { case icons = "Íconos", photo = "Foto" }

struct ProductImagePickerView: View {
    @Binding var icon: ProductIcon
    @Binding var change: PhotoChange
    @Binding var shownPhoto: UIImage?
    let hasExistingPhoto: Bool
    let loadingExisting: Bool
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var source: ImageSource = .icons
    @State private var pickerItem: PhotosPickerItem?
    @State private var showCamera = false
    @State private var processing = false
    @State private var pickError: String?

    private var hasPhoto: Bool { shownPhoto != nil || (loadingExisting && change == .keep) }

    var body: some View {
        VStack(spacing: 0) {
            PushedHeader(title: "Imagen del producto") { dismiss() }
            ScrollView {
                VStack(alignment: .leading, spacing: 28) {
                    Segmented(options: ImageSource.allCases, selection: $source, title: \.rawValue, boldUnselected: true) {
                        app.haptics.play(.selection)
                    }
                    if source == .icons { icons } else { photoPane }
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 20)
                .padding(.bottom, 28)
            }
        }
        .onAppear { if hasPhoto || ScreenshotScenario.wants("photo-picker") { source = .photo } }
        .onChange(of: pickerItem) { _, item in
            guard let item else { return }
            processing = true; pickError = nil
            Task {
                defer { processing = false; pickerItem = nil }
                do {
                    guard let data = try await item.loadTransferable(type: Data.self) else { throw PhotoEncodingError.unreadable }
                    try await ingest(data)
                } catch {
                    fail(error)
                }
            }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { data in
                processing = true; pickError = nil
                Task {
                    defer { processing = false }
                    do { try await ingest(data) } catch { fail(error) }
                }
            }
            .ignoresSafeArea()
        }
    }

    /// Re-encodes off the main thread (JPEG ≤ 5 MiB, long edge 1600, metadata stripped).
    private func ingest(_ data: Data) async throws {
        let prepared = try await Task.detached(priority: .userInitiated) { try PhotoEncoder.prepare(data) }.value
        shownPhoto = UIImage(data: prepared.data)
        change = .replace(prepared)
        app.haptics.play(.selection)
    }

    private func fail(_ error: Error) {
        pickError = (error as? PhotoEncodingError)?.errorDescription ?? PhotoEncodingError.unreadable.errorDescription
        app.haptics.play(.warning)
    }

    private func removePhoto() {
        shownPhoto = nil
        change = hasExistingPhoto ? .remove : .keep
    }

    private var icons: some View {
        ForEach(ProductIcon.pickerCategories, id: \.title) { cat in
            VStack(alignment: .leading, spacing: 14) {
                Text(cat.title).type(.section)
                HStack(spacing: 10) {
                    ForEach(cat.icons) { i in
                        let on = i == icon && !hasPhoto
                        Button {
                            icon = i; removePhoto()
                            app.haptics.play(.selection)
                            dismiss()
                        } label: {
                            Glyph(name: i.assetName, size: 34, color: CB.iconProduct)
                                .frame(maxWidth: .infinity).frame(height: 76)
                                .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(on ? CB.accent : .clear, lineWidth: 2))
                                // Selected: border + check (Paper 7DH: never color alone).
                                .overlay(alignment: .topTrailing) {
                                    if on {
                                        Glyph(name: "icon-checkmark-small", size: 12, color: CB.onAccent)
                                            .frame(width: 20, height: 20)
                                            .background(Circle().fill(CB.accent))
                                            .padding(6)
                                    }
                                }
                        }
                        .buttonStyle(StateButtonStyle(role: .tile, radius: 20))
                        .accessibilityLabel(i.categoryAndName)
                        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
                    }
                }
            }
        }
    }

    private var photoPane: some View {
        VStack(spacing: 20) {
            ZStack {
                RoundedRectangle(cornerRadius: 26).fill(CB.surface)
                if let shownPhoto {
                    Image(uiImage: shownPhoto).resizable().scaledToFill()
                } else if !(processing || hasPhoto) {
                    VStack(spacing: 18) {
                        Glyph(name: "icon-camera", size: 48, color: CB.textTertiary)
                        Text("Foto del producto").type(.init(size: 15, lineHeight: 18, weight: .regular, trackingEm: 0, relativeTo: .subheadline), CB.textTertiary)
                    }
                }
                if processing || (hasPhoto && shownPhoto == nil) {
                    ProgressView().tint(shownPhoto == nil ? CB.textTertiary : .white)
                        .padding(14)
                        .background(shownPhoto == nil ? .clear : Color.black.opacity(0.35), in: Circle())
                }
            }
            .frame(height: 310)
            .clipShape(RoundedRectangle(cornerRadius: 26))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(processing ? "Preparando foto" : (shownPhoto == nil ? "Sin foto" : "Foto del producto seleccionada"))
            if let pickError {
                Text(pickError).type(.label, CB.error).frame(maxWidth: .infinity, alignment: .leading)
            }
            VStack(spacing: 12) {
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    PrimaryButton(title: "Tomar foto", enabled: !processing, height: 54) { showCamera = true }
                } else {
                    PrimaryButton(title: "Tomar foto", enabled: false, height: 54) {}
                        .accessibilityHint("La cámara no está disponible en este dispositivo")
                }
                // PhotosPicker runs out of process: no photo-library permission is requested.
                PhotosPicker(selection: $pickerItem, matching: .images, preferredItemEncoding: .compatible) {
                    Text("Elegir de la galería").type(.button, processing ? CB.disabledInk : CB.inkStrong)
                        .frame(maxWidth: .infinity, minHeight: 54)
                }
                .buttonStyle(StateButtonStyle(role: .secondary))
                .disabled(processing)
                if hasPhoto {
                    TextLink(title: "Quitar foto", token: .body, color: CB.textMuted) { removePhoto() }
                }
            }
        }
    }
}

/// Camera permission is requested by the system only when this is presented ("Tomar foto").
struct CameraPicker: UIViewControllerRepresentable {
    let onImage: (Data) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let c = UIImagePickerController()
        c.sourceType = .camera
        c.delegate = context.coordinator
        return c
    }
    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ p: CameraPicker) { parent = p }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            // Full quality here; PhotoEncoder does the single resize/re-encode.
            if let img = info[.originalImage] as? UIImage, let data = img.jpegData(compressionQuality: 0.95) { parent.onImage(data) }
            parent.dismiss()
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}

/// Inventario › Productos ocultos: still inventory, not shown in Caja. "Mostrar" restores one.
struct HiddenProductsSheet: View {
    let results: CatalogResults
    let query: CatalogQuery
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var restoring: String?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("No aparecen en Caja. Siguen en tu inventario con su precio, categoría y existencias.")
                        .type(.bodyLong, CB.textSecondary)
                    ErrorText(text: error)
                    VStack(spacing: 0) {
                        ForEach(results.products) { p in
                            ProductRow(product: p, meta: "Oculto") {
                                Button { restore(p) } label: {
                                    Text(restoring == p.id ? "Mostrando…" : "Mostrar").type(.bodyMedium, CB.accent)
                                        .padding(.horizontal, 8).frame(minHeight: 44)
                                }
                                .buttonStyle(StateButtonStyle(role: .text, radius: 14, scales: false))
                                .disabled(restoring != nil)
                                .accessibilityIdentifier("hidden.show.\(p.id)")
                            }
                        }
                    }
                    if results.products.isEmpty, !results.loading {
                        Text("No tienes productos ocultos.").type(.bodyLong, CB.textSecondary)
                    }
                    CatalogResultsFooter(results: results, query: query)
                }
                .padding(CB.gutter)
            }
            .navigationTitle("Productos ocultos").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Listo") { dismiss() } } }
        }
    }

    private func restore(_ p: Product) {
        guard restoring == nil, let service = app.service else { return }
        restoring = p.id; error = nil
        Task {
            defer { restoring = nil }
            do {
                var d = ProductDraft(p); d.hidden = false
                app.mergeProducts([try await service.saveProduct(id: p.id, d)])
                app.haptics.play(.selection)
                await results.load(query, app: app)
            } catch {
                self.error = "No se pudo mostrar \(p.name). \(error.localizedDescription)"
                app.haptics.play(.error)
            }
        }
    }
}
