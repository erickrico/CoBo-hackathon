import SwiftUI
import UIKit

// MARK: Guarded back navigation (edge swipe + VoiceOver escape)
//
// Every pushed screen hides the system navigation bar and draws its own "Atrás" header. UIKit's own delegate for
// the edge-swipe gesture refuses to start while the bar is hidden, so pushed screens had no interactive swipe-back.
// The usual fix (`interactivePopGestureRecognizer.delegate = nil` for every navigation controller) re-enables an
// unguarded pop everywhere, including onto the blank onboarding root and over submitted steps. Instead:
//
// * A destination opts in with `.guardedBack(rule)`. Anything that does not opt in keeps today's behavior: no swipe.
// * The screen's header (PushedHeader / OnboardingNav) reports, on every render, whether its back control is visible
//   and enabled, whether this screen accepts a swipe right now (no draft to lose, nothing in flight), and its action.
// * The swipe begins only when the header allows it AND the route rule says a one-step pop is exactly what back
//   means here. The decision is pulled at touch-down, so it is never stale.
// * VoiceOver's escape gesture runs the header's own back action (with its guards), never a raw pop.

/// Live back state for one destination. Written by the header during render, read by gesture/escape on demand
/// (all on the main thread).
final class BackChannel {
    fileprivate(set) var enabled = false
    fileprivate(set) var allowsSwipe = false
    fileprivate(set) var perform: (() -> Void)?

    func update(enabled: Bool, allowsSwipe: Bool, perform: @escaping () -> Void) {
        self.enabled = enabled
        self.allowsSwipe = enabled && allowsSwipe
        self.perform = perform
    }
}

private struct BackChannelKey: EnvironmentKey {
    static let defaultValue: BackChannel? = nil
}

extension EnvironmentValues {
    /// Set by `.guardedBack`; nil everywhere else (headers then only draw their button).
    var backChannel: BackChannel? {
        get { self[BackChannelKey.self] }
        set { self[BackChannelKey.self] = newValue }
    }
}

extension View {
    /// Opts this navigation destination into the guarded edge-swipe and accessibility escape.
    /// - Parameter allowsContentSwipe: false for screens that reserve content drags for list interactions;
    ///   the native edge swipe remains available on every supported iOS version.
    /// - Parameter popAllowed: route rule, evaluated when a swipe starts: true only if "back" on this screen means
    ///   exactly removing it from the stack (not exiting the flow, not re-entering a submitted step).
    func guardedBack(allowsContentSwipe: Bool = true, popAllowed: @escaping @MainActor () -> Bool = { true }) -> some View {
        modifier(GuardedBackModifier(allowsContentSwipe: allowsContentSwipe, popAllowed: popAllowed))
    }
}

private struct GuardedBackModifier: ViewModifier {
    let allowsContentSwipe: Bool
    let popAllowed: @MainActor () -> Bool
    @State private var channel = BackChannel()

    func body(content: Content) -> some View {
        let channel = channel
        let popAllowed = popAllowed
        content
            .environment(\.backChannel, channel)
            .background {
                InteractivePopProbe(allowsContentSwipe: allowsContentSwipe) { channel.allowsSwipe && popAllowed() }
                    .frame(width: 0, height: 0)
                    .accessibilityHidden(true)
            }
            // VoiceOver two-finger scrub: the same guarded action as the visible "Atrás", or nothing.
            .accessibilityAction(.escape) {
                if channel.enabled { channel.perform?() }
            }
    }
}

// MARK: UIKit bridge

/// A zero-size view that finds the hosting controller it lives in and registers it with the navigation
/// controller's swipe coordinator.
private struct InteractivePopProbe: UIViewRepresentable {
    let allowsContentSwipe: Bool
    let allows: @MainActor () -> Bool

    func makeUIView(context: Context) -> ProbeView {
        let v = ProbeView()
        v.isUserInteractionEnabled = false
        v.allowsContentSwipe = allowsContentSwipe
        v.allows = allows
        return v
    }

    func updateUIView(_ view: ProbeView, context: Context) {
        view.allowsContentSwipe = allowsContentSwipe
        view.allows = allows
        view.register()
    }
}

@MainActor
final class ProbeView: UIView {
    var allowsContentSwipe = true
    var allows: @MainActor () -> Bool = { false }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        register()
        // SwiftUI may finish pushing the hosting controller after the view reaches the window.
        if window != nil { DispatchQueue.main.async { [weak self] in self?.register() } }
    }

    func register() {
        guard window != nil, let (nav, owner) = ownerInNavigationStack() else { return }
        InteractivePopCoordinator.installed(on: nav).register(owner: owner, probe: self)
    }

    /// The view controller this probe belongs to that is itself an entry of a navigation stack.
    private func ownerInNavigationStack() -> (UINavigationController, UIViewController)? {
        var responder: UIResponder? = self
        while let r = responder {
            if let vc = r as? UIViewController {
                var candidate: UIViewController? = vc
                while let c = candidate {
                    if let nav = c.parent as? UINavigationController { return (nav, c) }
                    candidate = c.parent
                }
            }
            responder = r.next
        }
        return nil
    }
}

/// Owns the decision for one navigation controller's back-swipe recognizers. Public API only:
///
/// * `UINavigationController.interactivePopGestureRecognizer` (iOS 7+): the edge pan, on every supported OS.
/// * `UINavigationController.interactiveContentPopGestureRecognizer` (iOS 26+, behind `#available`): the full-width
///   content pan iOS 26 adds. On iOS 17–25 the property does not exist, so only the edge pan is guarded and the
///   content-area behavior is simply absent, as it is natively on those versions.
///
/// The coordinator becomes each recognizer's `delegate` (a public, settable property) and answers every callback
/// itself. UIKit's original delegate is neither kept nor called. The pop transition itself is still UIKit's
/// interactive one, since the recognizers stay UIKit's. Default deny: a top screen without a live probe, a root
/// screen, or a transition already running never starts a swipe.
@MainActor
final class InteractivePopCoordinator: NSObject, UIGestureRecognizerDelegate {
    private static var key: UInt8 = 0

    private weak var navigationController: UINavigationController?
    private let probes = NSMapTable<UIViewController, ProbeView>.weakToWeakObjects()

    static func installed(on nav: UINavigationController) -> InteractivePopCoordinator {
        let coordinator: InteractivePopCoordinator
        // Public Objective-C runtime API: ties the coordinator's lifetime to this navigation controller.
        if let existing = objc_getAssociatedObject(nav, &key) as? InteractivePopCoordinator {
            coordinator = existing
        } else {
            coordinator = InteractivePopCoordinator(nav)
            objc_setAssociatedObject(nav, &key, coordinator, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        }
        coordinator.attach()
        return coordinator
    }

    private init(_ nav: UINavigationController) {
        navigationController = nav
        super.init()
    }

    private var edgeRecognizer: UIGestureRecognizer? { navigationController?.interactivePopGestureRecognizer }

    /// iOS 26+ only; nil on earlier versions (the API does not exist there).
    private var contentRecognizer: UIGestureRecognizer? {
        if #available(iOS 26.0, *) { return navigationController?.interactiveContentPopGestureRecognizer }
        return nil
    }

    private var popRecognizers: [UIGestureRecognizer] { [edgeRecognizer, contentRecognizer].compactMap { $0 } }

    /// (Re)claims the delegate slot of each pop recognizer if it was replaced.
    private func attach() {
        for g in popRecognizers where g.delegate !== self { g.delegate = self }
    }

    func register(owner: UIViewController, probe: ProbeView) {
        probes.setObject(probe, forKey: owner)
    }

    /// Pure decision, separated for tests.
    nonisolated static func shouldBegin(stackDepth: Int, transitioning: Bool, topHasProbe: Bool, probeAllows: Bool) -> Bool {
        stackDepth > 1 && !transitioning && topHasProbe && probeAllows
    }

    /// The content pan only means "back" when it moves mostly horizontally toward the trailing edge.
    nonisolated static func isBackDirection(velocity: CGPoint, rightToLeft: Bool) -> Bool {
        let forward = rightToLeft ? -velocity.x : velocity.x
        return forward > 0 && abs(velocity.x) > abs(velocity.y)
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let nav = navigationController, popRecognizers.contains(where: { $0 === gestureRecognizer }) else { return false }
        if gestureRecognizer === contentRecognizer, let pan = gestureRecognizer as? UIPanGestureRecognizer {
            let rtl = nav.view.effectiveUserInterfaceLayoutDirection == .rightToLeft
            guard Self.isBackDirection(velocity: pan.velocity(in: pan.view), rightToLeft: rtl) else { return false }
        }
        let probe = nav.topViewController.flatMap { probes.object(forKey: $0) }
        if gestureRecognizer === contentRecognizer, probe?.allowsContentSwipe != true { return false }
        let allows = probe.map { $0.window != nil && $0.allows() } ?? false
        return Self.shouldBegin(stackDepth: nav.viewControllers.count,
                                transitioning: nav.transitionCoordinator != nil,
                                topHasProbe: probe != nil,
                                probeAllows: allows)
    }

    /// Touches are always delivered; the decision is made once, in `gestureRecognizerShouldBegin`.
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool { true }

    /// A back swipe never runs together with another gesture (scrolling, a control drag).
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        false
    }
}

// MARK: Route rules

/// What the visible back control on an onboarding step does. Mirrors `AppModel.onboardingBack()`.
enum OnboardingBackDecision: Equatable {
    /// Back is intentionally inert here (03 after a saved profile; 02 for a signed-in user without a profile).
    case stay
    /// Remove the top step; the step underneath is a real screen.
    case pop
    /// Leave onboarding to another route. Never a swipe: the stack root underneath is a blank placeholder.
    case exit(AppRoute)
}

extension AppModel {
    nonisolated static func onboardingBackDecision(path: [OnboardingStep], profileOnly: Bool, hasMerchant: Bool) -> OnboardingBackDecision {
        // Signed in without a profile, at the root (02): Welcome would show a signed-in user the sign-in options.
        // Stay; leaving is the explicit "Cambiar cuenta" (signs out).
        if path.count <= 1, profileOnly, path.first == .business { return .stay }
        if path.count <= 1 { return .exit(hasMerchant ? .main : .welcome) }
        return .pop
    }

    var onboardingBackDecision: OnboardingBackDecision {
        Self.onboardingBackDecision(path: onboardingPath, profileOnly: profileOnly, hasMerchant: merchant != nil)
    }

    /// Edge swipe on onboarding `step`: only while it is the top step and its back is a plain one-step pop.
    /// Steps whose back does something else (09 "Confirma tu correo" returns to a fresh login; submitted 06/07 and
    /// notifications have no back) opt out in their header.
    func onboardingSwipeAllowed(for step: OnboardingStep) -> Bool {
        onboardingPath.last == step && onboardingBackDecision == .pop
    }
}

extension AppModel {
    /// Edge swipe on a main destination: only on top, and only where the header's back is one pop
    /// (Cobro rápido and Acceso rápido go back with `removeAll`, which is one pop only from the first level).
    func mainSwipeAllowed(for destination: MainDestination) -> Bool {
        Self.mainSwipeAllowed(path: mainPath, destination: destination)
    }

    nonisolated static func mainSwipeAllowed(path: [MainDestination], destination: MainDestination) -> Bool {
        guard path.last == destination else { return false }
        switch destination {
        case .productEditor, .categoryDetail, .newProduct: return true
        case .quickCharge, .quickAccess: return path.count == 1
        }
    }
}

/// Per-screen swipe rules for screens whose drafts live in view state. The visible back control is unaffected:
/// it is an explicit choice, while an edge swipe can be accidental mid-edit.
enum SwipeBackRule {
    /// Product editor: never mid-save, never with unsaved edits, never after a save whose photo step failed.
    static func productEditor(saving: Bool, dirty: Bool, photoPending: Bool) -> Bool {
        !saving && !dirty && !photoPending
    }

    /// Cobro rápido: never while the QR is being created, never with an amount or concept typed.
    static func quickCharge(creating: Bool, amountCents: Int, concept: String) -> Bool {
        !creating && amountCents == 0 && concept.trimmingCharacters(in: .whitespaces).isEmpty
    }

    /// Acceso rápido picker: never mid-save, never with an unsaved selection.
    static func quickAccess(saving: Bool, selectedCount: Int) -> Bool {
        !saving && selectedCount == 0
    }
}
