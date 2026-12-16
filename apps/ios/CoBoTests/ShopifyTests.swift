import XCTest
import UserNotifications
@testable import CoBo

private let externalJSON = #"{"source":"shopify","shopDomain":"bazar.myshopify.com","productId":"p1","variantId":"v1","inventoryItemId":"i1","locationId":"l1","productTitle":"Playera","variantTitle":"M / Azul","options":[{"name":"Talla","value":"M"},{"name":"Color","value":"Azul"}],"photoUrl":"https://cdn.shopify.com/photo.jpg","inventorySource":"shopify","available":true,"lastSyncedAt":"2026-12-02T00:00:00Z"}"#
private let disconnectedJSON = #"{"shopify":{"configured":true,"state":"disconnected","shopDomain":"bazar.myshopify.com","shopName":"Bazar","location":null,"currency":"MXN","lastSyncedAt":null,"productCount":0,"pendingSalesCount":1,"errorCode":null}}"#
private let connectedJSON = #"{"shopify":{"configured":true,"state":"connected","shopDomain":"bazar.myshopify.com","shopName":"Bazar","location":{"id":"l1","name":"Roma"},"currency":"MXN","lastSyncedAt":null,"productCount":1,"pendingSalesCount":0,"errorCode":null}}"#
private let nativeCallback = "https://ea027c46-9cfb-43c4-9ee2-aaf76eede6b1.frontends.volcano.run/shopify/callback"

private func shopifyProduct(stock: Int = 3) -> String {
    #"{"id":"cobo-v1","name":"Playera · M / Azul","priceCents":12000,"icon":"box","trackStock":true,"stockQuantity":\#(stock),"quickAccess":true,"photoPath":null,"external":\#(externalJSON)}"#
}

private func shopifyLive() -> LiveService {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [StubURLProtocol.self]
    let session = InMemorySessionStore()
    try! session.save(AuthSession(accessToken: "merchant-jwt", refreshToken: nil, expiresAt: nil))
    let http = URLSession(configuration: configuration)
    return LiveService(baseURL: URL(string: "https://api.example.com")!, anonKey: "public", session: session,
                       http: http, photoHTTP: http, paymentMode: .demo, env: [:])
}

private final class ShopifyBrowser: WebAuthPresenting, @unchecked Sendable {
    var supportsHTTPSCallback = true
    var cancel = false
    func authenticate(url: URL, callback: URL) async throws -> URL {
        if cancel { throw ServiceError.socialCancelled }
        return URL(string: nativeCallback + "?shopify=connected")!
    }
}

@MainActor final class ShopifyTests: XCTestCase {
    func testDisconnectBlockerUsesServerMessageForSpecificSale() throws {
        let json = #"{"activeProvider":"shopify","canSwitchProvider":false,"disconnectBlockedReason":"pending_checkout","disconnectBlocker":{"message":"Cobro #9. Revisa su estado."}}"#
        let value = try JSONDecoder().decode(CommerceAuthority.self, from: Data(json.utf8))
        XCTAssertEqual(value.blockedMessage, "Cobro #9. Revisa su estado.")
        XCTAssertEqual(try JSONDecoder().decode(CommerceAuthority.self, from: JSONEncoder().encode(value)), value)
        let app = AppModel(setup: .misconfigured("test"), haptics: RecordingHaptics())
        app.acceptDisconnectAuthority(value, evidenceVersion: app.beginDisconnectEvidenceRead())
        XCTAssertEqual(app.disconnectBlock(provider: "shopify")?.message, value.blockedMessage)
    }

    func testDisconnectRefusalUsesStructuredServerMessage() {
        let data = Data(#"{"error":{"code":"COMMERCE_DISCONNECT_BLOCKED","details":{"reason":"pending_checkout","message":"Cobro #9. Revisa su estado."}}}"#.utf8)
        guard case .commerceDisconnectBlocked(let block) = shopifyLive().mapError(status: 409, data: data) else { return XCTFail("typed refusal required") }
        XCTAssertEqual(block.message, "Cobro #9. Revisa su estado.")
    }

    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testAWSDisconnectReasonsAreTypedAndUnknownDoesNotInventPendingPayment() throws {
        let service = shopifyLive()
        for reason in ["pending_sales_sync", "pending_checkout", "private-unknown-reason"] {
            let data = Data("{\"error\":{\"code\":\"COMMERCE_DISCONNECT_BLOCKED\",\"message\":\"private-server-message\",\"details\":{\"reason\":\"\(reason)\"}}}".utf8)
            guard case .commerceDisconnectBlocked(let block) = service.mapError(status: 409, data: data) else { return XCTFail("typed refusal required") }
            XCTAssertEqual(block.reason, reason)
            XCTAssertFalse(block.message.contains("private-"))
            if reason == "pending_sales_sync" { XCTAssertEqual(block.category, .pendingSalesSync) }
            else if reason == "pending_checkout" { XCTAssertEqual(block.category, .pendingCheckout) }
            else { XCTAssertEqual(block.category, .unknown); XCTAssertFalse(block.message.contains("cobros pendientes")) }
        }
        let missing = Data(#"{"error":{"code":"COMMERCE_DISCONNECT_BLOCKED","message":"private"}}"#.utf8)
        XCTAssertEqual(service.mapError(status: 409, data: missing), .commerceDisconnectBlocked(.init(reason: nil)))
    }

    func testDisconnectRefusalPreservesDataAndNewAuthoritySupersedesIt() async throws {
        StubURLProtocol.handle { _ in .http(409, #"{"error":{"code":"COMMERCE_DISCONNECT_BLOCKED","details":{"reason":"pending_checkout"}}}"#) }
        let app = AppModel(setup: .live(shopifyLive()), haptics: RecordingHaptics())
        let local = Product(id: "keep", name: "Keep", priceCents: 100, stock: 5, icon: .box, quickAccess: true)
        app.products = [local]; app.cart.add(local)
        let before = app.cart
        await app.disconnectShopify()
        XCTAssertEqual(app.lastDisconnectRefusal?.reason, "pending_checkout")
        XCTAssertEqual(app.pendingCount, 0, "visible zero cannot override backend authority")
        XCTAssertEqual(app.products, [local]); XCTAssertEqual(app.cart, before)
        XCTAssertFalse(app.commerceReleased)
        let authority = #","commerce":{"activeProvider":"shopify","canSwitchProvider":false,"disconnectBlockedReason":null}}"#
        StubURLProtocol.handle { _ in .http(200, String(connectedJSON.dropLast()) + authority) }
        await app.refreshShopify()
        XCTAssertNil(app.lastDisconnectRefusal)
        XCTAssertNil(app.disconnectBlock(provider: "shopify"))
        XCTAssertNil(app.shopifyError)
        XCTAssertEqual(app.products, [local])
    }

    func testDisconnectEvidenceRejectsOlderStatusAndClearsAcrossProviderAndSession() async throws {
        let app = AppModel(setup: .misconfigured("test"), haptics: RecordingHaptics())
        let old = app.beginDisconnectEvidenceRead()
        app.recordDisconnectRefusal(.init(reason: "pending_checkout"), provider: "shopify")
        let newProvider = try JSONDecoder().decode(CommerceAuthority.self, from: Data(#"{"activeProvider":"woocommerce","canSwitchProvider":false,"disconnectBlockedReason":"pending_sales_sync"}"#.utf8))
        app.acceptDisconnectAuthority(newProvider, evidenceVersion: old)
        XCTAssertEqual(app.disconnectBlock(provider: "shopify")?.reason, "pending_checkout")
        app.acceptDisconnectAuthority(newProvider, evidenceVersion: app.beginDisconnectEvidenceRead())
        XCTAssertNil(app.disconnectBlock(provider: "shopify"))
        XCTAssertEqual(app.disconnectBlock(provider: "woocommerce")?.reason, "pending_sales_sync")
        XCTAssertNil(app.lastDisconnectRefusal)
        await app.signOut()
        XCTAssertNil(app.latestDisconnectAuthority)
        XCTAssertNil(app.lastDisconnectRefusal)
    }

    func testDisconnectReviewOnlyReadsStatusAndPendingWithoutReconciliation() async {
        StubURLProtocol.handle { _ in .http(500, "{}") }
        let app = AppModel(setup: .live(shopifyLive()), haptics: RecordingHaptics())
        app.route = .main
        app.merchant = Merchant(id: "fixture", name: "Fixture", businessName: "Fixture", email: "fixture@example.invalid",
                                emailVerified: true, activation: .active, paymentsEnabled: false)
        await app.refreshDisconnectStatus()
        let calls = StubURLProtocol.calls
        XCTAssertEqual(Set(calls.map(\.path)), ["/functions/shopify-status/invoke", "/functions/woocommerce-status/invoke", "/functions/sales-pending/invoke"])
        XCTAssertEqual(calls.first { $0.path.contains("sales-pending") }?.payload?["refresh"] as? Bool, false)
    }

    func testLiveImportedCatalogReloadsAfterPaidCartCoverWithEmptyNavigationPath() async throws {
        let wireProduct = shopifyProduct().replacingOccurrences(of: "\"quickAccess\":true", with: "\"quickAccess\":false")
        StubURLProtocol.handle { call in
            if call.path.contains("products-list") {
                return .http(200, "{\"products\":[\(wireProduct)],\"hasMore\":false,\"categoryPagingVersion\":1}")
            }
            return .fail(.cancelled)
        }
        let service = shopifyLive()
        let app = AppModel(setup: .live(service), haptics: RecordingHaptics())
        app.route = .main
        app.shopify = ShopifyState(configured: true, state: "connected", shopDomain: "bazar.myshopify.com", location: .init(id: "l1", name: "Roma"), currency: "MXN", productCount: 1)
        app.shopifyStatusVerified = true
        let imported = try await service.listProducts()
        XCTAssertFalse(try XCTUnwrap(imported.first).quickAccess, "no server-side quick-access selections")
        app.reconcileShopifyCatalog(imported)
        app.catalogLoaded = true
        XCTAssertTrue(app.mainPath.isEmpty, "cart checkout never pushes Cobro rápido")
        let results = CatalogResults()
        let query = CajaCatalogFilter.quickAccess.request(search: "")
        // Initial visible query was cancelled by presentation. AppModel still has the imported snapshot.
        await results.load(query) { _ in throw CancellationError() }
        XCTAssertFalse(app.products.isEmpty)
        XCTAssertTrue(results.products.isEmpty)
        var sale = Sale(id: "fixture-paid-cart", totalCents: 12000, status: .awaitingPayment,
                        source: .items, items: [], createdAt: Date())
        app.charge = ActiveCharge(sale: sale, origin: .cart)
        sale.status = .paid
        // Inject a provider read-back; never create or simulate a real payment.
        app.charge?.sale = sale
        let visibleQueryRevision = app.catalogRevision
        app.finishPaidCharge()
        app.chargeCoverDidDismiss()
        XCTAssertTrue(app.mainPath.isEmpty)
        // This is the same invalidation condition as Caja's keyed task, with an unchanged query/path.
        if app.catalogRevision != visibleQueryRevision { await results.load(query, app: app) }
        XCTAssertGreaterThan(app.catalogRevision, visibleQueryRevision, "cover dismissal must invalidate even when [] stays []")
        XCTAssertEqual(results.products.map(\.id), imported.map(\.id), "paid cart return must not strand an empty query snapshot")
        XCTAssertTrue(results.products.allSatisfy(\.quickAccess))
        XCTAssertNil(results.error)
        XCTAssertTrue(StubURLProtocol.calls.allSatisfy { !$0.path.contains("sales-create") })
    }

    func testSuccessfulLiveProductReadIsNotDiscardedWhenSalesRefreshFails() async {
        StubURLProtocol.handle { call in
            if call.path.contains("products-list") { return .http(200, "{\"products\":[\(shopifyProduct())]}") }
            if call.path.contains("sales-list") { return .fail(.notConnectedToInternet) }
            return .fail(.cancelled)
        }
        let app = AppModel(setup: .live(shopifyLive()), haptics: RecordingHaptics())
        await app.loadCatalog()
        XCTAssertEqual(app.products.map(\.id), ["cobo-v1"], "an unrelated sales error must not throw away a successful catalog read")
        XCTAssertTrue(app.catalogLoaded)
        XCTAssertGreaterThan(app.catalogRevision, 0)
    }

    func testCancelledStatusReadsPreserveVerifiedConnections() async {
        StubURLProtocol.handle { _ in .fail(.cancelled) }
        let app = AppModel(setup: .live(shopifyLive()))
        app.shopifyStatusVerified = true
        app.woocommerceStatusVerified = true
        await app.refreshShopify()
        await app.refreshWooCommerce()
        XCTAssertTrue(app.shopifyStatusVerified)
        XCTAssertTrue(app.woocommerceStatusVerified)
        XCTAssertNil(app.shopifyError)
        XCTAssertNil(app.woocommerceError)
        await app.loadCatalog()
        XCTAssertFalse(app.isOffline)
        XCTAssertNil(app.lastError, "lifecycle cancellation is not a failed catalog read")
    }

    func testCatalogRevisionChangesOnSnapshotAndImportCompletionButNotPageMerge() {
        let app = AppModel(setup: .demo(DemoService(store: .memory)))
        let initial = app.catalogRevision
        app.mergeProducts([])
        XCTAssertEqual(app.catalogRevision, initial, "page reads must not trigger a reload loop")
        app.reconcileShopifyCatalog([])
        XCTAssertGreaterThan(app.catalogRevision, initial)
        let loaded = app.catalogRevision
        app.completedStoreImport = "shopify"
        app.shopifyImportNotice = "Productos importados"
        app.finishStoreImport()
        XCTAssertGreaterThan(app.catalogRevision, loaded, "returning from import must reload even when the query did not change")
        XCTAssertNil(app.shopifyImportNotice)
    }

    func testUnavailableShopifyPreservesStandaloneAndSkipEntersCaja() async throws {
        let app = AppModel(setup: .demo(DemoService(store: .memory)))
        app.beginSignup()
        app.signup = SignupForm(name: "Ana", business: "Tienda", email: "ana@example.com")
        app.signupPassword = "una contraseña suficientemente larga"
        try await app.createAccountWithEmail()
        XCTAssertEqual(app.onboardingPath, [.bankAccount])
        XCTAssertFalse(app.shopifyAvailable)
        XCTAssertFalse(app.commerceChoiceAvailable)
        app.onboardingPath = [.shopify]
        app.skipShopifyOnboarding()
        XCTAssertEqual(app.route, .main, "the store choice is the last onboarding step; it never goes back to 05")
        XCTAssertEqual(app.onboardingPath, [])
        let local = Product(id: "local", name: "Café", priceCents: 2500, stock: 4, icon: .box, quickAccess: true)
        app.addToCart(local)
        XCTAssertEqual(app.cart.total(in: app.products), 2500)
        let request = SaleRequest(idempotencyKey: "standalone", items: app.cart.items(in: app.products))
        try await app.validateShopifyCharge(request)
    }


    func testReleaseRequiresExplicitNullAndAgreementAcrossVerifiedStatuses() throws {
        let app = AppModel(setup: .live(shopifyLive()))
        app.shopify.shopDomain = "old.myshopify.com"
        app.woocommerce.storeUrl = "https://old.example.com"
        app.shopifyStatusVerified = true; app.woocommerceStatusVerified = true
        let decode = { (json: String) in try JSONDecoder().decode(CommerceAuthority.self, from: Data(json.utf8)) }
        let missing = try decode(#"{"canSwitchProvider":true}"#)
        XCTAssertFalse(missing.released)
        let released = try decode(#"{"activeProvider":null,"canSwitchProvider":true,"disconnectBlockedReason":null}"#)
        app.shopify.commerce = released
        XCTAssertFalse(app.commerceReleased)
        app.woocommerce.commerce = missing
        XCTAssertFalse(app.commerceReleased)
        app.woocommerce.commerce = released
        XCTAssertTrue(app.commerceReleased)
        XCTAssertFalse(app.hasShopifyBinding); XCTAssertFalse(app.hasWooCommerceBinding)
        app.woocommerceStatusVerified = false
        XCTAssertFalse(app.commerceReleased)
        XCTAssertTrue(app.hasShopifyBinding)
    }



    func testNewProviderAuthorityOverridesHistoricalShopifyBinding() throws {
        let app = AppModel(setup: .live(shopifyLive()))
        let authority = try JSONDecoder().decode(CommerceAuthority.self,
            from: Data(#"{"activeProvider":"woocommerce","canSwitchProvider":false,"disconnectBlockedReason":null}"#.utf8))
        app.shopify.shopDomain = "old.myshopify.com"
        app.woocommerce.storeUrl = "https://new.example.com"
        app.shopify.commerce = authority; app.woocommerce.commerce = authority
        app.shopifyStatusVerified = true; app.woocommerceStatusVerified = true
        XCTAssertFalse(app.commerceReleased)
        XCTAssertFalse(app.hasShopifyBinding)
        XCTAssertTrue(app.hasWooCommerceBinding)
    }

    func testDisconnectConfirmedReleaseClearsEntireCatalogAndReturnsCaja() async throws {
        let app = AppModel(setup: .live(shopifyLive()))
        let imported = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(shopifyProduct().utf8)).domain
        let local = Product(id: "local", name: "Local", priceCents: 1000, stock: nil, icon: .box, quickAccess: true)
        app.products = [imported, local]
        app.cart.add(local); app.tab = .ventas; app.sheet = .shopify
        app.completedStoreImport = "shopify"
        let authority = #","commerce":{"activeProvider":null,"canSwitchProvider":true,"disconnectBlockedReason":null}}"#
        let shop = String(disconnectedJSON.dropLast()) + authority
        let woo = #"{"woocommerce":{"configured":true,"state":"disconnected","productCount":0,"unavailableCount":0,"pendingSalesCount":0}"# + authority
        StubURLProtocol.handle { call in
            if call.path.contains("shopify-") { return .http(200, shop) }
            if call.path.contains("woocommerce-") { return .http(200, woo) }
            if call.path.contains("products-list") {
                return .http(200, #"{"products":[{"id":"local","name":"Local","priceCents":1000,"trackStock":false,"quickAccess":true}],"nextCursor":null}"#)
            }
            return .http(500, "{}")
        }
        await app.disconnectShopify()
        XCTAssertTrue(app.commerceReleased)
        XCTAssertFalse(app.hasShopifyBinding)
        XCTAssertTrue(app.products.isEmpty)
        XCTAssertTrue(app.cart.isEmpty)
        XCTAssertTrue(app.categories.isEmpty)
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.tab, .caja)
        XCTAssertNil(app.sheet)
        XCTAssertNil(app.completedStoreImport)
        XCTAssertFalse(app.hasWooCommerceBinding)
        XCTAssertTrue(StubURLProtocol.calls(to: "/sales-list/invoke").isEmpty)
        XCTAssertEqual(StubURLProtocol.calls(to: "/shopify-disconnect/invoke").count, 1)
    }


    func testLegacyDisconnectKeepsPausedImportsAndLocalProducts() async throws {
        let app = AppModel(setup: .live(shopifyLive()))
        let imported = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(shopifyProduct().utf8)).domain
        let local = Product(id: "local", name: "Local", priceCents: 1000, stock: nil, icon: .box, quickAccess: true)
        app.products = [imported, local]
        StubURLProtocol.handle { call in
            if call.path.contains("shopify-") { return .http(200, disconnectedJSON) }
            if call.path.contains("products-list") { return .http(200, #"{"products":[\#(shopifyProduct())]}"#) }
            return .http(503, "{}")
        }
        await app.disconnectShopify()
        XCTAssertFalse(app.commerceReleased)
        XCTAssertEqual(app.products.count, 2)
        let retained = app.products.first { $0.id == imported.id }!
        XCTAssertEqual(app.importedAvailabilityLabel(retained), "Pausado · revisar conexión")
        XCTAssertTrue(app.displayInCaja(retained))
        XCTAssertFalse(app.canAddImported(retained))
        XCTAssertEqual(app.products.first { $0.id == local.id }, local)
        app.shopify.state = "connected"
        app.shopify.location = .init(id: "l1", name: "Roma")
        XCTAssertFalse(app.canAddImported(app.products.first { $0.id == imported.id }!), "Status alone cannot revive cached stock")
        app.reconcileShopifyCatalog([imported, local])
        XCTAssertTrue(app.canAddImported(app.products.first { $0.id == imported.id }!))
    }

    func testConnectedStockAndUnsupportedProductAreNotPaused() throws {
        let app = AppModel(setup: .live(shopifyLive()))
        var imported = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(shopifyProduct(stock: 0).utf8)).domain
        app.shopify = ShopifyState(configured: true, state: "connected", shopDomain: "bazar.myshopify.com",
                                   location: .init(id: "l1", name: "Roma"), currency: "MXN")
        app.shopifyStatusVerified = true
        XCTAssertFalse(app.isImportedPaused(imported))
        XCTAssertEqual(app.importedAvailabilityLabel(imported), "Agotado")
        imported.stock = 3; imported.external?.available = false
        XCTAssertFalse(app.isImportedPaused(imported))
        XCTAssertEqual(app.importedAvailabilityLabel(imported), "No disponible · revisar tienda")
    }

    func testHTTP200BlockedDisconnectPreservesCatalogAndShowsReason() async throws {
        let app = AppModel(setup: .live(shopifyLive()))
        let imported = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(shopifyProduct().utf8)).domain
        app.products = [imported]
        let blocked = String(connectedJSON.dropLast()) + #","commerce":{"activeProvider":"shopify","canSwitchProvider":false,"disconnectBlockedReason":"commerce_disconnect_pending"}}"#
        StubURLProtocol.handle { _ in .http(200, blocked) }
        await app.disconnectShopify()
        XCTAssertNotNil(app.shopifyError)
        XCTAssertFalse(app.commerceReleased)
        XCTAssertEqual(app.products, [imported])
        XCTAssertTrue(StubURLProtocol.calls(to: "/products-list/invoke").isEmpty)
    }

    func testReleasedCatalogRetainsCartSnapshotButHidesItFromCaja() throws {
        let app = AppModel(setup: .live(shopifyLive()))
        let imported = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(shopifyProduct().utf8)).domain
        app.products = [imported]
        app.cart.add(imported)
        let released = try JSONDecoder().decode(CommerceAuthority.self, from: Data(#"{"activeProvider":null,"canSwitchProvider":true}"#.utf8))
        app.shopify.commerce = released; app.woocommerce.commerce = released
        app.shopifyStatusVerified = true; app.woocommerceStatusVerified = true
        app.reconcileShopifyCatalog([])
        XCTAssertEqual(app.products.count, 1)
        XCTAssertFalse(app.displayInCaja(app.products[0]))
        XCTAssertFalse(app.canAddImported(app.products[0]))
    }

    func testDisconnectInvalidatesOnlyImportedProviderUntilFreshCatalog() throws {
        let app = AppModel(setup: .live(shopifyLive()))
        let imported = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(shopifyProduct().utf8)).domain
        let local = Product(id: "local", name: "Local", priceCents: 1000, stock: nil, icon: .box, quickAccess: true)
        app.products = [imported, local]
        app.shopify = ShopifyState(configured: true, state: "connected", shopDomain: "bazar.myshopify.com",
                                   location: .init(id: "l1", name: "Roma"), currency: "MXN")
        app.shopifyStatusVerified = true
        app.invalidateImportedCatalog(source: "shopify")
        XCTAssertFalse(app.canAddImported(app.products[0]))
        XCTAssertEqual(app.products[1], local)
        XCTAssertEqual(app.products.count, 2)
        app.reconcileShopifyCatalog([imported, local])
        XCTAssertTrue(app.canAddImported(app.products.first { $0.id == imported.id }!))
    }

    func testShopifyImportDoesNotCompleteWhenCatalogReadFails() async {
        let app = AppModel(setup: .live(shopifyLive()))
        app.shopify.state = "connecting"
        StubURLProtocol.handle { request in
            request.path.contains("shopify-") ? .http(200, connectedJSON) : .http(503, "{}")
        }
        let result = await app.pollShopifyImport(attempts: 1, interval: .zero)
        XCTAssertEqual(result, .stopped)
        XCTAssertFalse(app.shopifyStatusVerified)
        XCTAssertFalse(app.catalogLoaded)
        XCTAssertNil(app.completedStoreImport)
        XCTAssertNotNil(app.shopifyError)
    }

    func testShopifyImportLoadsAuthoritativeCatalogBeforeReady() async {
        let app = AppModel(setup: .live(shopifyLive()))
        app.shopify.state = "connecting"
        StubURLProtocol.handle { request in
            if request.path.contains("shopify-") { return .http(200, connectedJSON) }
            if request.path.contains("products-list") { return .http(200, #"{"products":[\#(shopifyProduct())],"nextCursor":null}"#) }
            return .http(200, #"{"categories":[]}"#)
        }
        let result = await app.pollShopifyImport(attempts: 1, interval: .zero)
        XCTAssertEqual(result, .ready)
        XCTAssertTrue(app.catalogLoaded)
        XCTAssertEqual(app.products.count, 1)
        XCTAssertTrue(app.canAddImported(app.products[0]))
        XCTAssertEqual(app.completedStoreImport, "shopify")
        app.completedStoreImport = nil
        await app.refreshShopify(importCatalog: true)
        XCTAssertNil(app.completedStoreImport, "An existing store refresh must not show the new-import celebration")
    }

    func testVariantIdentityAndPhotoSurviveDTOAndCart() throws {
        let first = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(shopifyProduct().utf8)).domain
        var second = first
        second.id = "cobo-v2"; second.external?.variantId = "v2"; second.external?.options[0].value = "L"
        XCTAssertTrue(first.hasPhoto)
        XCTAssertEqual(Product.groupedForCaja([first, second]).count, 1)
        var cart = Cart()
        cart.add(first); cart.add(second)
        let lines = cart.items(in: [first, second])
        XCTAssertEqual(Set(lines.map(\.productId)), ["cobo-v1", "cobo-v2"])
        XCTAssertEqual(Set(lines.compactMap { $0.external?.variantId }), ["v1", "v2"])
        XCTAssertEqual(lines.first?.external?.locationId, "l1")
    }

    func testShopifyStoreLinksNormalizeToTheSameDomain() {
        let domain = "9bdmvx-0p.myshopify.com"
        for input in [domain, domain + "/", "https://\(domain)/", " \nHTTPS://9BDMVX-0P.MYSHOPIFY.COM/\u{00A0}",
                      "https://\(domain)/products/taza?ref=mobile#color", "http://\(domain)"] {
            XCTAssertEqual(ShopifyDomain.normalize(input), domain, input)
        }
    }

    func testInvalidShopifyLinksNeverStartAuthorization() async {
        StubURLProtocol.handle { _ in .http(500, "{}") }
        let app = AppModel(setup: .live(shopifyLive()))
        for input in ["", "myshopify.com", "https://example.com/shop.myshopify.com", "shop.myshopify.com.evil.test",
                      "https://shop.myshopify.com@evil.test", "https://user@shop.myshopify.com", "a.b.myshopify.com",
                      "https://shop.myshopify.com:8080", "ftp://shop.myshopify.com", "shop-.myshopify.com"] {
            await app.connectShopify(domain: input, presenter: ShopifyBrowser())
            XCTAssertNotNil(app.shopifyError, input)
        }
        XCTAssertTrue(StubURLProtocol.calls(to: "/shopify-connect/invoke").isEmpty)
    }

    func testCallbackCannotMarkDisconnectedStoreConnected() async {
        StubURLProtocol.handle { call in
            switch call.path {
            case "/functions/shopify-connect/invoke":
                XCTAssertEqual(call.payload?["shopDomain"] as? String, "bazar.myshopify.com")
                return .http(200, "{\"authorizeUrl\":\"https://bazar.myshopify.com/admin/oauth/authorize\",\"callbackUrl\":\"\(nativeCallback)\"}")
            case "/functions/shopify-refresh/invoke", "/functions/shopify-status/invoke": return .http(200, disconnectedJSON)
            case "/functions/products-list/invoke": return .http(200, "{\"products\":[]}")
            case "/functions/sales-list/invoke": return .http(200, "{\"sales\":[]}")
            default: return .http(404, "{}")
            }
        }
        let app = AppModel(setup: .live(shopifyLive()))
        await app.connectShopify(domain: " https://Bazar.myshopify.com/ ", presenter: ShopifyBrowser())
        XCTAssertEqual(app.shopify.state, "disconnected")
        XCTAssertFalse(app.shopify.canSell)
        XCTAssertEqual(StubURLProtocol.calls(to: "/shopify-refresh/invoke").count, 1)
        XCTAssertTrue(StubURLProtocol.calls(to: "/sales-create/invoke").isEmpty)
    }

    func testCancelDoesNotImportOrClaimConnection() async {
        StubURLProtocol.handle { _ in .http(200, "{\"authorizeUrl\":\"https://bazar.myshopify.com/admin/oauth/authorize\",\"callbackUrl\":\"\(nativeCallback)\"}") }
        let app = AppModel(setup: .live(shopifyLive()))
        let browser = ShopifyBrowser(); browser.cancel = true
        await app.connectShopify(domain: "bazar.myshopify.com", presenter: browser)
        XCTAssertFalse(app.shopify.canSell)
        XCTAssertNil(app.shopifyError)
        XCTAssertTrue(StubURLProtocol.calls(to: "/shopify-refresh/invoke").isEmpty)
    }

    func testForeignCallbackRejected() {
        let expected = URL(string: nativeCallback)!
        XCTAssertFalse(ShopifyAuthorization.validCallback(URL(string: "https://evil.example/shopify/callback")!, expected: expected))
        XCTAssertFalse(ShopifyAuthorization.validCallback(URL(string: nativeCallback + "/extra")!, expected: expected))
        XCTAssertTrue(ShopifyAuthorization.validCallback(URL(string: nativeCallback + "?shopify=connected")!, expected: expected))
    }

    func testChangedStockRejectsBeforeCreatingPayment() async throws {
        StubURLProtocol.handle { call in
            if call.path.hasSuffix("/shopify-refresh/invoke") { return .http(200, connectedJSON) }
            if call.path.hasSuffix("/products-list/invoke") { return .http(200, "{\"products\":[\(shopifyProduct(stock: 0))]}") }
            return .http(500, "{}")
        }
        let app = AppModel(setup: .live(shopifyLive()))
        let p = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(shopifyProduct().utf8)).domain
        app.products = [p]
        let request = SaleRequest(idempotencyKey: "stock", items: [SaleItem(productId: p.id, name: p.name, unitPriceCents: p.priceCents, quantity: 1, external: p.external)])
        do { try await app.validateShopifyCharge(request); XCTFail("Out of stock must be blocked") }
        catch let changed as ShopifyStockChange { XCTAssertEqual(changed.products.map(\.id), [p.id]) }
        XCTAssertTrue(StubURLProtocol.calls(to: "/sales-create/invoke").isEmpty)
    }

    func testPaidAndSynchronizationRemainIndependent() throws {
        for state in ["queued", "submitting", "needs_attention", "synced"] {
            let tip = state == "synced" ? 0 : 1200
            let raw = "{\"id\":\"s1\",\"kind\":\"itemized\",\"status\":\"paid\",\"totalCents\":\(12000 + tip),\"subtotalCents\":12000,\"tipCents\":\(tip),\"items\":[],\"createdAt\":0,\"shopifySync\":{\"state\":\"\(state)\",\"orderId\":null,\"errorCode\":null,\"updatedAt\":null}}"
            let sale = try JSONDecoder().decode(LiveService.SaleDTO.self, from: Data(raw.utf8)).domain
            XCTAssertEqual(sale.status, .paid)
            XCTAssertEqual(sale.tipAmountCents, tip)
            XCTAssertEqual(sale.shopifySync?.isSynced, state == "synced")
            XCTAssertEqual(sale.shopifySync?.needsAttention, state == "needs_attention")
        }
        XCTAssertFalse(ShopifySaleSync(state: "needs_attention", errorCode: "unsupported_tip_representation").needsConnection)
        XCTAssertFalse(ShopifySaleSync(state: "unknown", errorCode: "order_creation_unknown").needsConnection)
        XCTAssertTrue(ShopifySaleSync(state: "needs_attention", errorCode: "shopify_reconnect_required").needsConnection)
    }

    func testDisconnectedAndUnknownLocationNeverAllowShopifyButKeepLocalProducts() throws {
        let app = AppModel(setup: .demo(DemoService(store: .memory)))
        let imported = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(shopifyProduct().utf8)).domain
        let local = Product(id: "local", name: "Local", priceCents: 1000, stock: nil, icon: .box, quickAccess: true)
        app.shopify = ShopifyState(configured: true, state: "connected", shopDomain: "bazar.myshopify.com",
                                   location: .init(id: "other-location", name: "Otra"), currency: "MXN")
        app.shopifyStatusVerified = true
        XCTAssertFalse(app.canAddShopify(imported), "A changed default must not reuse stale location stock")
        XCTAssertTrue(app.canAddShopify(local))
        app.shopify.location?.id = "l1"
        XCTAssertTrue(app.canAddShopify(imported))
        app.shopify.state = "disconnected"
        XCTAssertFalse(app.canAddShopify(imported))
        XCTAssertTrue(app.canAddShopify(local))
        app.products = [imported, local]
        app.reconcileShopifyCatalog([local])
        XCTAssertEqual(app.products.first(where: { $0.id == imported.id })?.stock, 0)
        XCTAssertEqual(app.products.first(where: { $0.id == imported.id })?.external?.available, false)
        XCTAssertEqual(app.products.first(where: { $0.id == local.id }), local)
    }

    func testCatalogFetchesNextPagePreservingFlatVariantIDs() async throws {
        StubURLProtocol.handle { call in
            let offset = call.payload?["offset"] as? Int ?? 0
            if offset == 0 { return .http(200, "{\"products\":[\(shopifyProduct())],\"nextOffset\":1}") }
            let second = shopifyProduct().replacingOccurrences(of: "cobo-v1", with: "cobo-v2")
                .replacingOccurrences(of: "\"variantId\":\"v1\"", with: "\"variantId\":\"v2\"")
            return .http(200, "{\"products\":[\(second)],\"nextOffset\":null}")
        }
        let products = try await shopifyLive().listProducts()
        XCTAssertEqual(products.map(\.id), ["cobo-v1", "cobo-v2"])
        XCTAssertEqual(Product.groupedForCaja(products).count, 1)
        XCTAssertEqual(StubURLProtocol.calls(to: "/products-list/invoke").count, 2)
    }
}

// MARK: - Connected onboarding order (live and demo share it)

private let onboardingStrong = "una frase larga y segura de verdad"
private let configuredShopifyJSON = #"{"shopify":{"configured":true,"state":"unconfigured","shopDomain":null,"shopName":null,"location":null,"currency":null,"lastSyncedAt":null,"productCount":0,"pendingSalesCount":0,"errorCode":null}}"#
private let onboardingTokens = #"{"access_token":"access-1","token_type":"bearer","expires_in":3600,"refresh_token":"refresh-1","user":{"id":"user-a","email":"ana@example.com","email_confirmed":false,"status":"active"}}"#

private func onboardingMe(merchant: Bool, state: String) -> String {
    let m = merchant ? #"{"id":"m-1","fullName":"Ana López","businessName":"Tienda de Ana","email":"ana@example.com","emailVerified":false}"# : "null"
    return #"{"merchant":\#(m),"bankAccount":null,"activation":{"state":"\#(state)","paymentsEnabled":false,"errorMessage":null},"capabilities":{"paymentMode":"demo","demoControls":true,"phoneOtp":false,"emailPasswordAuth":true,"emailDelivery":false,"emailVerification":false,"passwordReset":false,"emailChange":false,"accountDeletion":false,"webhooks":false,"pushDelivery":false,"cancelCharge":false}}"#
}

private final class OnboardingPush: PushPermissionRequesting {
    var status: UNAuthorizationStatus
    init(_ status: UNAuthorizationStatus) { self.status = status }
    func currentStatus() async -> UNAuthorizationStatus { status }
    func request() async -> Bool { status = .authorized; return true }
}

private func onboardingDefaults() -> UserDefaults {
    let name = "cobo.onboarding.tests.\(UUID().uuidString)"
    let d = UserDefaults(suiteName: name)!
    d.removePersistentDomain(forName: name)
    return d
}

@MainActor final class ConnectedOnboardingOrderTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    private func liveSignupWithShopifyConfigured(push: UNAuthorizationStatus = .denied) async throws -> AppModel {
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/password-policy": return .http(200, #"{"effective_min_length":15,"max_length":128}"#)
            case "/auth/signup": return .http(201, #"{"confirmation_required":false,"message":"x"}"#)
            case "/auth/signin": return .http(200, onboardingTokens)
            case "/functions/merchant-me/invoke": return .http(200, onboardingMe(merchant: false, state: "needs_profile"))
            case "/functions/merchant-profile-upsert/invoke": return .http(200, onboardingMe(merchant: true, state: "needs_bank_account"))
            case "/functions/shopify-status/invoke": return .http(200, configuredShopifyJSON)
            case "/functions/products-list/invoke": return .http(200, #"{"products":[]}"#)
            case "/functions/sales-list/invoke": return .http(200, #"{"sales":[],"nextCursor":null}"#)
            default: return .http(404, "{}")
            }
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        let http = URLSession(configuration: configuration)
        let service = LiveService(baseURL: URL(string: "https://api.example.com")!, anonKey: "public", session: InMemorySessionStore(),
                                  http: http, photoHTTP: http, paymentMode: .demo, env: [:])
        let app = AppModel(setup: .live(service), haptics: RecordingHaptics(), push: OnboardingPush(push),
                           defaults: onboardingDefaults(), photoCache: ProductPhotoCache(diskRoot: nil))
        app.beginSignup()
        app.signup = SignupForm(name: "Ana López", business: "", email: "ana@example.com")
        app.signupPassword = onboardingStrong
        try await app.createAccountWithEmail()
        return app
    }

    func testLiveBankStepAlwaysPrecedesStoreChoice() async throws {
        let app = try await liveSignupWithShopifyConfigured()
        XCTAssertTrue(app.shopifyAvailable, "server says Shopify is configured")
        XCTAssertFalse(app.woocommerceAvailable, "an unanswered WooCommerce status is never treated as available")
        XCTAssertEqual(app.onboardingPath, [.bankAccount], "05 comes first even when a store connector is available")
        XCTAssertTrue(app.activationFirstRun)
        XCTAssertNil(app.shopify.shopDomain, "no store is connected or implied before authorization")
    }

    func testLiveLaterOnBankGoesToStoreChoiceThenCaja() async throws {
        let app = try await liveSignupWithShopifyConfigured()
        app.skipActivation() // 05 "Lo haré después"
        XCTAssertEqual(app.route, .onboarding)
        XCTAssertEqual(app.onboardingPath, [.shopify])
        XCTAssertFalse(app.activationFirstRun)
        app.skipShopifyOnboarding() // "Empezar sin tienda en línea"
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.onboardingPath, [])
        XCTAssertFalse(app.shopifyStatusVerified && app.shopify.canSell, "skipping never marks a store connected")
    }

    func testLiveAfterPendingGoesToStoreChoiceAndPushFollowsIt() async throws {
        let app = try await liveSignupWithShopifyConfigured(push: .notDetermined)
        app.merchant?.capabilities.pushDelivery = true
        app.onboardingPath = [.bankAccount, .review, .pendingActivation]
        await app.finishActivationRequest()
        XCTAssertEqual(app.onboardingPath, [.shopify], "store choice right after 07")
        XCTAssertTrue(app.pushPromptAfterCommerceChoice)
        app.finishCommerceChoice()
        XCTAssertEqual(app.onboardingPath, [.notifications], "the undecided push prompt follows the store choice")
        XCTAssertEqual(app.route, .onboarding)
        await app.requestPush()
        XCTAssertEqual(app.route, .main)
        XCTAssertFalse(app.pushPromptAfterCommerceChoice)
    }

    func testLiveWithoutConnectorsSkipsStoreChoice() async throws {
        let app = AppModel(setup: .live(shopifyLive()), haptics: RecordingHaptics(), push: OnboardingPush(.denied),
                           defaults: onboardingDefaults(), photoCache: ProductPhotoCache(diskRoot: nil))
        XCTAssertFalse(app.commerceChoiceAvailable)
        app.route = .onboarding
        app.onboardingPath = [.bankAccount, .review, .pendingActivation]
        await app.finishActivationRequest()
        XCTAssertEqual(app.route, .main)
        app.route = .onboarding; app.onboardingPath = [.bankAccount]
        app.skipActivation()
        XCTAssertEqual(app.route, .main)
    }
}

/// DEBUG interactive demo: explicitly simulated, never on live paths. Uses `UserDefaults.standard` like the app.
@MainActor final class InteractiveCommerceDemoTests: XCTestCase {
    private let keys = ["cobo.qaCommercePreviewEnabled", ScreenshotScenario.commercePreviewRequestKey,
                        AppModel.previewCommerceConnectionKey]
    override func setUp() { keys.forEach { UserDefaults.standard.removeObject(forKey: $0) }; ScreenshotScenario.commercePreviewActive = nil }
    override func tearDown() { keys.forEach { UserDefaults.standard.removeObject(forKey: $0) }; ScreenshotScenario.commercePreviewActive = nil }

    private func demoModel(_ demo: DemoService) -> AppModel {
        AppModel(setup: .demo(demo), haptics: RecordingHaptics(), push: OnboardingPush(.denied),
                 defaults: onboardingDefaults(), photoCache: ProductPhotoCache(diskRoot: nil))
    }

    func testPreviewFlagNeverEnablesSimulationOnLive() {
        UserDefaults.standard.set(true, forKey: "cobo.qaCommercePreviewEnabled")
        let app = AppModel(setup: .live(shopifyLive()), haptics: RecordingHaptics(), push: OnboardingPush(.denied),
                           defaults: onboardingDefaults(), photoCache: ProductPhotoCache(diskRoot: nil))
        XCTAssertFalse(app.interactiveCommerceDemo)
        XCTAssertFalse(app.shopifyAvailable, "live availability comes only from the server")
    }

    func testOnboardingRequestIsConsumedOnceSoRelaunchResumes() async {
        UserDefaults.standard.set(true, forKey: "cobo.qaCommercePreviewEnabled")
        UserDefaults.standard.set("welcome-social", forKey: ScreenshotScenario.commercePreviewRequestKey)
        XCTAssertEqual(ScreenshotScenario.name, "welcome-social")
        let app = demoModel(DemoService(store: .memory))
        await ScreenshotScenario.applyIfRequested(app)
        XCTAssertEqual(app.route, .welcome)
        XCTAssertNil(ScreenshotScenario.name, "no scenario guard stays active during the interactive flow")
        XCTAssertNil(UserDefaults.standard.string(forKey: ScreenshotScenario.commercePreviewRequestKey))
        XCTAssertNotNil(ScreenshotScenario.demoStore, "relaunch keeps the isolated demo store")
    }

    /// Ordinary icon relaunch: no launch arguments, only the persisted preview setting. Uses a file store so a new
    /// DemoService + AppModel reads what the first process wrote, like the phone's isolated store.
    func testIconRelaunchWithoutArgumentsResumesSignedInGoogleDemoWithCatalog() async throws {
        let args = ProcessInfo.processInfo.arguments
        XCTAssertFalse(args.contains("-cobo-commerce-preview") || args.contains("-cobo-demo-social"), "test host has no QA args")
        UserDefaults.standard.set(true, forKey: ScreenshotScenario.commercePreviewEnabledKey)
        XCTAssertTrue(ScreenshotScenario.demoSocialEnabled(arguments: []), "icon launch keeps the simulated Google entry")
        XCTAssertNotNil(ScreenshotScenario.demoStore, "icon launch keeps the isolated demo store")
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("icon-relaunch-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }

        let first = demoModel(DemoService(store: .file(file), simulatedSocial: ScreenshotScenario.demoSocialEnabled(arguments: [])))
        await first.loadSocialProviders()
        XCTAssertTrue(first.socialProviders.contains(.google))
        await first.signIn(with: .google)
        XCTAssertEqual(first.onboardingPath, [.business], "Google identity → profile auto-save step")
        try await first.completeProfile() // what BusinessView's .task does when the identity has a name
        XCTAssertEqual(first.onboardingPath, [.bankAccount], "then 05")
        first.skipActivation()
        await first.connectShopify(domain: "tienda.myshopify.com")
        XCTAssertEqual(first.completedStoreImport, "shopify")
        first.finishStoreImport()
        XCTAssertEqual(first.route, .main)

        // "Close and reopen" from the icon: a fresh process with no arguments and no scenario request.
        let relaunched = demoModel(DemoService(store: .file(file), simulatedSocial: ScreenshotScenario.demoSocialEnabled(arguments: [])))
        await ScreenshotScenario.applyIfRequested(relaunched)
        XCTAssertEqual(relaunched.route, .launching, "nothing is reset on an icon launch")
        await relaunched.launch()
        XCTAssertEqual(relaunched.route, .main, "signed-in demo resumes in Caja, no login")
        await relaunched.loadCatalog()
        XCTAssertEqual(relaunched.products.count, 40)
        XCTAssertTrue(relaunched.shopify.canSell, "simulated Shopify binding restored")
        let tee = try XCTUnwrap(relaunched.products.first { $0.external?.variantTitle == "M" })
        XCTAssertTrue(relaunched.canAddShopify(tee))
    }

    func testDemoResetKeepsPreviewSoLoggedOutIconLaunchStillOffersGoogle() async {
        UserDefaults.standard.set(true, forKey: ScreenshotScenario.commercePreviewEnabledKey)
        UserDefaults.standard.set(["provider": "shopify"], forKey: AppModel.previewCommerceConnectionKey)
        let app = demoModel(DemoService(store: .memory, simulatedSocial: true))
        await app.demoReset() // Perfil › "Reiniciar demo"
        XCTAssertTrue(UserDefaults.standard.bool(forKey: ScreenshotScenario.commercePreviewEnabledKey), "device QA setting survives")
        XCTAssertNil(UserDefaults.standard.object(forKey: AppModel.previewCommerceConnectionKey), "demo data is still cleared")
        XCTAssertTrue(ScreenshotScenario.demoSocialEnabled(arguments: []))
        let relaunched = demoModel(DemoService(store: .memory, simulatedSocial: ScreenshotScenario.demoSocialEnabled(arguments: [])))
        await relaunched.launch()
        XCTAssertEqual(relaunched.route, .welcome)
        await relaunched.loadSocialProviders()
        XCTAssertTrue(relaunched.socialProviders.contains(.google), "logged-out icon launch keeps the Google demo entry")
    }

    func testWithoutPreviewIconLaunchHasNoSimulatedSocial() {
        XCTAssertFalse(ScreenshotScenario.demoSocialEnabled(arguments: []))
        XCTAssertNil(ScreenshotScenario.demoStore)
    }

    /// Device crash 2026-12-06 01:57 (SIGABRT, swift_beginAccess in DemoService.demoSeedCommerce): the Shopify branch
    /// read `state` inside an optional-chained write. WooCommerce never ran those lines, so only Shopify crashed.
    func testShopifyDemoImportCompletesWithSellableVariants() async throws {
        UserDefaults.standard.set(true, forKey: "cobo.qaCommercePreviewEnabled")
        let demo = DemoService(store: .memory)
        let app = demoModel(demo)
        app.beginSignup()
        app.signup = SignupForm(name: "Ana", business: "", email: "ana@example.com")
        app.signupPassword = onboardingStrong
        try await app.createAccountWithEmail()
        app.skipActivation()
        XCTAssertEqual(app.onboardingPath, [.shopify])
        await app.connectShopify(domain: "tienda.myshopify.com")
        XCTAssertEqual(app.completedStoreImport, "shopify")
        XCTAssertEqual(app.route, .onboarding, "Wait for the imported-store CTA")
        app.finishStoreImport()
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.tab, .caja)
        let products = try await demo.listProducts()
        XCTAssertEqual(products.count, 40)
        XCTAssertEqual(Product.groupedForCaja(products).count, 24)
        XCTAssertTrue(products.allSatisfy { $0.external?.source == "shopify" && $0.external?.shopDomain == "tienda.myshopify.com"
            && $0.external?.variantId == $0.external?.variationId && $0.external?.inventoryItemId == $0.id
            && $0.external?.locationId == "demo-location" && $0.external?.storeUrl == nil })
        XCTAssertTrue(app.shopify.canSell)
        let tee = try XCTUnwrap(products.first { $0.external?.variantTitle == "M" })
        XCTAssertTrue(app.canAddShopify(tee), "imported Shopify variants are sellable in the demo")
        app.addToCart(tee)
        XCTAssertEqual(app.cart.total(in: app.products), tee.priceCents)
    }

    func testDemoDisconnectClearsEntireCatalogAndBindingPersistently() async throws {
        UserDefaults.standard.set(true, forKey: "cobo.qaCommercePreviewEnabled")
        let demo = DemoService(store: .memory)
        let app = demoModel(demo)
        app.beginSignup()
        app.signup = SignupForm(name: "Ana", business: "", email: "ana@example.com")
        app.signupPassword = onboardingStrong
        try await app.createAccountWithEmail()
        let own = try await app.saveProduct(id: nil, draft: ProductDraft(name: "Taco propio", priceText: "25"))
        await demo.demoSeedCommerce(provider: "woocommerce", address: "https://tutienda.com")
        let seeded = try await demo.listProducts()
        XCTAssertEqual(seeded.count, 41, "40 simulated variants plus the merchant's own product")
        XCTAssertTrue(seeded.contains { $0.id == own.id }, "a (re)connection never deletes the merchant's products")
        app.products = seeded; app.catalogLoaded = true
        app.applyPreviewCommerceConnected(provider: "woocommerce", address: "https://tutienda.com", count: 24, ready: 24)
        UserDefaults.standard.set(["provider": "woocommerce", "address": "https://tutienda.com", "count": 24], forKey: AppModel.previewCommerceConnectionKey)
        let tee = try XCTUnwrap(seeded.first { $0.external?.variantTitle == "M" })
        XCTAssertTrue(app.canAddImported(tee))

        await app.disconnectWooCommerce()
        XCTAssertNil(app.woocommerce.storeUrl, "simulated binding cleared")
        XCTAssertEqual(app.woocommerce.state, "disconnected")
        XCTAssertNil(UserDefaults.standard.object(forKey: AppModel.previewCommerceConnectionKey), "relaunch does not restore it")
        XCTAssertFalse(app.canAddImported(tee), "old imported snapshots cannot be sold")
        let after = try await demo.listProducts()
        XCTAssertTrue(after.isEmpty, "disconnect removes all imported and own products")
        XCTAssertTrue(app.products.isEmpty)
        XCTAssertTrue(app.cart.isEmpty)
        XCTAssertFalse(app.hasShopifyBinding)
        XCTAssertFalse(app.hasWooCommerceBinding)
        XCTAssertEqual(app.tab, .caja)
        await app.loadCatalog()
        XCTAssertTrue(app.products.isEmpty, "a reload must not resurrect deleted catalog")
        await app.refreshWooCommerce()
        XCTAssertNil(app.woocommerce.storeUrl, "a refresh never resurrects the binding")
    }

    func testDemoFollowsLiveOrderAndImportsChimChimThenSurvivesRelaunch() async throws {
        UserDefaults.standard.set(true, forKey: "cobo.qaCommercePreviewEnabled")
        let demo = DemoService(store: .memory)
        let app = demoModel(demo)
        XCTAssertTrue(app.interactiveCommerceDemo)
        app.beginSignup()
        app.signup = SignupForm(name: "Ana", business: "", email: "ana@example.com")
        app.signupPassword = onboardingStrong
        try await app.createAccountWithEmail()
        XCTAssertEqual(app.onboardingPath, [.bankAccount], "same order as live: 05 before the store choice")
        app.bank.holder = "Ana López"; app.bank.clabe = "012180015826225713"; app.bank.ownershipConfirmed = true
        try await app.submitBankAccount()
        XCTAssertEqual(app.onboardingPath.last, .pendingActivation)
        await app.finishActivationRequest()
        XCTAssertEqual(app.onboardingPath, [.shopify])
        XCTAssertEqual(app.merchant?.activation, .active, "demo-only simulated activation")

        let started = Date()
        await app.connectWooCommerce(address: "tutienda.com")
        let elapsed = Date().timeIntervalSince(started)
        XCTAssertGreaterThanOrEqual(elapsed, 7.0); XCTAssertLessThan(elapsed, 9.5, "7–8 s visible counter")
        XCTAssertEqual(app.route, .onboarding)
        XCTAssertEqual(app.completedStoreImport, "woocommerce")
        XCTAssertEqual(app.shopifyImportNotice, "Catálogo de ejemplo · conexión simulada")
        app.finishStoreImport()
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.tab, .caja)
        let products = try await demo.listProducts()
        XCTAssertEqual(products.count, 40)
        XCTAssertEqual(Product.groupedForCaja(products).count, 24)
        XCTAssertEqual(app.woocommerce.productCount, 24)
        XCTAssertTrue(app.woocommerce.canSell)
        let tee = try XCTUnwrap(products.first { $0.external?.variantTitle == "M" })
        XCTAssertTrue(app.canAddImported(tee))

        // Relaunch on the same isolated store: resume in Caja with the simulated connection, no reset.
        let relaunched = demoModel(demo)
        await ScreenshotScenario.applyIfRequested(relaunched)
        XCTAssertEqual(relaunched.route, .launching, "no pending request: nothing is reset")
        await relaunched.launch()
        XCTAssertEqual(relaunched.route, .main)
        await relaunched.loadCatalog()
        XCTAssertEqual(relaunched.products.count, 40)
        XCTAssertTrue(relaunched.woocommerceStatusVerified)
        XCTAssertTrue(relaunched.canAddImported(tee))
    }
}
