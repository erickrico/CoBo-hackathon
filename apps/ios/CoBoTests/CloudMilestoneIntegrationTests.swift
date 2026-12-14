import XCTest
import UIKit
@testable import CoBo

@MainActor
final class CloudMilestoneIntegrationTests: XCTestCase {
    private static let emailA = "merchant-a@example.com"
    private static let emailB = "merchant-b@example.com"
    private static let password = "fixture-long-password-123"

    override func tearDown() {
        StubURLProtocol.handle { _ in .http(500, "{}") }
    }

    private func fixture(session: InMemorySessionStore = InMemorySessionStore()) -> LiveService {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        return LiveService(baseURL: URL(string: "https://cobo.example.com")!, anonKey: "fixture-anon",
                           session: session, http: URLSession(configuration: configuration), paymentMode: .demo, env: [:])
    }

    private func tokenReply(email: String) -> StubURLProtocol.Reply {
        .http(200, """
            {"access_token":"fixture-access","refresh_token":"fixture-refresh","expires_in":3600,
             "user":{"id":"fixture-user","email":"\(email)","email_confirmed":false}}
            """)
    }

    private static let missingProfile = """
        {"merchant":null,"bankAccount":null,
         "activation":{"state":"needs_profile","paymentsEnabled":false,"errorMessage":null},
         "capabilities":{"phoneOtp":false,"emailDelivery":false,"paymentMode":"demo"}}
        """

    func testProfileResumesAfterAccountCreationAndAnInterruptedWrite() async throws {
        let store = InMemorySessionStore()
        let service = fixture(session: store)
        let suite = "cobo-milestone-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let token = tokenReply(email: Self.emailA)
        let email = Self.emailA
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signup": return .http(201, #"{"confirmation_required":false}"#)
            case "/auth/signin": return token
            case "/auth/user": return .http(200, """
                {"user":{"id":"fixture-user","email":"\(email)","email_confirmed":false}}
                """)
            case "/functions/merchant-profile-upsert/invoke": return .fail(.networkConnectionLost)
            case "/functions/merchant-me/invoke": return .http(200, Self.missingProfile)
            default: return .http(500, "{}")
            }
        }

        let app = AppModel(setup: .live(service), haptics: RecordingHaptics(), defaults: defaults,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        app.signup = SignupForm(name: "Ana Prueba", business: "Tienda de Ana", email: email)
        app.signupPassword = Self.password
        do {
            // The account is created, then the automatic profile write (no Tu negocio step) loses its connection.
            try await app.createAccountWithEmail()
            XCTFail("The profile write should have lost its connection")
        } catch {
            XCTAssertEqual(error as? ServiceError, .network)
        }
        XCTAssertNotNil(store.load())
        XCTAssertTrue(app.signupPassword.isEmpty)

        let relaunched = AppModel(setup: .live(service), haptics: RecordingHaptics(), defaults: defaults,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        await relaunched.launch()
        XCTAssertEqual(relaunched.onboardingPath, [.business])
        XCTAssertTrue(relaunched.profileOnly)
        XCTAssertTrue(relaunched.signupPassword.isEmpty)
        XCTAssertEqual(relaunched.signup.business, "Tienda de Ana")
        XCTAssertEqual(relaunched.signup.email, email)
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/signup").count, 1)
        let draft = try XCTUnwrap(defaults.data(forKey: "cobo.signupDraft"))
        XCTAssertFalse(String(decoding: draft, as: UTF8.self).contains(Self.password))
    }

    func testLoginAsAnotherMerchantDoesNotRestorePreviousSignupDraft() async throws {
        let suite = "cobo-milestone-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let service = fixture()
        let app = AppModel(setup: .live(service), haptics: RecordingHaptics(), defaults: defaults,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        app.signup = SignupForm(name: "Ana Prueba", business: "Tienda de Ana", email: Self.emailA)
        app.saveSignupDraft()
        let token = tokenReply(email: Self.emailB)
        let email = Self.emailB
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signin": return token
            case "/auth/user": return .http(200, """
                {"user":{"id":"fixture-user","email":"\(email)","email_confirmed":false}}
                """)
            case "/functions/merchant-me/invoke": return .http(200, Self.missingProfile)
            default: return .http(500, "{}")
            }
        }

        app.beginLogin()
        app.loginEmail = email
        app.loginPassword = Self.password
        try await app.logInWithEmail()
        XCTAssertEqual(app.onboardingPath, [.business])
        XCTAssertTrue(app.profileOnly)
        XCTAssertEqual(app.signup.email, email)
        XCTAssertTrue(app.signup.name.isEmpty)
        XCTAssertTrue(app.signup.business.isEmpty)
        XCTAssertTrue(app.signup.business.isEmpty)
        XCTAssertTrue(app.signupPassword.isEmpty)
        XCTAssertNil(app.photoCache.scope)
    }

    func testExistingAccountThroughSignupResumesWithoutOverwritingProfile() async throws {
        let suite = "cobo-milestone-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let app = AppModel(setup: .live(fixture()), haptics: RecordingHaptics(), defaults: defaults,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        let token = tokenReply(email: Self.emailA)
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signup": return .http(201, #"{"confirmation_required":false}"#)
            case "/auth/signin": return token
            case "/functions/merchant-me/invoke": return .http(200, Self.existingMerchant)
            case "/functions/products-list/invoke": return .http(200, #"{"products":[]}"#)
            case "/functions/sales-list/invoke": return .http(200, #"{"sales":[]}"#)
            default: return .http(500, "{}")
            }
        }
        app.beginSignup()
        app.signup = SignupForm(name: "New Name", business: "Unsubmitted Business", email: Self.emailA)
        app.signupPassword = Self.password

        try await app.createAccountWithEmail()

        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.merchant?.businessName, "Existing Business")
        XCTAssertTrue(StubURLProtocol.calls(to: "/functions/merchant-profile-upsert/invoke").isEmpty)
    }

    func testExistingAccountSignupRetriesAuthoritativeProfileReadBeforeAnyWrite() async throws {
        let suite = "cobo-milestone-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = InMemorySessionStore()
        let app = AppModel(setup: .live(fixture(session: store)), haptics: RecordingHaptics(), defaults: defaults,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        let token = tokenReply(email: Self.emailA)
        var merchantReads: ArraySlice<StubURLProtocol.Reply> = [
            .fail(.timedOut),
            .http(200, #"{"merchant":null,"activation":{"state":"unknown","paymentsEnabled":false}}"#),
            .http(200, Self.existingMerchant)
        ]
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signup": return .http(201, #"{"confirmation_required":false}"#)
            case "/auth/signin": return token
            case "/functions/merchant-me/invoke": return merchantReads.popFirst() ?? .http(500, "{}")
            case "/functions/products-list/invoke": return .http(200, #"{"products":[]}"#)
            case "/functions/sales-list/invoke": return .http(200, #"{"sales":[]}"#)
            default: return .http(500, "{}")
            }
        }
        app.beginSignup()
        app.signup = SignupForm(name: "New Name", business: "Unsubmitted Business", email: Self.emailA)
        app.signupPassword = Self.password

        for attempt in 1...2 {
            do {
                try await app.createAccountWithEmail()
                XCTFail("Attempt \(attempt) must surface a failed or inconclusive merchant read")
            } catch {
                XCTAssertNotNil(error as? ServiceError)
            }
            XCTAssertNotNil(store.load())
            XCTAssertTrue(app.profileOnly)
            XCTAssertTrue(app.signupPassword.isEmpty)
            XCTAssertEqual(app.signup.business, "Unsubmitted Business")
            XCTAssertEqual(StubURLProtocol.calls(to: "/functions/merchant-me/invoke").count, attempt)
            XCTAssertTrue(StubURLProtocol.calls(to: "/functions/merchant-profile-upsert/invoke").isEmpty)
        }

        try await app.createAccountWithEmail()

        let reads = StubURLProtocol.calls(to: "/functions/merchant-me/invoke")
        XCTAssertEqual(reads.count, 3)
        XCTAssertTrue(reads.allSatisfy { $0.auth == "Bearer fixture-access" })
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/signup").count, 1)
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/signin").count, 1)
        XCTAssertTrue(StubURLProtocol.calls(to: "/functions/merchant-profile-upsert/invoke").isEmpty)
        XCTAssertEqual(app.route, .main)
        XCTAssertEqual(app.merchant?.name, "Existing Name")
        XCTAssertEqual(app.merchant?.businessName, "Existing Business")
    }

    func testBackFromNewEmailMerchantsBankSetupStaysSignedIn() async throws {
        let suite = "cobo-milestone-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = InMemorySessionStore()
        let app = AppModel(setup: .live(fixture(session: store)), haptics: RecordingHaptics(), defaults: defaults,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        let token = tokenReply(email: Self.emailA)
        StubURLProtocol.handle { call in
            switch call.path {
            case "/auth/signup": return .http(201, #"{"confirmation_required":false}"#)
            case "/auth/signin": return token
            case "/functions/merchant-me/invoke": return .http(200, Self.missingProfile)
            case "/functions/merchant-profile-upsert/invoke": return .http(200, """
                {"merchant":{"id":"fixture-merchant","fullName":"Ana Prueba","businessName":"Tienda de Ana",
                  "phoneE164":"+525500000001","email":"merchant-a@example.com"},"bankAccount":null,
                 "activation":{"state":"needs_bank_account","paymentsEnabled":false}}
                """)
            default: return .http(500, "{}")
            }
        }
        app.beginSignup()
        app.signup = SignupForm(name: "Ana Prueba", business: "Tienda de Ana", email: Self.emailA)
        app.signupPassword = Self.password
        try await app.createAccountWithEmail()
        XCTAssertEqual(app.onboardingPath, [.bankAccount], "no Tu negocio / Activar cobros: 05 right after sign-up")
        XCTAssertTrue(app.activationFirstRun)
        app.skipActivation() // 05 "Lo haré después"
        XCTAssertEqual(app.route, .main)
        app.beginActivation() // 04 banner "Activar cobros →"
        XCTAssertEqual(app.onboardingPath, [.bankAccount])

        app.onboardingBack()

        XCTAssertEqual(app.route, .main)
        XCTAssertTrue(app.onboardingPath.isEmpty)
        XCTAssertEqual(app.merchant?.id, "fixture-merchant")
        XCTAssertNotNil(store.load())
        XCTAssertTrue(StubURLProtocol.calls(to: "/auth/logout").isEmpty)
    }

    func testUnknownPaymentModeBlocksChargeEvenWithActiveBank() async {
        let session = InMemorySessionStore(AuthSession(accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: nil))
        let app = AppModel(setup: .live(fixture(session: session)), haptics: RecordingHaptics(),
                           photoCache: ProductPhotoCache(diskRoot: nil))
        StubURLProtocol.handle { call in
            switch call.path {
            case "/functions/merchant-me/invoke": return .http(200, Self.existingMerchant)
            case "/functions/products-list/invoke": return .http(200, #"{"products":[]}"#)
            case "/functions/sales-list/invoke": return .http(200, #"{"sales":[]}"#)
            default: return .http(500, "{}")
            }
        }
        await app.refreshMerchant()
        XCTAssertEqual(app.merchant?.activation, .active)
        XCTAssertFalse(app.paymentsEnabled)
        let request = SaleRequest(idempotencyKey: UUID().uuidString, items: [], amountCents: 100, concept: nil)
        do {
            try await app.startCharge(request, origin: .quick)
            XCTFail("The active flag alone cannot authorize charging against an unknown provider")
        } catch {
            XCTAssertEqual(error as? ServiceError, .paymentsDisabled)
        }
        XCTAssertTrue(StubURLProtocol.calls(to: "/functions/sales-create/invoke").isEmpty)
    }

    private static let existingMerchant = """
        {"merchant":{"id":"fixture-merchant","fullName":"Existing Name","businessName":"Existing Business",
          "phoneE164":"+525500000001","email":"merchant-a@example.com","emailVerified":false},
         "bankAccount":{"id":"fixture-bank","holderName":"Existing Name","entity":"PERSON",
          "clabeMasked":"•••• 1234","status":"ACTIVE","errorMessage":null,"demo":true},
         "activation":{"state":"active","paymentsEnabled":true,"errorMessage":null},
         "capabilities":{"phoneOtp":false,"emailDelivery":false}}
        """

    /// Opt-in native service test. The runner must arrange platform cleanup for this exact
    /// throwaway email even on failure. This creates no merchant, product, bank account or sale.
    func testDeployedEmailAuthAndSessionRestore() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let anon = environment["COBO_E2E_ANON_KEY"], !anon.isEmpty,
              let email = environment["COBO_MILESTONE_TEST_EMAIL"],
              email.hasPrefix("cobo-validation-milestone-"), email.hasSuffix("@example.com")
        else { throw XCTSkip("Cloud auth check needs a publishable key and a designated cleanup email") }

        let api = URL(string: "https://api.volcano.dev")!
        let store = InMemorySessionStore()
        let service = LiveService(baseURL: api, anonKey: anon, session: store, env: [:])
        let password = "CoBo-Milestone-\(UUID().uuidString)"
        let outcome = try await service.signUp(email: email, password: password)
        guard case .signedIn(let signedIn) = outcome else {
            return XCTFail("The cloud demo project must allow password sign-in without confirmation")
        }
        XCTAssertEqual(signedIn.email, email)
        let current = try await service.authUser()
        XCTAssertEqual(current.id, signedIn.id)
        XCTAssertFalse(current.emailConfirmed)
        let merchant = try await service.currentMerchant()
        XCTAssertNil(merchant)

        // Force the normal proactive refresh path without waiting for the real token to expire.
        let initial = try XCTUnwrap(store.load())
        XCTAssertTrue(initial.refreshToken != nil)
        try store.save(AuthSession(accessToken: initial.accessToken, refreshToken: initial.refreshToken, expiresAt: .distantPast))
        let restored = LiveService(baseURL: api, anonKey: anon, session: store, env: [:])
        let suite = "cobo-milestone-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let app = AppModel(setup: .live(restored), haptics: RecordingHaptics(), defaults: defaults,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        await app.launch()
        XCTAssertEqual(app.onboardingPath, [.business])
        XCTAssertTrue(app.profileOnly)
        XCTAssertEqual(app.signup.email, signedIn.email)
        XCTAssertTrue(store.load()?.expiresAt.map { $0 > Date() } ?? false)

        let beforeLogout = try XCTUnwrap(store.load())
        let refreshToken = try XCTUnwrap(beforeLogout.refreshToken)
        await app.signOut()
        XCTAssertEqual(app.route, .welcome)
        XCTAssertNil(store.load())

        // Check server revocation independently of the application's local session store.
        let http = URLSession(configuration: .ephemeral)
        var refreshRequest = URLRequest(url: api.appendingPathComponent("auth/refresh"))
        refreshRequest.httpMethod = "POST"
        refreshRequest.setValue("Bearer \(anon)", forHTTPHeaderField: "Authorization")
        refreshRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        refreshRequest.httpBody = try JSONEncoder().encode(["refresh_token": refreshToken])
        let (_, refreshResponse) = try await http.data(for: refreshRequest)
        XCTAssertEqual((refreshResponse as? HTTPURLResponse)?.statusCode, 401)
        var userRequest = URLRequest(url: api.appendingPathComponent("auth/user"))
        userRequest.setValue("Bearer \(beforeLogout.accessToken)", forHTTPHeaderField: "Authorization")
        let (_, userResponse) = try await http.data(for: userRequest)
        XCTAssertEqual((userResponse as? HTTPURLResponse)?.statusCode, 401)
        do {
            _ = try await restored.signIn(email: email, password: password + "-wrong")
            XCTFail("Wrong credentials should fail sign-in")
        } catch {
            XCTAssertEqual(error as? ServiceError, .invalidCredentials)
        }
        XCTAssertNil(store.load())
        let again = try await restored.signIn(email: email, password: password)
        XCTAssertEqual(again.id, signedIn.id)
        await restored.logout()
    }

    private struct JourneyReceipt: Codable {
        let process: Int32
        let merchantID: String
        let bankID: String
        let productID: String
        let photoPath: String
        let saleID: String
    }

    /// Run twice on the same disposable simulator, with "create" then "restore".
    /// The runner must independently clean both designated test users and their object prefixes.
    func testDeployedDemoJourneyAndKeychainRelaunch() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let phase = env["COBO_MILESTONE_JOURNEY_PHASE"],
              let anon = env["COBO_E2E_ANON_KEY"], !anon.isEmpty,
              let email = env["COBO_MILESTONE_TEST_EMAIL"], Self.isJourneyEmail(email),
              let otherEmail = env["COBO_MILESTONE_OTHER_EMAIL"], Self.isJourneyEmail(otherEmail), email != otherEmail
        else { throw XCTSkip("Requires a disposable simulator and two designated cleanup emails") }

        let api = URL(string: "https://api.volcano.dev")!
        let store = KeychainSessionStore()
        let live = LiveService(baseURL: api, anonKey: anon, session: store, paymentMode: .demo, env: [:])
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "cobo.cloud-milestone.journey"))
        let cache = ProductPhotoCache(diskRoot: nil)
        let haptics = RecordingHaptics()
        let app = AppModel(setup: .live(live), haptics: haptics, defaults: defaults, photoCache: cache)

        switch phase {
        case "create":
            // Refuse this test on a simulator which already has anybody's Keychain session.
            guard store.load() == nil else { throw XCTSkip("Use a fresh disposable simulator") }
            let password = "CoBo-Milestone-\(UUID().uuidString)"
            let outcome = try await live.signUp(email: email, password: password)
            guard case .signedIn(let owner) = outcome else { return XCTFail("Expected an authenticated DEMO project session") }
            await app.launch()
            XCTAssertEqual(app.onboardingPath, [.business])
            XCTAssertTrue(app.profileOnly)
            XCTAssertEqual(app.signup.email, email)
            try requireCloudDemo(app)
            XCTAssertFalse(app.emailDeliveryAvailable)
            XCTAssertNotNil(store.load()?.refreshToken)
            print("Cloud journey: authenticated needs_profile and v0.4 DEMO capabilities")

            app.signup.name = "CoBo Prueba"
            app.signup.business = "Tienda Cloud QA"
                        try await app.saveBusiness()
            XCTAssertEqual(app.onboardingPath.last, .bankAccount)
            XCTAssertEqual(app.onboardingPath.last, .bankAccount)
            let merchant = try XCTUnwrap(app.merchant)
            XCTAssertEqual(merchant.email, email)
            XCTAssertEqual(merchant.activation, .needsBankAccount)
            try requireCloudDemo(app)

            // Synthetic digits and a valid checksum. The backend capability above must prove DEMO first.
            let accountDigits = "012180" + String(format: "%011lld", Int64.random(in: 0...99_999_999_999))
            let digit = try XCTUnwrap(CLABE.checkDigit(for: accountDigits))
            app.bank = BankForm(holder: "CoBo Prueba", clabe: accountDigits + String(digit), ownershipConfirmed: true)
            try await app.submitBankAccount()
            XCTAssertEqual(app.onboardingPath.last, .pendingActivation)
            let bank = try XCTUnwrap(app.merchant?.bankAccount)
            XCTAssertTrue(bank.isDemo)
            XCTAssertEqual(bank.status, .pending)
            XCTAssertFalse(app.paymentsEnabled)
            XCTAssertTrue(app.cloudDemoControlsAvailable)
            app.enterMain()
            await app.demoSetBank(.active)
            XCTAssertNil(app.demoError)
            XCTAssertEqual(app.merchant?.activation, .active)
            XCTAssertTrue(app.paymentsEnabled)
            try requireCloudDemo(app)
            print("Cloud journey: native profile and explicit DEMO receiving-account activation")

            let beforePhoto = try await app.saveProduct(id: nil, draft: ProductDraft(name: "Producto Cloud QA", priceText: "25", stockText: "5"))
            XCTAssertEqual(beforePhoto.stock, 5)
            let image = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).image { context in
                UIColor.systemOrange.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
            }
            let photo = try PhotoEncoder.prepare(XCTUnwrap(image.pngData()))
            let product = try await app.applyPhotoChange(.replace(photo), to: beforePhoto)
            let path = try XCTUnwrap(product.photoPath)
            XCTAssertTrue(path.hasPrefix("\(owner.id)/products/\(product.id)/"))
            let downloaded = try await live.productPhotoData(for: product)
            XCTAssertTrue(downloaded == photo.data)
            XCTAssertNotNil(app.cachedPhoto(for: product))

            let item = SaleItem(productId: product.id, name: product.name, unitPriceCents: product.priceCents, quantity: 2)
            let charge = SaleRequest(idempotencyKey: UUID().uuidString, items: [item], amountCents: nil, concept: nil)
            try await app.startCharge(charge, origin: .cart)
            let sale = try XCTUnwrap(app.charge?.sale)
            XCTAssertTrue(sale.isDemo && sale.qr?.qrString?.hasPrefix("DEMO-NOT-PAYABLE:") == true)
            XCTAssertEqual(sale.status, .awaitingPayment)
            XCTAssertEqual(sale.totalCents, 5_000)
            XCTAssertTrue(app.canSimulatePayment(sale))
            await app.demoSimulatePayment()
            XCTAssertNil(app.demoError)
            let paid = try await live.getSale(id: sale.id)
            XCTAssertTrue(paid.isDemo)
            XCTAssertEqual(paid.status, .paid)
            await app.pollOnce(saleId: sale.id)
            await app.loadCatalog()
            XCTAssertEqual(app.sales.first(where: { $0.id == sale.id })?.status, .paid)
            XCTAssertEqual(app.products.first(where: { $0.id == product.id })?.stock, 3)
            XCTAssertEqual(haptics.events.filter { $0 == .paymentConfirmed }.count, 1)
            print("Cloud journey: private photo, DEMO QR, paid read-back, sale listing and stock 5 to 3")

            await app.signOut()
            XCTAssertEqual(app.route, .welcome)
            XCTAssertNil(store.load())
            XCTAssertTrue(app.products.isEmpty && app.sales.isEmpty && app.charge == nil)
            XCTAssertNil(cache.scope)
            XCTAssertNil(app.cachedPhoto(for: product))

            // Sign in as B on the same AppModel and Keychain, then look for owner data.
            let otherPassword = "CoBo-Milestone-\(UUID().uuidString)"
            let other = try await live.signUp(email: otherEmail, password: otherPassword)
            guard case .signedIn = other else { return XCTFail("Expected second temporary account") }
            await app.launch()
            XCTAssertEqual(app.signup.email, otherEmail)
            XCTAssertNil(app.merchant)
            let otherProducts = try await live.listProducts()
            let otherSales = try await live.listSales()
            let otherPhoto = try await live.productPhotoData(for: product)
            XCTAssertTrue(otherProducts.isEmpty && otherSales.isEmpty)
            XCTAssertNil(otherPhoto)
            XCTAssertNil(app.cachedPhoto(for: product))
            await app.signOut()
            XCTAssertNil(store.load())

            app.beginLogin()
            app.loginEmail = email
            app.loginPassword = password
            try await app.logInWithEmail()
            XCTAssertEqual(app.route, .main)
            XCTAssertEqual(app.merchant?.id, merchant.id)
            XCTAssertEqual(app.products.first(where: { $0.id == product.id })?.photoPath, path)
            XCTAssertEqual(app.sales.first(where: { $0.id == sale.id })?.status, .paid)
            XCTAssertNotNil(store.load()?.refreshToken)
            let receipt = JourneyReceipt(process: ProcessInfo.processInfo.processIdentifier, merchantID: merchant.id,
                                         bankID: bank.id, productID: product.id, photoPath: path, saleID: sale.id)
            defaults.set(try JSONEncoder().encode(receipt), forKey: "receipt")
            print("Cloud journey: logout cleared UI and Keychain, B remained isolated, A re-login restored data")
        case "restore":
            let data = try XCTUnwrap(defaults.data(forKey: "receipt"), "Run the create phase first on this simulator")
            let receipt = try JSONDecoder().decode(JourneyReceipt.self, from: data)
            XCTAssertNotEqual(ProcessInfo.processInfo.processIdentifier, receipt.process)
            let stored = try XCTUnwrap(store.load(), "The fresh app process must read the persisted Keychain item")
            let user = try await live.authUser()
            XCTAssertEqual(user.email, email)
            await app.launch()
            XCTAssertEqual(app.route, .main)
            XCTAssertEqual(app.merchant?.id, receipt.merchantID)
            XCTAssertEqual(app.merchant?.bankAccount?.id, receipt.bankID)
            XCTAssertEqual(app.merchant?.activation, .active)
            try requireCloudDemo(app)
            let product = try XCTUnwrap(app.products.first { $0.id == receipt.productID })
            XCTAssertEqual(product.photoPath, receipt.photoPath)
            XCTAssertEqual(product.stock, 3)
            let restoredPhoto = await app.photo(for: product)
            XCTAssertNotNil(restoredPhoto)
            let sale = try XCTUnwrap(app.sales.first { $0.id == receipt.saleID })
            XCTAssertEqual(sale.status, .paid)
            XCTAssertTrue(sale.isDemo)
            print("Cloud journey: new app process restored merchant, bank, catalog, private photo and paid sale via Keychain")

            let cleaned = try await app.applyPhotoChange(.remove, to: product)
            XCTAssertNil(cleaned.photoPath)
            let removedPhoto = try await live.productPhotoData(for: product)
            XCTAssertNil(removedPhoto)
            try await archiveJourneyProduct(product.id, api: api, token: store.load()?.accessToken ?? stored.accessToken)
            let remaining = try await live.listProducts()
            XCTAssertFalse(remaining.contains { $0.id == product.id })
            await app.signOut()
            XCTAssertNil(store.load())
            defaults.removePersistentDomain(forName: "cobo.cloud-milestone.journey")
            print("Cloud journey: removed private photo, archived test product and cleared Keychain")
        default:
            XCTFail("Unknown cloud journey phase")
        }
    }

    private static func isJourneyEmail(_ email: String) -> Bool {
        email.hasPrefix("cobo-validation-milestone-") && email.hasSuffix("@example.com")
    }

    private func requireCloudDemo(_ app: AppModel) throws {
        let caps = try XCTUnwrap(app.serverCapabilities)
        guard caps.paymentMode == "demo", caps.demoControls else {
            throw XCTSkip("CoBo-App must advertise paymentMode demo and demoControls true before any merchant writes")
        }
    }

    private func archiveJourneyProduct(_ id: String, api: URL, token: String) async throws {
        var request = URLRequest(url: api.appendingPathComponent("functions/products-archive/invoke"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["payload": ["id": id, "archived": true]])
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    }
}
