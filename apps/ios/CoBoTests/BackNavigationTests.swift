import XCTest
import SwiftUI
import UIKit
@testable import CoBo

// Guarded swipe-back (Navigation/BackNavigation.swift): route rules, per-screen draft rules, and the UIKit bridge on
// a real UINavigationController with hidden bars, as the app uses it.

final class OnboardingBackDecisionTests: XCTestCase {
    private func decide(_ path: [OnboardingStep], profileOnly: Bool = false, merchant: Bool = false) -> OnboardingBackDecision {
        AppModel.onboardingBackDecision(path: path, profileOnly: profileOnly, hasMerchant: merchant)
    }

    func testRootStepExitsInsteadOfPoppingOntoTheBlankRoot() {
        XCTAssertEqual(decide([.login]), .exit(.welcome))
        XCTAssertEqual(decide([.signupDetails]), .exit(.welcome))
        XCTAssertEqual(decide([.accountExists(.google, maskedEmail: nil)]), .exit(.welcome))
        // Activation opened from Caja: back returns to Caja, not to an empty stack.
        XCTAssertEqual(decide([.bankAccount], merchant: true), .exit(.main))
        XCTAssertEqual(decide([.existingPeyAccount], merchant: true), .exit(.main))
        XCTAssertEqual(decide([]), .exit(.welcome))
    }

    func testDeeperStepsPopOneLevel() {
        XCTAssertEqual(decide([.login, .forgotPassword]), .pop)
        XCTAssertEqual(decide([.login, .forgotPassword, .resetPassword]), .pop)
        XCTAssertEqual(decide([.bankAccount, .review], merchant: true), .pop)
        XCTAssertEqual(decide([.signupDetails, .business]), .pop)
    }

    func testGuardedStepsStay() {
        XCTAssertEqual(decide([.business], profileOnly: true), .stay, "02 for a signed-in user must not show Welcome")
    }

    @MainActor func testSwipeOnlyForTheTopStepAndOnlyWhenBackIsAPop() {
        let app = AppModel(setup: .demo(DemoService()), haptics: RecordingHaptics(),
                           defaults: UserDefaults(suiteName: "cobo.back.\(UUID().uuidString)")!,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        app.onboardingPath = [.login]
        XCTAssertFalse(app.onboardingSwipeAllowed(for: .login), "root: back is a route change, never a swipe")
        app.onboardingPath = [.login, .forgotPassword]
        XCTAssertTrue(app.onboardingSwipeAllowed(for: .forgotPassword))
        XCTAssertFalse(app.onboardingSwipeAllowed(for: .login), "a step below the top never decides")
        app.onboardingPath = [.bankAccount, .review, .pendingActivation]
        // 06 hides back in its header; the route rule alone would pop, the header disables it (see bridge tests).
        XCTAssertTrue(app.onboardingSwipeAllowed(for: .pendingActivation))
        app.onboardingPath = [.bankAccount]
        XCTAssertFalse(app.onboardingSwipeAllowed(for: .bankAccount), "05 as the first-run root is never a swipe")
    }

    @MainActor func testVisibleBackFollowsTheSameDecision() {
        let app = AppModel(setup: .demo(DemoService()), haptics: RecordingHaptics(),
                           defaults: UserDefaults(suiteName: "cobo.back.\(UUID().uuidString)")!,
                           photoCache: ProductPhotoCache(diskRoot: nil))
        app.route = .onboarding
        app.onboardingPath = [.login, .forgotPassword]
        app.onboardingBack()
        XCTAssertEqual(app.onboardingPath, [.login])
        app.onboardingBack()
        XCTAssertEqual(app.onboardingPath, [])
        XCTAssertEqual(app.route, .welcome)
        app.route = .onboarding
        app.onboardingPath = [.business]
        app.profileOnly = true
        app.onboardingBack()
        XCTAssertEqual(app.onboardingPath, [.business], "02a for a signed-in user stays (Cambiar cuenta signs out)")
    }
}

final class MainSwipeRuleTests: XCTestCase {
    func testMainDestinations() {
        XCTAssertTrue(AppModel.mainSwipeAllowed(path: [.quickCharge], destination: .quickCharge))
        XCTAssertTrue(AppModel.mainSwipeAllowed(path: [.quickAccess], destination: .quickAccess))
        XCTAssertTrue(AppModel.mainSwipeAllowed(path: [.productEditor(nil)], destination: .productEditor(nil)))
        XCTAssertTrue(AppModel.mainSwipeAllowed(path: [.quickAccess, .productEditor("p1")], destination: .productEditor("p1")))
        // Not on top: the screen underneath never answers for the top one.
        XCTAssertFalse(AppModel.mainSwipeAllowed(path: [.quickAccess, .productEditor(nil)], destination: .quickAccess))
        // removeAll from a second level would skip a screen: not a swipe.
        XCTAssertFalse(AppModel.mainSwipeAllowed(path: [.quickAccess, .quickCharge], destination: .quickCharge))
        XCTAssertFalse(AppModel.mainSwipeAllowed(path: [], destination: .quickCharge))
    }

    func testDraftAndInFlightRules() {
        XCTAssertTrue(SwipeBackRule.productEditor(saving: false, dirty: false, photoPending: false))
        XCTAssertFalse(SwipeBackRule.productEditor(saving: true, dirty: false, photoPending: false), "async save decides")
        XCTAssertFalse(SwipeBackRule.productEditor(saving: false, dirty: true, photoPending: false), "unsaved edits")
        XCTAssertFalse(SwipeBackRule.productEditor(saving: false, dirty: false, photoPending: true), "saved, photo failed")

        XCTAssertTrue(SwipeBackRule.quickCharge(creating: false, amountCents: 0, concept: "  "))
        XCTAssertFalse(SwipeBackRule.quickCharge(creating: false, amountCents: 18500, concept: ""))
        XCTAssertFalse(SwipeBackRule.quickCharge(creating: false, amountCents: 0, concept: "Tacos"))
        XCTAssertFalse(SwipeBackRule.quickCharge(creating: true, amountCents: 0, concept: ""), "QR being created")

        XCTAssertTrue(SwipeBackRule.quickAccess(saving: false, selectedCount: 0))
        XCTAssertFalse(SwipeBackRule.quickAccess(saving: false, selectedCount: 2))
        XCTAssertFalse(SwipeBackRule.quickAccess(saving: true, selectedCount: 0))
    }

    func testGestureDecisionIsDefaultDeny() {
        XCTAssertTrue(InteractivePopCoordinator.shouldBegin(stackDepth: 2, transitioning: false, topHasProbe: true, probeAllows: true))
        XCTAssertFalse(InteractivePopCoordinator.shouldBegin(stackDepth: 1, transitioning: false, topHasProbe: true, probeAllows: true))
        XCTAssertFalse(InteractivePopCoordinator.shouldBegin(stackDepth: 2, transitioning: true, topHasProbe: true, probeAllows: true))
        XCTAssertFalse(InteractivePopCoordinator.shouldBegin(stackDepth: 2, transitioning: false, topHasProbe: false, probeAllows: true))
        XCTAssertFalse(InteractivePopCoordinator.shouldBegin(stackDepth: 2, transitioning: false, topHasProbe: true, probeAllows: false))
    }
}

/// Stand-in for PushedHeader / OnboardingNav: reports back state into the channel the same way.
private struct FakeHeader: View {
    let enabled: Bool
    let swipe: Bool
    let back: () -> Void
    @Environment(\.backChannel) private var channel
    var body: some View {
        let _ = channel?.update(enabled: enabled, allowsSwipe: swipe, perform: back)
        Text("header")
    }
}

@MainActor
final class InteractivePopBridgeTests: XCTestCase {
    private var window: UIWindow!

    override func tearDown() {
        window?.isHidden = true
        window = nil
        super.tearDown()
    }

    /// Root + one pushed hosting controller, bars hidden like the app.
    private func stack(top: some View) -> UINavigationController {
        let root = UIHostingController(rootView: Text("root"))
        let nav = UINavigationController(rootViewController: root)
        nav.setNavigationBarHidden(true, animated: false)
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        window = UIWindow(windowScene: scene)
        window.rootViewController = nav
        window.makeKeyAndVisible()
        nav.pushViewController(UIHostingController(rootView: top), animated: false)
        pump()
        return nav
    }

    private func pump() {
        for _ in 0..<5 { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
    }

    private func shouldBegin(_ nav: UINavigationController) -> Bool {
        guard let g = nav.interactivePopGestureRecognizer, let d = g.delegate else { return false }
        return d.gestureRecognizerShouldBegin?(g) ?? true
    }

    func testUnguardedScreenIsNotTakenOver() {
        let nav = stack(top: Text("plain"))
        XCTAssertFalse(nav.interactivePopGestureRecognizer?.delegate is InteractivePopCoordinator,
                       "no opt-in: the navigation controller keeps UIKit's own delegate")
    }

    func testGuardedStackDeniesAnUnguardedTop() {
        let nav = stack(top: FakeHeader(enabled: true, swipe: true) {}.guardedBack { true })
        nav.pushViewController(UIHostingController(rootView: Text("unguarded")), animated: false)
        pump()
        XCTAssertFalse(shouldBegin(nav), "default deny for a top screen without a probe")
    }

    func testGuardedScreenSwipesWhenHeaderAndRuleAllow() {
        let nav = stack(top: FakeHeader(enabled: true, swipe: true) {}.guardedBack { true })
        XCTAssertTrue(nav.interactivePopGestureRecognizer?.delegate is InteractivePopCoordinator)
        XCTAssertTrue(shouldBegin(nav))
    }

    func testHeaderDraftRuleBlocks() {
        let nav = stack(top: FakeHeader(enabled: true, swipe: false) {}.guardedBack { true })
        XCTAssertFalse(shouldBegin(nav))
    }

    func testHiddenOrDisabledBackBlocks() {
        let nav = stack(top: FakeHeader(enabled: false, swipe: true) {}.guardedBack { true })
        XCTAssertFalse(shouldBegin(nav), "submitted / saving screens hide or disable back")
    }

    func testRouteRuleBlocksAndIsReadLive() {
        var allowed = false
        let nav = stack(top: FakeHeader(enabled: true, swipe: true) {}.guardedBack { allowed })
        XCTAssertFalse(shouldBegin(nav))
        allowed = true
        XCTAssertTrue(shouldBegin(nav), "decided at touch-down, never a stale snapshot")
    }

    func testRootNeverSwipes() {
        let nav = stack(top: FakeHeader(enabled: true, swipe: true) {}.guardedBack { true })
        nav.popViewController(animated: false)
        pump()
        XCTAssertFalse(shouldBegin(nav))
    }

    func testBothPopRecognizersAreGuardedWithPublicAPIOnly() {
        let nav = stack(top: FakeHeader(enabled: true, swipe: false) {}.guardedBack { true })
        let edge = try! XCTUnwrap(nav.interactivePopGestureRecognizer)
        XCTAssertTrue(edge.delegate is InteractivePopCoordinator)
        XCTAssertFalse(edge.delegate?.gestureRecognizerShouldBegin?(edge) ?? true)
        // Own answers only: nothing is forwarded to (or depends on) UIKit's original delegate.
        XCTAssertEqual(edge.delegate?.gestureRecognizer?(edge, shouldRecognizeSimultaneouslyWith: UIPanGestureRecognizer()), false)
        if #available(iOS 26.0, *) {
            let content = try! XCTUnwrap(nav.interactiveContentPopGestureRecognizer)
            XCTAssertTrue(content.delegate is InteractivePopCoordinator, "iOS 26 content swipe follows the same guard")
            XCTAssertFalse(content.delegate?.gestureRecognizerShouldBegin?(content) ?? true)
        }
    }

    func testContentPanDirection() {
        XCTAssertTrue(InteractivePopCoordinator.isBackDirection(velocity: CGPoint(x: 300, y: 40), rightToLeft: false))
        XCTAssertFalse(InteractivePopCoordinator.isBackDirection(velocity: CGPoint(x: -300, y: 0), rightToLeft: false))
        XCTAssertFalse(InteractivePopCoordinator.isBackDirection(velocity: CGPoint(x: 100, y: 400), rightToLeft: false),
                       "vertical scroll is not back")
        XCTAssertTrue(InteractivePopCoordinator.isBackDirection(velocity: CGPoint(x: -300, y: 0), rightToLeft: true))
    }
}
