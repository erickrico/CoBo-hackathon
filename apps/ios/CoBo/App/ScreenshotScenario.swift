import Foundation

#if DEBUG
/// Non-demo HTTP fixture for the cart-return regression. Every request is intercepted, session is
/// memory-only, and no sales-create endpoint exists. Never uses the installed account or a real QR.
enum LiveCatalogReturnFixture {
    static var enabled: Bool { ProcessInfo.processInfo.arguments.contains("-cobo-live-catalog-return-fixture") }
    static let productJSON = #"{"id":"fixture-imported","name":"Camisa importada","priceCents":12000,"trackStock":true,"stockQuantity":8,"quickAccess":false,"hidden":false,"external":{"source":"shopify","productId":"p1","variantId":"v1","productTitle":"Camisa importada","variantTitle":"M","options":[],"lastSyncedAt":"2026-12-12T00:00:00Z","inventorySource":"shopify","available":true}}"#

    @MainActor static func makeApp() -> AppModel {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CatalogReturnURLProtocol.self]
        let http = URLSession(configuration: config)
        let session = InMemorySessionStore()
        try? session.save(AuthSession(accessToken: "fixture-only", refreshToken: nil, expiresAt: nil))
        let service = LiveService(baseURL: URL(string: "https://catalog-fixture.invalid")!, anonKey: "fixture-only",
                                  session: session, http: http, photoHTTP: http, paymentMode: .live, env: [:])
        let app = AppModel(setup: .live(service), haptics: RecordingHaptics(),
                           defaults: UserDefaults(suiteName: "cobo.catalog-return-fixture")!,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        app.route = .main
        app.merchant = Merchant(id: "fixture", name: "Fixture", businessName: "Fixture", email: "fixture@example.invalid",
                                emailVerified: true, activation: .active, paymentsEnabled: false)
        app.shopify = ShopifyState(configured: true, state: "connected", shopDomain: "fixture.myshopify.com",
                                  location: .init(id: "l1", name: "Fixture"), currency: "MXN", productCount: 1)
        app.shopifyStatusVerified = true
        let dto = try! JSONDecoder().decode(LiveService.ProductDTO.self, from: Data(productJSON.utf8))
        app.reconcileShopifyCatalog([dto.domain])
        app.catalogLoaded = true
        return app
    }

    @MainActor static func showQR(_ app: AppModel) {
        let sale = Sale(id: "fixture-existing-sale", totalCents: 12000, status: .awaitingPayment, source: .items,
                        items: [], qr: ChargeQR(qrString: "FIXTURE-NOT-PAYABLE", expiresAt: Date().addingTimeInterval(600)), createdAt: Date())
        app.charge = ActiveCharge(sale: sale, origin: .cart)
        Task {
            try? await Task.sleep(for: .seconds(1))
            guard app.charge?.id == sale.id else { return }
            var paid = sale; paid.status = .paid; paid.paidAt = Date()
            app.applySaleUpdate(paid) // injected provider read-back, never a create/simulate request
        }
    }
}

private final class CatalogReturnURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var firstQuery = true
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        var body = request.httpBody ?? Data()
        if let stream = request.httpBodyStream, body.isEmpty {
            stream.open(); defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                body.append(buffer, count: count)
            }
        }
        let payload = ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["payload"] as? [String: Any]
        guard request.url?.path.contains("products-list") == true else {
            // Status/sales refreshes cannot mask a missing return invalidation; all writes are denied too.
            client?.urlProtocol(self, didFailWithError: URLError(.cancelled)); return
        }
        let cancel = Self.lock.withLock {
            if payload?["hidden"] != nil, Self.firstQuery { Self.firstQuery = false; return true }
            return false
        }
        if cancel { client?.urlProtocol(self, didFailWithError: URLError(.cancelled)); return }
        let json = "{\"products\":[\(LiveCatalogReturnFixture.productJSON)],\"hasMore\":false,\"categoryPagingVersion\":1}"
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                                           headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
#endif

/// DEBUG-only launch arguments that put the DEMO service into a known state for design QA screenshots.
/// Example: `-cobo-demo -cobo-scenario caja-cart`. Not compiled into Release and never touches live services.
/// It uses its own demo state file, so the user's local demo data is never reset.
enum ScreenshotScenario {
    /// Device-level QA setting (DEBUG only). It must survive demo resets: an ordinary icon launch has no launch
    /// arguments, so this persisted value alone selects the isolated demo store and the simulated Google entry.
    static let commercePreviewEnabledKey = "cobo.qaCommercePreviewEnabled"
    static var commercePreviewEnabled: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-cobo-commerce-preview") || UserDefaults.standard.bool(forKey: commercePreviewEnabledKey)
        #else
        return false
        #endif
    }

    /// Simulated Google/Apple in the local fixture only. Same answer for a CLI launch and an icon launch once the
    /// preview is persisted. Always false in Release; never reaches `LiveService`.
    static func demoSocialEnabled(arguments: [String]) -> Bool {
        #if DEBUG
        return arguments.contains("-cobo-demo-social") || commercePreviewEnabled
        #else
        return false
        #endif
    }
    /// Interactive commerce demo: a scenario stored under this key is a one-shot request. `applyIfRequested` consumes
    /// it, so view guards keyed on `name` stop matching and the flow (and a relaunch) runs normally afterwards.
    static let commercePreviewRequestKey = "cobo.qaCommercePreview"
    #if DEBUG
    /// Static QA view picked from the profile menu, kept for this process only (never persisted across launches).
    static var commercePreviewActive: String?
    #endif

    static var name: String? {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if commercePreviewEnabled {
            return UserDefaults.standard.string(forKey: commercePreviewRequestKey) ?? commercePreviewActive
        }
        // A "-keyboard" suffix runs the same state and asks the screen to focus its key field (keyboard evidence).
        if let i = args.firstIndex(of: "-cobo-scenario"), i + 1 < args.count {
            return args[i + 1].replacingOccurrences(of: "-keyboard", with: "")
        }
        #endif
        return nil
    }

    /// True when the current scenario asks a view to open a transient state (sheet, error, picker tab…).
    static var wantsKeyboard: Bool {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-cobo-scenario"), i + 1 < args.count { return args[i + 1].hasSuffix("-keyboard") }
        #endif
        return false
    }

    /// `-cobo-scrolled`: start scroll views at their bottom (design-QA evidence of large-text scrolling).
    static var wantsScrolledToBottom: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-cobo-scrolled")
        #else
        return false
        #endif
    }

    /// `-cobo-preview-sandbox`: render the sandbox label on the local fixture for design review only. It changes
    /// no gate (writes, charging, intent): `AppModel.isSandbox` is the only reader. Never compiled into Release.
    static var previewSandbox: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-cobo-preview-sandbox")
        #else
        return false
        #endif
    }

    /// `-cobo-preview-share-actions`: design/UI-test evidence only. Lets the local fixture show and run "Copiar enlace"
    /// with a fixed non-payable fixture URL (demo sales have no real link). Never compiled into Release.
    static var previewShareActions: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-cobo-preview-share-actions")
        #else
        return false
        #endif
    }
    static let previewShareURL = URL(string: "https://www.cobo.run/p/DEMO-FIXTURE-NOT-PAYABLE")!

    static func wants(_ hook: String) -> Bool {
        #if DEBUG
        return name == hook
        #else
        return false
        #endif
    }

    /// Separate demo store for screenshots so QA runs never overwrite the user's demo data.
    static var demoStore: DemoService.Store? {
        // The interactive demo keeps the isolated store on every launch so its state survives relaunch.
        guard name != nil || commercePreviewEnabled else { return nil }
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return .file(dir.appendingPathComponent("cobo-demo-screenshot-state.json"))
    }

    @MainActor
    static func applyIfRequested(_ app: AppModel) async {
        #if DEBUG
        guard let scenario = name else { return }
        if commercePreviewEnabled {
            UserDefaults.standard.removeObject(forKey: commercePreviewRequestKey)
            // The onboarding start is interactive: no scenario stays active. Static views stay for this process.
            commercePreviewActive = scenario == "welcome-social" ? nil : scenario
        }
        guard let demo = app.demo else {
            // Live-mode scenarios: routing and form prefill only, never fake server data. Error states come
            // from real calls (e.g. a wrong password against the configured backend).
            switch scenario {
            case "auth-unavailable", "live-signup": app.beginSignup()
            case "live-signup-errors":
                app.beginSignup()
                app.signup = SignupForm(name: "R", business: "", email: "rico@ejemplo")
                app.signupPassword = "corta"
            case "live-signup-filled":
                app.beginSignup()
                app.signup = SignupForm(name: "Rico", business: "", email: "rico@example.com")
                app.signupPassword = "una frase larga y segura"
            case "live-login": app.beginLogin()
            case "live-login-error":
                app.beginLogin()
                app.loginEmail = "rico@example.com"; app.loginPassword = "contraseña-incorrecta-123"
            case "live-forgot": app.beginLogin(); app.onboardingPath.append(.forgotPassword)
            case "live-confirm-email", "live-confirm-resent":
                app.beginLogin(); app.showConfirmEmail("rico@example.com")
            default: return
            }
            return
        }
        await demo.demoReset()
        // Scenario runs use their own store; also forget "08 shown" flags so 08 can be captured again.
        UserDefaults.standard.dictionaryRepresentation().keys
            .filter { $0.hasPrefix("cobo.existingPeyAccount") || $0.hasPrefix("cobo.readyShown") || $0.hasPrefix("cobo.submissionUnconfirmed") }
            .forEach { UserDefaults.standard.removeObject(forKey: $0) }
        app.signup = SignupForm(name: "Rico", business: "Bazar Luna", email: "rico@example.com")

        switch scenario {
        case "welcome", "welcome-social": app.route = .welcome; return
        case "welcome-connecting":
            await app.loadSocialProviders(); app.socialInFlight = .google; app.route = .welcome; return
        case "welcome-error":
            await app.loadSocialProviders()
            app.socialError = AppModel.socialMessage(.socialFailed, .google); app.route = .welcome; return
        case "account-exists":
            app.loginEmail = "rico@gmail.com"
            app.onboardingPath = [.accountExists(.google, maskedEmail: AppModel.maskEmail("rico@gmail.com"))]
            app.route = .onboarding; return
        case "login":
            app.onboardingPath = [.login]; app.loginEmail = "rico@example.com"; app.route = .onboarding; return
        case "signup":
            app.signup.business = ""
            app.onboardingPath = [.signupDetails]; app.route = .onboarding; return
        case "confirm-email", "confirm-blocked", "confirm-resent", "confirm-resend-error":
            app.onboardingPath = [.login]; app.route = .onboarding
            app.showConfirmEmail("rico@ejemplo.com", context: scenario == "confirm-blocked" ? .signInBlocked : .afterSignup)
            if scenario == "confirm-resent" { try? await app.resendConfirmation() }
            return
        // Recovery (design QA). Capability on needs `-cobo-demo-reset`; without it these show the "off" state.
        case "forgot", "forgot-filled", "forgot-sent", "forgot-error", "forgot-off":
            app.loginEmail = scenario == "forgot" ? "" : "rico@ejemplo.com"
            app.onboardingPath = [.login, .forgotPassword]; app.route = .onboarding; return
        case "reset", "reset-filled", "reset-link":
            app.loginEmail = "rico@ejemplo.com"
            app.onboardingPath = [.login, .forgotPassword, .resetPassword]; app.route = .onboarding; return
        case "reset-success":
            _ = try? await demo.signUp(email: "rico@ejemplo.com", password: "una frase larga y segura")
            app.loginEmail = "rico@ejemplo.com"
            try? await app.resetPassword(link: DemoService.simulatedRecoveryToken, newPassword: "otra frase larga y muy segura")
            return
        case "login-after-confirm":
            app.loginEmail = "rico@ejemplo.com"; app.loginAfterConfirmation = true
            app.onboardingPath = [.login]; app.route = .onboarding; return
        default: break
        }

        // Signed-in fixture account (email + password). Business scenarios stop before the profile exists.
        _ = try? await demo.signUp(email: "rico@example.com", password: "una frase larga y segura")
        if scenario == "business" || scenario == "business-noname" {
            await app.refreshMerchant(routeAfter: true) // → 02 for this account
            // 02 now only asks a missing full name; with one, the profile saves itself and 05 follows.
            if scenario == "business-noname" { app.signup.name = "" } else { app.signup.name = "Rico"; try? await app.completeProfile() }
            return
        }
        _ = try? await demo.upsertProfile(app.signup.profile)
        app.merchant = try? await demo.currentMerchant()

        switch scenario {
        case "existing-pey":
            app.showExistingPeyAccount(); return
        case "review-unavailable":
            app.bank.holder = "Ricardo Pérez López"; app.bank.clabe = "002010077777777771"
            app.merchant?.activationAccess = MerchantActivationAccess(paymentsEligible: false, registrationEnabled: false,
                paymentsEnabled: false, publicProductionEnabled: false, operationReason: "activation_unavailable")
            app.onboardingPath = [.bankAccount, .review]; app.route = .onboarding; return
        case "account-summary":
            _ = try? await demo.submitBankAccount(holderName: "Ricardo Pérez López", clabe: "002010077777777771",
                                                  entity: .person, idempotencyKey: "shot-s", acknowledgeUnknownPrevious: false)
            await app.refreshMerchant(routeAfter: true)
            app.sheet = .accountSummary; return
        case "correct-05c":
            _ = try? await demo.submitBankAccount(holderName: "Ricardo Pérez López", clabe: "002010077777777771",
                                                  entity: .person, idempotencyKey: "shot-c", acknowledgeUnknownPrevious: false)
            await demo.demoSetBankStatus(.error)
            await app.refreshMerchant(routeAfter: true); app.sheet = nil
            app.beginCorrection(); return
        case "status-unavailable":
            // No last known state: a signed-in launch whose first status read fails.
            app.merchant = nil
            await demo.demoSetStatusReadFailure(true)
            await app.refreshMerchant(routeAfter: true); return
        case "caja-not-started":
            await app.refreshMerchant(routeAfter: true); app.sheet = nil; return
        case "caja-unconfirmed":
            app.markSubmissionUnconfirmed()
            await app.refreshMerchant(routeAfter: true); app.sheet = nil; return
        case "unconfirmed-07a":
            app.bank.clabe = "002010077777777771"
            app.onboardingPath = [.bankAccount, .review, .submissionUnconfirmed]; app.route = .onboarding; return
        case "bank-clabe-invalid":
            app.bank.holder = "Ricardo Pérez López"; app.bank.clabe = "002010077777777772"
            app.onboardingPath = [.bankAccount]; app.route = .onboarding; return
        case "bank-rejected":
            app.bank.holder = "Ricardo Pérez López"; app.bank.clabe = "002010077777777771"
            app.bankServerError = "No pudimos registrar esta CLABE. Usa una cuenta diferente, de un banco con CoDi."
            app.refusedClabe = "002010077777777771"
            app.onboardingPath = [.bankAccount]; app.route = .onboarding; return
        default: break
        }

        switch scenario {
        case "bank":
            // First screen after sign-up (no back; "Lo haré después").
            app.activationFirstRun = true
            app.onboardingPath = [.bankAccount]; app.route = .onboarding; return
        case "bank-empresa-error":
            app.bank.entity = .business
            app.bank.holder = "Bazar Luna S.A. de C.V."
            app.bank.clabe = "002010077777777772" // 18 digits, wrong check digit
            app.onboardingPath = [.bankAccount]; app.route = .onboarding; return
        case "review", "review-unchecked":
            app.bank.holder = "Ricardo Pérez López"; app.bank.clabe = "002010077777777771"; app.bank.ownershipConfirmed = scenario != "review-unchecked"
            app.onboardingPath = [.bankAccount, .review]; app.route = .onboarding; return
        default: break
        }

        _ = try? await demo.submitBankAccount(holderName: "Ricardo Pérez López", clabe: "002010077777777771",
                                              entity: .person, idempotencyKey: "shot", acknowledgeUnknownPrevious: false)
        app.merchant = try? await demo.currentMerchant()

        switch scenario {
        case "pending-05":
            app.onboardingPath = [.pendingActivation]; app.route = .onboarding; return
        case "pending-05-processing":
            await demo.demoSetBankStatus(.processing); app.merchant = try? await demo.currentMerchant()
            app.onboardingPath = [.pendingActivation]; app.route = .onboarding; return
        case "notifications":
            app.onboardingPath = [.notifications]; app.route = .onboarding; return
        case "pending-empty":
            await app.refreshMerchant(routeAfter: true); app.sheet = nil; return
        case "pending-fetch-failed":
            await app.refreshMerchant(routeAfter: true); app.sheet = nil
            await demo.demoSetStatusReadFailure(true); await app.refreshMerchant(); return
        case "error-banner":
            await demo.demoSetBankStatus(.error)
            await app.refreshMerchant(routeAfter: true); app.sheet = nil; return
        case "pending-sheet":
            await app.refreshMerchant(routeAfter: true); app.sheet = .pendingStatus; return
        case "pending-editor":
            await app.refreshMerchant(routeAfter: true); app.sheet = nil
            app.mainPath = [.productEditor(nil)]; return
        case "pending-products":
            await demo.demoSeedProducts()
            await app.refreshMerchant(routeAfter: true); app.sheet = nil
            if app.products.count > 1 { app.cart.add(app.products[0]); app.cart.add(app.products[1]) }
            return
        case "error-recovery":
            await demo.demoSetBankStatus(.error)
            await app.refreshMerchant(routeAfter: true); app.sheet = .recovery; return
        case "verify-email":
            await app.refreshMerchant(routeAfter: true); app.sheet = .verifyEmail; return
        case "email-confirmed":
            await demo.demoMarkEmailVerified()
            await app.refreshMerchant(routeAfter: true); app.sheet = .emailConfirmed; return
        default: break
        }

        if ["caja-empty", "caja-empty-loading", "caja-empty-error", "caja-connected-empty", "caja-empty-importing"].contains(scenario) {
            await demo.demoSetBankStatus(.active)
            await app.refreshMerchant(routeAfter: true)
            app.sheet = nil
            if scenario == "caja-connected-empty" || scenario == "caja-empty-importing" {
                app.shopify = ShopifyState(configured: true, state: "connected", shopDomain: "bazar-luna.myshopify.com",
                    shopName: "Bazar Luna · DEMO", location: .init(id: "demo-location", name: "Local"), currency: "MXN", productCount: 0)
                app.shopifyStatusVerified = true
                app.shopifyImporting = scenario == "caja-empty-importing"
            }
            return
        }

        await demo.demoSeedProducts()
        await demo.demoSetBankStatus(.active)
        if scenario.hasPrefix("category-") {
            if let clothing = try? await demo.saveCategory(name: "Ropa", icon: .shirt),
               let accessories = try? await demo.saveCategory(name: "Accesorios", icon: .bag) {
                let seeded = (try? await demo.listProducts()) ?? []
                for (index, product) in seeded.enumerated() {
                    var draft = ProductDraft(name: product.name, priceText: Money.full(product.priceCents).replacingOccurrences(of: "$", with: ""),
                                             stockText: product.stock.map(String.init) ?? "", icon: product.icon, quickAccess: product.quickAccess)
                    draft.categoryId = index % 2 == 0 ? clothing.id : accessories.id; draft.categoryChanged = true
                    _ = try? await demo.saveProduct(id: product.id, draft)
                }
            }
        }
        await app.refreshMerchant(routeAfter: true)   // shows 08 once
        if scenario == "ready-08" { return }
        app.sheet = nil
        if scenario == "catalog-photo-states" {
            // Supplied real source photo, isolated DemoService only. No generated product imagery.
            if let path = ProcessInfo.processInfo.environment["COBO_QA_PHOTO_PATH"],
               let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
               let mime = PhotoMIME.sniff(data) {
                let photo = PreparedPhoto(data: data, mime: mime, pixelWidth: 1024, pixelHeight: 1024)
                let seeded = (try? await demo.listProducts()) ?? []
                for index in [0, 2] where index < seeded.count {
                    if let ticket = try? await demo.prepareProductPhoto(productId: seeded[index].id, photo: photo) {
                        try? await demo.uploadProductPhoto(ticket, photo: photo, progress: { _ in })
                        _ = try? await demo.attachProductPhoto(productId: seeded[index].id, path: ticket.path)
                    }
                }
            }
            await app.loadCatalog()
            for index in [2, 3] where index < app.products.count { app.cart.add(app.products[index]) }
            app.sheet = nil; app.route = .main; app.tab = .caja
            return
        }
        let products = app.products

        if scenario.hasPrefix("category-report") {
            do {
                let drinks = try await demo.saveCategory(name: "Bebidas", icon: .drink)
                let food = try await demo.saveCategory(name: "Comida", icon: .taco)
                var a = ProductDraft(name: "Bebida", priceText: "100", icon: .drink, quickAccess: false)
                a.categoryId = drinks.id; a.categoryChanged = true
                var b = ProductDraft(name: "Comida", priceText: "200", icon: .taco, quickAccess: false)
                b.categoryId = food.id; b.categoryChanged = true
                let p = try await demo.saveProduct(id: nil, a)
                let q = try await demo.saveProduct(id: nil, b)
                _ = try await demo.updateSettings(tipsEnabled: true)
                let sale = try await demo.createSale(SaleRequest(idempotencyKey: "category-report-mixed", items: [
                    SaleItem(productId: p.id, name: p.name, unitPriceCents: p.priceCents, quantity: 1),
                    SaleItem(productId: q.id, name: q.name, unitPriceCents: q.priceCents, quantity: 1)
                ], concept: "Mesa 4", tip: TipChoice.preset(15).wire))
                await demo.demoSimulatePayment(saleId: sale.id)
                await app.loadCatalog(); app.tab = .ventas
            } catch { app.lastError = error.localizedDescription }
            return
        }

        // Tips QA fixtures always use the isolated DEMO store. No live merchant settings change.
        if scenario.hasPrefix("tip-") {
            app.merchant = try? await demo.updateSettings(tipsEnabled: true)
            if scenario.hasPrefix("tip-cart") {
                if products.count > 1 { app.cart.add(products[0]); app.cart.add(products[1]) }
                return
            }
            if scenario == "tip-qr" || scenario == "tip-paid" {
                try? await app.startCharge(SaleRequest(idempotencyKey: "shot-tip", items: [], amountCents: 18500,
                                                      concept: "Mesa 4", tip: TipChoice.preset(15).wire), origin: .quick)
                if scenario == "tip-paid" { await app.demoSimulatePayment() }
                return
            }
            if scenario.hasPrefix("tip-ventas") || scenario == "tip-detail" {
                if scenario == "tip-ventas-average",
                   let custom = try? await demo.createSale(SaleRequest(idempotencyKey: "paid-custom", items: [], amountCents: 10000,
                                                                       concept: "Mesa 4", tip: TipChoice.customAmount(cents: 2500).wire)) {
                    await demo.demoSimulatePayment(saleId: custom.id)
                }
                for (key, amount, choice) in [("tip-paid", 18500, TipChoice.preset(15)),
                                              ("tip-pending", 12000, TipChoice.customAmount(cents: 2500)),
                                              ("no-tip", 8000, TipChoice.none)] {
                    if let sale = try? await demo.createSale(SaleRequest(idempotencyKey: key, items: [], amountCents: amount,
                                                                        concept: "Mesa 4", tip: choice.wire)) {
                        if key != "tip-pending" { await demo.demoSimulatePayment(saleId: sale.id) }
                        if key == "tip-paid", scenario == "tip-detail" { app.sheet = .saleDetail(sale.id) }
                    }
                }
                await app.loadCatalog(); app.tab = .ventas
                return
            }
            if scenario == "tip-settings" { app.sheet = .profile; return }
            app.mainPath = [.quickCharge]
            return
        }

        // Cobros pendientes (Paper 8.01–8.08). Two open demo charges left with Seguir cobrando, one older paid.
        // ("pending-empty" is the older onboarding scenario handled above.)
        if scenario.hasPrefix("pending-"), scenario != "pending-empty" {
            app.sheet = nil
            // 8.01: active Caja with products and NO charges at all, so the clock must be absent.
            if scenario == "pending-none" {
                await app.refreshPending(reconcile: false)
                return
            }
            func open(_ key: String, _ cents: Int) async -> Sale? {
                try? await app.startCharge(SaleRequest(idempotencyKey: key, items: [], amountCents: cents, concept: nil), origin: .quick)
                let sale = app.charge?.sale
                if scenario != "pending-qr" || key != "shot-b" { app.continueCharging() }
                return sale
            }
            let paid = await open("shot-paid", 6500)
            if let paid { await app.demoSimulatePayment(paid) }
            if scenario == "pending-lastpaid" {
                let last = await open("shot-last", 21275)
                if let last { await app.demoSimulatePayment(last) }
            } else {
                let a = await open("shot-a", 9000)
                _ = await open("shot-b", 21275)
                if scenario == "pending-reopen" || scenario == "pending-notify" {
                    if products.count > 1 { app.cart.add(products[0]); app.cart.add(products[1]) }
                }
                if scenario == "pending-reopen", let a { app.reopenCharge(a, fromPendingList: true) }
                if scenario == "pending-notify", let a {
                    await app.demoSimulatePayment(a)
                    app.handlePushRoute(.sale(a.id))
                }
            }
            app.sheet = nil
            await app.refreshPending(reconcile: false)
            switch scenario {
            case "pending-list", "pending-lastpaid", "pending-cancel-confirm": app.sheet = .pendingCharges
            case "pending-alerts": app.sheet = .paymentAlerts
            case "pending-notify":
                if let id = app.pending.recent.first(where: { $0.totalCents == 9000 })?.id { app.sheet = .saleDetail(id) }
            default: break
            }
            return
        }

        if scenario.hasPrefix("woocommerce-") {
            await demo.demoSeedWooCommerce()
            app.products = (try? await demo.listProducts()) ?? []
            app.woocommerce = WooCommerceState(configured: true, state: "connected", storeUrl: "https://tutienda.com/tienda",
                storeName: "Tu Tienda · DEMO", currency: "MXN", lastSyncedAt: Date(), importedCount: 3,
                productCount: 3, readyCount: 2, unavailableCount: 1, pendingSalesCount: 0)
            app.woocommerceStatusVerified = true
            switch scenario {
            case "woocommerce-choice", "woocommerce-address", "woocommerce-address-error", "woocommerce-closed":
                app.woocommerce.state = "disconnected"; app.woocommerce.storeUrl = nil
                app.onboardingPath = [.shopify]; app.route = .onboarding
                if scenario == "woocommerce-address-error" { app.woocommerceError = "Escribe la dirección completa, por ejemplo tutienda.com." }
                if scenario == "woocommerce-closed" { app.woocommerceConnectionIncomplete = true }
            case "woocommerce-import-success":
                app.completedStoreImport = "woocommerce"; app.catalogLoaded = true
                app.sheet = .woocommerce
            case "woocommerce-import", "woocommerce-import-unknown", "woocommerce-import-error":
                app.woocommerce.state = "connecting"
                app.woocommerce.importedCount = scenario == "woocommerce-import-unknown" ? nil : 84
                if scenario == "woocommerce-import-error" { app.woocommerceError = "No pudimos actualizar el estado. Lo importado se conserva." }
                app.sheet = .woocommerce
            case "woocommerce-disconnected":
                app.woocommerce.state = "disconnected"; app.woocommerce.pendingSalesCount = 3; app.sheet = .woocommerce
            case "woocommerce-paid-sending", "woocommerce-paid-unknown", "woocommerce-paid-attention", "woocommerce-paid-synced":
                try? await app.startCharge(SaleRequest(idempotencyKey: scenario, items: [], amountCents: 21000), origin: .quick)
                await app.demoSimulatePayment()
                if var sale = app.charge?.sale {
                    let state = scenario == "woocommerce-paid-synced" ? "synced" : scenario == "woocommerce-paid-unknown" ? "unknown" : scenario == "woocommerce-paid-attention" ? "needs_attention" : "queued"
                    sale.woocommerceSync = WooCommerceSaleSync(state: state, orderId: state == "synced" ? "1042" : nil)
                    app.applySaleUpdate(sale)
                }
            case "woocommerce-catalog", "woocommerce-variants": app.sheet = nil
            default: app.sheet = .woocommerce
            }
            return
        }

        if scenario.hasPrefix("shopify-") {
            // Screenshot-only fixtures; the guard at the start of this method requires DemoService.
            app.shopify = ShopifyState(configured: true, state: "connected", shopDomain: "bazar-luna.myshopify.com",
                shopName: "Bazar Luna · DEMO", location: .init(id: "demo-location", name: "Local Roma Norte"),
                currency: "MXN", lastSyncedAt: Date(), productCount: 126, pendingSalesCount: 0)
            app.shopifyStatusVerified = true
            switch scenario {
            case "shopify-choice": app.onboardingPath = [.shopify]; app.route = .onboarding
            case "shopify-import-success", "shopify-import-preview":
                await demo.demoSeedCommerce(provider: "shopify", address: "bazar-luna.myshopify.com")
                app.products = (try? await demo.listProducts()) ?? []
                if scenario == "shopify-import-success" { app.completedStoreImport = "shopify" }
                else { app.shopify.state = "connecting"; app.shopify.productCount = app.products.filter(\.isShopifyManaged).count }
                app.catalogLoaded = true; app.sheet = .shopify
            case "shopify-import-retry":
                app.shopify.productCount = 114; app.shopifyImporting = true
                app.shopifyError = "No pudimos traer todo tu catálogo. Lo importado se conserva."
                app.onboardingPath = [.shopify]; app.route = .onboarding
            case "shopify-disconnected":
                app.shopify.state = "disconnected"; app.shopify.pendingSalesCount = 3; app.sheet = .shopify
            case "shopify-paid-pending", "shopify-paid-attention", "shopify-paid-synced":
                try? await app.startCharge(SaleRequest(idempotencyKey: scenario, items: [], amountCents: 23100), origin: .quick)
                await app.demoSimulatePayment()
                if var sale = app.charge?.sale {
                    sale.shopifySync = ShopifySaleSync(state: scenario == "shopify-paid-synced" ? "synced" : scenario == "shopify-paid-attention" ? "needs_attention" : "queued")
                    app.applySaleUpdate(sale)
                }
            default: app.sheet = .shopify
            }
            return
        }

        switch scenario {
        case "caja", "caja-large-text", "search-empty": break
        case "caja-cart", "category-home", "category-browse":
            if products.count > 1 { app.cart.add(products[0]); app.cart.add(products[1]) }
        case "category-editor", "category-picker", "category-create":
            app.mainPath = [.productEditor(products.first?.id)]
        case "quick", "quick-185", "quick-creating", "quick-error":
            app.mainPath = [.quickCharge]
        case "profile":
            app.sheet = .profile
        case "states-gallery":
            if products.count > 1 { app.cart.add(products[1]) } // one selected tile for the commerce page
        case "qr", "paid", "paid-return", "qr-expired", "leave-sheet", "share-link":
            if scenario == "paid-return" { app.mainPath = [.quickCharge] }
            try? await app.startCharge(SaleRequest(idempotencyKey: "shot-qr", items: [], amountCents: 18500, concept: nil), origin: .quick)
            if scenario == "paid" || scenario == "paid-return" { await app.demoSimulatePayment() }
            if scenario == "qr-expired", let id = app.charge?.sale.id {
                await demo.demoExpire(saleId: id); await app.pollOnce(saleId: id)
            }
        case "ventas":
            for (k, amt) in [("a", 12000), ("b", 25000), ("c", 18500)] {
                if let s = try? await demo.createSale(SaleRequest(idempotencyKey: k, items: [], amountCents: amt, concept: nil)), k != "c" {
                    await demo.demoSimulatePayment(saleId: s.id)
                }
            }
            await app.loadCatalog()
            app.tab = .ventas
        case "ventas-empty":
            app.tab = .ventas
        case "editor":
            app.mainPath = [.productEditor(nil)]
        case "icon-picker", "photo-picker":
            app.mainPath = [.productEditor(nil)]
        case "picker", "category-inventory", "category-inventory-categories", "category-create-filled", "category-inventory-select":
            app.mainPath = [.quickAccess]
        case "category-detail":
            await app.loadCategories()
            if let first = app.categories.first { app.mainPath = [.quickAccess, .categoryDetail(first.id)] }
        case "category-detail-empty":
            if let empty = try? await demo.saveCategory(name: "Carros", icon: .bag) {
                await app.loadCategories(); app.mainPath = [.quickAccess, .categoryDetail(empty.id)]
            }
        default: break
        }
        #endif
    }
}
