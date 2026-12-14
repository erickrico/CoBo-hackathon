import XCTest

#if DEBUG
@MainActor final class CajaDiagnosticsTests: XCTestCase {
    func testOptInAndAllowlistedBoundedPrivateFreeSnapshot() async throws {
        XCTAssertFalse(CajaDiagnostics.isEnabled(arguments: []))
        XCTAssertTrue(CajaDiagnostics.isEnabled(arguments: ["-cobo-caja-diagnostics"]))
        XCTAssertTrue(CajaDiagnostics.isEnabled(arguments: ["-cobo-connection-diagnostics"]))
        let secret = "DO-NOT-RECORD-private-name-token-account-query"
        let app = AppModel(setup: .misconfigured(secret), haptics: RecordingHaptics())
        let product = Product(id: secret, name: secret, priceCents: 12345, stock: 1, icon: .box, quickAccess: true)
        app.products = [product]
        app.recordDisconnectRefusal(CommerceDisconnectBlock(reason: secret), provider: "shopify")
        let results = CatalogResults()
        await results.load(CatalogQuery()) { _ in CatalogPage(products: [product], nextOffset: nil) }
        results.error = secret
        let recorder = CajaDiagnostics(capacity: 500)
        recorder.sample(query: CatalogQuery(query: secret, categoryId: secret), results: results, app: app)
        recorder.geometry(.grid, CGRect(x: 0, y: 2000, width: 300, height: 400))
        recorder.scroll(offset: 120, contentHeight: 2400)
        for _ in 0..<300 { recorder.record(.queryFailed, error: CajaDiagnostics.errorKind(ServiceError.validation(secret))) }
        let data = try recorder.encoded()
        XCTAssertLessThan(data.count, 200_000)
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains(secret))
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(Set(root.keys), ["version", "capturedAt", "active", "metrics", "bounds", "scroll", "events"])
        let metrics = try XCTUnwrap(root["metrics"] as? [String: Int])
        XCTAssertEqual(Set(metrics.keys), ["appProducts", "appDisplayable", "catalogRevision", "commerceGeneration", "pathDepth", "cartCount", "chargePresent", "tabCaja", "routeMain", "catalogLoaded", "queryLength", "categoryFilter", "uncategorized", "quickAccess", "hidden", "queryOffset", "nextOffset", "queryProducts", "displayFiltered", "renderableProducts", "groupedTiles", "loading", "hasError", "serverShopifyPendingSync", "serverWooPendingSync", "shopifyStatusVerified", "wooStatusVerified", "disconnectReasonCategory", "disconnectReasonSource", "localPendingBadge", "localPendingOpen", "localPendingRecent", "localPendingLoaded", "localAwaiting", "localCreating", "localCreationUnknown", "localExpired", "localCancelled", "localStoreSyncPending"])
        XCTAssertEqual(metrics["queryProducts"], 1)
        XCTAssertEqual(metrics["groupedTiles"], 1)
        let events = try XCTUnwrap(root["events"] as? [[String: Any]])
        XCTAssertEqual(events.count, 128)
        XCTAssertTrue(events.allSatisfy { Set($0.keys) == ["at", "event", "metrics", "error"] && $0["error"] as? String == "service" })
        XCTAssertEqual(CajaDiagnostics.errorKind(CancellationError()), .cancellation)
    }

    func testCaptureWritesWhileActiveAndStopsHeartbeatWhenPaused() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("caja-diagnostics-\(UUID()).json")
        defer { try? FileManager.default.removeItem(at: url) }
        let app = AppModel(setup: .misconfigured("fixture"), haptics: RecordingHaptics())
        let recorder = CajaDiagnostics(fileURL: url, capacity: 4)
        recorder.heartbeat(app: app)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        recorder.setActive(true, app: app)
        app.catalogRevision += 1
        recorder.heartbeat(app: app)
        let snapshot = try JSONDecoder().decode(CajaDiagnostics.Snapshot.self, from: recorderData(url))
        XCTAssertEqual(snapshot.metrics["catalogRevision"], app.catalogRevision)
        recorder.setActive(false, app: app)
        let paused = try Data(contentsOf: url)
        let count = recorder.events.count
        app.catalogRevision += 1
        recorder.heartbeat(app: app)
        XCTAssertEqual(try Data(contentsOf: url), paused)
        XCTAssertEqual(recorder.events.count, count)
        XCTAssertFalse(recorder.active)
    }

    private func recorderData(_ url: URL) throws -> Data {
        // Validate the persisted schema and dates through the same ISO8601 strategy as the writer.
        let data = try Data(contentsOf: url)
        let decoder = JSONDecoder(); decoder.dateDecodingStrategy = .iso8601
        let snapshot = try decoder.decode(CajaDiagnostics.Snapshot.self, from: data)
        let encoder = JSONEncoder()
        return try encoder.encode(snapshot)
    }
}
#endif
@testable import CoBo

final class CategoryTests: XCTestCase {
    fileprivate func live() -> LiveService {
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [StubURLProtocol.self]
        return LiveService(baseURL: URL(string: "https://category.invalid")!, anonKey: "anon",
                           session: InMemorySessionStore(AuthSession(accessToken: "token", expiresAt: nil)),
                           http: URLSession(configuration: config), env: [:])
    }

    func testLiveCategoryOmissionVersusExplicitRemovalAndCapabilityGate() async throws {
        defer { StubURLProtocol.handle { _ in .http(500, "{}") } }
        let service = live()
        let response = #"{"product":{"id":"one","name":"Playera","priceCents":12000,"icon":"shirt","trackStock":false,"quickAccess":true,"categoryId":"clothes"}}"#
        StubURLProtocol.handle { _ in .http(200, response) }
        var draft = ProductDraft(name: "Playera", priceText: "120")
        let saved = try await service.saveProduct(id: "one", draft)
        XCTAssertEqual(saved.categoryId, "clothes")
        XCTAssertNil(StubURLProtocol.calls.last?.payload?["categoryId"])
        draft.categoryChanged = true
        _ = try await service.saveProduct(id: "one", draft)
        XCTAssertTrue(StubURLProtocol.calls.last?.payload?["categoryId"] is NSNull)
        StubURLProtocol.handle { _ in .http(200, #"{"products":[]}"#) }
        do { _ = try await service.productPage(CatalogQuery()); XCTFail("Old server must not masquerade as full catalog") }
        catch ServiceError.notConfigured {} catch { XCTFail("Unexpected \(error)") }
        StubURLProtocol.handle { _ in .http(200, #"{"products":[],"hasMore":true,"nextOffset":50,"categoryPagingVersion":1}"#) }
        let page = try await service.productPage(CatalogQuery(query: "ropa", categoryId: "clothes"))
        XCTAssertEqual(page.nextOffset, 50)
        XCTAssertEqual(StubURLProtocol.calls.last?.payload?["categoryId"] as? String, "clothes")
        XCTAssertEqual(StubURLProtocol.calls.last?.payload?["query"] as? String, "ropa")
    }
    private func product(_ id: String, category: String? = nil) -> Product {
        Product(id: id, name: "Producto \(id)", priceCents: 1250, stock: nil, icon: .shirt, quickAccess: true, categoryId: category)
    }

    private func importedProduct(_ source: String) -> Product {
        var row = product(source)
        row.quickAccess = false
        row.stock = 7
        row.external = ProductExternal(source: source, productId: "parent", productTitle: "Playera",
                                       variantTitle: "M / Azul", options: [.init(name: "Size", value: "M")],
                                       inventorySource: "provider", available: true, lastSyncedAt: "2026-12-10")
        return row
    }

    func testImportedQuickAccessPreservesProviderDataAndLocalPreferences() {
        for source in ["shopify", "woocommerce"] {
            let row = importedProduct(source)
            var expected = row
            expected.quickAccess = true
            XCTAssertEqual(ImportedCatalogQuickAccess.applying(to: row), expected)
        }
        var local = product("local"); local.quickAccess = false
        XCTAssertEqual(ImportedCatalogQuickAccess.applying(to: local), local)
        let unsupported = importedProduct("another-provider")
        XCTAssertEqual(ImportedCatalogQuickAccess.applying(to: unsupported), unsupported)
        var hidden = importedProduct("shopify"); hidden.hidden = true
        XCTAssertTrue(ImportedCatalogQuickAccess.applying(to: hidden).isHidden)
    }

    @MainActor
    func testImportedQuickAccessSurvivesCatalogRefreshWithoutChangingLocalRows() {
        let app = AppModel(setup: .misconfigured("Unit test"))
        var local = product("local"); local.quickAccess = false
        app.mergeProducts([importedProduct("shopify"), importedProduct("woocommerce"), local])
        var refreshed = importedProduct("shopify")
        refreshed.stock = 3
        app.mergeProducts([refreshed])
        XCTAssertEqual(Set(app.quickAccessProducts.map(\.id)), ["shopify", "woocommerce"])
        XCTAssertEqual(app.products.first { $0.id == "shopify" }?.stock, 3)
        XCTAssertEqual(app.products.first { $0.id == "local" }, local)
    }

    @MainActor
    func testImportedQuickAccessSkipsEmptyFilteredPagesAndPreservesServerCursor() async throws {
        var local = product("local"); local.quickAccess = false
        let imported = importedProduct("woocommerce")
        var requests: [CatalogQuery] = []
        let query = CatalogQuery(categoryId: "clothes", quickAccess: true, limit: 1, hidden: false)
        let page = try await ImportedCatalogQuickAccess.page(query) { request in
            requests.append(request)
            return request.offset == 0
                ? CatalogPage(products: [local], nextOffset: 1)
                : CatalogPage(products: [imported], nextOffset: 2)
        }
        XCTAssertEqual(page.products.map(\.id), [imported.id])
        XCTAssertTrue(page.products[0].quickAccess)
        XCTAssertEqual(page.nextOffset, 2)
        XCTAssertEqual(requests.map(\.offset), [0, 1])
        XCTAssertTrue(requests.allSatisfy { $0.quickAccess == nil && $0.categoryId == "clothes" && $0.hidden == false && $0.limit == 1 })
    }

    @MainActor
    func testImportedQuickAccessRejectsRepeatedCursor() async {
        var local = product("local"); local.quickAccess = false
        do {
            _ = try await ImportedCatalogQuickAccess.page(CatalogQuery(quickAccess: true)) { _ in
                CatalogPage(products: [local], nextOffset: 0)
            }
            XCTFail("A broken server cursor must not loop forever")
        } catch ServiceError.server {} catch { XCTFail("Unexpected \(error)") }
    }

    func testVisibleDecrementRemovesOnlySaleLineAndNeverGoesNegative() {
        let p = product("one")
        let catalog = [p]
        var cart = Cart()
        cart.add(p); cart.add(p)
        cart.remove(p)
        XCTAssertEqual(cart.quantity(of: p.id), 1)
        cart.remove(p); cart.remove(p)
        XCTAssertTrue(cart.isEmpty)
        XCTAssertEqual(cart.count, 0)
        XCTAssertEqual(catalog, [p], "Removal never deletes catalog or quick-access assignment")
    }

    func testPartialPageMergePreservesCartSubtotalAndReplacesDuplicateIDs() {
        let first = product("one", category: "clothes")
        var cart = Cart(); cart.add(first); cart.add(first)
        var cache = CatalogCache.merging([product("two", category: "food")], into: [first])
        XCTAssertEqual(cart.total(in: cache), 2500)
        XCTAssertEqual(cart.items(in: cache).map(\.productId), ["one"])
        var changed = first; changed.priceCents = 1500
        cache = CatalogCache.merging([changed], into: cache)
        XCTAssertEqual(cache.count, 2)
        XCTAssertEqual(cart.total(in: cache), 3000)
    }

    func testOldProductAndDemoStoreDecodeWithoutCategoryData() throws {
        let p = product("legacy")
        let data = try JSONEncoder.cobo.encode(p)
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        json.removeValue(forKey: "categoryId")
        let decoded = try JSONDecoder.cobo.decode(Product.self, from: JSONSerialization.data(withJSONObject: json))
        XCTAssertNil(decoded.categoryId); XCTAssertTrue(decoded.quickAccess)
        let old = DemoService.State(products: [p])
        let oldData = try JSONEncoder.cobo.encode(old)
        let state = try JSONDecoder.cobo.decode(DemoService.State.self, from: oldData)
        XCTAssertNil(state.categories); XCTAssertEqual(state.products, [p])
    }

    func testDemoCategoryPagingAssignmentAndQuickAccessStayIndependent() async throws {
        let service = DemoService(store: .memory)
        _ = try await service.signUp(email: "category@example.com", password: "una frase larga segura 123")
        _ = try await service.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar", email: "category@example.com"))
        let category = try await service.saveCategory(name: "Ropa", icon: .shirt)
        var draft = ProductDraft(name: "Playera", priceText: "120", icon: .shirt, quickAccess: true)
        draft.categoryId = category.id; draft.categoryChanged = true
        let saved = try await service.saveProduct(id: nil, draft)
        _ = try await service.setQuickAccess(productIds: [saved.id], enabled: false)
        let page = try await service.productPage(CatalogQuery(categoryId: category.id, limit: 1))
        XCTAssertEqual(page.products.map(\.id), [saved.id]); XCTAssertFalse(page.products[0].quickAccess)
        let empty = try await service.productPage(CatalogQuery(uncategorized: true))
        XCTAssertTrue(empty.products.isEmpty)
        var legacy = draft; legacy.categoryId = nil; legacy.categoryChanged = false
        let retained = try await service.saveProduct(id: saved.id, legacy)
        XCTAssertEqual(retained.categoryId, category.id)
        legacy.categoryChanged = true
        let cleared = try await service.saveProduct(id: saved.id, legacy)
        XCTAssertNil(cleared.categoryId)
        let counts = try await service.categoryPage(query: "", offset: 0)
        XCTAssertEqual(counts.uncategorizedCount, 1); XCTAssertEqual(counts.categories.first?.productCount, 0)
    }

    @MainActor func testCategoryNavigationDoesNotMutateCart() async throws {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "browse@example.com", password: "una frase larga segura 123")
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar", email: "browse@example.com"))
        let c = try await demo.saveCategory(name: "Ropa", icon: .shirt)
        var d = ProductDraft(name: "Playera", priceText: "120"); d.categoryId = c.id; d.categoryChanged = true
        let p = try await demo.saveProduct(id: nil, d)
        let app = AppModel(setup: .demo(demo))
        app.addToCart(p)
        let results = CatalogResults()
        await results.load(CatalogQuery(uncategorized: true), app: app)
        XCTAssertTrue(results.products.isEmpty)
        XCTAssertEqual(app.cart.quantity(of: p.id), 1)
        XCTAssertEqual(app.cart.total(in: app.products), 12000)
        await results.load(CatalogQuery(categoryId: c.id), app: app)
        XCTAssertEqual(results.products.map(\.id), [p.id]); XCTAssertEqual(app.cart.count, 1)
        app.removeFromCart(p)
        XCTAssertTrue(app.cart.isEmpty)
        let persisted = try await demo.listProducts()
        XCTAssertEqual(persisted.count, 1)
    }

    func testCategoryReportMixedSaleKeepsTipsSeparateAndCountsDistinctSales() {
        let now = Date()
        let items = [
            SaleItem(productId: "drink", name: "Bebida", unitPriceCents: 5000, quantity: 1,
                     categorySnapshotVersion: 1, categoryId: "drinks", categoryName: "Bebidas", categoryIcon: .drink),
            SaleItem(productId: "drink2", name: "Otra bebida", unitPriceCents: 5000, quantity: 1,
                     categorySnapshotVersion: 1, categoryId: "drinks", categoryName: "Bebidas", categoryIcon: .drink),
            SaleItem(productId: "food", name: "Comida", unitPriceCents: 20000, quantity: 1,
                     categorySnapshotVersion: 1, categoryId: "food", categoryName: "Comida", categoryIcon: .taco)
        ]
        let sale = Sale(id: "mixed", number: 1, totalCents: 34500, status: .paid, source: .items,
                        items: items, createdAt: now, isDemo: true, subtotalCents: 30000, tipCents: 4500)
        var query = SalesReportQuery(period: .day(now), includeCategorySummary: true)
        let all = SalesReportEngine.page([sale], query)
        XCTAssertEqual(all.summary?.paid.totalCents, 34500)
        XCTAssertEqual(all.summary?.paidTipCents, 4500)
        XCTAssertEqual(all.categorySummary?.buckets.first { $0.key == "drinks" }?.paid, CategorySalesAmount(count: 1, subtotalCents: 10000))
        XCTAssertEqual(all.categorySummary?.buckets.reduce(0) { $0 + $1.paid.subtotalCents }, 30000)
        query.categoryKey = "drinks"
        let selected = SalesReportEngine.page([sale], query)
        XCTAssertNil(selected.summary, "Whole-sale aggregate must not be mislabeled as category income")
        XCTAssertEqual(selected.sales.count, 1)
        XCTAssertEqual(selected.sales[0].categorySubtotalCents, 10000)
        XCTAssertEqual(selected.sales[0].tipAmountCents, 4500)
        XCTAssertEqual(selected.sales[0].totalCents, 34500)
        XCTAssertNil(query.tipCohortQuery.categoryKey)
    }

    func testCategoryReportPreservesHistoricalUnknownAndQuickBuckets() {
        let now = Date()
        let old = Sale(id: "old", number: 1, totalCents: 100, status: .paid, source: .items,
                       items: [SaleItem(productId: "p", name: "Antes", unitPriceCents: 100, quantity: 1)], createdAt: now)
        var known = old; known.id = "known"; known.number = 2; known.items[0].categorySnapshotVersion = 1
        let quick = Sale(id: "quick", number: 3, totalCents: 200, status: .paid, source: .quick, items: [], createdAt: now)
        let page = SalesReportEngine.page([old, known, quick], SalesReportQuery(period: .day(now), includeCategorySummary: true))
        XCTAssertEqual(Set(page.categorySummary!.buckets.map(\.key)), ["historical_unknown", "uncategorized", "quick"])
        XCTAssertEqual(page.categorySummary?.buckets.reduce(0) { $0 + $1.paid.subtotalCents }, 400)
        XCTAssertEqual(page.categorySummary?.complete, true)
        var invalid = old; invalid.subtotalCents = 200
        XCTAssertFalse(SalesReportEngine.categorySummary([invalid]).complete)
    }

    func testLiveCategoryReportDecodesAttributionWithoutFullSaleSummary() async throws {
        defer { StubURLProtocol.handle { _ in .http(500, "{}") } }
        let service = live()
        let response = #"{"period":{"from":"2026-11-23T00:00:00Z","to":"2026-11-24T00:00:00Z"},"sales":[{"id":"sale","number":1,"kind":"itemized","status":"paid","totalCents":34500,"subtotalCents":30000,"tipCents":4500,"items":[],"createdAt":"2026-11-23T12:00:00Z","categorySubtotalCents":10000,"categoryAttributionComplete":true}],"nextCursor":null,"summary":null,"categorySummary":{"buckets":[{"key":"drinks","categoryId":"drinks","name":"Bebidas","icon":"drink","paid":{"count":1,"subtotalCents":10000},"pending":{"count":0,"subtotalCents":0},"notPaid":{"count":0,"subtotalCents":0},"review":{"count":0,"subtotalCents":0}}],"complete":true}}"#
        StubURLProtocol.handle { _ in .http(200, response) }
        let result = try await service.salesReport(SalesReportQuery(period: .day(Date()), categoryKey: "drinks", includeCategorySummary: true))
        XCTAssertNil(result.summary)
        XCTAssertEqual(result.categorySummary?.buckets.first?.paid.subtotalCents, 10000)
        XCTAssertEqual(result.sales.first?.categorySubtotalCents, 10000)
        XCTAssertEqual(result.sales.first?.totalCents, 34500)
        XCTAssertEqual(result.sales.first?.tipAmountCents, 4500)
        XCTAssertEqual(StubURLProtocol.calls.last?.payload?["categoryKey"] as? String, "drinks")
    }

    @MainActor func testCancelledRefreshKeepsVisibleCatalogAndClearsLoading() async {
        let results = CatalogResults()
        await results.load(CatalogQuery()) { _ in CatalogPage(products: [self.product("visible")], nextOffset: 50) }
        var reply: CheckedContinuation<CatalogPage, Never>?
        let refresh = Task {
            await results.load(CatalogQuery()) { _ in await withCheckedContinuation { reply = $0 } }
        }
        while reply == nil { await Task.yield() }
        XCTAssertEqual(results.products.map(\.id), ["visible"], "same-scope refresh must keep the last usable page")
        refresh.cancel()
        reply?.resume(returning: CatalogPage(products: [], nextOffset: nil))
        await refresh.value
        XCTAssertFalse(results.loading, "disappearing views must not strand the results in loading")
        XCTAssertNil(results.error)
        XCTAssertEqual(results.products.map(\.id), ["visible"])
        XCTAssertEqual(results.nextOffset, 50)
    }

    @MainActor func testOlderSearchResponseCannotReplaceNewScope() async {
        let results = CatalogResults()
        var slowReply: CheckedContinuation<CatalogPage, Never>?
        let slow = Task {
            await results.load(CatalogQuery(query: "old")) { _ in
                await withCheckedContinuation { slowReply = $0 }
            }
        }
        while slowReply == nil { await Task.yield() }
        await results.load(CatalogQuery(query: "new")) { _ in CatalogPage(products: [self.product("new")], nextOffset: nil) }
        slowReply?.resume(returning: CatalogPage(products: [product("old")], nextOffset: 50))
        await slow.value
        XCTAssertEqual(results.products.map(\.id), ["new"])
        XCTAssertNil(results.nextOffset)
        XCTAssertFalse(results.loading)
    }

    @MainActor func testRefreshErrorsKeepCatalogAndChangedQueryClearsIt() async {
        let results = CatalogResults()
        await results.load(CatalogQuery()) { _ in CatalogPage(products: [self.product("visible")], nextOffset: nil) }
        await results.load(CatalogQuery()) { _ in throw ServiceError.network }
        XCTAssertEqual(results.products.map(\.id), ["visible"])
        XCTAssertNotNil(results.error)
        XCTAssertFalse(results.loading)
        await results.load(CatalogQuery(query: "different")) { _ in throw CancellationError() }
        XCTAssertTrue(results.products.isEmpty)
        XCTAssertNil(results.error, "cancellation is not a visible service failure")
        XCTAssertFalse(results.loading)
    }
}


final class CajaCatalogTests: XCTestCase {
    @MainActor func testInlineRailLoadsCategoriesBeyondFirstPage() async throws {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "rail@example.com", password: "una frase larga segura 123")
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar", email: "rail@example.com"))
        for index in 0..<53 { _ = try await demo.saveCategory(name: "Categoría \(index)", icon: .bag) }
        let app = AppModel(setup: .demo(demo))
        await app.loadCategories()
        XCTAssertEqual(app.categories.count, 53)
        XCTAssertNil(app.categoryNextOffset)
        XCTAssertNil(app.categoryError)
    }

    func testSearchIgnoresEveryScopeAndClearingRestoresIt() {
        let category = ProductCategory(id: "ropa", name: "Ropa")
        let filters: [CajaCatalogFilter] = [.quickAccess, .all, .category(category), .uncategorized]
        for filter in filters {
            let original = filter.request(search: "")
            XCTAssertEqual(filter.request(search: " de \n"), CatalogQuery(query: "de", hidden: false))
            XCTAssertEqual(filter.request(search: " \n"), original)
        }
        XCTAssertEqual(CajaCatalogFilter.quickAccess.request(search: "").quickAccess, true)
        XCTAssertNil(CajaCatalogFilter.all.request(search: "").quickAccess)
        XCTAssertEqual(CajaCatalogFilter.category(category).request(search: "").categoryId, "ropa")
        XCTAssertTrue(CajaCatalogFilter.uncategorized.request(search: "").uncategorized)
    }

    @MainActor func testPagedQuickAccessGlobalSearchAndCartPreservation() async throws {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "caja@example.com", password: "una frase larga segura 123")
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar", email: "caja@example.com"))
        let a = try await demo.saveCategory(name: "Ropa", icon: .shirt)
        let b = try await demo.saveCategory(name: "Bolsas", icon: .bag)
        for index in 0..<55 {
            var draft = ProductDraft(name: String(format: "Artículo %02d", index), priceText: "12.50", quickAccess: true)
            draft.categoryId = index % 2 == 0 ? a.id : b.id; draft.categoryChanged = true
            _ = try await demo.saveProduct(id: nil, draft)
        }
        let app = AppModel(setup: .demo(demo))
        let results = CatalogResults()
        let quick = CajaCatalogFilter.quickAccess.request(search: "")
        await results.load(quick, app: app)
        XCTAssertEqual(results.products.count, 50); XCTAssertEqual(results.nextOffset, 50)
        let first = try XCTUnwrap(results.products.first)
        app.addToCart(first); app.addToCart(first)
        await results.load(quick, app: app, more: true)
        XCTAssertEqual(Set(results.products.map(\.id)).count, 55); XCTAssertNil(results.nextOffset)
        let last = try XCTUnwrap(results.products.last)
        app.addToCart(last)
        let total = app.cart.total(in: app.products)
        let selected = CajaCatalogFilter.category(a)
        await results.load(selected.request(search: "Artículo"), app: app)
        await results.load(selected.request(search: "Artículo"), app: app, more: true)
        XCTAssertEqual(results.products.count, 55)
        XCTAssertEqual(Set(results.products.compactMap(\.categoryId)), [a.id, b.id])
        await results.load(selected.request(search: ""), app: app)
        XCTAssertTrue(results.products.allSatisfy { $0.categoryId == a.id })
        XCTAssertEqual(app.cart.quantity(of: first.id), 2)
        XCTAssertEqual(app.cart.quantity(of: last.id), 1)
        XCTAssertEqual(app.cart.total(in: app.products), total)
        XCTAssertEqual(total, 3750)
    }

    // MARK: Inventario · category editor

    func testCategoryNameValidationMatchesServerRule() {
        XCTAssertFalse(CategoryCreator.isValidName(""))
        XCTAssertFalse(CategoryCreator.isValidName("   \n "))
        XCTAssertTrue(CategoryCreator.isValidName("Carros"))
        XCTAssertEqual(CategoryCreator.cleanName("  Ropa   de  niño "), "Ropa de niño")
        XCTAssertTrue(CategoryCreator.isValidName(String(repeating: "a", count: 80)))
        XCTAssertFalse(CategoryCreator.isValidName(String(repeating: "a", count: 81)))
    }

    func testDemoCategoryEditKeepsIdAndRejectsDuplicates() async throws {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "edit@example.com", password: "una frase larga segura 123")
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar", email: "edit@example.com"))
        let ropa = try await demo.saveCategory(name: "Ropa", icon: .shirt)
        _ = try await demo.saveCategory(name: "Bolsas", icon: .bag)
        let edited = try await demo.saveCategory(id: ropa.id, name: "Ropa  de verano", icon: .bag)
        XCTAssertEqual(edited.id, ropa.id); XCTAssertEqual(edited.name, "Ropa de verano"); XCTAssertEqual(edited.icon, .bag)
        _ = try await demo.saveCategory(id: ropa.id, name: "ropa de verano", icon: .bag) // same category, new case: allowed
        do { _ = try await demo.saveCategory(id: ropa.id, name: "bolsas", icon: .bag); XCTFail("duplicate accepted") }
        catch ServiceError.validation {}
        let page = try await demo.categoryPage(query: "", offset: 0)
        XCTAssertEqual(page.categories.count, 2)
    }

    func testLiveCategoryEditSendsIdAndCreateOmitsIt() async throws {
        defer { StubURLProtocol.handle { _ in .http(500, "{}") } }
        let service = CategoryTests().live()
        StubURLProtocol.handle { _ in .http(200, #"{"category":{"id":"c1","name":"Carros","icon":"bag","archived":false,"productCount":0}}"#) }
        _ = try await service.saveCategory(name: "Carros", icon: .bag)
        XCTAssertNil(StubURLProtocol.calls.last?.payload?["id"])
        _ = try await service.saveCategory(id: "c1", name: "Carros", icon: .bag)
        XCTAssertEqual(StubURLProtocol.calls.last?.payload?["id"] as? String, "c1")
    }

    func testDemoReorderHideAndArchivePersistLikeTheServer() async throws {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "order@example.com", password: "una frase larga segura 123")
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar", email: "order@example.com"))
        let a = try await demo.saveCategory(name: "Zapatos", icon: .bag)
        let b = try await demo.saveCategory(name: "Bebidas", icon: .drink)
        let c = try await demo.saveCategory(name: "Comida", icon: .taco)
        let v1 = try await names(demo)
        XCTAssertEqual(v1, ["Zapatos", "Bebidas", "Comida"])
        _ = try await demo.reorderCategories(ids: [c.id, a.id, b.id])
        let v2 = try await names(demo)
        XCTAssertEqual(v2, ["Comida", "Zapatos", "Bebidas"])
        do { _ = try await demo.reorderCategories(ids: [c.id, a.id]); XCTFail("partial list accepted") } catch {}
        let v3 = try await names(demo)
        XCTAssertEqual(v3, ["Comida", "Zapatos", "Bebidas"])

        let p = try await demo.saveProduct(id: nil, ProductDraft(name: "Playera", priceText: "120"))
        var hide = ProductDraft(p); hide.hidden = true
        _ = try await demo.saveProduct(id: p.id, hide)
        let v4 = try await ids(demo, CatalogQuery(hidden: false)).isEmpty
        XCTAssertTrue(v4, "Caja does not see it")
        let v5 = try await ids(demo, CatalogQuery(hidden: true))
        XCTAssertEqual(v5, [p.id])
        _ = try await demo.saveProduct(id: p.id, ProductDraft(p)) // omission keeps it hidden
        let v6 = try await ids(demo, CatalogQuery(hidden: true))
        XCTAssertEqual(v6, [p.id])
        try await demo.archiveProduct(id: p.id)
        let v7 = try await ids(demo, CatalogQuery()).isEmpty
        XCTAssertTrue(v7, "deleted = archived, out of lists")
    }

    private func names(_ demo: DemoService) async throws -> [String] { try await demo.categoryPage(query: "", offset: 0).categories.map(\.name) }
    private func ids(_ demo: DemoService, _ q: CatalogQuery) async throws -> [String] { try await demo.productPage(q).products.map(\.id) }
}
