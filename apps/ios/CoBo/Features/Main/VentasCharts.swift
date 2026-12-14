import SwiftUI

/// Chart inputs for Ventas (Paper p-A-0 C05/C06 feedback: "simplify" + "graphs"). Everything here is derived
/// from the `sales-report` aggregates already in the contract (§5.2 `summary` and `categorySummary`). There is
/// no time series in the contract, so no per-day/hour chart is drawn, and loaded rows are never aggregated.
enum VentasChartData {
    struct CategoryBar: Identifiable, Equatable {
        /// Bucket key, or nil for the folded "Otras" bar.
        var key: String?
        var name: String
        var icon: String
        /// Paid merchandise subtotal only. Category buckets carry no tips by contract.
        var cents: Int
        /// Distinct paid sales; nil for "Otras" because bucket counts overlap and must not be summed.
        var count: Int?
        var id: String { key ?? "__other" }
    }

    /// Paid category subtotals, largest first. With more than `limit` buckets the tail folds into one "Otras"
    /// bar: summing subtotals is valid (each sale's subtotal is split across buckets), summing counts is not.
    static func categoryBars(_ summary: CategorySalesSummary?, limit: Int = 5) -> [CategoryBar] {
        let paid = (summary?.buckets ?? []).filter { $0.paid.count > 0 }
            .sorted { (a: CategorySalesBucket, b: CategorySalesBucket) -> Bool in
                if a.paid.subtotalCents != b.paid.subtotalCents { return a.paid.subtotalCents > b.paid.subtotalCents }
                return (a.name, a.key) < (b.name, b.key)
            }
        let bars = paid.map { CategoryBar(key: $0.key, name: $0.name, icon: $0.icon, cents: $0.paid.subtotalCents, count: $0.paid.count) }
        guard bars.count > limit, limit > 1 else { return bars }
        let rest = bars.dropFirst(limit - 1)
        return Array(bars.prefix(limit - 1))
            + [CategoryBar(key: nil, name: "Otras \(rest.count)", icon: "bag", cents: rest.reduce(0) { $0 + $1.cents }, count: nil)]
    }

    /// Share of the paid category subtotal. Only shown when the summary is complete (otherwise the denominator
    /// is a lower bound and the percentage would be invented).
    static func share(_ cents: Int, of summary: CategorySalesSummary?) -> Double? {
        guard let summary, summary.complete else { return nil }
        let total = summary.buckets.reduce(0) { $0 + $1.paid.subtotalCents }
        guard total > 0, cents >= 0 else { return nil }
        return Double(cents) / Double(total)
    }

    static func percent(_ share: Double) -> String {
        let p = share * 100
        if p > 0 && p < 1 { return "<1%" }
        return "\(Int(p.rounded()))%"
    }

}

/// Horizontal bars, one per category (paid subtotal, no tips). Tapping a bar selects that category; with a
/// selection the other bars are muted so the chosen one reads against the rest of the period.
struct CategoryBarsChart: View {
    let bars: [VentasChartData.CategoryBar]
    let summary: CategorySalesSummary?
    var selectedKey: String? = nil
    var onSelect: (String) -> Void
    var onMore: (() -> Void)? = nil
    @Environment(\.dynamicTypeSize) private var dynamicType

    var body: some View {
        let maxCents = max(bars.map(\.cents).max() ?? 0, 1)
        VStack(alignment: .leading, spacing: 14) {
            ForEach(bars) { bar in
                let selected = selectedKey == nil || bar.key == selectedKey
                Button { if let key = bar.key { onSelect(key) } else { onMore?() } } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        // Accessibility sizes stack name over value so long names never squeeze the amount.
                        let row = dynamicType.isAccessibilitySize
                            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                        row {
                            Text(bar.name).type(.rowTitle, selected ? CB.inkStrong : CB.textSecondary)
                                .lineLimit(dynamicType.isAccessibilitySize ? nil : 2)
                            if !dynamicType.isAccessibilitySize { Spacer(minLength: 8) }
                            Text(value(bar)).type(.rowValue, selected ? CB.inkStrong : CB.textSecondary)
                        }
                        GeometryReader { geo in
                            Capsule().fill(CB.segmentTrack)
                                .overlay(alignment: .leading) {
                                    Capsule().fill(selected ? CB.accent : CB.outline)
                                        .frame(width: max(6, geo.size.width * CGFloat(bar.cents) / CGFloat(maxCents)))
                                }
                        }
                        .frame(height: 10)
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(StateButtonStyle(role: .text, radius: 12, scales: false))
                .accessibilityElement(children: .ignore)
                .accessibilityAddTraits(.isButton) // .ignore rebuilds the element; keep it announced as a button
                .accessibilityLabel(a11y(bar))
                .accessibilityValue(bar.key != nil && bar.key == selectedKey ? "Seleccionada" : "")
                .accessibilityHint(bar.key == nil ? "Abre todas las categorías" : "Filtra el reporte por esta categoría")
                .accessibilityAddTraits(bar.key == selectedKey && selectedKey != nil ? .isSelected : [])
                .accessibilityIdentifier("report.bar.\(bar.id)")
            }
        }
    }

    /// V01: "$200.00 · 67%"; the share is omitted when the summary is partial.
    private func value(_ bar: VentasChartData.CategoryBar) -> String {
        Money.full(bar.cents) + (VentasChartData.share(bar.cents, of: summary).map { " · \(VentasChartData.percent($0))" } ?? "")
    }

    private func a11y(_ bar: VentasChartData.CategoryBar) -> String {
        var parts = [bar.name, "\(Money.short(bar.cents)) pesos"]
        if let share = VentasChartData.share(bar.cents, of: summary) { parts.append("\(VentasChartData.percent(share)) del subtotal por categorías") }
        if let n = bar.count { parts.append("\(n) \(n == 1 ? "venta" : "ventas")") }
        return parts.joined(separator: ", ")
    }
}
