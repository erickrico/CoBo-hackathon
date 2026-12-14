import XCTest
@testable import CoBo

/// Paper p-A-0 feedback (c-hky38a / c-ybdu25 / c-zy9n9y): chart inputs come only from report aggregates.
@MainActor
final class VentasChartTests: XCTestCase {
    private func bucket(_ key: String, _ name: String, paid: Int, count: Int = 1, pending: Int = 0) -> CategorySalesBucket {
        CategorySalesBucket(key: key, categoryId: key, name: name, icon: "bag",
                            paid: CategorySalesAmount(count: paid > 0 ? count : 0, subtotalCents: paid),
                            pending: CategorySalesAmount(count: pending > 0 ? 1 : 0, subtotalCents: pending))
    }

    func testCategoryBarsArePaidSubtotalsLargestFirstAndSkipUnpaidBuckets() {
        let summary = CategorySalesSummary(buckets: [bucket("a", "Bebidas", paid: 10000),
                                                     bucket("b", "Comida", paid: 20000),
                                                     bucket("c", "Postres", paid: 0, pending: 5000)], complete: true)
        let bars = VentasChartData.categoryBars(summary)
        XCTAssertEqual(bars.map(\.name), ["Comida", "Bebidas"])
        XCTAssertEqual(bars.map(\.cents), [20000, 10000])
        XCTAssertEqual(VentasChartData.categoryBars(nil), [])
    }

    func testTailFoldsIntoOtrasWithSummedSubtotalButNoSummedCount() {
        let buckets = (1...7).map { bucket("k\($0)", "C\($0)", paid: $0 * 1000, count: 2) }
        let bars = VentasChartData.categoryBars(CategorySalesSummary(buckets: buckets, complete: true), limit: 5)
        XCTAssertEqual(bars.count, 5)
        XCTAssertEqual(bars.last?.key, nil)
        XCTAssertEqual(bars.last?.name, "Otras 3")
        XCTAssertEqual(bars.last?.cents, 1000 + 2000 + 3000)
        XCTAssertNil(bars.last?.count, "Bucket counts overlap and must never be summed")
    }

    func testShareOnlyWhenCompleteAndPositive() {
        let complete = CategorySalesSummary(buckets: [bucket("a", "A", paid: 10000), bucket("b", "B", paid: 20000)], complete: true)
        XCTAssertEqual(VentasChartData.share(10000, of: complete) ?? 0, 1.0 / 3.0, accuracy: 0.0001)
        XCTAssertEqual(VentasChartData.percent(1.0 / 3.0), "33%")
        XCTAssertEqual(VentasChartData.percent(0.004), "<1%")
        XCTAssertNil(VentasChartData.share(10000, of: CategorySalesSummary(buckets: complete.buckets, complete: false)))
        XCTAssertNil(VentasChartData.share(0, of: CategorySalesSummary(buckets: [], complete: true)))
    }

    func testCategoryChartFromMixedSaleExcludesTip() {
        let item1 = SaleItem(productId: "p", name: "Bebida", unitPriceCents: 10000, quantity: 1)
        var drink = item1; drink.categoryId = "drinks"; drink.categoryName = "Bebidas"; drink.categorySnapshotVersion = 1
        var food = SaleItem(productId: "q", name: "Comida", unitPriceCents: 20000, quantity: 1)
        food.categoryId = "food"; food.categoryName = "Comida"; food.categorySnapshotVersion = 1
        var sale = Sale(id: "s", number: 1, totalCents: 34500, status: .paid, source: .items, concept: nil,
                        items: [drink, food], qr: nil, createdAt: Date(), paidAt: Date())
        sale.subtotalCents = 30000; sale.tipCents = 4500
        let bars = VentasChartData.categoryBars(SalesReportEngine.categorySummary([sale]))
        XCTAssertEqual(bars.reduce(0) { $0 + $1.cents }, 30000, "The $45 tip is never allocated to categories")
    }

    func testActiveFilterCountAndClearKeepPeriod() {
        let m = VentasModel()
        m.kind = .week
        XCTAssertEqual(m.activeFilterCount, 0)
        m.categoryKey = "drinks"; m.status = .paid; m.concept = .propina; m.search = "mesa"
        XCTAssertEqual(m.activeFilterCount, 4)
        m.search = "   "
        XCTAssertEqual(m.activeFilterCount, 3)
        m.clearFilters()
        XCTAssertEqual(m.activeFilterCount, 0)
        XCTAssertEqual(m.kind, .week, "Clearing filters never changes the period")
    }
    func testModeSwitchPreservesEveryAppliedFilterAndCustomPeriod() throws {
        let model = VentasModel()
        model.kind = .range
        model.rangeFrom = Date(timeIntervalSince1970: 1_790_000_000)
        model.rangeTo = model.rangeFrom.addingTimeInterval(7200)
        model.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Mexico_City"))
        model.categoryKey = "drinks"; model.status = .paid
        model.concept = .propina; model.search = "Mesa"
        let before = model.query()
        for mode in [VentasModel.DisplayMode.breakdown, .charts, .breakdown] {
            model.displayMode = mode
            let after = model.query()
            XCTAssertEqual(after.period.bounds(timeZone: model.timeZone).from, before.period.bounds(timeZone: model.timeZone).from)
            XCTAssertEqual(after.period.bounds(timeZone: model.timeZone).to, before.period.bounds(timeZone: model.timeZone).to)
            XCTAssertEqual(after.categoryKey, before.categoryKey)
            XCTAssertEqual(after.status, before.status)
            XCTAssertEqual(after.concept, before.concept)
            XCTAssertEqual(after.tip, before.tip)
            XCTAssertEqual(model.activeFilterCount, 4)
        }
        model.clearFilters()
        XCTAssertEqual(model.displayMode, .breakdown)
        XCTAssertEqual(model.kind, .range)
        XCTAssertEqual(model.rangeFrom, Date(timeIntervalSince1970: 1_790_000_000))
    }

    func testModeSwitchRetainsFetchedMoneyAndTipCohort() async throws {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "rico@ejemplo.com", password: DemoFixture.password)
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Tacos", email: "r@e.com"))
        _ = try await demo.submitBankAccount(holderName: "R", clabe: "002010077777777771", entity: .person, idempotencyKey: "k", acknowledgeUnknownPrevious: false)
        await demo.demoSetBankStatus(.active)
        _ = try await demo.updateSettings(tipsEnabled: true)
        let sale = try await demo.createSale(SaleRequest(idempotencyKey: "report-mode", items: [], amountCents: 10000,
                                                        concept: "Mesa", tip: TipChoice.customAmount(cents: 2500).wire))
        await demo.demoSimulatePayment(saleId: sale.id)
        let model = VentasModel()
        model.status = .paid; model.concept = .propina; model.search = "Mesa"
        await model.reload(demo)
        XCTAssertNil(model.error)
        XCTAssertEqual(model.summary?.paidTipCents, 2500)
        XCTAssertEqual(model.summary?.paid.totalCents, 12500)
        XCTAssertEqual(model.tipCohort?.averageTipLabel, "25%")
        let loadedSales = model.sales
        let paidTip = model.summary?.paidTipCents
        let cohort = model.tipCohort?.averageTipLabel
        let query = model.query()
        for mode in [VentasModel.DisplayMode.breakdown, .charts] {
            model.displayMode = mode
            XCTAssertEqual(model.query(), query, "View mode must not change report scope or money semantics")
            XCTAssertEqual(model.sales, loadedSales, "Changing views preserves fetched rows")
            XCTAssertEqual(model.summary?.paidTipCents, paidTip)
            XCTAssertEqual(model.tipCohort?.averageTipLabel, cohort)
            XCTAssertFalse(model.loading)
        }
    }

}
