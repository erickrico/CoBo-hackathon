import Foundation

extension AppModel {
    /// Store choice is the last onboarding step (after 07 or 05 "Lo haré después"), live and demo alike.
    func skipShopifyOnboarding() { finishCommerceChoice() }
    var shopifyService: (any ShopifyServicing)? { service as? any ShopifyServicing }
    var shopifyAvailable: Bool { interactiveCommerceDemo || (shopifyService != nil && shopify.configured) }

    /// Only call for a complete catalog snapshot, never a filtered page. Keep cart identity for removed
    /// variants, but fail closed on their stale stock until the merchant removes the line.
    func reconcileShopifyCatalog(_ fresh: [Product]) {
        let ids = Set(fresh.map(\.id))
        if commerceReleased {
            // Release is server-authoritative. Keep only snapshots still needed by an unsubmitted cart.
            products.removeAll { $0.isImported && !ids.contains($0.id) && cart.quantity(of: $0.id) == 0 }
        }
        for index in products.indices where products[index].isImported && !ids.contains(products[index].id) {
            products[index].external?.available = false
            products[index].stock = 0
        }
        mergeProducts(fresh)
        for index in products.indices where isImportedPaused(products[index]) {
            products[index].external?.available = false
        }
        catalogRevision += 1
    }

    func refreshShopify(importCatalog: Bool = false) async {
        #if DEBUG
        if interactiveCommerceDemo { restorePreviewCommerceConnection(); return }
        #endif
        guard let service = shopifyService else { return }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        let evidenceVersion = beginDisconnectEvidenceRead()
        do {
            let state = try await (importCatalog ? service.shopifyRefresh() : service.shopifyStatus())
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            shopify = state; shopifyStatusVerified = true; shopifyError = state.commerce?.blockedMessage
            acceptDisconnectAuthority(state.commerce, evidenceVersion: evidenceVersion)
            if importCatalog, let catalog = self.service {
                let fresh = try await catalog.listProducts()
                guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
                reconcileShopifyCatalog(fresh); catalogLoaded = true
                await refreshWooCommerce()
                guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
                // Zero products: Caja shows the persistent empty-store card instead of a transient notice.
                if state.canSell && state.productCount > 0 {
                    let count = Product.groupedForCaja(fresh.filter { $0.isShopifyManaged }).count
                    shopifyImportNotice = "\(count) productos de Shopify en Caja"
                }
                await loadCategories()
                if generation == sessionGeneration && commerceEpoch == commerceGeneration, state.canSell, shopifyError == nil { completeStoreImport(provider: "shopify") }
                if !state.canSell && state.state != "connecting" {
                    shopifyError = state.issueMessage ?? "Shopify no confirmó una conexión lista para cobrar. Revisa tu tienda y vuelve a intentar."
                }
            }
        } catch {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            guard !Task.isCancelled, !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
            shopifyStatusVerified = false
            shopifyError = error.localizedDescription
        }
    }

    func connectShopify(domain: String, presenter: (any WebAuthPresenting)? = nil) async {
        guard let shopDomain = ShopifyDomain.normalize(domain) else {
            shopifyError = "Usa el enlace de tu tienda o un dominio como tu-tienda.myshopify.com."
            return
        }
        #if DEBUG
        if interactiveCommerceDemo { await previewCommerceConnection(provider: "shopify", address: shopDomain); return }
        #endif
        guard !shopifyBusy, let service = shopifyService else {
            shopifyError = "Shopify no está disponible en esta versión. Puedes seguir sin conectar tu tienda."
            return
        }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        let presenter = presenter ?? SystemWebAuthPresenter()
        shopifyBusy = true; shopifyImporting = false; shopifyError = nil
        defer { if generation == sessionGeneration && commerceEpoch == commerceGeneration { shopifyBusy = false; shopifyImporting = false } }
        do {
            guard !hasWooCommerceBinding else { throw ServiceError.validation("Este negocio ya está vinculado a WooCommerce. Solo puedes reconectar esa tienda.") }
            let auth = try await service.shopifyConnect(shopDomain: shopDomain)
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            // Only the existing associated-domain hosts, with a separate Shopify path, may capture the session.
            let hosts = ["ea027c46-9cfb-43c4-9ee2-aaf76eede6b1.frontends.volcano.run",
                         "72417802-6f15-4c1f-8608-b1c770ddb6d1.frontends.volcano.run"]
            guard auth.authorizeUrl.scheme == "https", auth.authorizeUrl.user == nil, auth.authorizeUrl.password == nil,
                  auth.callbackUrl.scheme == "https", hosts.contains(auth.callbackUrl.host ?? ""),
                  auth.callbackUrl.path == "/shopify/callback", auth.callbackUrl.query == nil,
                  auth.callbackUrl.fragment == nil, auth.callbackUrl.port == nil,
                  auth.callbackUrl.user == nil, auth.callbackUrl.password == nil, presenter.supportsHTTPSCallback else {
                throw ServiceError.notConfigured("La conexión segura con Shopify todavía no está disponible en esta versión.")
            }
            let returned = try await presenter.authenticate(url: auth.authorizeUrl, callback: auth.callbackUrl)
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            guard ShopifyAuthorization.validCallback(returned, expected: auth.callbackUrl) else {
                throw ServiceError.validation("No pudimos verificar el regreso de Shopify. Intenta conectar de nuevo.")
            }
            // No status is inferred from query parameters. Only authenticated server data may update it.
            pendingStoreImport = "shopify"; completedStoreImport = nil
            shopifyImporting = true
            await refreshShopify(importCatalog: true)
        } catch ServiceError.socialCancelled {
            // Cancel returns to the choice. A later foreground refresh may still discover a completed server import.
        } catch {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            shopifyError = error.localizedDescription
        }
    }

    func disconnectShopify() async {
        #if DEBUG
        if interactiveCommerceDemo { await disconnectPreviewCommerce(provider: "shopify"); return }
        #endif
        guard !shopifyBusy, let service = shopifyService else { return }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        let evidenceVersion = beginDisconnectEvidenceRead()
        shopifyBusy = true
        defer { if generation == sessionGeneration && commerceEpoch == commerceGeneration { shopifyBusy = false } }
        do {
            let state = try await service.shopifyDisconnect()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            shopify = state; shopifyStatusVerified = true; shopifyError = state.commerce?.blockedMessage
            acceptDisconnectAuthority(state.commerce, evidenceVersion: evidenceVersion)
            guard shopifyError == nil else { return }
            invalidateImportedCatalog(source: "shopify")
            await refreshShopify()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            await refreshWooCommerce()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            if commerceReleased {
                resetCatalogAfterStoreRelease()
            } else {
                await reloadCommerceCatalog()
                shopifyError = "El servidor aún no confirma la desconexión y el catálogo vacío. Revisa de nuevo antes de conectar otra tienda."
            }
        } catch {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            if case ServiceError.commerceDisconnectBlocked(let block) = error {
                recordDisconnectRefusal(block, provider: "shopify")
            }
            shopifyStatusVerified = false; shopifyError = error.localizedDescription
        }
    }

    /// Both authenticated status endpoints must agree before historical bindings can be ignored.
    var commerceReleased: Bool {
        shopifyStatusVerified && woocommerceStatusVerified
            && shopify.commerce?.released == true && woocommerce.commerce?.released == true
    }

    private var reportedCommerce: CommerceAuthority? {
        guard shopifyStatusVerified, woocommerceStatusVerified,
              let authority = shopify.commerce, authority.providerWasReported,
              authority == woocommerce.commerce else { return nil }
        return authority
    }
    var hasShopifyBinding: Bool {
        if commerceReleased { return false }
        if let provider = reportedCommerce?.activeProvider { return provider == "shopify" }
        return shopify.shopDomain != nil
    }
    var hasWooCommerceBinding: Bool {
        if commerceReleased { return false }
        if let provider = reportedCommerce?.activeProvider { return provider == "woocommerce" }
        return woocommerce.storeUrl != nil
    }

    func isImportedPaused(_ product: Product) -> Bool {
        guard product.isImported else { return false }
        if commerceReleased { return true }
        if let provider = reportedCommerce?.activeProvider, provider != product.external?.source { return true }
        return product.isShopifyManaged
            ? shopifyStatusVerified && shopify.state == "disconnected"
            : woocommerceStatusVerified && woocommerce.state == "disconnected"
    }

    func importedAvailabilityLabel(_ product: Product) -> String? {
        guard product.isImported else { return nil }
        if isImportedPaused(product) { return "Pausado · revisar conexión" }
        if product.stock == 0 { return "Agotado" }
        if !canAddImported(product) { return "No disponible · revisar tienda" }
        return nil
    }

    func displayInCaja(_ product: Product) -> Bool {
        guard product.isImported else { return true }
        if commerceReleased { return false }
        if let provider = reportedCommerce?.activeProvider { return product.external?.source == provider }
        return true
    }

    func reloadCommerceCatalog() async {
        guard let service else { return }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        do {
            let fresh = try await service.listProducts()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            reconcileShopifyCatalog(fresh)
            catalogLoaded = true
        } catch {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            lastError = error.localizedDescription
        }
    }

    func invalidateImportedCatalog(source: String) {
        for index in products.indices where products[index].external?.source == source {
            products[index].external?.available = false
        }
    }

    func pollShopifyImport(attempts: Int = 60, interval: Duration = .seconds(3)) async -> StoreImportPoll {
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        if shopify.state == "connecting" { pendingStoreImport = "shopify" }
        for _ in 0..<attempts {
            do { try await Task.sleep(for: interval) } catch { return .stopped }
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration, !Task.isCancelled else { return .stopped }
            if shopifyBusy { continue }
            await refreshShopify()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration, shopifyStatusVerified else { return .stopped }
            if shopify.canSell {
                await refreshShopify(importCatalog: true)
                guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return .stopped }
                return shopifyStatusVerified && shopifyError == nil ? .ready : .stopped
            }
            if shopify.state != "connecting" { return .stopped }
        }
        return .timedOut
    }

    func canAddShopify(_ product: Product) -> Bool {
        !product.isShopifyManaged || (hasShopifyBinding && shopifyStatusVerified && shopify.canSell && product.external?.available == true
            && product.external?.variantId?.isEmpty == false && product.external?.inventoryItemId?.isEmpty == false
            && product.external?.shopDomain?.isEmpty == false
            && product.external?.locationId == shopify.location?.id && product.external?.shopDomain == shopify.shopDomain)
    }

    func validateShopifyCharge(_ request: SaleRequest) async throws {
        if interactiveCommerceDemo { return } // DemoService validates local stock; no real payment is created.
        let lines = request.items.filter { item in
            item.external?.source == "shopify" || products.first(where: { $0.id == item.productId })?.isShopifyManaged == true
        }
        guard !lines.isEmpty else { return } // Standalone and quick charges never depend on Shopify.
        guard let service = shopifyService else { throw ServiceError.validation("Reconecta Shopify antes de cobrar estos productos.") }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        let state = try await service.shopifyRefresh()
        guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { throw CancellationError() }
        shopify = state; shopifyStatusVerified = true
        guard state.canSell else { throw ServiceError.validation("Reconecta Shopify antes de cobrar estos productos. Tus ventas pagadas se conservan.") }
        let fresh = try await self.service!.listProducts()
        guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { throw CancellationError() }
        reconcileShopifyCatalog(fresh)
        guard lines.allSatisfy({ line in fresh.contains { $0.id == line.productId } }) else {
            let missing = lines.compactMap { line in
                fresh.contains { $0.id == line.productId } ? nil : products.first { $0.id == line.productId }
            }
            if !missing.isEmpty { throw ShopifyStockChange(products: missing) }
            throw ServiceError.productUnavailable
        }
        let changed = lines.compactMap { line -> Product? in
            let p = fresh.first { $0.id == line.productId }
            guard let p else { return products.first { $0.id == line.productId } }
            let previousLocation = line.external?.locationId
            return !canAddShopify(p) || p.stock.map { $0 < line.quantity } == true || p.priceCents != line.unitPriceCents
                || (previousLocation != nil && previousLocation != p.external?.locationId) ? p : nil
        }
        if !changed.isEmpty { throw ShopifyStockChange(products: changed) }
    }
}

#if DEBUG
extension AppModel {
    /// Explicit developer launch only. Reads status; never connects, imports, or creates charges.
    func writeConnectionDiagnostics() async {
        await refreshShopify()
        await refreshWooCommerce()
        let result: [String: Any] = [
            "capturedAt": ISO8601DateFormatter().string(from: Date()),
            "merchantLoaded": merchant != nil,
            "shopifyConfigured": shopify.configured,
            "shopifyStatusVerified": shopifyStatusVerified,
            "shopifyState": ["unconfigured", "disconnected", "connecting", "connected", "needs_attention"].contains(shopify.state) ? shopify.state : "unknown",
            "shopifyCanSell": shopify.canSell,
            "shopifyPendingDomain": shopify.pendingShopDomain != nil,
            "shopifyProductCount": shopify.productCount,
            "shopifyBusy": shopifyBusy,
            "shopifyImporting": shopifyImporting,
            "shopifyHasBinding": hasShopifyBinding,
            "shopifyStatusFailed": shopifyError != nil,
            "woocommerceConfigured": woocommerce.configured,
            "woocommerceStatusVerified": woocommerceStatusVerified,
            "woocommerceState": ["unconfigured", "disconnected", "connecting", "connected", "needs_attention"].contains(woocommerce.state) ? woocommerce.state : "unknown",
            "woocommerceHasBinding": hasWooCommerceBinding,
            "woocommerceStatusFailed": woocommerceError != nil,
            "commerceChoiceAvailable": commerceChoiceAvailable,
            "paymentsEnabled": merchant?.paymentsEnabled ?? false,
            "productionPayments": serverCapabilities?.isRealMoney ?? false,
            "merchantPeyAvailable": serverCapabilities?.merchantPeyAvailable ?? false,
            "merchantPeyConnected": serverCapabilities?.merchantPeyConnected ?? false
        ]
        let url = URL.cachesDirectory.appending(path: "cobo-connection-diagnostics.json")
        if let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: url, options: [.atomic, .completeFileProtection])
        }
    }
}
#endif
