import XCTest
@testable import CoBo

/// Propinas + Ventas (contract §5.1 / §5.2). Mirrors volcano/tests/backend/unit/tips-periods.test.js.
final class TipMathTests: XCTestCase {
    func testPercentOfSubtotalRoundsHalfUpLikeServer() {
        let cases: [(Int, Int, Int)] = [
            (15000, 1500, 2250), (333, 1500, 50), (1, 1000, 0), (5, 1000, 1), (4, 1000, 0),
            (10, 1500, 2), (12345, 2000, 2469), (10000, 1250, 1250), (999, 1275, 127), (200, 1, 0), (5000, 1, 1),
            (9_999_999, 2000, 2_000_000),
        ]
        for (sub, bp, tip) in cases { XCTAssertEqual(TipMath.tipCents(subtotalCents: sub, basisPoints: bp), tip, "\(sub) @ \(bp)") }
        for sub in 1...1500 {
            for bp in [1000, 1500, 2000, 1250, 333, 1] {
                let n = sub * bp
                XCTAssertEqual(TipMath.tipCents(subtotalCents: sub, basisPoints: bp), n / 10000 + (n % 10000 >= 5000 ? 1 : 0))
            }
        }
        XCTAssertEqual(TipMath.tipCents(subtotalCents: Int.max / 2, basisPoints: 1_000_000), Int.max, "overflow saturates, never wraps")
    }

    func testBreakdownNeverCompounds() {
        XCTAssertEqual(TipMath.breakdown(subtotalCents: 18500, choice: .preset(15)), TipBreakdown(subtotalCents: 18500, tipCents: 2775, totalCents: 21275))
        XCTAssertEqual(TipMath.breakdown(subtotalCents: 18500, choice: .customAmount(cents: 2500)).totalCents, 21000)
        XCTAssertEqual(TipMath.breakdown(subtotalCents: 18500, choice: .customPercent(basisPoints: 1200)).tipCents, 2220)
        XCTAssertEqual(TipMath.breakdown(subtotalCents: 18500, choice: .none), TipBreakdown(subtotalCents: 18500, tipCents: 0, totalCents: 18500))
    }

    func testTotalLimitIsTheBackendLimit() {
        XCTAssertEqual(TipMath.maxTotalCents, 9_999_999)
        XCTAssertFalse(TipMath.breakdown(subtotalCents: 9_090_908, choice: .preset(10)).exceedsLimit)
        XCTAssertTrue(TipMath.breakdown(subtotalCents: 9_090_909, choice: .preset(10)).exceedsLimit)
        // Paper D12: Monto $99,900 on a $185 subtotal → $100,085.00 exceeds.
        XCTAssertEqual(TipMath.breakdown(subtotalCents: 18500, choice: .customAmount(cents: 9_990_000)).totalCents, 10_008_500)
        XCTAssertTrue(TipMath.breakdown(subtotalCents: 18500, choice: .customAmount(cents: 9_990_000)).exceedsLimit)
        // No tip ≤ subtotal / ≤ 100 % cap (product decision).
        XCTAssertFalse(TipMath.breakdown(subtotalCents: 1000, choice: .customPercent(basisPoints: 50000)).exceedsLimit)
    }

    func testParsing() {
        XCTAssertEqual(TipMath.parsePercent("12.5"), 1250)
        XCTAssertEqual(TipMath.parsePercent("12,5"), 1250)
        XCTAssertEqual(TipMath.parsePercent("0.01"), 1)
        XCTAssertEqual(TipMath.parsePercent("15"), 1500)
        for bad in ["", "0", "0.00", "-5", "1.234", "abc", "1..2", "١٢"] { XCTAssertNil(TipMath.parsePercent(bad), bad) }
        XCTAssertEqual(TipMath.parseAmount("25.50"), 2550)
        XCTAssertEqual(TipMath.parseAmount("$25"), 2500)
        for bad in ["", "0", "-1", "1.234", "12e3", "nan", "inf"] { XCTAssertNil(TipMath.parseAmount(bad), bad) }
        XCTAssertEqual(TipMath.percentLabel(basisPoints: 1250), "12.5%")
        XCTAssertEqual(TipMath.percentLabel(basisPoints: 1225), "12.25%")
        XCTAssertEqual(TipMath.percentLabel(basisPoints: 1500), "15%")
    }

    func testWireShapeMatchesContract() {
        XCTAssertNil(TipChoice.none.wire, "Sin propina is never sent: same hash as a pre-v0.6 request")
        XCTAssertEqual(TipChoice.preset(15).wire, TipWire(mode: "percent", basisPoints: 1500, amountCents: nil))
        XCTAssertEqual(TipChoice.customPercent(basisPoints: 1250).wire, TipWire(mode: "percent", basisPoints: 1250, amountCents: nil))
        XCTAssertEqual(TipChoice.customAmount(cents: 2550).wire, TipWire(mode: "amount", basisPoints: nil, amountCents: 2550))
    }
}

final class TipEntryTests: XCTestCase {
    func testModeSwitchClearsInsteadOfReinterpreting() {
        var e = CustomTipEntry()
        e.press("2"); e.press("5")
        XCTAssertEqual(e.choice, .customAmount(cents: 2500))
        e.setMode(.percent)
        XCTAssertEqual(e.text, "", "25 pesos never silently becomes 25 %")
        XCTAssertNil(e.choice)
        e.press("1"); e.press("2"); e.press("."); e.press("5")
        XCTAssertEqual(e.choice, .customPercent(basisPoints: 1250))
        e.setMode(.percent)
        XCTAssertEqual(e.text, "12.5", "re-selecting the same mode keeps the value")
    }

    func testKeypadRejectsMalformedInput() {
        var e = CustomTipEntry()
        XCTAssertFalse(e.press("-"))
        XCTAssertFalse(e.press("e"))
        e.press("1"); e.press(".")
        XCTAssertFalse(e.press("."), "second decimal point")
        e.press("2"); e.press("3")
        XCTAssertFalse(e.press("4"), "third decimal")
        XCTAssertEqual(e.choice, .customAmount(cents: 123))
        var z = CustomTipEntry(); z.press("0")
        XCTAssertNil(z.choice, "zero cannot be applied")
        var big = CustomTipEntry()
        for _ in 0..<7 { big.press("9") }
        XCTAssertFalse(big.press("9"), "bounded digits")
    }

    func testReopenPrefillsLastCustom() {
        XCTAssertEqual(CustomTipEntry(from: .customAmount(cents: 2550)).text, "25.50")
        XCTAssertEqual(CustomTipEntry(from: .customPercent(basisPoints: 1250)).mode, .percent)
        XCTAssertEqual(CustomTipEntry(from: .customPercent(basisPoints: 1250)).text, "12.50")
        XCTAssertEqual(CustomTipEntry(from: .preset(10)).text, "")
    }
}

final class TipSelectionTests: XCTestCase {
    func testCartQuantityChangesRecomputePercentOnceOnWholeSubtotal() {
        let p = Product(id: "fraction", name: "Producto", priceCents: 5, stock: 3, icon: .sock, quickAccess: true)
        var cart = Cart()
        cart.add(p)
        var selection = TipSelection(); selection.apply(.preset(10))
        XCTAssertEqual(selection.breakdown(subtotalCents: cart.total(in: [p])).tipCents, 1)
        cart.add(p)
        XCTAssertEqual(selection.breakdown(subtotalCents: cart.total(in: [p])).tipCents, 1, "round the combined subtotal, not each unit")
        cart.add(p)
        XCTAssertFalse(cart.add(p), "tip must not change stock limits")
        XCTAssertEqual(selection.breakdown(subtotalCents: cart.total(in: [p])).totalCents, 17)
        selection.apply(.customPercent(basisPoints: 1250))
        XCTAssertEqual(selection.breakdown(subtotalCents: cart.total(in: [p])).tipCents, 2)
        selection.apply(.customAmount(cents: 25))
        cart.remove(p)
        XCTAssertEqual(selection.breakdown(subtotalCents: cart.total(in: [p])).totalCents, 35)
        XCTAssertEqual(cart.count, 2)
    }

    func testCartRetryRetainsSnapshotButChangedQuantityPriceOrTipGetsNewKey() {
        var p = Product(id: "a", name: "Producto", priceCents: 333, stock: 4, icon: .sock, quickAccess: true)
        var cart = Cart(); cart.add(p)
        let wire = TipChoice.preset(15).wire
        let first = CartChargeRequest.make(cart: cart, products: [p], tip: wire, retry: nil)
        XCTAssertNil(first.amountCents)
        XCTAssertEqual(first.items[0].unitPriceCents, 333)
        XCTAssertEqual(first.items[0].quantity, 1)
        XCTAssertEqual(CartChargeRequest.make(cart: cart, products: [p], tip: wire, retry: first), first)
        cart.add(p)
        XCTAssertNotEqual(CartChargeRequest.make(cart: cart, products: [p], tip: wire, retry: first).idempotencyKey, first.idempotencyKey)
        cart.remove(p); p.priceCents = 334
        XCTAssertNotEqual(CartChargeRequest.make(cart: cart, products: [p], tip: wire, retry: first).idempotencyKey, first.idempotencyKey)
        p.priceCents = 333
        XCTAssertNotEqual(CartChargeRequest.make(cart: cart, products: [p], tip: nil, retry: first).idempotencyKey, first.idempotencyKey)
        XCTAssertEqual(first.tip, wire, "later edits never mutate the submitted snapshot")
        XCTAssertEqual(first.items[0].quantity, 1)
    }
    func testDefaultIsZeroTipAndNoPositivePreselection() {
        let s = TipSelection()
        XCTAssertEqual(s.choice, .none)
        XCTAssertEqual(s.otherChipTitle, "Sin propina")
        XCTAssertTrue(s.otherChipSelected)
        XCTAssertNil(s.wire(tipsEnabled: true))
    }

    func testChipStatesAndSubtotalChanges() {
        var s = TipSelection()
        s.apply(.preset(15))
        XCTAssertEqual(s.otherChipTitle, "Otra")
        XCTAssertFalse(s.otherChipSelected)
        XCTAssertEqual(s.breakdown(subtotalCents: 10000).tipCents, 1500)
        XCTAssertEqual(s.breakdown(subtotalCents: 20000).tipCents, 3000, "percent recalculates with the subtotal")
        s.apply(.customAmount(cents: 2500))
        XCTAssertEqual(s.otherChipTitle, "$25")
        XCTAssertTrue(s.otherChipSelected)
        XCTAssertEqual(s.breakdown(subtotalCents: 10000).tipCents, 2500)
        XCTAssertEqual(s.breakdown(subtotalCents: 20000).tipCents, 2500, "a peso tip stays fixed")
        s.apply(.none)
        XCTAssertEqual(s.lastCustom, .customAmount(cents: 2500), "reopening pre-fills the last custom value")
        XCTAssertNil(s.wire(tipsEnabled: true))
    }

    func testTipsOffNeverSends() {
        var s = TipSelection(); s.apply(.preset(20))
        XCTAssertNil(s.wire(tipsEnabled: false))
        XCTAssertEqual(s.wire(tipsEnabled: true)?.basisPoints, 2000)
    }

    func testEquivalentPercentForAmount() {
        let b = TipMath.breakdown(subtotalCents: 18500, choice: .customAmount(cents: 2500))
        XCTAssertEqual(TipCopy.percentText(b, choice: .customAmount(cents: 2500)), "13.5% ")
        XCTAssertEqual(TipCopy.tipLine(b, choice: .customAmount(cents: 2500)), "Propina 13.5% · $25.00")
    }
}

final class SalesReportEngineTests: XCTestCase {
    func testAverageIsMeanOfEffectiveRatesNotWeightedTotalsOrPresetOnly() {
        var custom = sale(1, 12500, tip: 2500, status: .paid, at: "2026-11-20T12:00:00Z")
        custom.tipMode = "amount"; custom.tipBasisPoints = nil
        let all = [custom,
                   sale(2, 21275, tip: 2775, status: .paid, at: "2026-11-20T12:00:00Z"),
                   sale(3, 8000, status: .paid, at: "2026-11-20T12:00:00Z"),
                   sale(4, 20000, tip: 10000, status: .awaitingPayment, at: "2026-11-20T12:00:00Z")]
        let s = SalesReportEngine.summarize(all)
        XCTAssertEqual(s.averageTipBasisPoints, 2000, "mean of 25% and 15%, not 5275/28500 weighted rate")
        XCTAssertEqual(s.averageTipSampleCount, 2)
        XCTAssertEqual(s.averageTipLabel, "20%")
        XCTAssertEqual(s.withTipLabel, "2 de 3")
        var partial = s; partial.complete = false
        XCTAssertEqual(partial.averageTipLabel, "No disponible")
        partial = s; partial.averageTipSampleCount = 1
        XCTAssertEqual(partial.averageTipLabel, "No disponible")
        partial = s; partial.averageTipBasisPoints = nil
        XCTAssertEqual(partial.averageTipLabel, "No disponible", "old servers remain truthful")
        XCTAssertEqual(SalesReportEngine.summarize([]).averageTipLabel, "No disponible")
    }

    func testAverageRoundsOnlyFinalMeanAndRejectsInvalidSubtotal() {
        let low = sale(1, 20001, tip: 1, status: .paid, at: "2026-11-20T12:00:00Z") // 0.5 bp
        let high = sale(2, 20005, tip: 5, status: .paid, at: "2026-11-20T12:00:00Z") // 2.5 bp
        XCTAssertEqual(SalesReportEngine.summarize([low, high]).averageTipBasisPoints, 2, "1.5 rounds half up once")
        let nearHalf = sale(4, 20409, tip: 1, status: .paid, at: "2026-11-20T12:00:00Z") // ≈0.49 bp
        XCTAssertEqual(SalesReportEngine.summarize([low, nearHalf]).averageTipBasisPoints, 0,
                       "rounding each rate first would incorrectly produce 1 bp")
        let invalid = sale(3, 100, tip: 100, status: .paid, at: "2026-11-20T12:00:00Z")
        let s = SalesReportEngine.summarize([low, invalid])
        XCTAssertNil(s.averageTipBasisPoints)
        XCTAssertEqual(s.averageTipSampleCount, 1)
        XCTAssertEqual(s.averageTipLabel, "No disponible")
    }

    func testTipDenominatorRemovesTipStatusAndPaginationButPreservesScope() {
        let original = SalesReportQuery(period: .day(Date()), status: .pending, concept: "Mesa", tip: .withTip,
                                        limit: 30, cursor: "n10", includeSummary: false)
        let cohort = original.tipCohortQuery
        XCTAssertEqual(cohort.period, original.period)
        XCTAssertEqual(cohort.timeZone, original.timeZone)
        XCTAssertEqual(cohort.concept, "Mesa")
        XCTAssertNil(cohort.tip); XCTAssertNil(cohort.status); XCTAssertNil(cohort.cursor)
        XCTAssertTrue(cohort.includeSummary)
    }

    func testWithTipCountIncludesCustomAmountsOutsideVisiblePageAndExcludesPending() {
        var custom = sale(1, 12500, tip: 2500, status: .paid, at: "2026-11-20T12:00:00Z")
        custom.tipMode = "amount"; custom.tipBasisPoints = nil
        let all = [custom,
                   sale(2, 11500, tip: 1500, status: .paid, at: "2026-11-20T12:00:00Z"),
                   sale(3, 8000, status: .paid, at: "2026-11-20T12:00:00Z"),
                   sale(4, 12500, tip: 2500, status: .awaitingPayment, at: "2026-11-20T12:00:00Z")]
        let query = SalesReportQuery(period: .day(iso("2026-11-20T18:00:00Z")), timeZone: mx,
                                     status: .pending, tip: .withTip)
        let page = SalesReportEngine.page(all, query.tipCohortQuery)
        XCTAssertEqual(page.sales.count, 1)
        XCTAssertEqual(page.summary?.withTipLabel, "2 de 3")
        var incomplete = page.summary!
        incomplete.complete = false
        XCTAssertEqual(incomplete.withTipLabel, "No disponible")
        incomplete.complete = true; incomplete.paidSalesWithTip = 4
        XCTAssertEqual(incomplete.withTipLabel, "No disponible")
        XCTAssertEqual(SalesSummary().withTipLabel, "0 de 0")
    }

    let mx = TimeZone(identifier: "America/Mexico_City")!
    private func iso(_ s: String) -> Date { ISO8601DateFormatter().date(from: s)! }
    private func sale(_ n: Int, _ total: Int, tip: Int = 0, status: SaleStatus, at: String, concept: String? = nil) -> Sale {
        Sale(id: "s\(n)", number: n, totalCents: total, status: status, source: .quick, concept: concept, items: [], qr: nil,
             createdAt: iso(at), paidAt: nil, isDemo: true, subtotalCents: total - tip, tipCents: tip,
             tipMode: tip > 0 ? "percent" : "none", tipBasisPoints: tip > 0 ? 1500 : nil)
    }

    func testDayAndWeekBoundsInMerchantTimeZone() {
        let (f, t) = ReportPeriod.day(iso("2026-11-20T18:00:00Z")).bounds(timeZone: mx)
        XCTAssertEqual(f, iso("2026-11-20T06:00:00Z"))
        XCTAssertEqual(t, iso("2026-11-21T06:00:00Z"))
        let (wf, wt) = ReportPeriod.week(iso("2026-11-20T18:00:00Z")).bounds(timeZone: mx)
        XCTAssertEqual(wf, iso("2026-11-16T06:00:00Z"), "Monday start")
        XCTAssertEqual(wt, iso("2026-11-23T06:00:00Z"))
        XCTAssertEqual(ReportPeriod.dateString(iso("2026-11-20T05:30:00Z"), timeZone: mx), "2026-11-19", "23:30 local stays on the 19th")
    }

    func testSummaryCoversAllMatchesAndOnlyPaidIsReceived() {
        let all = [
            sale(1, 11500, tip: 1500, status: .paid, at: "2026-11-20T06:00:00Z", concept: "Mesa 4"),
            sale(2, 5000, status: .paid, at: "2026-11-20T18:00:00Z", concept: "Para llevar"),
            sale(3, 9600, tip: 1600, status: .awaitingPayment, at: "2026-11-20T20:00:00Z", concept: "mesa 7"),
            sale(4, 3000, status: .expired, at: "2026-11-21T05:59:59Z"),
            sale(5, 7000, status: .paid, at: "2026-11-21T06:00:00Z"),
        ]
        var q = SalesReportQuery(period: .day(iso("2026-11-20T18:00:00Z")), timeZone: mx)
        q.limit = 2
        let p1 = SalesReportEngine.page(all, q)
        XCTAssertEqual(p1.sales.map(\.number), [4, 3])
        XCTAssertEqual(p1.summary?.paid, SalesBucket(count: 2, subtotalCents: 15000, tipCents: 1500, totalCents: 16500))
        XCTAssertEqual(p1.summary?.pending.totalCents, 9600)
        XCTAssertEqual(p1.summary?.paidTipCents, 1500, "pending tips are not received")
        XCTAssertEqual(p1.summary?.notPaid.count, 1)
        q.cursor = p1.nextCursor; q.includeSummary = false
        let p2 = SalesReportEngine.page(all, q)
        XCTAssertEqual(p2.sales.map(\.number), [2, 1])
        XCTAssertNil(p2.nextCursor)

        var t = SalesReportQuery(period: .day(iso("2026-11-20T18:00:00Z")), timeZone: mx)
        t.tip = .withTip
        XCTAssertEqual(SalesReportEngine.page(all, t).sales.map(\.number), [3, 1])
        t.tip = nil; t.concept = "MESA"
        XCTAssertEqual(SalesReportEngine.page(all, t).sales.map(\.number), [3, 1])
        t.concept = "%"
        XCTAssertEqual(SalesReportEngine.page(all, t).sales.count, 4, "a bare wildcard is not a filter")
        t.concept = nil; t.status = .paid
        let paid = SalesReportEngine.page(all, t)
        XCTAssertEqual(paid.sales.map(\.number), [2, 1])
        XCTAssertEqual(paid.summary?.pending.count, 1, "status narrows the list, never the summary")
    }

    func testLegacySaleDecodesAsNoTip() throws {
        let json = #"{"id":"a","number":1,"totalCents":5000,"status":"paid","source":"quick","items":[],"createdAt":0,"paymentIssues":[],"isDemo":true}"#
        let s = try JSONDecoder().decode(Sale.self, from: Data(json.utf8))
        XCTAssertEqual(s.tipAmountCents, 0)
        XCTAssertEqual(s.subtotalAmountCents, 5000)
        XCTAssertFalse(s.hasTip)
    }
}

@MainActor
final class SalesAverageWireTests: XCTestCase {
    func testLiveSummaryDecodesNewAndLegacyContractsWithoutUsingRows() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let service = LiveService(baseURL: URL(string: "https://cobo.example.com")!, anonKey: "fixture-anon",
                                  session: InMemorySessionStore(AuthSession(accessToken: "fixture-token", refreshToken: nil, expiresAt: nil)),
                                  http: URLSession(configuration: config), paymentMode: .demo, env: [:])
        defer { StubURLProtocol.handle { _ in .http(500, "{}") } }
        for (fields, complete, expected) in [("", true, "No disponible"),
            (",\"averageTipBasisPoints\":2000,\"averageTipSampleCount\":2", true, "20%"),
            (",\"averageTipBasisPoints\":null,\"averageTipSampleCount\":0", true, "No disponible"),
            (",\"averageTipBasisPoints\":2000,\"averageTipSampleCount\":2", false, "No disponible")] {
            StubURLProtocol.handle { call in
                XCTAssertEqual(call.path, "/functions/sales-report/invoke")
                XCTAssertEqual(call.payload?["limit"] as? Int, 1)
                XCTAssertNil(call.payload?["tip"])
                return .http(200, """
                {"period":{"from":"2026-11-23T00:00:00Z","to":"2026-11-24T00:00:00Z"},"sales":[],"nextCursor":null,
                "summary":{"paid":{"count":3,"subtotalCents":38500,"tipCents":5275,"totalCents":43775},
                "pending":{"count":0,"subtotalCents":0,"tipCents":0,"totalCents":0},
                "notPaid":{"count":0,"subtotalCents":0,"tipCents":0,"totalCents":0},
                "review":{"count":0,"subtotalCents":0,"tipCents":0,"totalCents":0},
                "tips":{"paidSalesWithTip":2,"tipCents":5275\(fields)},"complete":\(complete)}}
                """)
            }
            let page = try await service.salesReport(SalesReportQuery(period: .day(Date()), tip: .withTip).tipCohortQuery)
            XCTAssertTrue(page.sales.isEmpty)
            XCTAssertEqual(page.summary?.averageTipLabel, expected)
            XCTAssertEqual(page.summary?.withTipLabel, complete ? "2 de 3" : "No disponible")
        }
    }
}

final class DemoTipTests: XCTestCase {
    @MainActor
    func testReportModelFetchesUnfilteredTipCohort() async throws {
        let demo = try await activeDemo()
        _ = try await demo.updateSettings(tipsEnabled: true)
        for (key, choice, paid) in [("custom", TipChoice.customAmount(cents: 2500), true),
                                    ("zero", TipChoice.none, true),
                                    ("pending", TipChoice.preset(15), false)] {
            let sale = try await demo.createSale(SaleRequest(idempotencyKey: key, items: [], amountCents: 10000,
                                                            concept: "Mesa", tip: choice.wire))
            if paid { await demo.demoSimulatePayment(saleId: sale.id) }
        }
        let model = VentasModel()
        model.concept = .propina; model.status = .pending; model.search = "Mesa"
        await model.reload(demo)
        XCTAssertNil(model.error)
        XCTAssertEqual(model.sales.count, 1)
        XCTAssertEqual(model.sales.first?.status, .awaitingPayment)
        XCTAssertEqual(model.summary?.paid.count, 1, "filtered summary alone would yield the wrong denominator")
        XCTAssertEqual(model.tipCohort?.withTipLabel, "1 de 2")
        XCTAssertEqual(model.tipCohort?.averageTipLabel, "25%")
        model.search = "No matches"
        await model.reload(demo)
        XCTAssertEqual(model.tipCohort?.withTipLabel, "0 de 0", "previous cohort cannot survive a scope change")
    }

    func testCartRetryAfterSettingsChangeKeepsTipAndDecrementsOnlySoldUnitsOnce() async throws {
        let demo = try await activeDemo()
        await demo.demoSeedProducts()
        _ = try await demo.updateSettings(tipsEnabled: true)
        let products = try await demo.listProducts()
        let p = try XCTUnwrap(products.first { $0.stock != nil })
        var cart = Cart(); cart.add(p); cart.add(p)
        let request = CartChargeRequest.make(cart: cart, products: products, tip: TipChoice.preset(15).wire, retry: nil)
        let sale = try await demo.createSale(request)
        XCTAssertEqual(sale.subtotalAmountCents, p.priceCents * 2)
        XCTAssertEqual(sale.tipAmountCents, TipMath.tipCents(subtotalCents: p.priceCents * 2, basisPoints: 1500))
        XCTAssertEqual(sale.items.count, 1)
        XCTAssertEqual(sale.items[0].quantity, 2)
        _ = try await demo.updateSettings(tipsEnabled: false)
        let retry = try await demo.createSale(request)
        XCTAssertEqual(retry, sale, "settings changed after creation must not rewrite an existing charge")
        _ = await demo.demoSimulatePayment(saleId: sale.id)
        _ = await demo.demoSimulatePayment(saleId: sale.id)
        let after = try await demo.listProducts()
        XCTAssertEqual(after.first { $0.id == p.id }?.stock, p.stock! - 2)
        let paid = try await demo.getSale(id: sale.id)
        XCTAssertEqual(paid.tipAmountCents, sale.tipAmountCents)
        XCTAssertEqual(paid.totalCents, sale.totalCents)
    }

    private func activeDemo() async throws -> DemoService {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "rico@ejemplo.com", password: DemoFixture.password)
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Tacos", email: "r@e.com"))
        _ = try await demo.submitBankAccount(holderName: "R", clabe: "002010077777777771", entity: .person, idempotencyKey: "k", acknowledgeUnknownPrevious: false)
        await demo.demoSetBankStatus(.active)
        return demo
    }

    func testTipsOffByDefaultThenSnapshotted() async throws {
        let demo = try await activeDemo()
        let m0 = try await demo.currentMerchant()
        XCTAssertEqual(m0?.tipsOn, false)
        do {
            _ = try await demo.createSale(SaleRequest(idempotencyKey: "a", items: [], amountCents: 18500, concept: nil, tip: TipChoice.preset(15).wire))
            XCTFail("tips are off")
        } catch {}
        _ = try await demo.updateSettings(tipsEnabled: true)
        let s = try await demo.createSale(SaleRequest(idempotencyKey: "b", items: [], amountCents: 18500, concept: nil, tip: TipChoice.preset(15).wire))
        XCTAssertEqual([s.subtotalAmountCents, s.tipAmountCents, s.totalCents], [18500, 2775, 21275])
        let c = try await demo.createSale(SaleRequest(idempotencyKey: "c", items: [], amountCents: 18500, concept: nil, tip: TipChoice.customAmount(cents: 2500).wire))
        XCTAssertEqual(c.totalCents, 21000)
        let retry = try await demo.createSale(SaleRequest(idempotencyKey: "c", items: [], amountCents: 18500, concept: nil, tip: TipChoice.customAmount(cents: 2500).wire))
        XCTAssertEqual(retry.id, c.id, "same key → same sale")
        do {
            _ = try await demo.createSale(SaleRequest(idempotencyKey: "d", items: [], amountCents: 18500, concept: nil, tip: TipChoice.customAmount(cents: 9_990_000).wire))
            XCTFail("over the total limit")
        } catch {}
        let paid = await demo.demoSimulatePayment(saleId: s.id)
        XCTAssertEqual(paid?.tipAmountCents, 2775)
        var q = SalesReportQuery(period: .day(Date())); q.tip = .withTip
        let report = try await demo.salesReport(q)
        XCTAssertEqual(report.summary?.paidTipCents, 2775)
        XCTAssertEqual(report.summary?.pending.tipCents, 2500)
    }
}
