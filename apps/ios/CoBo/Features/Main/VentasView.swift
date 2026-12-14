import SwiftUI

enum SalesFilter: String, CaseIterable { case all = "Todas", pending = "Pendientes", paid = "Pagadas" }

/// Ventas (contract §5.2). Totals and filters come from `sales-report`, which aggregates every persisted sale in
/// the period, never just the rows loaded on screen. Only "Cobrado" is money the server verified as received.
@MainActor
@Observable
final class VentasModel {
    enum Kind: String, CaseIterable, Hashable { case day = "Día", week = "Semana", range = "Rango" }
    enum ConceptFilter: Hashable { case all, propina }
    enum DisplayMode: String, CaseIterable { case charts = "Gráficas", breakdown = "Desglose" }
    // Presentation only: excluded from the request and reload identity.
    var displayMode: DisplayMode = .charts

    var kind: Kind = .day
    var anchor = Date()
    var rangeFrom = Calendar.current.startOfDay(for: Date())
    var rangeTo = Date()
    var status: SaleStatusGroup? = nil
    var concept: ConceptFilter = .all
    var search = ""
    var categoryKey: String?
    private(set) var categorySummary: CategorySalesSummary?
    var selectedCategory: CategorySalesBucket? { categorySummary?.buckets.first { $0.key == categoryKey } }

    private(set) var sales: [Sale] = []
    private(set) var summary: SalesSummary?
    private(set) var tipCohort: SalesSummary?
    private(set) var nextCursor: String?
    private(set) var loading = false
    private(set) var loadingMore = false
    private(set) var error: String?
    private var generation = 0

    var timeZone: TimeZone = .current

    var period: ReportPeriod {
        switch kind {
        case .day: return .day(anchor)
        case .week: return .week(anchor)
        case .range: return .range(from: rangeFrom, to: max(rangeTo, rangeFrom.addingTimeInterval(60)))
        }
    }

    func query(cursor: String? = nil) -> SalesReportQuery {
        SalesReportQuery(period: period, timeZone: timeZone, status: status,
                         concept: search.isEmpty ? nil : search,
                         tip: concept == .propina ? .withTip : nil,
                         limit: 30, cursor: cursor, includeSummary: cursor == nil,
                         categoryKey: categoryKey, includeCategorySummary: cursor == nil)
    }

    /// ‹ › stepping; › is disabled once the period contains now.
    func step(_ delta: Int) {
        var cal = Calendar(identifier: .gregorian); cal.timeZone = timeZone
        anchor = cal.date(byAdding: kind == .week ? .weekOfYear : .day, value: delta, to: anchor) ?? anchor
    }
    var canStepForward: Bool { kind != .range && period.bounds(timeZone: timeZone).to <= Date() }

    func reload(_ service: (any CoBoService)?) async {
        guard let service else { return }
        generation += 1
        let g = generation
        loading = true; error = nil; summary = nil; tipCohort = nil
        categorySummary = nil; sales = []; nextCursor = nil
        defer { if g == generation { loading = false } }
        do {
            let request = query()
            let page = try await service.salesReport(request)
            guard g == generation else { return }
            sales = page.sales; summary = page.summary; nextCursor = page.nextCursor
            categorySummary = page.categorySummary
            if request.tip != nil {
                // Never use a visible page or the with-tip-only bucket as the denominator.
                let cohort = try await service.salesReport(request.tipCohortQuery)
                guard g == generation else { return }
                tipCohort = cohort.summary
            } else { tipCohort = page.summary }
        } catch {
            guard g == generation else { return }
            self.error = error.localizedDescription
        }
    }

    func loadMore(_ service: (any CoBoService)?) async {
        guard let service, let cursor = nextCursor, !loadingMore else { return }
        let g = generation
        loadingMore = true
        defer { loadingMore = false }
        do {
            let page = try await service.salesReport(query(cursor: cursor))
            guard g == generation else { return }
            let seen = Set(sales.map(\.id))
            sales += page.sales.filter { !seen.contains($0.id) }
            nextCursor = page.nextCursor
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Filters hidden behind the header button (Paper c-zy9n9y). Period kind is not a filter: the period line
    /// always stays visible so totals are never read without their timeframe.
    var activeFilterCount: Int {
        (categoryKey != nil ? 1 : 0) + (status != nil ? 1 : 0) + (concept != .all ? 1 : 0)
            + (search.trimmingCharacters(in: .whitespaces).isEmpty ? 0 : 1)
    }

    func clearFilters() { categoryKey = nil; status = nil; concept = .all; search = "" }

    var periodTitle: String {
        let f = DateFormatter(); f.locale = Locale(identifier: "es_MX"); f.timeZone = timeZone
        var cal = Calendar(identifier: .gregorian); cal.timeZone = timeZone
        let (from, to) = period.bounds(timeZone: timeZone)
        switch kind {
        case .day:
            if cal.isDateInToday(anchor) { return "Hoy" }
            if cal.isDateInYesterday(anchor) { return "Ayer" }
            f.dateFormat = "EEE d 'de' MMM"; return f.string(from: anchor).capitalized
        case .week:
            f.dateFormat = "d MMM"
            return "\(f.string(from: from)) – \(f.string(from: to.addingTimeInterval(-1)))"
        case .range:
            f.dateFormat = "d MMM HH:mm"
            return "\(f.string(from: from)) – \(f.string(from: to))"
        }
    }
}

struct VentasView: View {
    @Binding var compactNavigation: Bool

    init(compactNavigation: Binding<Bool> = .constant(false)) {
        _compactNavigation = compactNavigation
    }
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var model = VentasModel()
    @State private var showCategories = false
    /// Paper c-zy9n9y / V02: category, status, concept and search live in one "Filtros" sheet behind the header button.
    @State private var showFilters = false

    /// Paid sales only (spec §4-09). Kept for the local Caja summary and tests.
    static func collectedCents(_ sales: [Sale], demo: Bool, inPeriod: (Date) -> Bool) -> Int {
        sales.filter { $0.isDemo == demo && $0.status == .paid && inPeriod($0.paidAt ?? $0.createdAt) }
            .reduce(0) { $0 + $1.totalCents }
    }

    private var cal: Calendar { var c = Calendar(identifier: .gregorian); c.timeZone = model.timeZone; return c }

    private var groups: [(Date, [Sale])] {
        let g = Dictionary(grouping: model.sales) { cal.startOfDay(for: $0.createdAt) }
        return g.keys.sorted(by: >).map { ($0, g[$0]!.sorted { ($0.number ?? 0) > ($1.number ?? 0) }) }
    }

    private var reloadKey: String {
        "\(model.kind)|\(model.anchor.timeIntervalSince1970)|\(model.rangeFrom.timeIntervalSince1970)|\(model.rangeTo.timeIntervalSince1970)|\(String(describing: model.status))|\(model.concept)|\(model.search)|\(model.categoryKey ?? "all")|\(app.sales.count)"
    }

    var body: some View {
        @Bindable var model = model
        VStack(spacing: 0) {
            TabHeader(title: "Ventas") { filterButton }
            if app.isOffline { OfflineBanner { Task { await app.loadCatalog(); await model.reload(app.service) } }.padding(.bottom, 8) }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    VStack(alignment: .leading, spacing: 8) {
                        ReportModePicker(selection: $model.displayMode) {
                            app.haptics.play(.selection)
                        }
                        // One filter entry point (header button). The period stays visible as a read-only
                        // summary so totals are never read without their timeframe.
                        Text(periodLine).type(.body, CB.textSecondary).fixedSize(horizontal: false, vertical: true)
                            .padding(.top, 4)
                            .accessibilityLabel("Periodo: \(periodLine)")
                            .accessibilityIdentifier("report.period")
                        if model.activeFilterCount > 0 { activeFilterPill }
                    }
                    if model.categoryKey != nil { categoryHero } else { summaryHero }
                    if let e = model.error { Text(e).type(.label, CB.error) }
                    if model.displayMode == .charts {
                        if model.categoryKey == nil || model.categorySummary != nil { categoryChart }
                        if model.loading { RingSpinner().frame(maxWidth: .infinity, minHeight: 44) }
                    } else {
                        salesList
                    }
                }
                .padding(.horizontal, CB.gutter)
                .padding(.top, 8)
                .padding(.bottom, TabBar.overhang + 24)
            }
            .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
            .modifier(CompactNavigationOnScroll(compact: $compactNavigation, active: app.tab == .ventas))
            .refreshable { await app.loadCatalog(); await model.reload(app.service) }
        }
        .task(id: reloadKey) {
            try? await Task.sleep(for: .milliseconds(250)) // debounce typing; cancelled by the next key
            guard !Task.isCancelled else { return }
            await model.reload(app.service)
        }
        .sheet(isPresented: $showCategories) { CategoryReportPicker(model: model) }
        .sheet(isPresented: $showFilters) { VentasFilterSheet(model: model).environment(app) }
        .onAppear {
            #if DEBUG
            if ScreenshotScenario.wants("tip-ventas-filtered") || ScreenshotScenario.wants("tip-ventas-average") {
                model.concept = .propina; model.status = .paid
            }
            if ScreenshotScenario.wants("category-report-selected") {
                model.categoryKey = app.categories.first(where: { $0.name == "Bebidas" })?.id
                model.status = .paid
            }
            if ProcessInfo.processInfo.arguments.contains("-cobo-report-breakdown") { model.displayMode = .breakdown }
            if ScreenshotScenario.wants("category-report-filters") { showFilters = true }
            #endif
        }
    }

    // MARK: Header filter button

    private var filterButton: some View {
        let count = model.activeFilterCount
        return Button {
            app.haptics.play(.selection)
            showFilters = true
        } label: {
            Image(systemName: "slider.horizontal.3")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(count > 0 ? CB.onAccent : CB.inkStrong)
                .frame(width: 44, height: 44)
                .overlay(alignment: .topTrailing) {
                    if count > 0 {
                        Text("\(count)").type(.chip, CB.accent)
                            .frame(minWidth: 18, minHeight: 18)
                            .background(Circle().fill(CB.bg))
                            .overlay(Circle().strokeBorder(CB.accent, lineWidth: 1))
                            .dynamicTypeSize(.large) // badge stays inside the 44pt button at accessibility sizes
                            .offset(x: 4, y: -4)
                    }
                }
        }
        .buttonStyle(StateButtonStyle(role: .icon, radius: 22, base: count > 0 ? CB.accent : CB.surface))
        .accessibilityLabel("Filtros")
        .accessibilityValue(count == 0 ? "Sin filtros" : "\(count) \(count == 1 ? "activo" : "activos")")
        .accessibilityHint("Periodo, categoría, estado, propinas y búsqueda")
        .accessibilityIdentifier("report.filters")
    }

    /// V03: "Bebidas · Pagadas ✕" — applied filters stay visible while the sheet is closed; ✕ clears them.
    private var activeFilterPill: some View {
        let parts = [model.categoryKey.map { _ in model.selectedCategory?.name ?? "Categoría" },
                     model.status.map { _ in statusTitle },
                     model.concept == .propina ? "Con propina" : nil,
                     model.search.trimmingCharacters(in: .whitespaces).isEmpty ? nil : "\u{201C}\(model.search)\u{201D}"].compactMap { $0 }
        let text = parts.joined(separator: " · ")
        return Button { app.haptics.play(.selection); model.clearFilters() } label: {
            HStack(spacing: 8) {
                Text(text).type(.label, CB.inkStrong).lineLimit(1)
                Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(CB.inkStrong)
            }
            .padding(.horizontal, 14).frame(minHeight: 36)
            .background(Capsule().fill(CB.soft))
            .frame(minHeight: 44)
        }
        .buttonStyle(StateButtonStyle(role: .text, radius: 18, scales: false))
        .accessibilityLabel("Filtros aplicados: \(text)")
        .accessibilityHint("Quita todos los filtros")
        .accessibilityIdentifier("report.activeFilters")
    }

    /// "Hoy · 23 nov" (Paper C05/V01). Other days/weeks/ranges already carry their dates in `periodTitle`.
    private var periodLine: String {
        guard model.kind == .day, cal.isDateInToday(model.anchor) || cal.isDateInYesterday(model.anchor) else { return model.periodTitle }
        let f = DateFormatter(); f.locale = Locale(identifier: "es_MX"); f.timeZone = model.timeZone; f.dateFormat = "d MMM"
        return "\(model.periodTitle) · \(f.string(from: model.anchor).replacingOccurrences(of: ".", with: ""))"
    }

    // MARK: Hero (all categories) — V01

    private var summaryHero: some View {
        let s = model.summary ?? SalesSummary()
        let available = model.summary != nil
        let propina = model.concept == .propina
        return VStack(alignment: .leading, spacing: 8) {
            Text(propina ? "Propinas cobradas" : "Total cobrado").type(.body, CB.textSecondary)
            Text(model.loading && !available ? "Cargando…" : available ? Money.full(propina ? s.paidTipCents : s.paid.totalCents) : "No disponible")
                .type(.statTotal).contentTransition(.numericText())
                .lineLimit(1).minimumScaleFactor(0.6)
                .accessibilityIdentifier("report.total")
            if available {
                // Total cobrado = paid sales + their tips. The Ventas/Propinas split only appears when there are tips;
                // without them it would repeat the total.
                if propina {
                    Text("Promedio \(model.tipCohort?.averageTipLabel ?? "No disponible") · Con propina \(model.tipCohort?.withTipLabel ?? "No disponible")")
                        .type(.body).fixedSize(horizontal: false, vertical: true)
                } else if s.paidTipCents > 0 {
                    Text("Ventas \(Money.full(s.paid.subtotalCents)) + Propinas \(Money.full(s.paidTipCents))")
                        .type(.body).fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("report.tipBreakdown")
                }
                if propina {
                    Text("Promedio de porcentajes por cobro pagado con propina, incluidos montos personalizados.").type(.caption, CB.textTertiary)
                }
                if let line = notCollectedLine(s) { Text(line).type(.label, CB.chipPendingInk).fixedSize(horizontal: false, vertical: true) }
                if !s.complete { Text("Totales parciales: hay demasiadas ventas en este periodo.").type(.label, CB.error) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }

    /// Never counted as collected: one compact line instead of three stacked notes.
    private func notCollectedLine(_ s: SalesSummary) -> String? {
        var parts: [String] = []
        if s.pending.count > 0 { parts.append("Pendiente \(Money.full(s.pending.totalCents))") }
        if s.notPaid.count > 0 { parts.append("No cobrado \(Money.full(s.notPaid.totalCents))") }
        if s.review.count > 0 { parts.append("En revisión \(s.review.count)") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// Category amounts exclude tips; the "Sin propinas" qualifier only matters when the period has any.
    private var periodHasTips: Bool { (model.summary?.paidTipCents ?? 0) > 0 }

    // MARK: Hero (selected category) — V03 without the hourly chart (no time buckets in §5.2)

    private var categoryHero: some View {
        let bucket = model.selectedCategory
        let name = bucket?.name ?? "Categoría"
        let cents = bucket?.paid.subtotalCents ?? 0
        let known = bucket != nil || model.categorySummary?.complete == true
        return VStack(alignment: .leading, spacing: 8) {
            Text(periodHasTips ? "Subtotal de \(name) · Sin propinas" : "Cobrado en \(name)").type(.body, CB.textSecondary)
            Text(model.loading ? "Cargando…" : known ? Money.full(cents) : "No disponible")
                .type(.statTotal).lineLimit(1).minimumScaleFactor(0.6)
                .accessibilityIdentifier("report.categoryTotal")
            if !model.loading && known {
                let n = bucket?.paid.count ?? 0
                let share = VentasChartData.share(cents, of: model.categorySummary).map { " · \(VentasChartData.percent($0)) del subtotal" } ?? ""
                Text("\(n) \(n == 1 ? "venta pagada" : "ventas pagadas")\(share)")
                    .type(.body).fixedSize(horizontal: false, vertical: true)
                if let b = bucket, b.pending.count + b.notPaid.count + b.review.count > 0 {
                    Text([b.pending.count > 0 ? "Pendiente \(Money.full(b.pending.subtotalCents))" : nil,
                          b.notPaid.count > 0 ? "No cobrado \(Money.full(b.notPaid.subtotalCents))" : nil,
                          b.review.count > 0 ? "En revisión \(b.review.count)" : nil].compactMap { $0 }.joined(separator: " · "))
                        .type(.label, CB.chipPendingInk)
                }
            }
            if model.categorySummary?.complete == false { Text("Resultados parciales").type(.label, CB.error) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }

    // MARK: Category chart

    @ViewBuilder private var categoryChart: some View {
        if let summary = model.categorySummary, !model.loading {
            let bars = VentasChartData.categoryBars(summary)
            if !bars.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    let headingLayout = dynamicType.isAccessibilitySize
                        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                        : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
                    headingLayout {
                        Text("Por categoría").type(.section)
                        if !dynamicType.isAccessibilitySize { Spacer() }
                        if periodHasTips { Text("Sin propinas").type(.label, CB.textSecondary) }
                    }
                    CategoryBarsChart(bars: bars, summary: summary, selectedKey: model.categoryKey,
                                      onSelect: { key in
                                          app.haptics.play(.selection)
                                          model.categoryKey = model.categoryKey == key ? nil : key
                                      },
                                      onMore: { showCategories = true })
                    if !summary.complete { Text("Desglose parcial; no representa todo el periodo.").type(.label, CB.error) }
                }
            } else {
                Text("Sin ventas pagadas para graficar en este periodo.").type(.bodyLong, CB.textSecondary)
                if !summary.complete { Text("Desglose parcial; no representa todo el periodo.").type(.label, CB.error) }
            }
        } else if !model.loading && model.error == nil {
            Text("Desglose por categoría no disponible en este servidor.").type(.captionLong, CB.textSecondary)
        }
    }

    // MARK: Rows

    @ViewBuilder private var salesList: some View {
        if model.sales.isEmpty && !model.loading { emptyState }
        else if !model.sales.isEmpty {
            LazyVStack(alignment: .leading, spacing: 10) {
                ForEach(groups, id: \.0) { day, sales in
                    Text(dayLabel(day)).type(.label, CB.textTertiary)
                    ForEach(sales) { sale in
                        Button { app.sheet = .saleDetail(sale.id) } label: {
                            if model.categoryKey != nil { categorySaleRow(sale) }
                            else { SaleRow(sale: sale, tipFocus: model.concept == .propina) }
                        }
                        .buttonStyle(StateButtonStyle(role: .text, radius: 16, scales: false))
                        .onAppear { if sale.id == model.sales.last?.id { Task { await model.loadMore(app.service) } } }
                    }
                }
            }
        }
        if model.loadingMore || (model.loading && model.sales.isEmpty) {
            HStack { Spacer(); RingSpinner(); Spacer() }.frame(minHeight: 44)
        }
    }

    /// V03 row: "Venta #001 · 12:41" / "Bebidas $100.00 de $345.00 · Pagada" with the category share as the value.
    private func categorySaleRow(_ sale: Sale) -> some View {
        let name = model.selectedCategory?.name ?? "Categoría"
        let part = sale.categorySubtotalCents.map(Money.full) ?? "No disponible"
        return HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text("\(sale.numberLabel) · \(SaleRow.time(sale.createdAt))").type(.rowTitle)
                Text("\(name) \(part) de \(Money.full(sale.totalCents)) · \(Self.statusWord(sale.status))")
                    .type(.label, CB.textSecondary).fixedSize(horizontal: false, vertical: true)
                if sale.categoryAttributionComplete == false { Text("Atribución parcial").type(.caption, CB.error) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(part).type(.section)
        }
        .padding(.vertical, 8).frame(minHeight: 60)
        .overlay(alignment: .bottom) { Rectangle().fill(CB.line).frame(height: 1) }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    static func statusWord(_ s: SaleStatus) -> String {
        switch SaleStatusGroup(s) {
        case .paid: return "Pagada"
        case .pending: return "Pendiente"
        case .notPaid: return s == .expired ? "Vencida" : "Sin QR"
        case .review: return "En revisión"
        }
    }

    private var statusTitle: String { VentasFilterSheet.statusTitle(model.status) }

    private var emptyState: some View {
        VStack(spacing: 18) {
            Glyph(name: "icon-tab-ventas", size: 38, color: CB.textSecondary)
                .frame(width: 88, height: 88)
                .background(RoundedRectangle(cornerRadius: 26).fill(CB.fieldFill))
            Text(app.sales.isEmpty ? "Aún no tienes ventas" : "Sin ventas en este periodo").type(.titleS)
            Text(app.sales.isEmpty ? "Tus cobros aparecerán aquí." : "Prueba otro periodo o quita filtros.").type(.bodyLong, CB.textSecondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 24)
    }

    private func dayLabel(_ d: Date) -> String {
        let f = DateFormatter(); f.locale = Locale(identifier: "es_MX"); f.timeZone = model.timeZone; f.dateFormat = "d 'de' MMMM"
        let date = f.string(from: d).lowercased()
        if cal.isDateInToday(d) { return "Hoy · \(date)" }
        if cal.isDateInYesterday(d) { return "Ayer · \(date)" }
        f.dateFormat = "EEEE"
        return "\(f.string(from: d).capitalized) · \(date)"
    }
}

/// Stable controls remain mounted while report content switches, preserving accessibility focus.
private struct ReportModePicker: View {
    @Binding var selection: VentasModel.DisplayMode
    var onChange: () -> Void
    var body: some View {
        HStack(spacing: 4) {
            ForEach(VentasModel.DisplayMode.allCases, id: \.self) { mode in
                let selected = selection == mode
                Button {
                    guard !selected else { return }
                    selection = mode; onChange()
                } label: {
                    Text(mode.rawValue).type(selected ? .bodyMedium : .body, selected ? CB.accent : CB.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(selected ? CB.segmentThumb : .clear))
                }
                .buttonStyle(StateButtonStyle(role: .text, radius: 22, scales: false))
                .accessibilityLabel(mode.rawValue)
                .accessibilityValue(selected ? "Seleccionado" : "")
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("report.mode.\(mode == .charts ? "charts" : "breakdown")")
            }
        }
        .padding(4)
        .background(Capsule().fill(CB.segmentTrack))
    }
}

/// Paper V02 "Filtros" sheet. Choices apply immediately (the report reloads underneath); "Ver ventas" closes.
/// The design's "Ver 1 venta" count is not shown: the row count for a status/category combination is not an
/// aggregate the report returns, and loaded rows are only one page.
private struct VentasFilterSheet: View {
    @Bindable var model: VentasModel
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var showAllCategories = false
    @State private var showRange = false
    @FocusState private var searchFocused: Bool

    static func statusTitle(_ s: SaleStatusGroup?) -> String {
        switch s {
        case nil: return "Todos"
        case .paid?: return "Pagadas"
        case .pending?: return "Pendientes"
        case .notPaid?: return "No cobradas"
        case .review?: return "En revisión"
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    Text("Filtros").type(.titleS).accessibilityAddTraits(.isHeader)
                    Spacer()
                    Button { app.haptics.play(.selection); model.clearFilters() } label: {
                        Text("Limpiar").type(.bodyMedium, CB.inkStrong).padding(.horizontal, 8).frame(minHeight: 44)
                    }
                    .buttonStyle(StateButtonStyle(role: .text, radius: 14, scales: false))
                    .padding(.trailing, -8)
                    .disabled(model.activeFilterCount == 0)
                }
                HStack(spacing: 12) {
                    Glyph(name: "icon-search", size: 20, color: CB.textMuted).accessibilityHidden(true)
                    TextField("", text: $model.search, prompt: Text("Buscar concepto").foregroundStyle(CB.textMuted))
                        .type(.body).submitLabel(.search).autocorrectionDisabled()
                        .focused($searchFocused)
                        .frame(maxWidth: .infinity, minHeight: 48) // whole capsule height is the field
                        .accessibilityLabel("Buscar concepto")
                        .onChange(of: model.search) { _, v in if v.count > 40 { model.search = String(v.prefix(40)) } }
                }
                .padding(.horizontal, 16).frame(minHeight: 48)
                .background(RoundedRectangle(cornerRadius: 24).fill(CB.fieldFill))
                .contentShape(RoundedRectangle(cornerRadius: 24))
                .onTapGesture { searchFocused = true }

                VStack(alignment: .leading, spacing: 10) {
                    Text("Periodo").type(.label, CB.textSecondary)
                    FlowLayout(spacing: 8) {
                        ForEach(VentasModel.Kind.allCases, id: \.self) { kind in
                            chip(kind.rawValue, on: model.kind == kind) {
                                model.kind = kind
                                if kind == .range { showRange = true }
                            }
                        }
                    }
                    periodNav
                }
                group("Categoría") {
                    chip("Todas", on: model.categoryKey == nil) { model.categoryKey = nil }
                    ForEach(Array(VentasChartData.categoryBars(model.categorySummary, limit: 99).prefix(2))) { bar in
                        chip(bar.name, on: model.categoryKey == bar.key) { model.categoryKey = bar.key }
                    }
                    if let selected = model.selectedCategory,
                       !VentasChartData.categoryBars(model.categorySummary, limit: 99).prefix(2).contains(where: { $0.key == selected.key }) {
                        chip(selected.name, on: true) {}
                    }
                    if (model.categorySummary?.buckets.count ?? 0) > 2 {
                        chip("Más categorías ›", on: false) { showAllCategories = true }
                    }
                }
                .disabled(model.categorySummary == nil)
                if model.categorySummary == nil && !model.loading {
                    Text("Desglose por categoría no disponible en este servidor.").type(.caption, CB.textSecondary)
                }
                group("Estado") {
                    ForEach([SaleStatusGroup?.none, .paid, .pending, .notPaid, .review], id: \.self) { s in
                        chip(Self.statusTitle(s), on: model.status == s) { model.status = s }
                    }
                }
                group("Mostrar") {
                    chip("Ventas", on: model.concept == .all) { model.concept = .all }
                    chip("Propinas", on: model.concept == .propina) { model.concept = .propina }
                }
            }
            .padding(CB.gutter)
        }
        .background(CB.raised)
        .safeAreaInset(edge: .bottom) {
            PrimaryButton(title: "Ver ventas") { dismiss() }
                .padding(CB.gutter)
                .background(CB.raised)
        }
        .presentationBackground(CB.raised)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .scrollDismissesKeyboard(.interactively)
        .sheet(isPresented: $showRange) { RangeSheet(model: model) }
        .sheet(isPresented: $showAllCategories) { CategoryReportPicker(model: model) }
    }

    private var periodNav: some View {
        HStack(spacing: 0) {
            Button { if model.kind == .range { showRange = true } } label: {
                Text(model.periodTitle).type(.body).frame(minHeight: 44, alignment: .leading)
            }
            .buttonStyle(StateButtonStyle(role: .text, radius: 16, scales: false))
            .accessibilityLabel("Periodo: \(model.periodTitle)")
            Spacer()
            Button { model.step(-1); app.haptics.play(.selection) } label: {
                Text("‹").type(.navTitle).frame(width: 44, height: 44)
            }
            .buttonStyle(StateButtonStyle(role: .text, radius: 22, scales: false))
            .disabled(model.kind == .range)
            .accessibilityLabel("Periodo anterior")
            Button { model.step(1); app.haptics.play(.selection) } label: {
                Text("›").type(.navTitle).frame(width: 44, height: 44)
            }
            .buttonStyle(StateButtonStyle(role: .text, radius: 22, scales: false))
            .disabled(!model.canStepForward)
            .accessibilityLabel("Periodo siguiente")
        }
    }

    private func group<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).type(.label, CB.textSecondary)
            FlowLayout(spacing: 8) { content() }
        }
    }

    private func chip(_ title: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button { app.haptics.play(.selection); action() } label: {
            HStack(spacing: 4) {
                if on {
                    Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(CB.onAccent)
                        .accessibilityHidden(true)
                }
                Text(title).type(.body, on ? CB.onAccent : CB.inkStrong).lineLimit(2)
            }
            .padding(.horizontal, 16).frame(minHeight: 40)
            .background(Capsule().fill(on ? CB.accent : CB.soft))
            .frame(minHeight: 44)
        }
        .buttonStyle(StateButtonStyle(role: .text, radius: 20, scales: false))
        .accessibilityLabel(title)
        // Selected state is announced explicitly: the selected trait alone was not exposed through StateButtonStyle.
        .accessibilityValue(on ? "Seleccionado" : "")
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// Wrapping row for filter chips.
private struct FlowLayout: Layout {
    var spacing: CGFloat = 8
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, maxX: CGFloat = 0
        for v in subviews {
            let s = v.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > 0 && x + s.width > width { x = 0; y += row + spacing; row = 0 }
            x += s.width + spacing; row = max(row, s.height); maxX = max(maxX, x - spacing)
        }
        return CGSize(width: width.isFinite ? width : maxX, height: y + row)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, row: CGFloat = 0
        for v in subviews {
            let s = v.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
            if x > bounds.minX && x + s.width > bounds.maxX { x = bounds.minX; y += row + spacing; row = 0 }
            v.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: min(s.width, bounds.width), height: s.height))
            x += s.width + spacing; row = max(row, s.height)
        }
    }
}

private struct CategoryReportPicker: View {
    @Bindable var model: VentasModel
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    var body: some View {
        NavigationStack {
            List {
                Button {
                    model.categoryKey = nil; dismiss()
                } label: {
                    HStack { Text("Todas las categorías"); Spacer(); if model.categoryKey == nil { Image(systemName: "checkmark") } }
                        .frame(minHeight: 44)
                }
                Section("Categorías con ventas en este periodo") {
                    ForEach((model.categorySummary?.buckets ?? []).filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }) { bucket in
                        Button {
                            model.categoryKey = bucket.key; dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                Glyph(name: (ProductIcon(rawValue: bucket.icon) ?? .bag).assetName, size: 26, color: CB.iconProduct).frame(width: 44, height: 44)
                                Text(bucket.name).fixedSize(horizontal: false, vertical: true)
                                Spacer()
                                if model.categoryKey == bucket.key { Image(systemName: "checkmark") }
                            }.frame(minHeight: 44)
                        }
                    }
                }
                if model.categorySummary?.complete == false { Text("Resultados parciales del periodo.").foregroundStyle(CB.error) }
            }
            .tint(CB.accent)
            .searchable(text: $query, prompt: "Buscar categoría")
            .navigationTitle("Categorías").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancelar") { dismiss() } } }
        }
    }
}

/// Custom start/end date-time (half-open: the end minute is excluded).
private struct RangeSheet: View {
    @Bindable var model: VentasModel
    @Environment(\.dismiss) private var dismiss
    @State private var from = Date()
    @State private var to = Date()

    var body: some View {
        ScrollView {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("Rango").type(.navTitle)
                Spacer()
                Button("Cancelar") { dismiss() }.type(.label, CB.inkStrong).frame(minHeight: 44)
            }
            Text("Desde").type(.rowValue)
            DatePicker("Desde", selection: $from, in: ...Date(), displayedComponents: [.date, .hourAndMinute])
                .type(.rowValue)
                .datePickerStyle(.compact)
                .labelsHidden()
            Text("Hasta").type(.rowValue)
            DatePicker("Hasta", selection: $to, in: from..., displayedComponents: [.date, .hourAndMinute])
                .type(.rowValue)
                .datePickerStyle(.compact)
                .labelsHidden()
            if to.timeIntervalSince(from) > 93 * 86400 {
                Text("El rango máximo es de 93 días.").type(.label, CB.error)
            }
        }
        .padding(CB.gutter)
        }
        .background(CB.raised)
        .safeAreaInset(edge: .bottom) {
            PrimaryButton(title: "Aplicar", enabled: to > from && to.timeIntervalSince(from) <= 93 * 86400) {
                model.rangeFrom = from; model.rangeTo = to; dismiss()
            }
            .padding(CB.gutter)
            .background(CB.raised)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .onAppear { from = model.rangeFrom; to = model.rangeTo }
    }
}

struct SaleRow: View {
    let sale: Sale
    var tipFocus = false
    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 7) {
                Text(sale.numberLabel).type(.rowTitle)
                Text("\(Self.time(sale.createdAt)) · \(subtitle)\(sale.isDemo ? " · Demo" : "")").type(.caption, CB.textTertiary)
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 6) {
                Text(Money.short(tipFocus ? sale.tipAmountCents : sale.totalCents)).type(.section)
                if tipFocus {
                    Text("\(TipCopy.salePercent(sale).map { "\($0) de " } ?? "de ")\(Money.short(sale.subtotalAmountCents))").type(.caption, CB.textTertiary)
                } else if sale.hasTip {
                    Text("incl. propina \(Money.short(sale.tipAmountCents))").type(.caption, CB.textTertiary)
                }
                StatusChip(status: sale.status)
            }
        }
        .padding(.bottom, 12)
        .frame(minHeight: 65)
        .overlay(alignment: .bottom) { Rectangle().fill(CB.divider).frame(height: 1) }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var subtitle: String {
        if sale.source == .quick { return sale.concept?.isEmpty == false ? sale.concept! : "Cobro rápido" }
        let n = sale.itemCount
        return "\(n) \(n == 1 ? "producto" : "productos")"
    }

    static func time(_ d: Date) -> String {
        let f = DateFormatter(); f.locale = Locale(identifier: "es_MX"); f.dateFormat = "HH:mm"
        return f.string(from: d)
    }
}

struct StatusChip: View {
    let status: SaleStatus
    var body: some View {
        let (text, bg, ink): (String, Color, Color) = {
            switch status {
            case .paid: return ("Pagado", CB.chipPaidBg, CB.chipPaidInk)
            case .expired: return ("Vencido", CB.surface, CB.textMuted)  // [NOT IN PAPER] spec §6.3
            case .creationUnknown, .creating: return ("En revisión", CB.chipPendingBg, CB.chipPendingInk)
            case .creationFailed: return ("Sin QR", CB.surface, CB.textMuted)
            case .cancelled: return ("Cancelado", CB.surface, CB.textMuted)
            default: return ("Pendiente", CB.chipPendingBg, CB.chipPendingInk)
            }
        }()
        Text(text).type(.chip, ink)
            .padding(.vertical, 3).padding(.horizontal, 9)
            .background(RoundedRectangle(cornerRadius: 12).fill(bg))
    }
}

struct SaleDetailSheet: View {
    let saleId: String
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicType
    /// Ventas can show sales older than the cached first page; those are fetched by id.
    @State private var fetched: Sale?

    var body: some View {
        if let sale = app.sales.first(where: { $0.id == saleId }) ?? fetched {
            ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack {
                    Text(sale.numberLabel).type(.titleS)
                    Spacer()
                    StatusChip(status: sale.status)
                }
                Text(Money.full(sale.totalCents)).type(.statTotal)
                    .lineLimit(1).minimumScaleFactor(0.6)
                if sale.isDemo { Text("Venta de demostración. No se movió dinero.").type(.body, CB.pendingInk) }
                ShopifySyncIndicator(sale: sale)
                        WooCommerceSyncIndicator(sale: sale)
                VStack(spacing: 0) {
                    if sale.items.isEmpty {
                        line(sale.concept?.isEmpty == false ? sale.concept! : "Cobro rápido", Money.full(sale.subtotalAmountCents))
                    }
                    ForEach(sale.items, id: \.self) { i in
                        line("\(i.quantity) × \(i.displayName)", Money.full(i.unitPriceCents * i.quantity))
                    }
                }
                if sale.hasTip {
                    // Paper D07: Subtotal / Propina · 15% / Total cobrado (only once verified paid).
                    TipBreakdownLines(subtotalCents: sale.subtotalAmountCents, tipCents: sale.tipAmountCents,
                                      totalCents: sale.totalCents, percent: TipCopy.salePercent(sale),
                                      totalLabel: sale.status == .paid ? "Total cobrado" : "Total del cobro")
                }
                Text("Precios guardados al momento de la venta.").type(.caption, CB.textTertiary)
                VStack(alignment: .leading, spacing: 12) {
                    metadata("Método", sale.isDemo ? "Simulado · Demo" : "No disponible")
                    metadata("Referencia de pago", "No disponible")
                    if let number = sale.number { metadata("Número de venta", "\(number)") }
                    if sale.status == .paid, let paidAt = sale.paidAt {
                        metadata("Pagado", paidAt.formatted(date: .abbreviated, time: .shortened))
                    }
                    metadata("Cobrado por", "No disponible")
                }
                if sale.status == .creating || sale.status == .creationUnknown {
                    Text("El proveedor podría haber emitido el QR. Revisa esta venta antes de crear otro cobro.").type(.fine, CB.textSecondary)
                }
                if sale.status == .expired {
                    Text("El código venció. Si llega un pago tardío, lo verás aquí como Pagado.").type(.fine, CB.textSecondary)
                }
                if sale.status == .cancelled {
                    Text("Cancelaste este cobro en CoBo. Un QR guardado aún podría recibir un pago; lo verías aquí.")
                        .type(.fine, CB.textSecondary)
                }
                if sale.paymentIssues.contains("late_payment_store_review") {
                    Text("Llegó un pago después de iniciar la desconexión. Revisa el pedido en la tienda original antes de prepararlo.")
                        .type(.fine, CB.textSecondary)
                }
                if sale.status == .paid, sale.paidAfterCancel {
                    Text("Se pagó después de cancelarlo.").type(.fine, CB.textSecondary)
                        .accessibilityIdentifier("sale.paidAfterCancel")
                }
                Spacer(minLength: 0)
                if sale.status == .awaitingPayment, sale.qr?.qrString != nil {
                    PrimaryButton(title: "Mostrar QR") {
                        dismiss()
                        app.reopenCharge(sale)
                    }
                }
            }
            .padding(CB.gutter)
            .padding(.top, 8)
            }
            .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
            .presentationBackground(CB.raised)
            .presentationDetents(sale.hasTip || dynamicType.isAccessibilitySize ? [.large] : [.medium, .large])
            .presentationDragIndicator(.visible)
            .task { await app.pollOnce(saleId: sale.id) }
        } else {
            ProgressView()
                .frame(maxWidth: .infinity, minHeight: 200)
                .presentationDetents([.medium])
                .task { fetched = try? await app.service?.getSale(id: saleId) }
        }
    }

    private func metadata(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).type(.caption, CB.textTertiary)
            Text(value).type(.rowValue)
        }
    }

    private func line(_ a: String, _ b: String) -> some View {
        HStack { Text(a).type(.rowValue); Spacer(); Text(b).type(.rowValue) }
            .frame(minHeight: 44)
            .overlay(alignment: .bottom) { Rectangle().fill(CB.divider).frame(height: 1) }
    }
}
