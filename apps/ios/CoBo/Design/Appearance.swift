import SwiftUI
import UIKit

/// Apariencia (Ajustes): follows iOS by default; Claro / Oscuro override it for the whole app. A device preference,
/// not account data: stored in UserDefaults and kept across sign-out.
enum AppearanceSetting: String, CaseIterable, Identifiable {
    case system, light, dark

    static let storageKey = "cobo.appearance"

    var id: String { rawValue }
    var label: String {
        switch self {
        case .system: return "Sistema"
        case .light: return "Claro"
        case .dark: return "Oscuro"
        }
    }

    var symbol: String {
        switch self {
        case .system: return "circle.lefthalf.filled"
        case .light: return "sun.max"
        case .dark: return "moon"
        }
    }

    var interfaceStyle: UIUserInterfaceStyle {
        switch self {
        case .system: return .unspecified
        case .light: return .light
        case .dark: return .dark
        }
    }

    /// Unknown or missing values fall back to Sistema.
    static func stored(_ defaults: UserDefaults = .standard) -> AppearanceSetting {
        defaults.string(forKey: storageKey).flatMap(AppearanceSetting.init(rawValue:)) ?? .system
    }

    /// Applies the override to every window, so sheets, covers and system alerts follow it too. `.unspecified`
    /// returns to the system appearance (SwiftUI's `preferredColorScheme(nil)` does not reliably undo an override).
    @MainActor
    func apply() {
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows { window.overrideUserInterfaceStyle = interfaceStyle }
        }
    }
}

extension View {
    /// Root hook: applies the stored appearance at launch and whenever the setting changes.
    func appAppearance(_ setting: AppearanceSetting) -> some View {
        onAppear { setting.apply() }
            .onChange(of: setting) { _, value in value.apply() }
    }
}
