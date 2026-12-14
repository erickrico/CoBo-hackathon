import SwiftUI
import UIKit
import UserNotifications

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    var onToken: ((Data) -> Void)? {
        didSet { if let token = bufferedToken, let onToken { bufferedToken = nil; onToken(token) } }
    }
    /// A tapped notification. Set before the first tap can be delivered; earlier taps are buffered.
    var onRoute: ((PushRoute) -> Void)? {
        didSet { if let route = bufferedRoute, let onRoute { bufferedRoute = nil; onRoute(route) } }
    }
    /// A push arrived while CoBo is in the foreground: refresh quietly instead of showing a banner over a checkout.
    var onForegroundPush: (() -> Void)?
    private var bufferedToken: Data?
    private var bufferedRoute: PushRoute?

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // Must be set before launch finishes so a cold-start tap is delivered (contract pending-payments §4).
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        if let onToken { onToken(deviceToken) } else { bufferedToken = deviceToken }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let route = PushRoute(userInfo: response.notification.request.content.userInfo) else { return }
        await MainActor.run {
            if let onRoute { onRoute(route) } else { bufferedRoute = route }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        guard PushRoute(userInfo: notification.request.content.userInfo) != nil else { return [.banner, .list] }
        // Paper 8.08: the system banner shows (never a full-screen celebration); the app re-reads state quietly.
        await MainActor.run { onForegroundPush?() }
        return [.banner, .list, .sound]
    }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // Expected without an aps-environment entitlement / APNs setup (contract §6: delivery BLOCKED).
    }
}

@main
struct CoBoApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var app: AppModel
    @Environment(\.scenePhase) private var scenePhase
    /// Apariencia: Sistema (default) / Claro / Oscuro. QA can pass `-cobo.appearance dark` (UserDefaults argument domain).
    @AppStorage(AppearanceSetting.storageKey) private var appearance: AppearanceSetting = .system

    init() {
        let args = ProcessInfo.processInfo.arguments
        #if DEBUG
        if LiveCatalogReturnFixture.enabled {
            _app = State(initialValue: LiveCatalogReturnFixture.makeApp())
            return
        }
        #endif
        var config = ServiceFactory.config()
        if args.contains("-cobo-demo") { config.mode = "demo" }
        #if DEBUG
        if args.contains("-cobo-commerce-preview") { UserDefaults.standard.set(true, forKey: ScreenshotScenario.commercePreviewEnabledKey) }
        if args.contains("-cobo-onboarding-demo") { UserDefaults.standard.set("welcome-social", forKey: ScreenshotScenario.commercePreviewRequestKey) }
        // Design QA only: simulated Google/Apple in the local fixture. Never compiled into Release.
        let demoSocial = ScreenshotScenario.demoSocialEnabled(arguments: args)
        let demoEmail = args.contains("-cobo-demo-email")
        let demoReset = args.contains("-cobo-demo-reset")
        #else
        let demoSocial = false, demoEmail = false, demoReset = false
        #endif
        let setup = ServiceFactory.make(config: config, demoStore: ScreenshotScenario.demoStore ?? .applicationSupport,
                                        demoSocial: demoSocial, demoEmailDelivery: demoEmail, demoPasswordReset: demoReset)
        _app = State(initialValue: AppModel(setup: setup))
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .overlay(alignment: .top) {
                    #if DEBUG
                    if LiveCatalogReturnFixture.enabled, app.charge == nil {
                        Button("Abrir QR de fixture") { LiveCatalogReturnFixture.showQR(app) }
                            .accessibilityIdentifier("fixture.existingQR")
                    }
                    #endif
                }
                .appAppearance(appearance)
                // Content supports up to AX2; fixed-height chrome caps itself at xxxLarge.
                .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                .task {
                    delegate.onToken = { [weak app] token in app?.didReceivePushToken(token) }
                    delegate.onRoute = { [weak app] route in app?.handlePushRoute(route) }
                    delegate.onForegroundPush = { [weak app] in Task { await app?.refreshPending(reconcile: false) } }
                    await ScreenshotScenario.applyIfRequested(app)
                    if app.route == .launching { await app.launch() }
                    #if DEBUG
                    if ProcessInfo.processInfo.arguments.contains("-cobo-connection-diagnostics") {
                        await app.writeConnectionDiagnostics()
                    }
                    #endif
                }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active, app.route == .main {
                        Task { await app.refreshMerchant(); await app.refreshShopify(); await app.refreshWooCommerce(); await app.refreshPending(reconcile: true) }
                    }
                }
                .task(id: scenePhase) {
                    #if DEBUG
                    guard let diagnostics = app.cajaDiagnostics else { return }
                    guard scenePhase == .active else { return }
                    diagnostics.setActive(true, app: app)
                    defer { diagnostics.setActive(false, app: app) }
                    while !Task.isCancelled {
                        diagnostics.heartbeat(app: app)
                        do { try await Task.sleep(for: .seconds(1)) } catch { return }
                    }
                    #endif
                }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var startupLogoVisible = true
    @State private var logoAtHeader = false

    var body: some View {
        // A VStack, not a safe-area inset: the NavigationStacks below ignore an outer inset and would slide under it.
        VStack(spacing: 0) {
            if app.showsSandboxStrip { SandboxStrip() }
        ZStack {
            CB.bg.ignoresSafeArea()
            switch app.route {
            case .launching:
                StartupSplashView(showsLogo: reduceMotion)
                    .transition(.opacity)
            case .misconfigured(let reason):
                MisconfiguredView(reason: reason)
            case .welcome:
                WelcomeView()
                    .transition(.opacity)
            case .authUnavailable:
                AuthUnavailableView()
            case .onboarding:
                OnboardingFlow()
            case .main:
                MainShell()
                    .transition(.opacity)
            }
            #if DEBUG
            if ScreenshotScenario.wants("states-gallery") { InteractionStatesGallery() }
            #endif
        }
        }
        .background(CB.bg.ignoresSafeArea())
        .coordinateSpace(name: "brandRoot")
        .environment(\.startupLogoHidden, startupLogoVisible && !reduceMotion)
        .overlayPreferenceValue(HeaderLogoFrameKey.self) { anchor in
            GeometryReader { geometry in
                if startupLogoVisible && !reduceMotion && (app.route == .launching || app.route == .main) {
                    let destinationY = anchor.map { geometry[$0].midY } ?? geometry.size.height / 2
                    ZStack(alignment: .topLeading) {
                    if app.route == .main {
                        StartupSplashBackground()
                            .frame(width: geometry.size.width, height: geometry.size.height)
                            .opacity(logoAtHeader ? 0 : 1)
                            .transition(.identity)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                    CoBoWordmark(size: 76)
                        .scaleEffect(logoAtHeader ? 32.0 / 76 : 1)
                        .position(x: geometry.size.width / 2,
                                  y: logoAtHeader ? destinationY : geometry.size.height / 2)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .task(id: app.route) {
                            guard app.route == .main, !logoAtHeader else { return }
                            // Let NavigationStack finish its safe-area layout before starting the flight.
                            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                            withAnimation(.easeInOut(duration: 0.65), completionCriteria: .removed) {
                                logoAtHeader = true
                            } completion: {
                                var transaction = Transaction()
                                transaction.disablesAnimations = true
                                withTransaction(transaction) { startupLogoVisible = false }
                            }
                        }
                    }
                }
            }
        }
        .onAppear { if app.route != .launching { startupLogoVisible = false } }
        .onChange(of: app.route) { _, route in
            if route != .launching && route != .main { startupLogoVisible = false }
        }
        .animation(.easeInOut(duration: 0.2), value: app.route)
    }
}

private struct StartupLogoHiddenKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var startupLogoHidden: Bool {
        get { self[StartupLogoHiddenKey.self] }
        set { self[StartupLogoHiddenKey.self] = newValue }
    }
}

struct HeaderLogoFrameKey: PreferenceKey {
    static let defaultValue: Anchor<CGRect>? = nil
    static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) {
        if let next = nextValue() { value = next }
    }
}

struct CoBoWordmark: View {
    var size: CGFloat = 32
    var body: some View {
        Text("CoBo")
            .font(.custom("Newsreader16pt-Italic", size: 76))
            .tracking(-3.8)
            .foregroundStyle(CB.ink)
            .fixedSize()
            .scaleEffect(size / 76)
            .frame(width: size * 2.5, height: size * 1.2)
            .accessibilityLabel("CoBo")
    }
}

/// Covers session restoration without adding a minimum launch delay or simulated progress.
struct StartupSplashBackground: View {
    var body: some View {
        ZStack {
            CB.bg
            RadialGradient(colors: [CB.accent.opacity(0.16), .clear],
                           center: .center, startRadius: 0, endRadius: 260)
        }.ignoresSafeArea()
    }
}

struct StartupSplashView: View {
    var showsLogo = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var takingLonger = false

    var body: some View {
        ZStack {
            StartupSplashBackground()
            if showsLogo { CoBoWordmark(size: 76) }
            VStack {
                Spacer()
                Text(takingLonger ? "Está tomando un poco más de tiempo…" : "Preparando tu tienda")
                    .type(.caption, CB.textSecondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, CB.gutter)
                    .padding(.bottom, 40)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task {
            do { try await Task.sleep(for: .seconds(8)) } catch { return }
            takingLonger = true
        }
    }
}

/// Live mode without required configuration: never silently becomes demo.
struct MisconfiguredView: View {
    let reason: String
    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HeroSquare(glyph: "icon-status-alert", circle: true)
            Text("Configuración incompleta").type(.titleXL)
            Text(reason).type(.subtitle, CB.textSecondary)
            Text("Para probar con datos de muestra, compila con COBO_SERVICE_MODE=demo. Para el backend real, define COBO_SERVICE_MODE=live, COBO_API_BASE_URL y COBO_VOLCANO_ANON_KEY.")
                .type(.bodyLong, CB.textSecondary)
            Spacer()
        }
        .padding(.horizontal, CB.gutter)
        .padding(.top, 88)
    }
}

/// No supported sign-in method (spec §6.8). Placeholder copy, not a replacement signup.
struct AuthUnavailableView: View {
    @Environment(AppModel.self) private var app
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            OnboardingNav(progress: 0) { app.route = .welcome }
            VStack(alignment: .leading, spacing: 20) {
                HeroSquare(glyph: "icon-status-alert", circle: true)
                VStack(alignment: .leading, spacing: 12) {
                    Text("El acceso todavía no está disponible.").type(.titleXL)
                    Text("Estamos terminando de habilitar el inicio de sesión. Tus datos no se han enviado.")
                        .type(.subtitle, CB.textSecondary)
                }
                Spacer()
            }
            .padding(.horizontal, CB.gutter)
            .padding(.top, 24)
        }
    }
}
