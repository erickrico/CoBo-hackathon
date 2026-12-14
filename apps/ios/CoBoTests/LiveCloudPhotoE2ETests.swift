import XCTest
import UIKit
@testable import CoBo

/// OPT-IN end-to-end check of the native photo flow against a deployed CoBo backend (contract §4.1).
/// Skipped unless the runner gets `COBO_E2E_API_URL` and `COBO_E2E_ANON_KEY` (public anon key), e.g.
/// `TEST_RUNNER_COBO_E2E_API_URL=… TEST_RUNNER_COBO_E2E_ANON_KEY=… xcodebuild test -only-testing:CoBoTests/LiveCloudPhotoE2ETests`.
///
/// It creates two throwaway email/password identities (`cobo-validation-ios-*@example.com`) through the public
/// auth API. Their tokens live only in this process's memory and are never printed. It does not touch the app's
/// sign-in UX, Pey, or bank registration. It archives the test product, deletes every object under the test
/// user's prefix, logs both users out, and writes only non-secret ids/results to `COBO_E2E_REPORT` (if set) so the
/// users can be removed afterwards with the platform API.
@MainActor
final class LiveCloudPhotoE2ETests: XCTestCase {
    private struct Identity { let id: String; let email: String; let access: String; let refresh: String? }
    private var report: [String: Any] = [:]
    private var steps: [[String: Any]] = []

    private func step(_ name: String, _ ok: Bool, _ detail: String = "") {
        steps.append(["step": name, "ok": ok, "detail": detail])
        XCTAssertTrue(ok, "\(name) \(detail)")
    }

    func testNativePhotoFlowAgainstDeployedBackend() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let apiString = env["COBO_E2E_API_URL"], let api = URL(string: apiString), let anon = env["COBO_E2E_ANON_KEY"], !anon.isEmpty else {
            throw XCTSkip("COBO_E2E_API_URL / COBO_E2E_ANON_KEY not set (opt-in cloud test)")
        }
        let reportURL = env["COBO_E2E_REPORT"].map(URL.init(fileURLWithPath:))
        defer { writeReport(reportURL) }

        let a = try await signUp(api: api, anon: anon, tag: "a")
        let b = try await signUp(api: api, anon: anon, tag: "b")
        report["testUsers"] = [a.id, b.id]
        step("two temporary identities", !a.id.isEmpty && !b.id.isEmpty)

        let liveA = LiveService(baseURL: api, anonKey: anon, session: InMemorySessionStore(AuthSession(accessToken: a.access, refreshToken: a.refresh, expiresAt: nil)), env: [:])
        let liveB = LiveService(baseURL: api, anonKey: anon, session: InMemorySessionStore(AuthSession(accessToken: b.access, refreshToken: b.refresh, expiresAt: nil)), env: [:])
        // v0.4: the profile email is bound to the signed-in account; send each identity's real auth email.
        let profile = { (s: String, user: Identity) in SignupProfile(name: "Prueba iOS \(s)", businessName: "Fotos iOS \(s)", email: user.email) }
        let merchantA = try await liveA.upsertProfile(profile("A", a))
        let merchantB = try await liveB.upsertProfile(profile("B", b))
        step("merchant profiles (no bank account)", merchantA.bankAccount == nil && merchantB.bankAccount == nil)

        var product = try await liveA.saveProduct(id: nil, ProductDraft(name: "Prueba foto iOS", priceText: "10", icon: .box, quickAccess: false))
        report["productId"] = product.id
        step("temporary product", !product.id.isEmpty && !product.hasPhoto)

        // Shared cache root so user-switch isolation is checked on the real files.
        let cacheRoot = FileManager.default.temporaryDirectory.appendingPathComponent("cobo-e2e-cache-\(UUID())")
        defer { try? FileManager.default.removeItem(at: cacheRoot) }
        let cache = ProductPhotoCache(diskRoot: cacheRoot)
        let appA = AppModel(setup: .live(liveA), haptics: RecordingHaptics(), defaults: UserDefaults(suiteName: "e2e-\(UUID())")!, photoCache: cache)
        await appA.refreshMerchant()
        step("AppModel A signed in, cache scoped", appA.merchant?.id == merchantA.id && cache.scope == merchantA.id)

        // Safe synthetic fixture (no camera, no user photo), through the same encoder the app uses.
        let fixture = UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 900)).image { ctx in
            UIColor.systemOrange.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 1200, height: 900))
            UIColor.white.setFill(); ctx.fill(CGRect(x: 300, y: 225, width: 600, height: 450))
        }
        let photo = try PhotoEncoder.prepare(fixture.pngData()!)
        report["fixture"] = ["bytes": photo.sizeBytes, "mime": photo.mime.rawValue, "px": "\(photo.pixelWidth)x\(photo.pixelHeight)"]

        // prepare → multipart upload (user token) → attach, through AppModel + ProductPhotoUploader + LiveService.
        var progress: [Double] = []
        var stages: [String] = []
        let started = Date()
        product = try await appA.applyPhotoChange(.replace(photo), to: product) { stage, f in
            progress.append(f); if stages.last != "\(stage)" { stages.append("\(stage)") }
        }
        report["uploadSeconds"] = Date().timeIntervalSince(started)
        report["progress"] = ["count": progress.count, "first": progress.first ?? -1, "last": progress.last ?? -1, "stages": stages,
                              "byteCallbacks": progress.filter { $0 > 0.05 && $0 < 0.9 }.count]
        let path = product.photoPath ?? ""
        report["photoPathShape"] = PhotoPath.isValid(path, productId: product.id) && path.hasPrefix("\(a.id)/")
        step("prepare/upload/attach", product.hasPhoto && PhotoPath.isValid(path, productId: product.id) && path.hasPrefix("\(a.id)/products/\(product.id)/"),
             "stages=\(stages)")
        step("progress monotonic and ends at 1", progress == progress.sorted() && progress.last == 1)

        // Authenticated private download returns exactly the uploaded bytes.
        let downloaded = try await liveA.productPhotoData(for: product)
        step("owner download (Bearer) == uploaded bytes", downloaded == photo.data, "got \(downloaded?.count ?? -1) of \(photo.sizeBytes)")

        // Through the app's loader/cache with a fresh memory cache: downloads, then writes the per-user disk file.
        cache.invalidate(path: path)
        let viaApp = await appA.photo(for: product)
        try await Task.sleep(for: .milliseconds(200))
        let diskFile = cache.diskFile(for: path)
        step("AppModel.photo loads via authenticated loader + disk cache", viaApp != nil && diskFile.map { FileManager.default.fileExists(atPath: $0.path) } == true)

        // products-upsert (photoPath read-only) keeps the photo.
        let renamed = try await liveA.saveProduct(id: product.id, ProductDraft(name: "Prueba foto iOS 2", priceText: "12", icon: .box, quickAccess: false))
        step("upsert without photoPath keeps photo", renamed.photoPath == path)

        // Other tenant: no download, no attach, no prepare on A's product.
        let bDownload = try await liveB.productPhotoData(for: product)
        step("B cannot download A photo", bDownload == nil)
        var bAttach = "no error"
        do { _ = try await liveB.attachProductPhoto(productId: product.id, path: path) } catch { bAttach = "\(error)" }
        step("B cannot attach A object", bAttach != "no error", bAttach)
        var bPrepare = "no error"
        do { _ = try await liveB.prepareProductPhoto(productId: product.id, photo: photo) } catch { bPrepare = "\(error)" }
        step("B cannot prepare for A product", bPrepare == "\(ServiceError.notFound)", bPrepare)

        // Cache isolation on user switch: B signs in on the same device cache.
        let appB = AppModel(setup: .live(liveB), haptics: RecordingHaptics(), defaults: UserDefaults(suiteName: "e2e-\(UUID())")!, photoCache: cache)
        await appB.refreshMerchant()
        let leaked = cache.cachedImage(for: product)
        let diskGone = diskFile.map { !FileManager.default.fileExists(atPath: $0.path) } ?? false
        let bView = await appB.photo(for: product)
        step("user switch clears A's cached photo (memory + disk), B gets nothing", cache.scope == merchantB.id && leaked == nil && diskGone && bView == nil)

        // Removal via dedicated endpoint; object is gone afterwards.
        await appA.refreshMerchant() // A back on this cache scope
        product = try await appA.applyPhotoChange(.remove, to: product)
        let afterRemove = try await liveA.productPhotoData(for: Product(id: product.id, name: "", priceCents: 1, stock: nil, icon: .box,
                                                                       quickAccess: false, hasPhoto: true, photoPath: path))
        step("remove clears photoPath and deletes the object", !product.hasPhoto && product.photoPath == nil && afterRemove == nil)

        // Cleanup of created objects: archive the product, delete anything left under A's/B's prefixes.
        let archived = try await invoke(api: api, token: a.access, "products-archive", ["id": product.id, "archived": true])
        step("product archived", archived == 200, "status \(archived)")
        var leftovers: [String: Int] = [:]
        for u in [a, b] { leftovers[u.id] = try await deleteObjects(api: api, user: u) }
        report["storageObjectsLeftBeforeCleanup"] = leftovers
        report["storageObjectsAfterCleanup"] = [a.id: try await listObjects(api: api, user: a).count, b.id: try await listObjects(api: api, user: b).count]

        await appA.signOut() // logout A + cache wipe
        step("sign-out wipes the photo cache", cache.scope == nil && !FileManager.default.fileExists(atPath: cacheRoot.path))
        await liveB.logout()
    }

    // MARK: Helpers (public auth API, raw HTTP; nothing secret is logged)

    private func signUp(api: URL, anon: String, tag: String) async throws -> Identity {
        let email = "cobo-validation-ios-\(tag)-\(UUID().uuidString.prefix(10).lowercased())@example.com"
        let password = "CoBo-\(UUID().uuidString)-\(UUID().uuidString)"
        func post(_ path: String, _ body: [String: Any]) async throws -> (Int, [String: Any]) {
            var req = URLRequest(url: api.appendingPathComponent(path))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("Bearer \(anon)", forHTTPHeaderField: "Authorization")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            let (data, resp) = try await URLSession.shared.data(for: req)
            return ((resp as? HTTPURLResponse)?.statusCode ?? 0, (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:])
        }
        let meta = ["purpose": "cobo-validation-ios"]
        let (su, _) = try await post("auth/signup", ["email": email, "password": password, "user_metadata": meta])
        let (si, body) = try await post("auth/signin", ["email": email, "password": password])
        guard si == 200, let access = body["access_token"] as? String, let user = body["user"] as? [String: Any], let id = user["id"] as? String else {
            throw XCTSkip("could not create test identity \(tag): signup \(su), signin \(si)") // status codes only
        }
        return Identity(id: id, email: email, access: access, refresh: body["refresh_token"] as? String)
    }

    private func invoke(api: URL, token: String, _ name: String, _ payload: [String: Any]) async throws -> Int {
        var req = URLRequest(url: api.appendingPathComponent("functions/\(name)/invoke"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["payload": payload])
        let (_, resp) = try await URLSession.shared.data(for: req)
        return (resp as? HTTPURLResponse)?.statusCode ?? 0
    }

    private func listObjects(api: URL, user: Identity) async throws -> [String] {
        var c = URLComponents(url: api.appendingPathComponent("storage/product-photos"), resolvingAgainstBaseURL: false)!
        c.queryItems = [URLQueryItem(name: "prefix", value: "\(user.id)/"), URLQueryItem(name: "limit", value: "100")]
        var req = URLRequest(url: c.url!)
        req.setValue("Bearer \(user.access)", forHTTPHeaderField: "Authorization")
        let (data, _) = try await URLSession.shared.data(for: req)
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        return ((json?["objects"] as? [[String: Any]]) ?? []).compactMap { $0["name"] as? String }
    }

    private func deleteObjects(api: URL, user: Identity) async throws -> Int {
        let names = try await listObjects(api: api, user: user)
        for name in names {
            var req = URLRequest(url: name.split(separator: "/").reduce(api.appendingPathComponent("storage/product-photos")) { $0.appendingPathComponent(String($1)) })
            req.httpMethod = "DELETE"
            req.setValue("Bearer \(user.access)", forHTTPHeaderField: "Authorization")
            _ = try await URLSession.shared.data(for: req)
        }
        return names.count
    }

    private func writeReport(_ url: URL?) {
        report["steps"] = steps
        report["passed"] = steps.filter { $0["ok"] as? Bool == true }.count
        report["failed"] = steps.filter { $0["ok"] as? Bool != true }.map { $0["step"] ?? "" }
        guard let url, let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]) else { return }
        try? data.write(to: url)
    }
}
