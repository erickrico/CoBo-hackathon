import Foundation
import UIKit
import UserNotifications
import CoreImage
import CoreImage.CIFilterBuiltins

// MARK: Haptics

enum HapticEvent: Equatable {
    /// Light tick: adding a product, keypad digit, segmented choice.
    case selection
    /// ONLY after the backend (or demo service) confirms a sale as PAID.
    case paymentConfirmed
    /// Recoverable problem: invalid OTP, blocked by stock, payments disabled.
    case warning
    /// Hard failure: request failed.
    case error
}

protocol HapticsPerforming: AnyObject {
    func play(_ event: HapticEvent)
    func cancelPaymentFeedback()
}

extension HapticsPerforming {
    func cancelPaymentFeedback() {}
}

/// One cancellable crescendo. A late callback is skipped rather than caught up in a burst.
enum PaymentHapticEnvelope {
    static let beats: [(time: Double, intensity: CGFloat)] = [(0, 0.4), (0.4, 0.6), (0.9, 0.8), (1.5, 1)]
    static func canPlay(scheduled: Double, elapsed: Double, active: Bool) -> Bool {
        active && elapsed >= scheduled && elapsed - scheduled < 0.2
    }
}

/// UIKit implementation. Selection ticks are throttled so fast tapping never becomes a buzz.
final class SystemHaptics: HapticsPerforming {
    private let selection = UISelectionFeedbackGenerator()
    private let notification = UINotificationFeedbackGenerator()
    private var lastSelection: TimeInterval = 0
    private let minSelectionInterval: TimeInterval
    private let now: () -> TimeInterval
    private let paymentImpact = UIImpactFeedbackGenerator(style: .heavy)
    private var paymentWork: [DispatchWorkItem] = []
    private var inactiveObserver: NSObjectProtocol?
    private let paymentImpactHandler: ((CGFloat) -> Void)?

    init(minSelectionInterval: TimeInterval = 0.07, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         paymentImpactHandler: ((CGFloat) -> Void)? = nil) {
        self.minSelectionInterval = minSelectionInterval
        self.now = now
        self.paymentImpactHandler = paymentImpactHandler
        inactiveObserver = NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification,
                                                                 object: nil, queue: .main) { [weak self] _ in
            self?.cancelPaymentFeedback()
        }
    }

    deinit {
        paymentWork.forEach { $0.cancel() }
        if let inactiveObserver { NotificationCenter.default.removeObserver(inactiveObserver) }
    }

    func cancelPaymentFeedback() {
        paymentWork.forEach { $0.cancel() }
        paymentWork.removeAll()
    }

    private func paymentCrescendo() {
        cancelPaymentFeedback()
        guard UIApplication.shared.applicationState == .active else { return }
        // Accessibility alternative: one confirmation, no sustained crescendo.
        guard !UIAccessibility.isReduceMotionEnabled else {
            notification.notificationOccurred(.success)
            return
        }
        let began = now()
        paymentImpact.prepare()
        for beat in PaymentHapticEnvelope.beats {
            let work = DispatchWorkItem { [weak self] in
                guard let self, PaymentHapticEnvelope.canPlay(scheduled: beat.time,
                    elapsed: self.now() - began, active: UIApplication.shared.applicationState == .active) else { return }
                if let handler = self.paymentImpactHandler { handler(beat.intensity) }
                else { self.paymentImpact.impactOccurred(intensity: beat.intensity) }
                self.paymentImpact.prepare()
            }
            paymentWork.append(work)
            if beat.time == 0 { work.perform() }
            else { DispatchQueue.main.asyncAfter(deadline: .now() + beat.time, execute: work) }
        }
    }

    func play(_ event: HapticEvent) {
        switch event {
        case .selection:
            let t = now()
            guard t - lastSelection >= minSelectionInterval else { return }
            lastSelection = t
            selection.selectionChanged()
            selection.prepare()
        case .paymentConfirmed: paymentCrescendo()
        case .warning: notification.notificationOccurred(.warning)
        case .error: notification.notificationOccurred(.error)
        }
    }
}

final class RecordingHaptics: HapticsPerforming {
    private(set) var events: [HapticEvent] = []
    func play(_ event: HapticEvent) { events.append(event) }
}

// MARK: Push permission (contextual; never on launch)

protocol PushPermissionRequesting {
    func currentStatus() async -> UNAuthorizationStatus
    func request() async -> Bool
    /// Already allowed (earlier session): ask iOS for the current token again so the server keeps it fresh.
    func registerIfAuthorized() async
}

extension PushPermissionRequesting {
    func registerIfAuthorized() async {}
}

struct SystemPushPermission: PushPermissionRequesting {
    func currentStatus() async -> UNAuthorizationStatus {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    func request() async -> Bool {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        if granted {
            await MainActor.run { UIApplication.shared.registerForRemoteNotifications() }
        }
        return granted
    }

    /// iOS hands out a device token without any alert permission. Registering it lets `devices-register` say whether
    /// this deployment can deliver here (contract pending-payments §2) BEFORE the merchant is ever asked; nothing is
    /// shown until they allow alerts. Denied: no token traffic at all.
    func registerIfAuthorized() async {
        guard await currentStatus() != .denied else { return }
        await MainActor.run { UIApplication.shared.registerForRemoteNotifications() }
    }
}

// MARK: QR rendering (client-side from Pey's qrString; no image requested from Pey)

enum QRRenderer {
    static func image(for payload: String, scale: CGFloat = 12) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(payload.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: scale, y: scale)) else { return nil }
        let context = CIContext()
        guard let cg = context.createCGImage(output, from: output.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}

// MARK: Local product photos (DEMO only; live photos go to Volcano Storage, see ProductPhotos.swift)

/// Stores demo photos on the device. `directory == nil` keeps them in memory (tests).
final class ProductPhotoStore: @unchecked Sendable {
    static var defaultDirectory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("product-photos")
    }

    private let directory: URL?
    private var memory: [String: Data] = [:]
    private let lock = NSLock()

    init(directory: URL?) { self.directory = directory }

    private func file(_ productId: String) -> URL? {
        guard let directory else { return nil }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appendingPathComponent("\(productId).jpg")
    }

    func save(_ data: Data, for productId: String) {
        if let url = file(productId) { try? data.write(to: url, options: [.atomic, .completeFileProtection]) }
        else { lock.withLock { memory[productId] = data } }
    }

    func load(_ productId: String) -> Data? {
        if let url = file(productId) { return try? Data(contentsOf: url) }
        return lock.withLock { memory[productId] }
    }

    func remove(_ productId: String) {
        if let url = file(productId) { try? FileManager.default.removeItem(at: url) }
        else { lock.withLock { memory[productId] = nil } }
    }
}
