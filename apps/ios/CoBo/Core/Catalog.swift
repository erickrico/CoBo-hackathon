import Foundation

struct ProductCategory: Codable, Equatable, Identifiable, Hashable {
    var id: String
    var name: String
    var icon: ProductIcon = .bag
    var archived = false
    var productCount: Int = 0
    /// Merchant order (contract v0.8). nil = an older server without ordering: reordering stays off.
    var sortOrder: Int? = nil
}

struct CatalogQuery: Encodable, Equatable, Hashable {
    var query: String = ""
    var categoryId: String? = nil
    var uncategorized = false
    var quickAccess: Bool? = nil
    var limit = 50
    var offset = 0
    var ids: [String]? = nil
    /// v0.8: false = only products shown in Caja, true = only hidden ones, nil = both (older servers ignore it).
    var hidden: Bool? = nil
}

struct CatalogPage {
    var products: [Product]
    var nextOffset: Int?
}

/// Caja remembers its browse scope while a nonempty search always queries the whole catalog.
enum CajaCatalogFilter: Equatable {
    case quickAccess, all, category(ProductCategory), uncategorized

    var title: String {
        switch self {
        case .quickAccess: return "Acceso rápido"
        case .all: return "Todas"
        case .category(let category): return category.name
        case .uncategorized: return "Sin categoría"
        }
    }

    func request(search: String) -> CatalogQuery {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        // Caja is discovery: hidden products never appear here (carts that hold one still charge it).
        if !query.isEmpty { return CatalogQuery(query: query, hidden: false) }
        switch self {
        case .quickAccess: return CatalogQuery(quickAccess: true, hidden: false)
        case .all: return CatalogQuery(hidden: false)
        case .category(let category): return CatalogQuery(categoryId: category.id, hidden: false)
        case .uncategorized: return CatalogQuery(uncategorized: true, hidden: false)
        }
    }
}

struct CategoryPage: Decodable {
    var categories: [ProductCategory]
    var hasMore: Bool
    var nextOffset: Int?
    var uncategorizedCount: Int
    var categoryPagingVersion: Int
}

protocol CategoryCatalogService: CoBoService {
    func productPage(_ query: CatalogQuery) async throws -> CatalogPage
    func categoryPage(query: String, offset: Int) async throws -> CategoryPage
    /// `categories-upsert`: a nil id creates, an id edits an active owned category (contract v0.7).
    func saveCategory(id: String?, name: String, icon: ProductIcon) async throws -> ProductCategory
    /// `categories-reorder`: `ids` is the FULL active list in the new order; returns the reordered list.
    func reorderCategories(ids: [String]) async throws -> [ProductCategory]
    /// `products-archive` (soft delete: sales keep their snapshot; never a hard delete).
    func archiveProduct(id: String) async throws
}

extension CategoryCatalogService {
    func saveCategory(name: String, icon: ProductIcon) async throws -> ProductCategory {
        try await saveCategory(id: nil, name: name, icon: icon)
    }
}

enum CatalogCache {
    /// A page is not an authoritative inventory snapshot. Missing IDs remain cached, especially cart IDs.
    static func merging(_ incoming: [Product], into cached: [Product]) -> [Product] {
        var result = cached
        for product in incoming {
            if let index = result.firstIndex(where: { $0.id == product.id }) { result[index] = product }
            else { result.append(product) }
        }
        return result
    }
}

/// Presentation default: connected-store products are immediately discoverable in Caja.
/// This is an app-only preference, independent of payment mode and provider inventory.
enum ImportedCatalogQuickAccess {
    static func applying(to product: Product) -> Product {
        guard product.isShopifyManaged || product.isWooCommerceManaged else { return product }
        var visibleProduct = product
        visibleProduct.quickAccess = true
        return visibleProduct
    }

    /// The server's stored quick-access flag may still be false for imported rows.
    /// Keep its pagination cursor, but apply this presentation preference before filtering.
    @MainActor
    static func page(_ query: CatalogQuery,
                     fetch: (CatalogQuery) async throws -> CatalogPage) async throws -> CatalogPage {
        var request = query
        request.quickAccess = nil
        while true {
            try Task.checkCancellation()
            let page = try await fetch(request)
            var products = page.products.map { applying(to: $0) }
            if let quickAccess = query.quickAccess {
                products = products.filter { $0.quickAccess == quickAccess }
            }
            // A fully filtered page must not make a nonempty quick-access catalog look empty.
            guard products.isEmpty, let nextOffset = page.nextOffset else {
                return CatalogPage(products: products, nextOffset: page.nextOffset)
            }
            guard nextOffset > request.offset else { throw ServiceError.server(nil) }
            request.offset = nextOffset
        }
    }
}
