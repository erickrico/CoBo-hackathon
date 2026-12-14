import XCTest
@testable import CoBo

private let wooCallback = "https://ea027c46-9cfb-43c4-9ee2-aaf76eede6b1.frontends.volcano.run/woocommerce/callback"
private let wooExternal = #"{"source":"woocommerce","storeUrl":"https://tutienda.com/tienda","productId":"42","variationId":"43","productTitle":"Playera","variantTitle":"M / Azul","options":[{"name":"Talla","value":"M"},{"name":"Color","value":"Azul"}],"photoUrl":null,"inventorySource":"woocommerce","available":true,"lastSyncedAt":"2026-12-02T00:00:00Z","connectionVersion":1,"catalogRevision":2,"taxable":false}"#
private func wooProduct(stock: Int = 3) -> String {
    #"{"id":"woo-43","name":"Playera M Azul","priceCents":21000,"trackStock":true,"stockQuantity":\#(stock),"quickAccess":true,"external":\#(wooExternal)}"#
}
private func wooStatus(_ state: String, count: String = "null") -> String {
    #"{"woocommerce":{"configured":true,"state":"\#(state)","storeUrl":"https://tutienda.com/tienda","storeName":"DEMO","currency":"MXN","lastSyncedAt":null,"importedCount":\#(count),"productCount":1,"readyCount":1,"unavailableCount":0,"pendingSalesCount":1,"errorCode":null}}"#
}
private func wooLive() -> LiveService {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [StubURLProtocol.self]
    let session = InMemorySessionStore()
    try! session.save(AuthSession(accessToken: "merchant-jwt", refreshToken: nil, expiresAt: nil))
    let http = URLSession(configuration: configuration)
    return LiveService(baseURL: URL(string: "https://api.example.com")!, anonKey: "public", session: session,
                       http: http, photoHTTP: http, paymentMode: .demo, env: [:])
}
private final class WooBrowser: WebAuthPresenting, @unchecked Sendable {
    var supportsHTTPSCallback = true
    var cancel = false
    func authenticate(url: URL, callback: URL) async throws -> URL {
        if cancel { throw ServiceError.socialCancelled }
        return URL(string: wooCallback + "?success=1")!
    }
}

@MainActor final class WooCommerceTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testWooDisconnectStoresExactSyncRefusalWithoutClearingCatalog() async {
        StubURLProtocol.handle { _ in .http(409, #"{"error":{"code":"COMMERCE_DISCONNECT_BLOCKED","details":{"reason":"pending_sales_sync"}}}"#) }
        let app = AppModel(setup: .live(wooLive()), haptics: RecordingHaptics())
        let product = Product(id: "keep", name: "Keep", priceCents: 100, stock: 2, icon: .box, quickAccess: true)
        app.products = [product]
        await app.disconnectWooCommerce()
        XCTAssertEqual(app.disconnectBlock(provider: "woocommerce")?.reason, "pending_sales_sync")
        XCTAssertNil(app.disconnectBlock(provider: "shopify"))
        XCTAssertEqual(app.woocommerce.pendingSalesCount, 0, "a missing/stale visible count does not override the refusal")
        XCTAssertEqual(app.products, [product])
        XCTAssertFalse(app.commerceReleased)
    }

    func testMissingServiceExplainsConnectionFailureWithoutClaimingConnection() async {
        let app = AppModel(setup: .misconfigured("Missing configuration"))
        await app.connectWooCommerce(address: "tutienda.com", presenter: WooBrowser())
        XCTAssertEqual(app.woocommerceError, "WooCommerce no está disponible en esta versión. Puedes seguir sin conectar tu tienda.")
        XCTAssertFalse(app.woocommerceBusy)
        XCTAssertFalse(app.woocommerce.canSell)
        XCTAssertNil(app.woocommerce.storeUrl)
    }

    func testWooDisconnectConfirmedReleaseClearsAllProductsAndReturnsCaja() async {
        let app = AppModel(setup: .live(wooLive()))
        let local = Product(id: "local", name: "Local", priceCents: 100, stock: nil, icon: .box, quickAccess: true)
        app.products = [local]; app.cart.add(local); app.tab = .ventas; app.sheet = .woocommerce
        app.pendingStoreImport = "woocommerce"
        let authority = #","commerce":{"activeProvider":null,"canSwitchProvider":true,"disconnectBlockedReason":null}}"#
        let woo = String(wooStatus("disconnected").dropLast()) + authority
        let shop = #"{"shopify":{"configured":true,"state":"disconnected","productCount":0,"pendingSalesCount":0}"# + authority
        StubURLProtocol.handle { call in
            if call.path.contains("woocommerce-") { return .http(200, woo) }
            if call.path.contains("shopify-") { return .http(200, shop) }
            return .http(500, "{}")
        }
        await app.disconnectWooCommerce()
        XCTAssertTrue(app.commerceReleased)
        XCTAssertTrue(app.products.isEmpty)
        XCTAssertTrue(app.cart.isEmpty)
        XCTAssertNil(app.pendingStoreImport)
        XCTAssertNil(app.woocommerce.storeUrl)
        XCTAssertFalse(app.hasShopifyBinding)
        XCTAssertFalse(app.hasWooCommerceBinding)
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.tab, .caja)
        XCTAssertNil(app.sheet)
    }

    func testURLNormalizationPreservesInstallationSubpathAndRejectsUnsafeFormats() throws {
        XCTAssertEqual(try WooCommerceURL.normalize("  TuTienda.com/tienda/  "), "https://tutienda.com/tienda")
        XCTAssertEqual(try WooCommerceURL.normalize("https://TUTIENDA.com:443/tienda"), "https://tutienda.com/tienda")
        for bad in ["mitienda", "http://tutienda.com", "https://user:password@tutienda.com", "tutienda.com/?a=b", "tutienda.com/#fragment", "127.0.0.1", "https://[::1]", "localhost", "shop.local", "tutienda.com/a/../b"] {
            XCTAssertThrowsError(try WooCommerceURL.normalize(bad), bad)
        }
    }

    func testWooVariantDecodesWithoutShopifyIDsAndKeepsIdentityInCart() throws {
        let p = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(wooProduct().utf8)).domain
        var second = p; second.id = "woo-44"; second.external?.variationId = "44"
        XCTAssertTrue(p.isWooCommerceManaged); XCTAssertTrue(p.isImported)
        XCTAssertNil(p.external?.locationId); XCTAssertNil(p.external?.inventoryItemId)
        XCTAssertEqual(Product.groupedForCaja([p, second]).count, 1)
        var cart = Cart(); cart.add(p); cart.add(second)
        XCTAssertEqual(Set(cart.items(in: [p, second]).compactMap { $0.external?.variationId }), ["43", "44"])
    }

    func testBrowserClosureRefreshesBackendAndCanDiscoverCompletedConnection() async {
        stubConnection(state: "connected")
        let app = AppModel(setup: .live(wooLive()))
        let browser = WooBrowser(); browser.cancel = true
        await app.connectWooCommerce(address: "tutienda.com/tienda", presenter: browser)
        XCTAssertTrue(app.woocommerce.canSell)
        XCTAssertTrue(app.woocommerceStatusVerified)
        XCTAssertFalse(app.woocommerceConnectionIncomplete)
        XCTAssertEqual(StubURLProtocol.calls(to: "/woocommerce-refresh/invoke").count, 1)
        XCTAssertTrue(StubURLProtocol.calls(to: "/sales-create/invoke").isEmpty)
    }

    func testSuccessRedirectDoesNotClaimConnectionAndNullCountStaysUnknown() async {
        stubConnection(state: "disconnected")
        let app = AppModel(setup: .live(wooLive()))
        await app.connectWooCommerce(address: "tutienda.com/tienda", presenter: WooBrowser())
        XCTAssertFalse(app.woocommerce.canSell)
        XCTAssertTrue(app.woocommerceConnectionIncomplete)
        XCTAssertNil(app.woocommerce.importedCount)
        XCTAssertNil(app.completedStoreImport)
    }

    func testProviderOrStoreSwitchRejectedBeforeAuthorization() async {
        StubURLProtocol.handle { _ in .http(500, "{}") }
        let app = AppModel(setup: .live(wooLive()))
        app.shopify.shopDomain = "bound.myshopify.com"
        await app.connectWooCommerce(address: "tutienda.com", presenter: WooBrowser())
        XCTAssertTrue(StubURLProtocol.calls(to: "/woocommerce-connect/invoke").isEmpty)
        app.shopify.shopDomain = nil; app.woocommerce.storeUrl = "https://original.com"
        await app.connectWooCommerce(address: "tutienda.com", presenter: WooBrowser())
        XCTAssertTrue(StubURLProtocol.calls(to: "/woocommerce-connect/invoke").isEmpty)
    }

    func testMixedCartAndTipFailBeforeAnyPaymentRequest() async throws {
        StubURLProtocol.handle { _ in .http(500, "{}") }
        let app = AppModel(setup: .live(wooLive()))
        let p = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(wooProduct().utf8)).domain
        app.products = [p]
        let line = SaleItem(productId: p.id, name: p.name, unitPriceCents: p.priceCents, quantity: 1, external: p.external)
        let local = SaleItem(productId: "local", name: "Local", unitPriceCents: 100, quantity: 1)
        for request in [SaleRequest(idempotencyKey: "mixed", items: [line, local]),
                        SaleRequest(idempotencyKey: "tip", items: [line], tip: .init(mode: "amount", amountCents: 10))] {
            do { try await app.validateWooCommerceCharge(request); XCTFail("Unsupported cart accepted") } catch { }
        }
        XCTAssertTrue(StubURLProtocol.calls(to: "/sales-create/invoke").isEmpty)
        XCTAssertTrue(StubURLProtocol.calls(to: "/woocommerce-refresh/invoke").isEmpty)
        try await app.validateWooCommerceCharge(SaleRequest(idempotencyKey: "local", items: [local], tip: .init(mode: "amount", amountCents: 10)))
    }

    func testStockChangeBlocksBeforeQRAndKeepsLocalCatalogAvailable() async throws {
        stubConnection(state: "connected", stock: 0)
        let app = AppModel(setup: .live(wooLive()))
        let p = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(wooProduct().utf8)).domain
        app.products = [p]
        do {
            try await app.validateWooCommerceCharge(SaleRequest(idempotencyKey: "stock", items: [.init(productId: p.id, name: p.name, unitPriceCents: p.priceCents, quantity: 1, external: p.external)]))
            XCTFail("Stock change accepted")
        } catch let changed as ShopifyStockChange { XCTAssertEqual(changed.products.first?.stock, 0) }
        XCTAssertTrue(StubURLProtocol.calls(to: "/sales-create/invoke").isEmpty)
        app.woocommerce.state = "disconnected"
        XCTAssertFalse(app.canAddImported(p))
        XCTAssertTrue(app.canAddImported(Product(id: "local", name: "Local", priceCents: 100, stock: nil, icon: .box, quickAccess: true)))
    }

    func testPaymentRemainsPaidForUnknownAndAccountingFailure() throws {
        for state in ["queued", "unknown", "order_recorded", "needs_attention", "synced", "future_state"] {
            let raw = #"{"id":"s","kind":"itemized","status":"paid","totalCents":21000,"items":[],"createdAt":0,"woocommerceSync":{"state":"\#(state)","orderId":"1042","errorCode":null,"updatedAt":null}}"#
            let sale = try JSONDecoder().decode(LiveService.SaleDTO.self, from: Data(raw.utf8)).domain
            XCTAssertEqual(sale.status, .paid)
            XCTAssertEqual(sale.woocommerceSync?.isSynced, state == "synced")
            XCTAssertNil(sale.shopifySync)
            XCTAssertFalse(sale.woocommerceSync!.detail.contains("manualmente"))
        }
    }

    func testMixedCartExplainsRefusalAndUnknownProvidersFailClosed() throws {
        let app = AppModel(setup: .demo(DemoService(store: .memory)))
        var imported = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(wooProduct().utf8)).domain
        let local = Product(id: "local", name: "Local", priceCents: 100, stock: nil, icon: .box, quickAccess: true)
        app.woocommerce = WooCommerceState(configured: true, state: "connected", storeUrl: "https://tutienda.com/tienda", currency: "MXN")
        app.woocommerceStatusVerified = true; app.products = [imported, local]
        app.addToCart(local); app.addToCart(imported)
        XCTAssertEqual(app.cart.quantity(of: imported.id), 0)
        XCTAssertNotNil(app.cartCompatibilityError)
        imported.external?.source = "future_provider"
        XCTAssertFalse(app.canAddImported(imported))
        XCTAssertTrue(imported.isImported)
    }

    func testAccountingAndUnknownCopyStayDistinct() {
        let accounting = WooCommerceSaleSync(state: "needs_attention", errorCode: "unsupported_paid_accounting")
        XCTAssertTrue(accounting.accountingRejected)
        XCTAssertTrue(accounting.detail.contains("no se envió"))
        let unknown = WooCommerceSaleSync(state: "unknown", errorCode: "provider_outcome_unknown")
        XCTAssertFalse(unknown.accountingRejected)
        XCTAssertFalse(unknown.detail.contains("no se envió"))
        XCTAssertFalse(unknown.isSending)
        XCTAssertFalse(WooCommerceSaleSync(state: "order_recorded", orderId: "42").isSynced)
    }

    func testPendingAttemptIsNotVerifiedBindingOrSellableConnection() throws {
        let raw = #"{"configured":true,"state":"connecting","storeUrl":null,"pendingStoreUrl":"https://tutienda.com/tienda","storeName":null,"currency":null,"lastSyncedAt":null,"importedCount":null,"productCount":0,"readyCount":0,"unavailableCount":0,"pendingSalesCount":0,"errorCode":null}"#
        let state = try JSONDecoder().decode(WooCommerceState.self, from: Data(raw.utf8))
        XCTAssertNil(state.storeUrl)
        XCTAssertEqual(state.pendingStoreUrl, "https://tutienda.com/tienda")
        XCTAssertFalse(state.canSell)
        XCTAssertNil(state.importedCount)
    }

    private func stubConnection(state: String, stock: Int = 3) {
        StubURLProtocol.handle { call in
            if call.path.hasSuffix("/woocommerce-connect/invoke") {
                XCTAssertEqual(call.payload?["storeUrl"] as? String, "https://tutienda.com/tienda")
                return .http(200, "{\"authorizeUrl\":\"https://tutienda.com/tienda/wc-auth/v1/authorize\",\"callbackUrl\":\"\(wooCallback)\"}")
            }
            if call.path.hasSuffix("/woocommerce-refresh/invoke") || call.path.hasSuffix("/woocommerce-status/invoke") { return .http(200, wooStatus(state)) }
            if call.path.hasSuffix("/products-list/invoke") { return .http(200, "{\"products\":[\(wooProduct(stock: stock))]}") }
            return .http(200, "{\"categories\":[]}")
        }
    }
}

private final class WooStateBox: @unchecked Sendable { var state = "connecting"; var products = "[]" }

@MainActor final class WooCommerceImportFeedbackTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    private func stub(_ box: WooStateBox) {
        StubURLProtocol.handle { call in
            switch call.path {
            case "/functions/woocommerce-status/invoke", "/functions/woocommerce-refresh/invoke": return .http(200, wooStatus(box.state))
            case "/functions/products-list/invoke": return .http(200, "{\"products\":\(box.products)}")
            case "/functions/sales-list/invoke": return .http(200, #"{"sales":[],"nextCursor":null}"#)
            default: return .http(404, "{}")
            }
        }
    }

    func testImportPollingTimesOutWithoutClaimingSuccessThenRetrySucceeds() async {
        let box = WooStateBox(); stub(box)
        let app = AppModel(setup: .live(wooLive()))
        await app.refreshWooCommerce()
        XCTAssertEqual(app.woocommerce.state, "connecting")
        let first = await app.pollWooCommerceImport(attempts: 3, interval: .milliseconds(5))
        XCTAssertEqual(first, .timedOut, "no terminal state: the view shows 'Está tardando más de lo normal' + retry")
        XCTAssertFalse(app.woocommerce.canSell)
        XCTAssertNil(app.completedStoreImport)
        XCTAssertEqual(StubURLProtocol.calls(to: "/woocommerce-refresh/invoke").count, 0, "no catalog import was claimed")
        box.state = "connected"; box.products = "[\(wooProduct())]"
        let retry = await app.pollWooCommerceImport(attempts: 3, interval: .milliseconds(5))
        XCTAssertEqual(retry, .ready)
        XCTAssertTrue(app.woocommerce.canSell)
        XCTAssertEqual(app.products.count, 1)
        XCTAssertEqual(app.completedStoreImport, "woocommerce")
        app.completedStoreImport = nil
        await app.refreshWooCommerce(importCatalog: true)
        XCTAssertNil(app.completedStoreImport, "Refreshing an existing store stays in settings")
        app.route = .onboarding
        app.tab = .ventas
        app.sheet = .woocommerce
        app.finishStoreImport()
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.tab, .caja)
        XCTAssertNil(app.sheet)
        XCTAssertNil(app.completedStoreImport)
    }

    func testZeroSellableProductsShowsPersistentEmptyStoreStateNotATransientSuccess() async {
        let box = WooStateBox(); box.state = "connected"; stub(box)
        let app = AppModel(setup: .live(wooLive()))
        await app.refreshWooCommerce(importCatalog: true)
        XCTAssertTrue(app.woocommerce.canSell)
        XCTAssertEqual(app.emptyConnectedStore, "DEMO", "connected with nothing to sell: actionable card in Caja")
        box.products = "[\(wooProduct())]"
        await app.refreshConnectedStoreCatalog() // "Actualizar catálogo"
        XCTAssertNil(app.emptyConnectedStore)
        XCTAssertFalse(app.woocommerceBusy)
        box.products = "[\(wooProduct(stock: 0))]"
        await app.refreshConnectedStoreCatalog()
        XCTAssertEqual(app.emptyConnectedStore, "DEMO", "only out-of-stock items still counts as nothing to sell")
    }
}
