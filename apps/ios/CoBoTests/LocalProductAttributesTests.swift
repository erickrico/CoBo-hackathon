import XCTest
@testable import CoBo

@MainActor final class LocalProductAttributesTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testLocalAttributesPersistWithoutCreatingVariantInventoryAndSnapshotAtSale() async throws {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "attributes@example.com", password: "una contraseña larga para pruebas")
        _ = try await demo.upsertProfile(SignupProfile(name: "Ana", businessName: "Tienda", email: "attributes@example.com"))
        _ = try await demo.submitBankAccount(holderName: "Ana López", clabe: "002010077777777771", entity: .person,
                                            idempotencyKey: "attributes-bank", acknowledgeUnknownPrevious: false)
        await demo.demoSetBankStatus(.active)
        var draft = ProductDraft(name: "Playera", priceText: "120", stockText: "3")
        draft.size = " M "; draft.color = " Azul   marino "
        let product = try await demo.saveProduct(id: nil, draft)
        XCTAssertEqual(product.size, "M")
        XCTAssertEqual(product.color, "Azul marino")
        XCTAssertEqual(product.stock, 3)
        XCTAssertFalse(product.isShopifyManaged)
        XCTAssertEqual(Product.groupedForCaja([product]).count, 1)
        let sale = try await demo.createSale(SaleRequest(idempotencyKey: "attributes-sale",
            items: [SaleItem(productId: product.id, name: "Ignored", unitPriceCents: 1, quantity: 1)]))
        XCTAssertEqual(sale.items.first?.size, "M")
        XCTAssertEqual(sale.items.first?.color, "Azul marino")
        XCTAssertEqual(sale.items.first?.unitPriceCents, 12000)

        var unrelated = ProductDraft(product)
        unrelated.quickAccess = false
        let preserved = try await demo.saveProduct(id: product.id, unrelated)
        XCTAssertEqual(preserved.size, "M")
        XCTAssertEqual(preserved.color, "Azul marino")
        var cleared = ProductDraft(preserved)
        cleared.size = ""; cleared.color = "Rojo"; cleared.attributesChanged = true
        let changed = try await demo.saveProduct(id: product.id, cleared)
        XCTAssertNil(changed.size)
        XCTAssertEqual(changed.color, "Rojo")
        let originalSale = try await demo.getSale(id: sale.id)
        XCTAssertEqual(originalSale.items.first?.color, "Azul marino", "A catalog edit must not relabel an old sale")
    }

    func testWireOmissionPreservesAndExplicitEmptyClears() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let session = InMemorySessionStore()
        try session.save(AuthSession(accessToken: "local-test-token", refreshToken: nil, expiresAt: nil))
        let live = LiveService(baseURL: URL(string: "https://api.example.com")!, anonKey: "public", session: session,
                               http: URLSession(configuration: config), env: [:])
        StubURLProtocol.handle { _ in
            .http(200, #"{"product":{"id":"local","name":"Playera","priceCents":12000,"icon":"box","trackStock":true,"stockQuantity":3,"quickAccess":true,"size":"M","color":"Azul"}}"#)
        }
        var draft = ProductDraft(name: "Playera", priceText: "120", stockText: "3")
        let product = try await live.saveProduct(id: "local", draft)
        XCTAssertNil(StubURLProtocol.calls.last?.payload?["size"])
        XCTAssertNil(StubURLProtocol.calls.last?.payload?["color"])
        XCTAssertEqual(product.size, "M")
        XCTAssertEqual(product.color, "Azul")
        draft.size = ""; draft.color = " Rojo "; draft.attributesChanged = true
        _ = try await live.saveProduct(id: "local", draft)
        XCTAssertEqual(StubURLProtocol.calls.last?.payload?["size"] as? String, "")
        XCTAssertEqual(StubURLProtocol.calls.last?.payload?["color"] as? String, "Rojo")
    }

    func testOptionalAttributeValidationAndLegacyProduct() throws {
        XCTAssertNil(ProductAttribute.problem(""))
        XCTAssertNil(ProductAttribute.problem(String(repeating: "á", count: 40)))
        XCTAssertNotNil(ProductAttribute.problem(String(repeating: "á", count: 41)))
        XCTAssertNotNil(ProductAttribute.problem("Azul\nmarino"))
        let raw = #"{"id":"legacy","name":"Café","priceCents":2500,"icon":"box","trackStock":false,"quickAccess":true}"#
        let product = try JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(raw.utf8)).domain
        XCTAssertNil(product.size); XCTAssertNil(product.color)
        XCTAssertTrue(product.variantLabel.isEmpty)
    }
}
