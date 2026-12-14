import Foundation

extension AppModel {
    var interactiveCommerceDemo: Bool {
        #if DEBUG
        return demo != nil && ScreenshotScenario.commercePreviewEnabled
        #else
        return false
        #endif
    }
    #if DEBUG
    func previewCommerceConnection(provider: String, address: String) async {
        guard interactiveCommerceDemo, let demo, !shopifyBusy, !woocommerceBusy else { return }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        let target: String
        if provider == "woocommerce" {
            guard let normalized = try? WooCommerceURL.normalize(address) else {
                woocommerceError = "Escribe la dirección completa, por ejemplo tutienda.com."; return
            }
            target = normalized
            woocommerceError = nil; woocommerceBusy = true
            woocommerce = WooCommerceState(configured: true, state: "connecting", storeUrl: target, storeName: "ChimChim · DEMO", currency: "MXN", importedCount: 0)
            shopify = ShopifyState()
        } else {
            target = address.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard target.hasSuffix(".myshopify.com"), !target.contains("/"), !target.contains(" ") else {
                shopifyError = "Escribe una dirección como tienda.myshopify.com."; return
            }
            shopifyError = nil; shopifyBusy = true; shopifyImporting = true
            shopify = ShopifyState(configured: true, state: "connecting", shopDomain: target, shopName: "ChimChim · DEMO", location: .init(id: "demo-location", name: "Ubicación de ejemplo"), currency: "MXN")
            woocommerce = WooCommerceState()
        }
        defer { shopifyBusy = false; woocommerceBusy = false }
        try? await Task.sleep(for: .milliseconds(700))
        guard !Task.isCancelled, generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
        await demo.demoSeedCommerce(provider: provider, address: target)
        let imported = (try? await demo.listProducts()) ?? []
        let groups = Product.groupedForCaja(imported)
        products = []; catalogLoaded = true
        // Six visible batches (~7 seconds), isolated to the interactive demo.
        for end in stride(from: 4, through: groups.count, by: 4) {
            do { try await Task.sleep(for: .milliseconds(1000)) } catch { return }
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            let ids = Set(groups.prefix(end).map(\.catalogGroupID))
            products = imported.filter { ids.contains($0.catalogGroupID) }
            if provider == "woocommerce" { woocommerce.importedCount = end }
            else { shopify.productCount = end }
        }
        products = imported
        let count = groups.count
        do { try await Task.sleep(for: .milliseconds(700)) } catch { return }
        guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
        let ready = Product.groupedForCaja(products.filter { $0.external?.available == true }).count
        applyPreviewCommerceConnected(provider: provider, address: target, count: count, ready: ready)
        UserDefaults.standard.set(["provider": provider, "address": target, "count": count, "ready": ready],
                                  forKey: Self.previewCommerceConnectionKey)
        shopifyImporting = false; cart.clear()
        pendingStoreImport = provider
        completeStoreImport(provider: provider)
        shopifyImportNotice = "Catálogo de ejemplo · conexión simulada"
        // Keep the connection screen visible for the explicitly simulated completion moment.
    }

    /// The simulated connection is remembered in the isolated demo so imported fixtures stay sellable after a
    /// relaunch (the local fixture has no connector service to ask). Cleared by every demo reset (`cobo.` prefix).
    static let previewCommerceConnectionKey = "cobo.qaCommerceConnection"

    func applyPreviewCommerceConnected(provider: String, address: String, count: Int, ready: Int) {
        if provider == "woocommerce" {
            if woocommerce.storeUrl != address {
                woocommerce = WooCommerceState(configured: true, state: "connected", storeUrl: address, storeName: "ChimChim · DEMO", currency: "MXN", importedCount: count)
            }
            woocommerce.state = "connected"; woocommerce.lastSyncedAt = woocommerce.lastSyncedAt ?? Date(); woocommerce.productCount = count
            woocommerce.importedCount = count; woocommerce.readyCount = ready
            woocommerce.unavailableCount = count - ready; woocommerceStatusVerified = true
        } else {
            if shopify.shopDomain != address {
                shopify = ShopifyState(configured: true, state: "connected", shopDomain: address, shopName: "ChimChim · DEMO", location: .init(id: "demo-location", name: "Ubicación de ejemplo"), currency: "MXN")
            }
            shopify.state = "connected"; shopify.lastSyncedAt = shopify.lastSyncedAt ?? Date(); shopify.productCount = count
            shopifyStatusVerified = true
        }
    }

    /// Isolated demo mirrors the explicit hackathon reset: catalog is cleared, sales remain.
    func disconnectPreviewCommerce(provider: String) async {
        guard interactiveCommerceDemo, let demo else { return }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        await demo.demoClearCommerceCatalog()
        guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
        UserDefaults.standard.removeObject(forKey: Self.previewCommerceConnectionKey)
        shopify = ShopifyState(configured: true, state: "disconnected")
        woocommerce = WooCommerceState(configured: true, state: "disconnected")
        shopifyStatusVerified = true; woocommerceStatusVerified = true
        resetCatalogAfterStoreRelease()
    }

    /// Relaunch: restores only what `previewCommerceConnection` itself completed. Never runs outside the DEBUG demo.
    func restorePreviewCommerceConnection() {
        guard interactiveCommerceDemo, !shopifyBusy, !woocommerceBusy, !shopifyImporting,
              let saved = UserDefaults.standard.dictionary(forKey: Self.previewCommerceConnectionKey),
              let provider = saved["provider"] as? String, let address = saved["address"] as? String,
              let count = saved["count"] as? Int else { return }
        applyPreviewCommerceConnected(provider: provider, address: address, count: count, ready: saved["ready"] as? Int ?? count)
    }
    #endif
    var woocommerceService: (any WooCommerceServicing)? { service as? any WooCommerceServicing }
    var woocommerceAvailable: Bool { interactiveCommerceDemo || (woocommerceService != nil && woocommerce.configured) }
    var hasWooCommerceCart: Bool { cart.items(in: products).contains { $0.external?.source == "woocommerce" } }

    func refreshWooCommerce(importCatalog: Bool = false, showImportNotice: Bool = true) async {
        #if DEBUG
        if interactiveCommerceDemo { restorePreviewCommerceConnection(); return }
        #endif
        guard let service = woocommerceService else { return }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        let evidenceVersion = beginDisconnectEvidenceRead()
        do {
            let state = try await (importCatalog ? service.woocommerceRefresh() : service.woocommerceStatus())
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            woocommerce = state; woocommerceStatusVerified = true; woocommerceError = state.commerce?.blockedMessage
            acceptDisconnectAuthority(state.commerce, evidenceVersion: evidenceVersion)
            if importCatalog, let catalog = self.service {
                let fresh = try await catalog.listProducts()
                guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
                reconcileShopifyCatalog(fresh); catalogLoaded = true
                await refreshShopify()
                guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
                let ready = state.readyCount ?? state.productCount
                // Zero ready products: Caja shows the persistent empty-store card instead of a transient notice.
                if state.canSell && showImportNotice && ready > 0 {
                    let count = Product.groupedForCaja(fresh.filter { $0.isWooCommerceManaged }).count
                    shopifyImportNotice = "\(count) productos de WooCommerce en Caja"
                }
                await loadCategories()
                if generation == sessionGeneration && commerceEpoch == commerceGeneration, state.canSell, woocommerceError == nil { completeStoreImport(provider: "woocommerce") }
            }
        } catch {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            guard !Task.isCancelled, !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
            woocommerceStatusVerified = false; woocommerceError = error.localizedDescription
        }
    }

    func connectWooCommerce(address: String, presenter: (any WebAuthPresenting)? = nil) async {
        #if DEBUG
        if interactiveCommerceDemo { await previewCommerceConnection(provider: "woocommerce", address: address); return }
        #endif
        guard !woocommerceBusy else { return }
        guard let service = woocommerceService else {
            woocommerceError = "WooCommerce no está disponible en esta versión. Puedes seguir sin conectar tu tienda."
            return
        }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        woocommerceBusy = true; woocommerceError = nil; woocommerceConnectionIncomplete = false
        var started = false
        defer { if generation == sessionGeneration && commerceEpoch == commerceGeneration { woocommerceBusy = false } }
        do {
            let normalized = try WooCommerceURL.normalize(address)
            guard !hasShopifyBinding else { throw ServiceError.validation("Este negocio ya está vinculado a Shopify. Solo puedes reconectar esa tienda.") }
            if let bound = woocommerce.storeUrl, normalized != bound {
                throw ServiceError.validation("Solo puedes reconectar la misma tienda: \(bound).")
            }
            started = true
            let auth = try await service.woocommerceConnect(storeUrl: normalized)
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            let presenter = presenter ?? SystemWebAuthPresenter()
            let hosts = ["ea027c46-9cfb-43c4-9ee2-aaf76eede6b1.frontends.volcano.run",
                         "72417802-6f15-4c1f-8608-b1c770ddb6d1.frontends.volcano.run"]
            let store = URL(string: normalized)!
            guard auth.authorizeUrl.scheme == "https", auth.authorizeUrl.host == store.host,
                  auth.authorizeUrl.port == store.port,
                  auth.authorizeUrl.path == store.path + "/wc-auth/v1/authorize",
                  auth.authorizeUrl.user == nil, auth.authorizeUrl.password == nil,
                  auth.callbackUrl.scheme == "https", hosts.contains(auth.callbackUrl.host ?? ""),
                  auth.callbackUrl.path == "/woocommerce/callback", auth.callbackUrl.query == nil,
                  auth.callbackUrl.fragment == nil, auth.callbackUrl.port == nil,
                  auth.callbackUrl.user == nil, auth.callbackUrl.password == nil, presenter.supportsHTTPSCallback else {
                throw ServiceError.notConfigured("La conexión segura con WooCommerce todavía no está disponible en esta versión.")
            }
            do {
                let returned = try await presenter.authenticate(url: auth.authorizeUrl, callback: auth.callbackUrl)
                guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
                guard ShopifyAuthorization.validCallback(returned, expected: auth.callbackUrl) else {
                    throw ServiceError.validation("No pudimos verificar el regreso de tu tienda. Revisa el estado de la conexión.")
                }
            } catch ServiceError.socialCancelled {
                // Closing the system browser can race credential delivery. It is never a denial.
            }
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            await refreshWooCommerce()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            if woocommerceStatusVerified && woocommerce.storeUrl != nil && (woocommerce.canSell || woocommerce.state == "connecting") {
                pendingStoreImport = "woocommerce"; completedStoreImport = nil
                await refreshWooCommerce(importCatalog: true)
            }
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            woocommerceConnectionIncomplete = !woocommerceStatusVerified || woocommerce.storeUrl == nil || (!woocommerce.canSell && woocommerce.state != "connecting")
        } catch {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            // A concurrent verified credential callback may have completed despite a browser error.
            if started {
                await refreshWooCommerce()
                guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
                woocommerceConnectionIncomplete = true
            }
            woocommerceError = error.localizedDescription
        }
    }

    /// Only invoked after the authenticated catalog read (or the explicitly isolated demo) completes.
    func completeStoreImport(provider: String) {
        guard pendingStoreImport == provider else { return }
        completedStoreImport = provider
        pendingStoreImport = nil
    }

    func finishStoreImport() {
        completedStoreImport = nil; pendingStoreImport = nil
        shopifyImporting = false; shopifyImportNotice = nil
        catalogRevision += 1
        sheet = nil
        enterMain()
    }

    enum StoreImportPoll: Equatable { case ready, timedOut, stopped }

    /// Polls a WooCommerce import that is still connecting. `timedOut` means no terminal state yet: nothing was lost
    /// and the store keeps importing; the view offers "Revisar de nuevo". Never infers success.
    func pollWooCommerceImport(attempts: Int = 60, interval: Duration = .seconds(3)) async -> StoreImportPoll {
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        if woocommerce.state == "connecting" { pendingStoreImport = "woocommerce" }
        for _ in 0..<attempts {
            do { try await Task.sleep(for: interval) } catch { return .stopped }
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration, !Task.isCancelled else { return .stopped }
            if !woocommerceBusy { await refreshWooCommerce() }
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return .stopped }
            guard woocommerceStatusVerified else { return .stopped }
            if woocommerce.canSell {
                await refreshWooCommerce(importCatalog: true)
                guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return .stopped }
                return woocommerceStatusVerified && woocommerceError == nil ? .ready : .stopped
            }
            if woocommerce.state != "connecting" { return .stopped }
        }
        return .timedOut
    }

    /// Connected and verified, the catalog is loaded, but nothing from the store can be sold: the store's display name.
    var emptyConnectedStore: String? {
        guard catalogLoaded else { return nil }
        if hasShopifyBinding, shopifyStatusVerified, shopify.canSell, !products.contains(where: { $0.isShopifyManaged && sellableNow($0) }) {
            return shopify.shopName ?? shopify.shopDomain ?? "Shopify"
        }
        if hasWooCommerceBinding, woocommerceStatusVerified, woocommerce.canSell, !products.contains(where: { $0.isWooCommerceManaged && sellableNow($0) }) {
            return woocommerce.storeName ?? woocommerce.storeUrl?.replacingOccurrences(of: "https://", with: "") ?? "WooCommerce"
        }
        return nil
    }

    private func sellableNow(_ product: Product) -> Bool { canAddImported(product) && (product.stock.map { $0 > 0 } ?? true) }

    /// "Actualizar catálogo" from the empty-store card: an authenticated refresh + catalog read, nothing assumed.
    func refreshConnectedStoreCatalog() async {
        if shopify.canSell {
            guard !shopifyBusy else { return }
            let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
            shopifyBusy = true
            await refreshShopify(importCatalog: true)
            if generation == sessionGeneration && commerceEpoch == commerceGeneration { shopifyBusy = false }
        } else if woocommerce.canSell {
            guard !woocommerceBusy else { return }
            let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
            woocommerceBusy = true
            await refreshWooCommerce(importCatalog: true)
            if generation == sessionGeneration && commerceEpoch == commerceGeneration { woocommerceBusy = false }
        }
    }

    func disconnectWooCommerce() async {
        #if DEBUG
        if interactiveCommerceDemo { await disconnectPreviewCommerce(provider: "woocommerce"); return }
        #endif
        guard !woocommerceBusy, let service = woocommerceService else { return }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        let evidenceVersion = beginDisconnectEvidenceRead()
        woocommerceBusy = true
        defer { if generation == sessionGeneration && commerceEpoch == commerceGeneration { woocommerceBusy = false } }
        do {
            let state = try await service.woocommerceDisconnect()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            woocommerce = state; woocommerceStatusVerified = true; woocommerceError = state.commerce?.blockedMessage
            acceptDisconnectAuthority(state.commerce, evidenceVersion: evidenceVersion)
            guard woocommerceError == nil else { return }
            invalidateImportedCatalog(source: "woocommerce")
            woocommerceConnectionIncomplete = false
            await refreshShopify()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            await refreshWooCommerce()
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            if commerceReleased {
                resetCatalogAfterStoreRelease()
            } else {
                await reloadCommerceCatalog()
                woocommerceError = "El servidor aún no confirma la desconexión y el catálogo vacío. Revisa de nuevo antes de conectar otra tienda."
            }
        } catch {
            guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { return }
            if case ServiceError.commerceDisconnectBlocked(let block) = error {
                recordDisconnectRefusal(block, provider: "woocommerce")
            }
            woocommerceStatusVerified = false; woocommerceError = error.localizedDescription
        }
    }

    /// Live callers reach this only after both authenticated connector statuses confirm release.
    /// The backend owns destructive catalog cleanup; this removes the matching client snapshot.
    func resetCatalogAfterStoreRelease() {
        guard commerceReleased || interactiveCommerceDemo else { return }
        commerceGeneration += 1
        shopifyBusy = false; woocommerceBusy = false
        products = []; cart.clear(); catalogLoaded = true
        catalogRevision += 1
        categories = []; categoryNextOffset = nil; uncategorizedCount = 0
        categoriesAvailable = true; categoryError = nil
        photoCache.clearAll(); photoUploader.reset()
        shopifyImporting = false; shopifyImportNotice = nil
        pendingStoreImport = nil; completedStoreImport = nil
        woocommerceConnectionIncomplete = false
        shopifyError = nil; woocommerceError = nil; cartCompatibilityError = nil
        shopify.shopDomain = nil; shopify.pendingShopDomain = nil; shopify.shopName = nil
        shopify.location = nil; shopify.productCount = 0
        woocommerce.storeUrl = nil; woocommerce.pendingStoreUrl = nil; woocommerce.storeName = nil
        woocommerce.productCount = 0; woocommerce.importedCount = nil; woocommerce.readyCount = nil
        woocommerce.unavailableCount = 0
        sheet = nil; mainPath = []; onboardingPath = []
        route = .main; tab = .caja
    }

    func canAddImported(_ product: Product) -> Bool {
        guard let external = product.external else { return true }
        switch external.source {
        case "shopify": return canAddShopify(product)
        case "woocommerce":
            return hasWooCommerceBinding && woocommerceStatusVerified && woocommerce.canSell && external.available
                && external.storeUrl == woocommerce.storeUrl && external.taxable == false
                && external.connectionVersion != nil && product.stock != nil
        default: return false
        }
    }

    func validateWooCommerceCharge(_ request: SaleRequest) async throws {
        if interactiveCommerceDemo { return } // DemoService validates local stock; no real payment is created.
        // Resolve from both immutable request snapshot and current catalog, never route unknown providers to Shopify.
        let woo = request.items.filter { line in line.external?.source == "woocommerce" || products.first(where: { $0.id == line.productId })?.isWooCommerceManaged == true }
        guard !woo.isEmpty else {
            if request.items.contains(where: { $0.external != nil && $0.external?.source != "shopify" }) { throw ServiceError.productUnavailable }
            return
        }
        guard woo.count == request.items.count, request.tip == nil else {
            throw ServiceError.validation("Cobra los productos de WooCommerce por separado y sin propina. Tus productos locales conservan las propinas.")
        }
        guard let service = woocommerceService else { throw ServiceError.productUnavailable }
        let generation = sessionGeneration
        let commerceEpoch = commerceGeneration
        let state = try await service.woocommerceRefresh()
        guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { throw CancellationError() }
        woocommerce = state; woocommerceStatusVerified = true
        guard state.canSell else { throw ServiceError.validation("Reconecta WooCommerce antes de cobrar estos productos. Tus ventas pagadas se conservan.") }
        let fresh = try await self.service!.listProducts()
        guard generation == sessionGeneration && commerceEpoch == commerceGeneration else { throw CancellationError() }
        reconcileShopifyCatalog(fresh)
        let changed = woo.compactMap { line -> Product? in
            guard let p = fresh.first(where: { $0.id == line.productId }) else { return products.first { $0.id == line.productId } }
            return !canAddImported(p) || (p.stock ?? 0) < line.quantity || p.priceCents != line.unitPriceCents
                || line.external?.storeUrl != p.external?.storeUrl || line.external?.productId != p.external?.productId
                || line.external?.variationId != p.external?.variationId ? p : nil
        }
        if !changed.isEmpty { throw ShopifyStockChange(products: changed) }
        guard woo.allSatisfy({ line in fresh.contains { $0.id == line.productId } }) else { throw ServiceError.productUnavailable }
    }
}
