import Foundation

/// Ventas reporting (contract §5.2). Live: `sales-report` computes everything server-side over all persisted
/// sales. Demo: `SalesReportEngine` applies the identical rules to the on-device ledger.
enum ReportPeriod: Equatable, Sendable {
    /// Calendar day containing `date`, in `timeZone`.
    case day(Date)
    /// Week (Monday start) containing `date`.
    case week(Date)
    /// Half-open custom date-time range [from, to).
    case range(from: Date, to: Date)

    /// [from, to) in `timeZone`, using a Monday-first Gregorian calendar (es-MX).
    func bounds(timeZone: TimeZone) -> (from: Date, to: Date) {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        cal.firstWeekday = 2
        switch self {
        case .day(let d):
            let start = cal.startOfDay(for: d)
            return (start, cal.date(byAdding: .day, value: 1, to: start) ?? start.addingTimeInterval(86400))
        case .week(let d):
            let interval = cal.dateInterval(of: .weekOfYear, for: d)
            let start = interval?.start ?? cal.startOfDay(for: d)
            return (start, cal.date(byAdding: .day, value: 7, to: start) ?? start.addingTimeInterval(7 * 86400))
        case .range(let from, let to):
            return (from, to)
        }
    }

    /// Local calendar date string for the wire ("YYYY-MM-DD").
    static func dateString(_ d: Date, timeZone: TimeZone) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let c = cal.dateComponents([.year, .month, .day], from: d)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }
}

/// Status groups. Only `.paid` is money the server verified as received.
enum SaleStatusGroup: String, CaseIterable, Sendable {
    case paid, pending, notPaid = "not_paid", review

    init(_ status: SaleStatus) {
        switch status {
        case .paid: self = .paid
        case .creating, .awaitingPayment: self = .pending
        case .expired, .creationFailed, .cancelled: self = .notPaid
        case .creationUnknown: self = .review
        }
    }
}

enum TipFilter: String, Sendable { case withTip = "with_tip", withoutTip = "without_tip" }

struct SalesReportQuery: Equatable, Sendable {
    var period: ReportPeriod
    var timeZone: TimeZone = .current
    var status: SaleStatusGroup? = nil
    /// Case-insensitive substring of the concept. Not accent-insensitive on the server.
    var concept: String? = nil
    /// "Propina" reporting filter.
    var tip: TipFilter? = nil
    var limit = 30
    var cursor: String? = nil
    var includeSummary = true
    var categoryKey: String? = nil
    var includeCategorySummary = false

    /// Denominator includes all paid sales in the same period/search, including zero/custom tips.
    /// Status only filters rows; tip must be removed before requesting this server aggregate.
    var tipCohortQuery: SalesReportQuery {
        var q = self
        q.tip = nil; q.status = nil; q.cursor = nil; q.limit = 1; q.includeSummary = true
        q.categoryKey = nil; q.includeCategorySummary = false
        return q
    }
}

struct SalesBucket: Equatable, Codable, Sendable {
    var count = 0
    var subtotalCents = 0
    var tipCents = 0
    var totalCents = 0
}

struct SalesSummary: Equatable, Codable, Sendable {
    var paid = SalesBucket()
    var pending = SalesBucket()
    var notPaid = SalesBucket()
    var review = SalesBucket()
    /// Paid sales only: tips are never "received" before the sale is verified paid.
    var paidSalesWithTip = 0
    var paidTipCents = 0
    /// Arithmetic mean effective rate of paid positive-tip sales, including fixed amounts.
    /// Optional for older servers; never inferred from total buckets or visible rows.
    var averageTipBasisPoints: Int? = nil
    var averageTipSampleCount: Int? = nil
    /// False when the server capped the aggregation (show "totales parciales").
    var complete = true

    var withTipLabel: String {
        guard complete, paidSalesWithTip >= 0, paidSalesWithTip <= paid.count else { return "No disponible" }
        return "\(paidSalesWithTip) de \(paid.count)"
    }

    var averageTipLabel: String {
        guard complete, paidSalesWithTip > 0, averageTipSampleCount == paidSalesWithTip,
              let basisPoints = averageTipBasisPoints, basisPoints >= 0 else { return "No disponible" }
        return TipMath.percentLabel(basisPoints: basisPoints)
    }
}

struct SalesReportPage: Equatable, Sendable {
    var from: Date
    var to: Date
    var sales: [Sale]
    var nextCursor: String?
    var summary: SalesSummary?
    var categorySummary: CategorySalesSummary? = nil
}

struct CategorySalesAmount: Codable, Equatable, Sendable {
    var count = 0
    var subtotalCents = 0
}

struct CategorySalesBucket: Codable, Equatable, Identifiable, Sendable {
    var key: String
    var categoryId: String?
    var name: String
    var icon: String
    var paid = CategorySalesAmount()
    var pending = CategorySalesAmount()
    var notPaid = CategorySalesAmount()
    var review = CategorySalesAmount()
    var id: String { key }
}

struct CategorySalesSummary: Codable, Equatable, Sendable {
    var buckets: [CategorySalesBucket]
    var complete: Bool
}

/// Pure implementation of the §5.2 rules (demo ledger, unit tests).
enum SalesReportEngine {
    static func categoryKey(_ item: SaleItem) -> String {
        guard item.categorySnapshotVersion == 1 else { return "historical_unknown" }
        return item.categoryId ?? "uncategorized"
    }

    static func categoryAmounts(_ sale: Sale) -> [String: Int] {
        if sale.source == .quick { return ["quick": sale.subtotalAmountCents] }
        return sale.items.reduce(into: [:]) { sums, item in
            sums[categoryKey(item), default: 0] += item.unitPriceCents * item.quantity
        }
    }

    static func categorySummary(_ sales: [Sale]) -> CategorySalesSummary {
        var buckets: [String: CategorySalesBucket] = [:]
        var complete = true
        // Latest matching snapshot supplies display name; never use today's product classification.
        for sale in sales.sorted(by: { $0.createdAt > $1.createdAt }) {
            let amounts = categoryAmounts(sale)
            if amounts.values.reduce(0, +) != sale.subtotalAmountCents { complete = false }
            for (key, cents) in amounts {
                let item = sale.items.first { categoryKey($0) == key }
                let virtualNames = ["uncategorized": "Sin categoría", "historical_unknown": "Sin registro histórico", "quick": "Cobro rápido"]
                var b = buckets[key] ?? CategorySalesBucket(key: key, categoryId: virtualNames[key] == nil ? item?.categoryId : nil,
                    name: virtualNames[key] ?? item?.categoryName ?? "Categoría", icon: item?.categoryIcon?.rawValue ?? "bag")
                switch SaleStatusGroup(sale.status) {
                case .paid: b.paid.count += 1; b.paid.subtotalCents += cents
                case .pending: b.pending.count += 1; b.pending.subtotalCents += cents
                case .notPaid: b.notPaid.count += 1; b.notPaid.subtotalCents += cents
                case .review: b.review.count += 1; b.review.subtotalCents += cents
                }
                buckets[key] = b
            }
        }
        return CategorySalesSummary(buckets: buckets.values.sorted { ($0.name, $0.key) < ($1.name, $1.key) }, complete: complete)
    }
    static func matches(_ s: Sale, _ q: SalesReportQuery, from: Date, to: Date) -> Bool {
        guard s.createdAt >= from, s.createdAt < to else { return false }
        if let term = normalized(q.concept) {
            guard (s.concept ?? "").range(of: term, options: [.caseInsensitive]) != nil else { return false }
        }
        switch q.tip {
        case .withTip?: if s.tipAmountCents == 0 { return false }
        case .withoutTip?: if s.tipAmountCents != 0 { return false }
        case nil: break
        }
        return true
    }

    /// Mirrors the server: `%`, `_` and `\` are stripped; whitespace collapsed; empty means no filter.
    static func normalized(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let stripped = raw.replacingOccurrences(of: "[%_\\\\]", with: " ", options: .regularExpression)
        let t = stripped.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return t.isEmpty ? nil : t
    }

    static func summarize(_ sales: [Sale]) -> SalesSummary {
        var s = SalesSummary()
        var effectiveRateSum = Decimal.zero
        var validTipCount = 0
        for sale in sales {
            func add(_ b: inout SalesBucket) {
                b.count += 1; b.subtotalCents += sale.subtotalAmountCents; b.tipCents += sale.tipAmountCents; b.totalCents += sale.totalCents
            }
            switch SaleStatusGroup(sale.status) {
            case .paid:
                add(&s.paid)
                if sale.tipAmountCents > 0 {
                    s.paidSalesWithTip += 1
                    if sale.subtotalAmountCents > 0 {
                        effectiveRateSum += Decimal(sale.tipAmountCents) * 10000 / Decimal(sale.subtotalAmountCents)
                        validTipCount += 1
                    }
                }
            case .pending: add(&s.pending)
            case .notPaid: add(&s.notPaid)
            case .review: add(&s.review)
            }
        }
        s.paidTipCents = s.paid.tipCents
        s.averageTipSampleCount = validTipCount
        if validTipCount > 0 && validTipCount == s.paidSalesWithTip {
            var mean = effectiveRateSum / Decimal(validTipCount)
            var rounded = Decimal.zero
            NSDecimalRound(&rounded, &mean, 0, .plain)
            s.averageTipBasisPoints = NSDecimalNumber(decimal: rounded).intValue
        }
        return s
    }

    /// Stable order: sale number descending; cursor "n<number>".
    static func page(_ all: [Sale], _ q: SalesReportQuery) -> SalesReportPage {
        let (from, to) = q.period.bounds(timeZone: q.timeZone)
        let scoped = all.filter { matches($0, q, from: from, to: to) }
            .sorted { ($0.number ?? 0, $0.id) > ($1.number ?? 0, $1.id) }
        var listed = scoped
        if let category = q.categoryKey {
            listed = listed.filter { categoryAmounts($0)[category] != nil }.map { sale in
                var sale = sale
                sale.categorySubtotalCents = categoryAmounts(sale)[category]
                sale.categoryAttributionComplete = categoryAmounts(sale).values.reduce(0, +) == sale.subtotalAmountCents
                return sale
            }
        }
        if let g = q.status { listed = listed.filter { SaleStatusGroup($0.status) == g } }
        if let c = q.cursor, c.hasPrefix("n"), let n = Int(c.dropFirst()) { listed = listed.filter { ($0.number ?? 0) < n } }
        let page = Array(listed.prefix(max(1, min(q.limit, 50))))
        let next = page.count == max(1, min(q.limit, 50)) && listed.count > page.count ? page.last?.number.map { "n\($0)" } : nil
        return SalesReportPage(from: from, to: to, sales: page, nextCursor: next,
                               summary: q.includeSummary && q.categoryKey == nil ? summarize(scoped) : nil,
                               categorySummary: q.includeCategorySummary || q.categoryKey != nil ? categorySummary(scoped) : nil)
    }
}
