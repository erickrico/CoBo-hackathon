import Foundation
import UIKit
import ImageIO
import CryptoKit

// Product photos, contract §4.1 (v0.3):
//   1. product-photo-prepare  → PhotoUploadTicket (server picks the path)
//   2. POST ticket.url multipart "file" with the merchant's OWN access token (Volcano Storage)
//   3. product-photo-attach   → Product (server verifies the object)
//   remove: product-photo-remove. `products-upsert` never writes photoPath.
// Downloads are private: GET {api}/storage/product-photos/{photoPath} with the user's Bearer token.

// MARK: MIME

enum PhotoMIME: String, CaseIterable, Codable, Sendable {
    case jpeg = "image/jpeg"
    case png = "image/png"
    case heic = "image/heic"

    var fileExtension: String {
        switch self { case .jpeg: return "jpg"; case .png: return "png"; case .heic: return "heic" }
    }

    /// Bucket limit (contract §4.1): 5 MiB.
    static let maxBytes = 5_242_880

    /// Identifies the real type from the first bytes (the bucket trusts the declared type; we don't).
    static func sniff(_ data: Data) -> PhotoMIME? {
        let b = [UInt8](data.prefix(16))
        if b.count >= 3, b[0] == 0xFF, b[1] == 0xD8, b[2] == 0xFF { return .jpeg }
        if b.count >= 8, b[0..<8].elementsEqual([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return .png }
        if b.count >= 12, b[4..<8].elementsEqual(Array("ftyp".utf8)) {
            let brand = String(bytes: b[8..<12], encoding: .ascii) ?? ""
            if ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"].contains(brand) { return .heic }
        }
        return nil
    }
}

/// Display-only decoding. Provider originals can be much larger than a phone card;
/// decode a bounded, orientation-correct thumbnail instead of a full-resolution bitmap.
/// This does not change the upload MIME contract or the bytes retained on disk.
enum ProductPhotoThumbnail {
    static let maxLongEdge = 1024

    static func acceptsImportedData(_ data: Data) -> Bool {
        if PhotoMIME.sniff(data) != nil { return true }
        let header = [UInt8](data.prefix(12))
        return header.count == 12 && header[0..<4].elementsEqual(Array("RIFF".utf8))
            && header[8..<12].elementsEqual(Array("WEBP".utf8))
    }

    static func image(_ data: Data) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxLongEdge,
                kCGImageSourceShouldCacheImmediately: true,
              ] as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }
}

// MARK: Prepared photo (what is uploaded)

struct PreparedPhoto: Equatable, Sendable {
    let id: UUID
    let data: Data
    let mime: PhotoMIME
    let pixelWidth: Int
    let pixelHeight: Int

    init(id: UUID = UUID(), data: Data, mime: PhotoMIME, pixelWidth: Int, pixelHeight: Int) {
        self.id = id; self.data = data; self.mime = mime; self.pixelWidth = pixelWidth; self.pixelHeight = pixelHeight
    }

    static func == (a: PreparedPhoto, b: PreparedPhoto) -> Bool { a.id == b.id }
    var sizeBytes: Int { data.count }
}

enum PhotoEncodingError: Error, Equatable, LocalizedError {
    case unreadable
    case tooLarge
    var errorDescription: String? {
        switch self {
        case .unreadable: return "No pudimos usar esa foto. Elige otra."
        case .tooLarge: return "La foto pesa más de 5 MB incluso reducida. Elige otra."
        }
    }
}

/// Re-encodes any picked image (JPEG/PNG/HEIC/…) to an orientation-corrected JPEG, long edge ≤ 1600 px,
/// ≤ 5 MiB. Re-encoding through ImageIO thumbnails drops EXIF/GPS metadata, so the photo's location never
/// leaves the device.
enum PhotoEncoder {
    static let maxLongEdge = 1600

    static func prepare(_ input: Data, maxBytes: Int = PhotoMIME.maxBytes, longEdge: Int = maxLongEdge) throws -> PreparedPhoto {
        guard let src = CGImageSourceCreateWithData(input as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(src) > 0 else { throw PhotoEncodingError.unreadable }
        var edge = longEdge
        for _ in 0..<4 {
            let opts: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,   // bakes EXIF orientation in
                kCGImageSourceThumbnailMaxPixelSize: edge,
                kCGImageSourceShouldCacheImmediately: true,
            ]
            guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { throw PhotoEncodingError.unreadable }
            let image = UIImage(cgImage: cg)
            for quality in [0.8, 0.7, 0.6, 0.5] as [CGFloat] {
                guard let jpeg = image.jpegData(compressionQuality: quality) else { throw PhotoEncodingError.unreadable }
                if jpeg.count <= maxBytes {
                    return PreparedPhoto(data: jpeg, mime: .jpeg, pixelWidth: cg.width, pixelHeight: cg.height)
                }
            }
            edge = edge * 3 / 4
        }
        throw PhotoEncodingError.tooLarge
    }
}

// MARK: Upload ticket (product-photo-prepare response)

struct PhotoUploadTicket: Equatable, Sendable, Decodable {
    let bucket: String
    let path: String
    let url: URL
    let method: String
    let formField: String
    let contentType: String
    let maxBytes: Int
    let auth: String

    /// The multipart filename: last path segment, e.g. `{uploadId}.jpg`.
    var fileName: String { path.split(separator: "/").last.map(String.init) ?? "photo" }
}

/// Paths the backend hands out: `{userId}/products/{productId}/{uploadId}.{jpg|png|heic}`. Anything else is
/// never sent to the storage endpoint with the user's token.
enum PhotoPath {
    private static let segment = "[A-Za-z0-9_-]{1,64}"
    private static let regex = try! NSRegularExpression(pattern: "^\(segment)/products/\(segment)/\(segment)\\.(jpg|png|heic)$")

    static func isValid(_ path: String) -> Bool {
        regex.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)) != nil
    }

    static func isValid(_ path: String, productId: String) -> Bool {
        guard isValid(path) else { return false }
        let parts = path.split(separator: "/")
        return parts.count == 4 && parts[2] == Substring(productId)
    }
}

// MARK: Multipart body

struct MultipartForm {
    let boundary: String
    init(boundary: String = "cobo-\(UUID().uuidString.lowercased())") { self.boundary = boundary }

    var contentType: String { "multipart/form-data; boundary=\(boundary)" }

    func body(field: String, fileName: String, mime: String, data: Data) -> Data {
        var d = Data()
        func line(_ s: String) { d.append(Data((s + "\r\n").utf8)) }
        let safeField = field.replacingOccurrences(of: "\"", with: "")
        let safeName = fileName.replacingOccurrences(of: "\"", with: "")
        line("--\(boundary)")
        line("Content-Disposition: form-data; name=\"\(safeField)\"; filename=\"\(safeName)\"")
        line("Content-Type: \(mime)")
        line("")
        d.append(data)
        line("")
        line("--\(boundary)--")
        return d
    }
}

/// Upload progress from URLSession's task delegate (0…1 of the request body).
final class UploadProgressDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let onProgress: @Sendable (Double) -> Void
    init(_ onProgress: @escaping @Sendable (Double) -> Void) { self.onProgress = onProgress }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard totalBytesExpectedToSend > 0 else { return }
        onProgress(min(1, max(0, Double(totalBytesSent) / Double(totalBytesExpectedToSend))))
    }
}

// MARK: Editor intent

/// What the editor wants done with the product's photo when saving.
enum PhotoChange: Equatable {
    case keep
    case replace(PreparedPhoto)
    case remove
}

// MARK: Upload pipeline with safe retry

/// Runs prepare → upload → attach and remembers how far a failed attempt got, so "Reintentar":
/// - after an attach failure (upload known to have succeeded) only re-attaches the same path;
/// - after an ambiguous upload failure (network dropped mid-request) first tries to attach the old path
///   and only re-uploads (with a fresh path from prepare) if the server says the object is missing;
/// - after a server rejection of the bytes starts over.
/// Each step is safe to repeat (contract §4.1); prepare never overwrites an existing object.
@MainActor
final class ProductPhotoUploader {
    enum Stage: Equatable { case preparing, uploading, attaching }

    private enum Checkpoint {
        case uploaded(photoId: UUID, path: String)
        case uploadUncertain(photoId: UUID, path: String)
    }

    private var checkpoints: [String: Checkpoint] = [:]

    func reset() { checkpoints = [:] }

    var pendingProductIds: Set<String> { Set(checkpoints.keys) }

    func upload(_ photo: PreparedPhoto, productId: String, service: any CoBoService,
                progress report: @escaping @MainActor (Stage, Double) -> Void) async throws -> Product {
        // Byte-progress callbacks hop to the main actor asynchronously and can arrive late: never go backwards.
        let monotonic = MonotonicProgress(report)
        let progress: @MainActor (Stage, Double) -> Void = { monotonic.report($0, $1) }
        switch checkpoints[productId] {
        case .uploaded(let id, let path)? where id == photo.id:
            return try await attach(path, productId: productId, photoId: photo.id, service: service, progress: progress)
        case .uploadUncertain(let id, let path)? where id == photo.id:
            progress(.attaching, 0.95)
            do {
                let product = try await service.attachProductPhoto(productId: productId, path: path)
                checkpoints[productId] = nil
                progress(.attaching, 1)
                return product
            } catch ServiceError.notFound {
                checkpoints[productId] = nil // never arrived: upload again below with a fresh path
            } catch ServiceError.validation(let m) {
                checkpoints[productId] = nil; throw ServiceError.photoRejected(m)
            }
        default:
            checkpoints[productId] = nil // a different photo was chosen: drop the old checkpoint
        }

        progress(.preparing, 0)
        let ticket = try await service.prepareProductPhoto(productId: productId, photo: photo)
        progress(.uploading, 0.05)
        do {
            try await service.uploadProductPhoto(ticket, photo: photo) { fraction in
                Task { @MainActor in progress(.uploading, 0.05 + 0.85 * fraction) }
            }
        } catch let error as ServiceError where error == .network {
            checkpoints[productId] = .uploadUncertain(photoId: photo.id, path: ticket.path)
            throw error
        }
        checkpoints[productId] = .uploaded(photoId: photo.id, path: ticket.path)
        return try await attach(ticket.path, productId: productId, photoId: photo.id, service: service, progress: progress)
    }

    private func attach(_ path: String, productId: String, photoId: UUID, service: any CoBoService,
                        progress: @escaping @MainActor (Stage, Double) -> Void) async throws -> Product {
        progress(.attaching, 0.92)
        do {
            let product = try await service.attachProductPhoto(productId: productId, path: path)
            checkpoints[productId] = nil
            progress(.attaching, 1)
            return product
        } catch ServiceError.validation(let m) {
            // The server rejected (and deleted) the object: the bytes themselves must be re-uploaded.
            checkpoints[productId] = nil; throw ServiceError.photoRejected(m)
        } catch ServiceError.notFound {
            checkpoints[productId] = nil; throw ServiceError.notFound
        } catch ServiceError.productUnavailable {
            checkpoints[productId] = nil; throw ServiceError.productUnavailable
        }
        // network / storage unavailable / 5xx: keep the checkpoint, retry re-attaches the same path.
    }
}

@MainActor
private final class MonotonicProgress {
    private var last = -1.0
    private let sink: @MainActor (ProductPhotoUploader.Stage, Double) -> Void
    init(_ sink: @escaping @MainActor (ProductPhotoUploader.Stage, Double) -> Void) { self.sink = sink }
    func report(_ stage: ProductPhotoUploader.Stage, _ value: Double) {
        guard value > last else { return }
        last = value
        sink(stage, value)
    }
}

// MARK: Private photo cache (per signed-in user, cleared on logout)

/// Caches decoded product photos by `photoPath` (paths are immutable: a new photo gets a new path).
/// - Memory: NSCache, scoped by user.
/// - Disk (live only): `Caches/cobo-product-photos/{sha256(scope)}/{sha256(path)}`, file protection
///   `completeUntilFirstUserAuthentication`, excluded from backup. Nothing is written outside the sandbox.
/// - `clearAll()` on logout or when a different user signs in: wipes memory, disk and in-flight loads; loads
///   that finish after a clear are discarded (generation check), so one user's photo can never show for another.
@MainActor
final class ProductPhotoCache {
    typealias Loader = (Product) async throws -> Data?

    private let memory = NSCache<NSString, UIImage>()
    private var inFlight: [String: Task<UIImage?, Never>] = [:]
    private var generation = 0
    private(set) var scope: String?
    let diskRoot: URL?

    init(diskRoot: URL? = ProductPhotoCache.defaultDiskRoot) {
        self.diskRoot = diskRoot
        memory.countLimit = 120
        memory.totalCostLimit = 48 * 1024 * 1024
    }

    nonisolated static var defaultDiskRoot: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.appendingPathComponent("cobo-product-photos")
    }

    /// Sets the signed-in user. Switching to a different user clears everything first.
    func setScope(_ newScope: String?) {
        guard newScope != scope else { return }
        if scope != nil { clearAll() }
        scope = newScope
    }

    func clearAll() {
        generation += 1
        inFlight.values.forEach { $0.cancel() }
        inFlight = [:]
        memory.removeAllObjects()
        scope = nil
        if let diskRoot { try? FileManager.default.removeItem(at: diskRoot) }
    }

    private func key(_ path: String) -> String? { scope.map { "\($0)|\(path)" } }

    func cachedImage(for product: Product) -> UIImage? {
        guard product.hasPhoto, let path = product.photoPath, let k = key(path) else { return nil }
        return memory.object(forKey: k as NSString)
    }

    /// Puts freshly uploaded bytes in the cache under the product's new path.
    func seed(_ data: Data, for product: Product, useDisk: Bool) {
        guard product.hasPhoto, let path = product.photoPath, let k = key(path), let img = ProductPhotoThumbnail.image(data) else { return }
        memory.setObject(img, forKey: k as NSString, cost: (img.cgImage?.bytesPerRow ?? 0) * (img.cgImage?.height ?? 0))
        if useDisk, let file = diskFile(for: path) {
            let gen = generation
            Task { @MainActor in await self.persist(data, to: file, generation: gen) }
        }
    }

    func invalidate(path: String) {
        guard let k = key(path) else { return }
        memory.removeObject(forKey: k as NSString)
        if let file = diskFile(for: path) { try? FileManager.default.removeItem(at: file) }
    }

    /// Returns the photo, loading it at most once concurrently per path. `useDisk` is false for demo data.
    func image(for product: Product, useDisk: Bool, loader: @escaping Loader) async -> UIImage? {
        guard product.hasPhoto else { return nil }
        guard let path = product.photoPath, let k = key(path) else {
            // No stable path (legacy local demo photo): load without caching.
            guard let data = try? await loader(product) else { return nil }
            return await Self.decode(data)
        }
        if let img = memory.object(forKey: k as NSString) { return img }
        if let task = inFlight[k] { return await task.value }

        let gen = generation
        let file = useDisk ? diskFile(for: path) : nil
        let task = Task<UIImage?, Never> { @MainActor in
            if let file, let data = await Self.readDisk(file), let img = await Self.decode(data) { return img }
            guard let data = try? await loader(product), !Task.isCancelled, let img = await Self.decode(data) else { return nil }
            if let file, gen == self.generation { await self.persist(data, to: file, generation: gen) }
            return img
        }
        inFlight[k] = task
        let img = await task.value
        if gen == generation {
            inFlight[k] = nil
            if let img { memory.setObject(img, forKey: k as NSString, cost: (img.cgImage?.bytesPerRow ?? 0) * (img.cgImage?.height ?? 0)) }
            return img
        }
        return nil // cleared (logout / user switch) while loading
    }

    /// Writes to disk unless the cache was cleared meanwhile; a write that raced a clear is undone.
    private func persist(_ data: Data, to file: URL, generation gen: Int) async {
        guard gen == generation else { return }
        await Self.writeDisk(data, to: file)
        if gen != generation { try? FileManager.default.removeItem(at: file) }
    }

    func diskFile(for path: String) -> URL? {
        guard let diskRoot, let scope else { return nil }
        return diskRoot.appendingPathComponent(Self.sha(scope), isDirectory: true).appendingPathComponent(Self.sha(path))
    }

    nonisolated static func sha(_ s: String) -> String {
        SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    nonisolated private static func decode(_ data: Data) async -> UIImage? {
        await Task.detached(priority: .userInitiated) {
            ProductPhotoThumbnail.image(data)
        }.value
    }

    nonisolated private static func readDisk(_ file: URL) async -> Data? {
        await Task.detached(priority: .userInitiated) { try? Data(contentsOf: file) }.value
    }

    nonisolated private static func writeDisk(_ data: Data, to file: URL) async {
        await Task.detached(priority: .utility) {
            let dir = file.deletingLastPathComponent()
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var root = dir.deletingLastPathComponent()
            var values = URLResourceValues(); values.isExcludedFromBackup = true
            try? root.setResourceValues(values)
        }.value
    }
}
