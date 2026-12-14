import XCTest
import UIKit
import ImageIO
import UniformTypeIdentifiers
@testable import CoBo

// MARK: - Fixtures

private let api = URL(string: "https://api.volcano.dev")!
private let uid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
private let pid = "11111111-1111-4111-8111-111111111111"

private func photoPath(_ upload: String = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", ext: String = "jpg") -> String {
    "\(uid)/products/\(pid)/\(upload).\(ext)"
}

private func image(_ w: Int, _ h: Int, noise: Bool = false) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: CGSize(width: w, height: h), format: format).image { ctx in
        UIColor.systemOrange.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        if noise {
            var g = SystemRandomNumberGenerator()
            for y in stride(from: 0, to: h, by: 4) {
                for x in stride(from: 0, to: w, by: 4) {
                    UIColor(red: .random(in: 0...1, using: &g), green: .random(in: 0...1, using: &g),
                            blue: .random(in: 0...1, using: &g), alpha: 1).setFill()
                    ctx.fill(CGRect(x: x, y: y, width: 4, height: 4))
                }
            }
        }
    }
}

private func jpegPhoto() -> PreparedPhoto {
    let data = image(40, 30).jpegData(compressionQuality: 0.8)!
    return PreparedPhoto(data: data, mime: .jpeg, pixelWidth: 40, pixelHeight: 30)
}

private func productJSON(photoPath: String?) -> String {
    let p = photoPath.map { "\"\($0)\"" } ?? "null"
    return #"{"product":{"id":"\#(pid)","name":"Taco","priceCents":2500,"icon":"taco","photoPath":\#(p),"trackStock":false,"stockQuantity":null,"quickAccess":true,"sortOrder":0,"archived":false}}"#
}

private func ticketJSON(path: String, host: String = "api.volcano.dev", contentType: String = "image/jpeg") -> String {
    #"{"upload":{"bucket":"product-photos","path":"\#(path)","url":"https://\#(host)/storage/product-photos/\#(path)","method":"POST","formField":"file","contentType":"\#(contentType)","maxBytes":5242880,"auth":"user_access_token"}}"#
}

private func envelope(_ code: String, _ message: String = "x") -> String {
    #"{"error":{"code":"\#(code)","message":"\#(message)","retryable":false,"details":null}}"#
}

// MARK: - URLProtocol stub

final class StubURLProtocol: URLProtocol {
    struct Call { let request: URLRequest; let body: Data
        var path: String { request.url?.path ?? "" }
        var auth: String? { request.value(forHTTPHeaderField: "Authorization") }
        var json: [String: Any]? { (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] }
        var payload: [String: Any]? { json?["payload"] as? [String: Any] }
    }
    enum Reply { case redirect(String); case http(Int, String); case bytes(Int, Data); case fail(URLError.Code) }

    private static let lock = NSLock()
    private static var _handler: ((Call) -> Reply)?
    private static var _calls: [Call] = []
    static var calls: [Call] { lock.withLock { _calls } }
    static func handle(_ h: @escaping (Call) -> Reply) { lock.withLock { _handler = h; _calls = [] } }
    static func calls(to suffix: String) -> [Call] { calls.filter { $0.path.hasSuffix(suffix) } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        var body = request.httpBody ?? Data()
        if body.isEmpty, let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var buf = [UInt8](repeating: 0, count: 64 * 1024)
            while stream.hasBytesAvailable { let n = stream.read(&buf, maxLength: buf.count); if n <= 0 { break }; body.append(buf, count: n) }
        }
        let call = Call(request: request, body: body)
        let reply: Reply = Self.lock.withLock { Self._calls.append(call); return Self._handler?(call) ?? .http(500, "{}") }
        switch reply {
        case .fail(let code):
            client?.urlProtocol(self, didFailWithError: URLError(code))
        case .redirect(let location):
            respond(307, Data(), headers: ["Location": location])
        case .http(let status, let s):
            respond(status, Data(s.utf8))
        case .bytes(let status, let d):
            respond(status, d)
        }
    }

    private func respond(_ status: Int, _ data: Data, headers: [String: String] = ["Content-Type": "application/json"]) {
        let r = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        client?.urlProtocol(self, didReceive: r, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}

private func stubbedLive(access: String = "user-token", refresh: String? = "refresh-1") -> (LiveService, InMemorySessionStore) {
    let c = URLSessionConfiguration.ephemeral
    c.protocolClasses = [StubURLProtocol.self]
    let session = URLSession(configuration: c)
    let store = InMemorySessionStore(AuthSession(accessToken: access, refreshToken: refresh, expiresAt: nil))
    return (LiveService(baseURL: api, anonKey: "anon-public", session: store, http: session, photoHTTP: session, env: [:]), store)
}

// Synthetic 2×2 red WebP, generated with cwebp; no merchant media in the test bundle.
private let importedWebP = Data(base64Encoded: "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=")!

// MARK: - Encoding, MIME, paths, multipart

final class PhotoEncodingTests: XCTestCase {
    func testImportedWebPDecodesWithoutChangingUploadTypes() throws {
        XCTAssertTrue(ProductPhotoThumbnail.acceptsImportedData(importedWebP))
        XCTAssertNil(PhotoMIME.sniff(importedWebP), "WebP is display-only; uploads retain the JPG/PNG/HEIC contract")
        let decoded = try XCTUnwrap(ProductPhotoThumbnail.image(importedWebP)?.cgImage)
        XCTAssertEqual(decoded.width, 2)
        XCTAssertEqual(decoded.height, 2)
        XCTAssertFalse(ProductPhotoThumbnail.acceptsImportedData(Data("<html>not an image</html>".utf8)))
        XCTAssertNil(ProductPhotoThumbnail.image(Data("RIFF0000WEBP".utf8)))
    }

    func testDisplayThumbnailBoundsDecodedMemory() throws {
        let data = try XCTUnwrap(image(2400, 1200).jpegData(compressionQuality: 0.8))
        let decoded = try XCTUnwrap(ProductPhotoThumbnail.image(data)?.cgImage)
        XCTAssertEqual(decoded.width, ProductPhotoThumbnail.maxLongEdge)
        XCTAssertEqual(decoded.height, ProductPhotoThumbnail.maxLongEdge / 2)
    }

    func testSniffsOnlySupportedTypes() {
        XCTAssertEqual(PhotoMIME.sniff(image(8, 8).jpegData(compressionQuality: 0.8)!), .jpeg)
        XCTAssertEqual(PhotoMIME.sniff(image(8, 8).pngData()!), .png)
        XCTAssertEqual(PhotoMIME.sniff(Data([0, 0, 0, 0x18]) + Data("ftypheic".utf8) + Data(count: 8)), .heic)
        XCTAssertEqual(PhotoMIME.sniff(Data([0, 0, 0, 0x18]) + Data("ftypmif1".utf8) + Data(count: 8)), .heic)
        XCTAssertNil(PhotoMIME.sniff(Data("GIF89a".utf8) + Data(count: 10)))
        XCTAssertNil(PhotoMIME.sniff(Data("#!/bin/sh\necho".utf8)))
        XCTAssertNil(PhotoMIME.sniff(Data()))
        XCTAssertEqual(PhotoMIME.maxBytes, 5_242_880, "matches the bucket limit in contract §4.1")
        XCTAssertEqual(Set(PhotoMIME.allCases.map(\.rawValue)), ["image/jpeg", "image/png", "image/heic"])
    }

    func testEncoderDownscalesToJPEGAndStripsLocation() throws {
        // A PNG carrying GPS metadata, larger than the 1600 px long edge.
        let png = image(3000, 2000).pngData()!
        let src = CGImageSourceCreateWithData(png as CFData, nil)!
        let out = NSMutableData()
        let dst = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil)!
        let gps: [CFString: Any] = [kCGImagePropertyGPSLatitude: 19.43, kCGImagePropertyGPSLongitude: 99.13]
        CGImageDestinationAddImageFromSource(dst, src, 0, [kCGImagePropertyGPSDictionary: gps] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(dst))

        let prepared = try PhotoEncoder.prepare(out as Data)
        XCTAssertEqual(prepared.mime, .jpeg)
        XCTAssertEqual(PhotoMIME.sniff(prepared.data), .jpeg, "declared type matches the real bytes")
        XCTAssertEqual(max(prepared.pixelWidth, prepared.pixelHeight), 1600)
        XCTAssertLessThanOrEqual(prepared.sizeBytes, PhotoMIME.maxBytes)
        let props = CGImageSourceCopyPropertiesAtIndex(CGImageSourceCreateWithData(prepared.data as CFData, nil)!, 0, nil) as? [CFString: Any]
        XCTAssertNil(props?[kCGImagePropertyGPSDictionary], "location metadata never leaves the device")
    }

    func testSmallImagesAreNotUpscaled() throws {
        let prepared = try PhotoEncoder.prepare(image(300, 200).jpegData(compressionQuality: 1)!)
        XCTAssertEqual(prepared.pixelWidth, 300)
        XCTAssertEqual(prepared.pixelHeight, 200)
    }

    func testEncoderHonoursByteLimitOrFails() throws {
        let noisy = image(1600, 1200, noise: true).pngData()!
        let fitted = try PhotoEncoder.prepare(noisy, maxBytes: 600_000)
        XCTAssertLessThanOrEqual(fitted.sizeBytes, 600_000)
        XCTAssertThrowsError(try PhotoEncoder.prepare(noisy, maxBytes: 500)) { XCTAssertEqual($0 as? PhotoEncodingError, .tooLarge) }
    }

    func testEncoderRejectsNonImages() {
        XCTAssertThrowsError(try PhotoEncoder.prepare(Data("not an image".utf8))) {
            XCTAssertEqual($0 as? PhotoEncodingError, .unreadable)
        }
    }

    func testPhotoPathShape() {
        XCTAssertTrue(PhotoPath.isValid(photoPath()))
        XCTAssertTrue(PhotoPath.isValid(photoPath(ext: "heic"), productId: pid))
        XCTAssertFalse(PhotoPath.isValid(photoPath(), productId: "22222222-2222-4222-8222-222222222222"))
        XCTAssertFalse(PhotoPath.isValid(photoPath(ext: "gif")))
        XCTAssertFalse(PhotoPath.isValid("../\(uid)/products/\(pid)/x.jpg"))
        XCTAssertFalse(PhotoPath.isValid("\(uid)/products/\(pid)/../x.jpg"))
        XCTAssertFalse(PhotoPath.isValid("\(uid)/other/\(pid)/x.jpg"))
        XCTAssertFalse(PhotoPath.isValid("\(uid)/products/\(pid)/x.jpg?token=1"))
    }

    func testMultipartBody() {
        let form = MultipartForm(boundary: "B0UND")
        let body = String(decoding: form.body(field: "file", fileName: "u1.jpg", mime: "image/jpeg", data: Data("JPEGBYTES".utf8)), as: UTF8.self)
        XCTAssertEqual(form.contentType, "multipart/form-data; boundary=B0UND")
        XCTAssertEqual(body, "--B0UND\r\nContent-Disposition: form-data; name=\"file\"; filename=\"u1.jpg\"\r\nContent-Type: image/jpeg\r\n\r\nJPEGBYTES\r\n--B0UND--\r\n")
    }
}

// MARK: - LiveService wire protocol

final class LivePhotoNetworkTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    func testPrepareSendsContractPayloadWithUserToken() async throws {
        let (live, _) = stubbedLive()
        StubURLProtocol.handle { _ in .http(200, ticketJSON(path: photoPath())) }
        let photo = jpegPhoto()
        let ticket = try await live.prepareProductPhoto(productId: pid, photo: photo)

        let call = try XCTUnwrap(StubURLProtocol.calls.first)
        XCTAssertEqual(call.path, "/functions/product-photo-prepare/invoke")
        XCTAssertEqual(call.request.httpMethod, "POST")
        XCTAssertEqual(call.auth, "Bearer user-token")
        XCTAssertEqual(call.payload?["productId"] as? String, pid)
        XCTAssertEqual(call.payload?["contentType"] as? String, "image/jpeg")
        XCTAssertEqual(call.payload?["sizeBytes"] as? Int, photo.sizeBytes)
        XCTAssertEqual(ticket.path, photoPath())
        XCTAssertEqual(ticket.fileName, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg")
    }

    func testPrepareRefusesTicketsThatWouldLeakTheToken() async throws {
        let (live, _) = stubbedLive()
        let bad = [
            ticketJSON(path: photoPath(), host: "evil.example"),                         // foreign host
            ticketJSON(path: photoPath(), contentType: "image/png"),                     // type mismatch
            ticketJSON(path: "\(uid)/products/22222222-2222-4222-8222-222222222222/u.jpg"), // other product
            ticketJSON(path: photoPath(ext: "png")),                                     // extension mismatch
        ]
        for json in bad {
            StubURLProtocol.handle { _ in .http(200, json) }
            do { _ = try await live.prepareProductPhoto(productId: pid, photo: jpegPhoto()); XCTFail("accepted \(json)") }
            catch { XCTAssertEqual(error as? ServiceError, .server("Respuesta inesperada del servidor.")) }
        }
    }

    func testPrepareRejectsOversizeAndMislabeledBytesLocally() async {
        let (live, _) = stubbedLive()
        StubURLProtocol.handle { _ in .http(200, ticketJSON(path: photoPath())) }
        let big = PreparedPhoto(data: Data([0xFF, 0xD8, 0xFF]) + Data(count: PhotoMIME.maxBytes), mime: .jpeg, pixelWidth: 1, pixelHeight: 1)
        let png = PreparedPhoto(data: image(4, 4).pngData()!, mime: .jpeg, pixelWidth: 4, pixelHeight: 4)
        for p in [big, png] {
            do { _ = try await live.prepareProductPhoto(productId: pid, photo: p); XCTFail() }
            catch { guard case ServiceError.photoRejected = error else { return XCTFail("\(error)") } }
        }
        XCTAssertTrue(StubURLProtocol.calls.isEmpty, "nothing is sent for photos the bucket would refuse")
    }

    func testUploadIsMultipartWithUserTokenAndRefreshesOnceOn401() async throws {
        let (live, store) = stubbedLive()
        var uploads = 0
        StubURLProtocol.handle { call in
            if call.path == "/auth/refresh" { return .http(200, #"{"access_token":"user-token-2","refresh_token":"refresh-2","expires_in":3600}"#) }
            uploads += 1
            return uploads == 1 ? .http(401, #"{"error":"token expired"}"#) : .http(201, #"{"name":"x","size":10,"mime_type":"image/jpeg","is_public":false}"#)
        }
        let photo = jpegPhoto()
        let ticket = PhotoUploadTicket(bucket: "product-photos", path: photoPath(), url: URL(string: "https://api.volcano.dev/storage/product-photos/\(photoPath())")!,
                                       method: "POST", formField: "file", contentType: "image/jpeg", maxBytes: PhotoMIME.maxBytes, auth: "user_access_token")
        let progress = ProgressBox()
        try await live.uploadProductPhoto(ticket, photo: photo) { progress.append($0) }

        let ups = StubURLProtocol.calls(to: ticket.fileName)
        XCTAssertEqual(ups.count, 2)
        XCTAssertEqual(ups.map(\.auth), ["Bearer user-token", "Bearer user-token-2"], "user token, never the anon or a service key")
        XCTAssertTrue(ups.allSatisfy { $0.request.url == ticket.url && $0.request.httpMethod == "POST" }, "retries reuse the same path")
        let refresh = try XCTUnwrap(StubURLProtocol.calls(to: "/auth/refresh").first)
        XCTAssertEqual(refresh.auth, "Bearer anon-public")
        XCTAssertEqual(store.load()?.accessToken, "user-token-2")

        let last = ups[1]
        let ct = try XCTUnwrap(last.request.value(forHTTPHeaderField: "Content-Type"))
        XCTAssertTrue(ct.hasPrefix("multipart/form-data; boundary="))
        let boundary = String(ct.dropFirst("multipart/form-data; boundary=".count))
        let header = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(ticket.fileName)\"\r\nContent-Type: image/jpeg\r\n\r\n".utf8)
        XCTAssertEqual(last.body, header + photo.data + Data("\r\n--\(boundary)--\r\n".utf8))
        XCTAssertEqual(progress.values.last, 1)
    }

    func testUploadErrorMapping() async {
        let (live, _) = stubbedLive(refresh: nil)
        let ticket = PhotoUploadTicket(bucket: "product-photos", path: photoPath(), url: URL(string: "https://api.volcano.dev/storage/product-photos/\(photoPath())")!,
                                       method: "POST", formField: "file", contentType: "image/jpeg", maxBytes: PhotoMIME.maxBytes, auth: "user_access_token")
        let cases: [(StubURLProtocol.Reply, (ServiceError) -> Bool)] = [
            (.http(400, #"{"error":"mime"}"#), { if case .photoRejected = $0 { return true }; return false }),
            (.http(403, #"{"error":"policy"}"#), { if case .photoRejected = $0 { return true }; return false }),
            (.http(413, #"{"error":"plan"}"#), { $0 == .storageQuota }),
            (.http(429, #"{"error":"bw"}"#), { $0 == .rateLimited(retryAfter: nil) }),
            (.http(502, "bad gateway"), { $0 == .server(nil) }),
            (.fail(.notConnectedToInternet), { $0 == .network }),
        ]
        for (reply, matches) in cases {
            StubURLProtocol.handle { _ in reply }
            do { try await live.uploadProductPhoto(ticket, photo: jpegPhoto()) { _ in }; XCTFail("\(reply)") }
            catch { XCTAssertTrue(matches(error as! ServiceError), "\(reply) → \(error)") }
        }
    }

    func testAttachRemoveBodiesAndStorageUnavailable() async throws {
        let (live, _) = stubbedLive()
        StubURLProtocol.handle { call in
            call.path.contains("attach") ? .http(200, productJSON(photoPath: photoPath())) : .http(200, productJSON(photoPath: nil))
        }
        let attached = try await live.attachProductPhoto(productId: pid, path: photoPath())
        XCTAssertEqual(attached.photoPath, photoPath())
        XCTAssertTrue(attached.hasPhoto)
        let removed = try await live.removeProductPhoto(productId: pid)
        XCTAssertFalse(removed.hasPhoto)
        XCTAssertNil(removed.photoPath)
        let calls = StubURLProtocol.calls
        XCTAssertEqual(calls.map(\.path), ["/functions/product-photo-attach/invoke", "/functions/product-photo-remove/invoke"])
        XCTAssertEqual(calls[0].payload as? [String: String], ["productId": pid, "path": photoPath()])
        XCTAssertEqual(calls[1].payload as? [String: String], ["productId": pid])

        StubURLProtocol.handle { _ in .http(503, envelope("STORAGE_UNAVAILABLE")) }
        do { _ = try await live.attachProductPhoto(productId: pid, path: photoPath()); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .storageUnavailable) }
    }

    func testUpsertNeverSendsPhotoPath() async throws {
        let (live, _) = stubbedLive()
        StubURLProtocol.handle { _ in .http(200, productJSON(photoPath: photoPath())) }
        let p = try await live.saveProduct(id: pid, ProductDraft(name: "Taco", priceText: "25", icon: .taco, quickAccess: true,
                                                                 photoChange: .replace(jpegPhoto())))
        let payload = try XCTUnwrap(StubURLProtocol.calls.first?.payload)
        XCTAssertNil(payload["photoPath"], "photoPath is read-only in products-upsert v0.3")
        XCTAssertEqual(StubURLProtocol.calls.count, 1, "saving a product never uploads by itself")
        XCTAssertEqual(p.photoPath, photoPath(), "the server's current photo is kept")
    }

    func testImportedWebPDownloadUsesApprovedHostWithoutBearer() async throws {
        let (live, _) = stubbedLive()
        var row = Product(id: pid, name: "Playera", priceCents: 100, stock: 1, icon: .shirt, quickAccess: true,
                          hasPhoto: true, photoPath: "https://cdn.shopify.com/photo.webp")
        row.external = ProductExternal(source: "shopify", productId: "external", productTitle: "Playera",
                                       variantTitle: "M", options: [], photoUrl: row.photoPath,
                                       inventorySource: "shopify", available: true, lastSyncedAt: "2026-12-10")
        StubURLProtocol.handle { _ in .bytes(200, importedWebP) }
        let downloaded = try await live.productPhotoData(for: row)
        XCTAssertEqual(downloaded, importedWebP)
        XCTAssertNil(StubURLProtocol.calls.first?.auth)
        XCTAssertEqual(StubURLProtocol.calls.first?.request.url?.host, "cdn.shopify.com")

        StubURLProtocol.handle { _ in XCTFail("Unapproved image host must not be fetched"); return .bytes(200, importedWebP) }
        row.external?.photoUrl = "https://unapproved.example/photo.webp"
        let rejected = try await live.productPhotoData(for: row)
        XCTAssertNil(rejected)
        XCTAssertTrue(StubURLProtocol.calls.isEmpty)
    }

    func testDownloadUsesBearerAndValidatesBytes() async throws {
        let (live, _) = stubbedLive()
        let jpeg = image(10, 10).jpegData(compressionQuality: 0.8)!
        StubURLProtocol.handle { _ in .bytes(200, jpeg) }
        let product = Product(id: pid, name: "Taco", priceCents: 1, stock: nil, icon: .taco, quickAccess: true, hasPhoto: true, photoPath: photoPath())
        let data = try await live.productPhotoData(for: product)
        XCTAssertEqual(data, jpeg)
        let call = try XCTUnwrap(StubURLProtocol.calls.first)
        XCTAssertEqual(call.request.url?.absoluteString, "https://api.volcano.dev/storage/product-photos/\(photoPath())")
        XCTAssertEqual(call.request.httpMethod, "GET")
        XCTAssertEqual(call.auth, "Bearer user-token")

        StubURLProtocol.handle { _ in .http(404, #"{"error":"not found"}"#) }
        let gone = try await live.productPhotoData(for: product)
        XCTAssertNil(gone, "a missing object falls back to the icon")

        StubURLProtocol.handle { _ in .http(200, "<html>login</html>") }
        do { _ = try await live.productPhotoData(for: product); XCTFail() } catch { XCTAssertNotNil(error as? ServiceError) }

        StubURLProtocol.handle { _ in .bytes(200, jpeg) }
        var weird = product; weird.photoPath = "../../functions/merchant-me/invoke"
        let none = try await live.productPhotoData(for: weird)
        XCTAssertNil(none)
        var noPhoto = product; noPhoto.hasPhoto = false; noPhoto.photoPath = nil
        let none2 = try await live.productPhotoData(for: noPhoto)
        XCTAssertNil(none2)
        XCTAssertTrue(StubURLProtocol.calls.isEmpty, "never sends the token to a path outside the photo shape")
    }

    func testDownloadRefreshesOnceThenSignsOut() async {
        let (live, store) = stubbedLive()
        StubURLProtocol.handle { call in
            call.path == "/auth/refresh" ? .http(401, #"{"error":"bad refresh"}"#) : .http(401, #"{"error":"expired"}"#)
        }
        let product = Product(id: pid, name: "Taco", priceCents: 1, stock: nil, icon: .taco, quickAccess: true, hasPhoto: true, photoPath: photoPath())
        do { _ = try await live.productPhotoData(for: product); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .unauthorized) }
        XCTAssertEqual(StubURLProtocol.calls(to: "/auth/refresh").count, 1)
        XCTAssertNil(store.load())
    }

    func testPhotoTrafficBypassesTheHTTPCache() {
        let c = LiveService.photoSessionConfiguration
        XCTAssertNil(c.urlCache)
        XCTAssertEqual(c.requestCachePolicy, .reloadIgnoringLocalCacheData)
    }
}

final class ProgressBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _values: [Double] = []
    var values: [Double] { lock.withLock { _values } }
    func append(_ v: Double) { lock.withLock { _values.append(v) } }
}

// MARK: - Upload pipeline retry semantics (over the real LiveService wire)

@MainActor
final class PhotoUploaderTests: XCTestCase {
    override func tearDown() { StubURLProtocol.handle { _ in .http(500, "{}") } }

    private struct Script {
        var prepares = 0
        var attachReplies: [StubURLProtocol.Reply] = []
        var uploadReplies: [StubURLProtocol.Reply] = []
    }

    /// prepare returns a new uploadId each time (like the server); upload/attach pop scripted replies.
    private func run(_ script: Script) -> () -> Script {
        let box = ScriptBox(script)
        StubURLProtocol.handle { call in
            box.mutate { s in
                if call.path.hasSuffix("product-photo-prepare/invoke") {
                    s.prepares += 1
                    return .http(200, ticketJSON(path: photoPath(String(format: "cccccccc-cccc-4ccc-8ccc-%012d", s.prepares))))
                }
                if call.path.hasSuffix("product-photo-attach/invoke") {
                    let path = (call.payload?["path"] as? String) ?? ""
                    return s.attachReplies.isEmpty ? .http(200, productJSON(photoPath: path)) : s.attachReplies.removeFirst()
                }
                if call.path.contains("/storage/product-photos/") {
                    return s.uploadReplies.isEmpty ? .http(201, "{}") : s.uploadReplies.removeFirst()
                }
                return .http(500, "{}")
            }
        }
        return { box.value }
    }

    private func counts() -> (prepare: Int, upload: Int, attach: Int) {
        (StubURLProtocol.calls(to: "product-photo-prepare/invoke").count,
         StubURLProtocol.calls.filter { $0.path.contains("/storage/") }.count,
         StubURLProtocol.calls(to: "product-photo-attach/invoke").count)
    }

    func testHappyPathOrderAndMonotonicProgress() async throws {
        let (live, _) = stubbedLive()
        _ = run(Script())
        let uploader = ProductPhotoUploader()
        var progress: [Double] = []
        let product = try await uploader.upload(jpegPhoto(), productId: pid, service: live) { _, f in progress.append(f) }
        XCTAssertEqual(StubURLProtocol.calls.map { $0.path.contains("/storage/") ? "upload" : $0.path },
                       ["/functions/product-photo-prepare/invoke", "upload", "/functions/product-photo-attach/invoke"])
        XCTAssertEqual(product.photoPath, photoPath("cccccccc-cccc-4ccc-8ccc-000000000001"))
        XCTAssertEqual(progress.last, 1)
        XCTAssertEqual(progress, progress.sorted(), "progress never goes backwards")
        XCTAssertEqual(Set(progress).count, progress.count)
        XCTAssertTrue(uploader.pendingProductIds.isEmpty)
    }

    func testAttachFailureRetryOnlyReattachesSamePath() async throws {
        let (live, _) = stubbedLive()
        _ = run(Script(attachReplies: [.http(503, envelope("STORAGE_UNAVAILABLE"))]))
        let uploader = ProductPhotoUploader(), photo = jpegPhoto()
        do { _ = try await uploader.upload(photo, productId: pid, service: live) { _, _ in }; XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .storageUnavailable) }
        XCTAssertEqual(uploader.pendingProductIds, [pid])

        let product = try await uploader.upload(photo, productId: pid, service: live) { _, _ in }
        let c = counts()
        XCTAssertEqual(c.prepare, 1); XCTAssertEqual(c.upload, 1); XCTAssertEqual(c.attach, 2)
        let attaches = StubURLProtocol.calls(to: "product-photo-attach/invoke").map { $0.payload?["path"] as? String }
        XCTAssertEqual(Set(attaches).count, 1, "the retry attaches the already-uploaded path")
        XCTAssertEqual(product.photoPath, attaches.first!)
    }

    func testAmbiguousUploadRetryAttachesBeforeReuploading() async throws {
        let (live, _) = stubbedLive()
        _ = run(Script(uploadReplies: [.fail(.networkConnectionLost)]))
        let uploader = ProductPhotoUploader(), photo = jpegPhoto()
        do { _ = try await uploader.upload(photo, productId: pid, service: live) { _, _ in }; XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .network) }
        // The bytes actually arrived: the retry's attach succeeds and nothing is uploaded twice.
        _ = try await uploader.upload(photo, productId: pid, service: live) { _, _ in }
        let c = counts()
        XCTAssertEqual(c.prepare, 1); XCTAssertEqual(c.upload, 1); XCTAssertEqual(c.attach, 1)
    }

    func testAmbiguousUploadThatNeverArrivedUploadsAgainWithFreshPath() async throws {
        let (live, _) = stubbedLive()
        _ = run(Script(attachReplies: [.http(404, envelope("NOT_FOUND"))], uploadReplies: [.fail(.timedOut)]))
        let uploader = ProductPhotoUploader(), photo = jpegPhoto()
        _ = try? await uploader.upload(photo, productId: pid, service: live) { _, _ in }
        let product = try await uploader.upload(photo, productId: pid, service: live) { _, _ in }
        let c = counts()
        XCTAssertEqual(c.prepare, 2, "fresh path: never overwrite an object that may exist")
        XCTAssertEqual(c.upload, 2); XCTAssertEqual(c.attach, 2)
        XCTAssertEqual(product.photoPath, photoPath("cccccccc-cccc-4ccc-8ccc-000000000002"))
    }

    func testRejectedBytesStartOverAndNewPhotoDropsCheckpoint() async throws {
        let (live, _) = stubbedLive()
        _ = run(Script(attachReplies: [.http(400, envelope("VALIDATION_FAILED", "file content is not the declared image type")),
                                       .http(503, envelope("STORAGE_UNAVAILABLE"))]))
        let uploader = ProductPhotoUploader()
        do { _ = try await uploader.upload(jpegPhoto(), productId: pid, service: live) { _, _ in }; XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .photoRejected("file content is not the declared image type")) }
        XCTAssertTrue(uploader.pendingProductIds.isEmpty, "the server deleted the object; nothing to resume")

        _ = try? await uploader.upload(jpegPhoto(), productId: pid, service: live) { _, _ in } // attach 503 → checkpoint
        XCTAssertEqual(uploader.pendingProductIds, [pid])
        _ = try await uploader.upload(jpegPhoto(), productId: pid, service: live) { _, _ in } // different photo
        XCTAssertEqual(counts().prepare, 3, "a different photo never reuses another photo's upload")
    }

    func testUploaderResetForgetsCheckpoints() async {
        let (live, _) = stubbedLive()
        _ = run(Script(attachReplies: [.http(503, envelope("STORAGE_UNAVAILABLE"))]))
        let uploader = ProductPhotoUploader()
        _ = try? await uploader.upload(jpegPhoto(), productId: pid, service: live) { _, _ in }
        uploader.reset()
        XCTAssertTrue(uploader.pendingProductIds.isEmpty)
    }
}

final class ScriptBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: T
    init(_ v: T) { _value = v }
    var value: T { lock.withLock { _value } }
    func mutate<R>(_ f: (inout T) -> R) -> R { lock.withLock { f(&_value) } }
}

// MARK: - Private cache

@MainActor
final class ProductPhotoCacheTests: XCTestCase {
    private var root: URL!
    override func setUp() async throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("photo-cache-\(UUID())")
    }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: root) }

    private let product = Product(id: pid, name: "Taco", priceCents: 1, stock: nil, icon: .taco, quickAccess: true,
                                  hasPhoto: true, photoPath: photoPath())
    private let jpeg = image(12, 12).jpegData(compressionQuality: 0.8)!

    func testCacheBoundsNetworkAndSeededPhotos() async throws {
        let cache = ProductPhotoCache(diskRoot: nil)
        cache.setScope("merchant-a")
        let original = try XCTUnwrap(image(2400, 1200).jpegData(compressionQuality: 0.8))
        let loaded = await cache.image(for: product, useDisk: false) { _ in original }
        XCTAssertEqual(loaded?.cgImage?.width, ProductPhotoThumbnail.maxLongEdge)
        cache.invalidate(path: product.photoPath!)
        cache.seed(original, for: product, useDisk: false)
        XCTAssertEqual(cache.cachedImage(for: product)?.cgImage?.width, ProductPhotoThumbnail.maxLongEdge)
    }

    func testDedupesConcurrentLoadsAndCachesPerUser() async throws {
        let cache = ProductPhotoCache(diskRoot: root)
        cache.setScope("merchant-a")
        let loads = ProgressBox()
        let loader: ProductPhotoCache.Loader = { [jpeg] _ in loads.append(1); try await Task.sleep(for: .milliseconds(50)); return jpeg }
        async let a = cache.image(for: product, useDisk: true, loader: loader)
        async let b = cache.image(for: product, useDisk: true, loader: loader)
        let (ia, ib) = await (a, b)
        XCTAssertNotNil(ia); XCTAssertNotNil(ib)
        XCTAssertEqual(loads.values.count, 1)
        XCTAssertNotNil(cache.cachedImage(for: product))
        let file = try XCTUnwrap(cache.diskFile(for: photoPath()))
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
        XCTAssertFalse(file.path.contains(uid), "file names do not reveal ids")

        cache.setScope("merchant-b") // another user signs in
        XCTAssertNil(cache.cachedImage(for: product))
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), "switching users wipes the previous user's photos")
    }

    func testDiskHitSkipsNetwork() async throws {
        let first = ProductPhotoCache(diskRoot: root)
        first.setScope("merchant-a")
        _ = await first.image(for: product, useDisk: true) { [jpeg] _ in jpeg }
        try await Task.sleep(for: .milliseconds(50))
        let second = ProductPhotoCache(diskRoot: root) // e.g. after relaunch, same user
        second.setScope("merchant-a")
        let img = await second.image(for: product, useDisk: true) { _ in XCTFail("should come from disk"); return nil }
        XCTAssertNotNil(img)
    }

    func testClearAllWipesMemoryDiskAndLateLoads() async throws {
        let cache = ProductPhotoCache(diskRoot: root)
        cache.setScope("merchant-a")
        _ = await cache.image(for: product, useDisk: true) { [jpeg] _ in jpeg }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.path))

        var other = product; other.photoPath = photoPath("dddddddd-dddd-4ddd-8ddd-dddddddddddd")
        let gate = AsyncGate()
        let late = Task { await cache.image(for: other, useDisk: true) { [jpeg] _ in await gate.wait(); return jpeg } }
        try await Task.sleep(for: .milliseconds(30))
        cache.clearAll() // logout while a download is in flight
        await gate.open()
        let result = await late.value
        XCTAssertNil(result, "a load that finishes after logout is discarded")
        XCTAssertNil(cache.cachedImage(for: product))
        XCTAssertNil(cache.scope)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    }

    func testDemoPhotosAreNeverWrittenToDisk() async {
        let cache = ProductPhotoCache(diskRoot: root)
        cache.setScope("demo")
        _ = await cache.image(for: product, useDisk: false) { [jpeg] _ in jpeg }
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
        XCTAssertNotNil(cache.cachedImage(for: product))
    }
}

actor AsyncGate {
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    func wait() async { if opened { return }; await withCheckedContinuation { waiters.append($0) } }
    func open() { opened = true; waiters.forEach { $0.resume() }; waiters = [] }
}

// MARK: - Demo service + AppModel

@MainActor
final class DemoPhotoTests: XCTestCase {
    private func signedInApp(cacheRoot: URL) async throws -> (AppModel, DemoService) {
        let demo = DemoService(store: .memory)
        _ = try await demo.signUp(email: "rico@ejemplo.com", password: DemoFixture.password)
        _ = try await demo.upsertProfile(SignupProfile(name: "Rico", businessName: "Bazar", email: "r@e.com"))
        let app = AppModel(setup: .demo(demo), haptics: RecordingHaptics(), defaults: UserDefaults(suiteName: "test-\(UUID())")!,
                           photoCache: ProductPhotoCache(diskRoot: cacheRoot))
        await app.refreshMerchant()
        return (app, demo)
    }

    func testDemoPhotoLifecycleKeepsLocalBehaviour() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("demo-cache-\(UUID())")
        let (app, demo) = try await signedInApp(cacheRoot: root)
        let saved = try await app.saveProduct(id: nil, draft: ProductDraft(name: "Taco", priceText: "25", icon: .taco, quickAccess: true))
        XCTAssertFalse(saved.hasPhoto)

        let photo = try PhotoEncoder.prepare(image(800, 600).pngData()!)
        let withPhoto = try await app.applyPhotoChange(.replace(photo), to: saved)
        XCTAssertTrue(withPhoto.hasPhoto)
        XCTAssertNotNil(withPhoto.photoPath)
        XCTAssertNotNil(app.cachedPhoto(for: withPhoto), "the uploaded bytes show immediately")
        let stored = try await demo.productPhotoData(for: withPhoto)
        XCTAssertEqual(stored, photo.data)

        // Editing other fields never drops the photo (upsert photoPath is read-only).
        let edited = try await app.saveProduct(id: saved.id, draft: ProductDraft(name: "Taco XL", priceText: "30", icon: .taco, quickAccess: true))
        XCTAssertTrue(edited.hasPhoto)
        XCTAssertEqual(edited.photoPath, withPhoto.photoPath)

        let removed = try await app.applyPhotoChange(.remove, to: edited)
        XCTAssertFalse(removed.hasPhoto)
        XCTAssertNil(removed.photoPath)
        let gone = try await demo.productPhotoData(for: withPhoto)
        XCTAssertNil(gone)
        XCTAssertEqual(app.products.first { $0.id == saved.id }?.hasPhoto, false)
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path), "demo photos never go to the live photo cache on disk")
    }

    func testDemoAttachRequiresUploadedObject() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("demo-cache-\(UUID())")
        let (app, demo) = try await signedInApp(cacheRoot: root)
        let saved = try await app.saveProduct(id: nil, draft: ProductDraft(name: "Pan", priceText: "10", icon: .bread, quickAccess: true))
        do { _ = try await demo.attachProductPhoto(productId: saved.id, path: "demo/products/\(saved.id)/never.jpg"); XCTFail() }
        catch { XCTAssertEqual(error as? ServiceError, .notFound) }
        let gif = PreparedPhoto(data: Data("GIF89a".utf8) + Data(count: 10), mime: .jpeg, pixelWidth: 1, pixelHeight: 1)
        do { _ = try await demo.prepareProductPhoto(productId: saved.id, photo: gif); XCTFail() }
        catch { guard case ServiceError.photoRejected = error else { return XCTFail("\(error)") } }
    }

    func testSignOutClearsPhotoCacheAndCheckpoints() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("demo-cache-\(UUID())")
        let (app, _) = try await signedInApp(cacheRoot: root)
        let saved = try await app.saveProduct(id: nil, draft: ProductDraft(name: "Taza", priceText: "80", icon: .mug, quickAccess: true))
        let withPhoto = try await app.applyPhotoChange(.replace(try PhotoEncoder.prepare(image(100, 100).pngData()!)), to: saved)
        XCTAssertNotNil(app.cachedPhoto(for: withPhoto))
        await app.signOut()
        XCTAssertNil(app.cachedPhoto(for: withPhoto))
        XCTAssertNil(app.photoCache.scope)
        XCTAssertTrue(app.photoUploader.pendingProductIds.isEmpty)
    }
}
