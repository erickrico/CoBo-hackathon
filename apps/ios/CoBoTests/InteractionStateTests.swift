import XCTest
import SwiftUI
import UIKit
@testable import CoBo

/// Resolved 0xRRGGBB of a (possibly adaptive) color in one appearance; nil for transparent.
func rgb(_ color: Color?, _ style: UIUserInterfaceStyle = .light) -> UInt32? {
    guard let color else { return nil }
    let ui = UIColor(color).resolvedColor(with: UITraitCollection(userInterfaceStyle: style))
    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
    ui.getRed(&r, green: &g, blue: &b, alpha: &a)
    if a < 0.01 { return nil }
    return (UInt32((r * 255).rounded()) << 16) | (UInt32((g * 255).rounded()) << 8) | UInt32((b * 255).rounded())
}

/// Paper p-8-0 (7BN-0 / 7DH-0 / 7DI-0 / 7HH-0): one fill table for every control state.
final class InteractionStateTests: XCTestCase {
    private func look(_ role: ControlRole, _ phase: ControlPhase, _ style: UIUserInterfaceStyle = .light)
        -> (fill: UInt32?, border: UInt32?, ink: UInt32?) {
        let a = ControlAppearance.resolve(role, phase)
        return (rgb(a.fill, style), rgb(a.border, style), rgb(a.ink, style))
    }

    func testPrimaryStates() {
        XCTAssertEqual(look(.primary, .normal).fill, 0x111111)
        XCTAssertEqual(look(.primary, .pressed).fill, 0x333333)
        // Loading keeps the default fill (never an unexplained gray button).
        XCTAssertEqual(look(.primary, .loading).fill, 0x111111)
        XCTAssertEqual(look(.primary, .loading).ink, 0xFFFFFF)
        XCTAssertEqual(look(.primary, .disabled).fill, 0xE7E7E7)
        XCTAssertEqual(look(.primary, .disabled).ink, 0x666666)
    }

    func testSecondaryStates() {
        XCTAssertTrue(look(.secondary, .normal) == (0xFFFFFF, 0xD6D6D6, 0x111111))
        XCTAssertTrue(look(.secondary, .pressed) == (0xE7E7E7, 0xBDBDBD, 0x111111))
        XCTAssertTrue(look(.secondary, .loading) == (0xF5F5F5, 0xD6D6D6, 0x111111))
        XCTAssertTrue(look(.secondary, .disabled) == (0xF5F5F5, 0xE7E7E7, 0x666666))
    }

    func testTextIconAndKeyPressedFills() {
        XCTAssertNil(look(.text, .normal).fill)
        XCTAssertEqual(look(.text, .pressed).fill, 0xE7E7E7)
        XCTAssertEqual(look(.text, .disabled).ink, 0x666666)
        XCTAssertEqual(look(.icon, .normal).fill, 0xF5F5F5)
        XCTAssertEqual(look(.icon, .pressed).fill, 0xD6D6D6)
        XCTAssertEqual(look(.icon, .disabled).ink, 0x888888)
        XCTAssertEqual(rgb(ControlAppearance.resolve(.icon, .normal, base: CB.fieldFill).fill), 0xF7F7F7)
        XCTAssertEqual(look(.key, .pressed).fill, 0xD6D6D6)
        XCTAssertEqual(look(.key, .normal).border, 0xF2F2F2)
        XCTAssertEqual(look(.tile, .pressed).fill, 0xE7E7E7)
    }

    func testChoiceSelectedIsAStateAndPressedIsAMoment() {
        XCTAssertEqual(look(.choice(selected: false), .normal).fill, 0xF5F5F5)
        XCTAssertEqual(look(.choice(selected: false), .pressed).fill, 0xE7E7E7)
        // Talavera accent (Option A): selected choice = cobalt fill + white label; pressed darkens.
        XCTAssertTrue(look(.choice(selected: true), .normal) == (0x2447C9, nil, 0xFFFFFF))
        XCTAssertEqual(look(.choice(selected: true), .pressed).fill, 0x1B3699)
    }

    /// Paper p-9-0 dark values; every pressed/disabled state stays distinct from its default.
    func testDarkStates() {
        XCTAssertTrue(look(.primary, .normal, .dark) == (0xF2F2F2, nil, 0x111111))
        XCTAssertEqual(look(.primary, .pressed, .dark).fill, 0xCFCFD2)
        XCTAssertTrue(look(.primary, .disabled, .dark) == (0x2A2A2D, nil, 0x939398))
        // Google (Paper D01): unchanged 7BN secondary in light; light-filled with a dark label in dark.
        XCTAssertTrue(look(.google, .normal) == (0xFFFFFF, 0xD6D6D6, 0x111111))
        XCTAssertTrue(look(.google, .pressed) == (0xE7E7E7, 0xBDBDBD, 0x111111))
        XCTAssertTrue(look(.google, .normal, .dark) == (0xF2F2F2, 0xF2F2F2, 0x111111))
        XCTAssertEqual(look(.google, .pressed, .dark).fill, 0xCFCFD2)
        XCTAssertEqual(look(.google, .loading, .dark).fill, 0xF2F2F2)
        XCTAssertTrue(look(.google, .disabled, .dark) == (0x2A2A2D, 0x2A2A2D, 0x939398))
        XCTAssertTrue(look(.secondary, .normal, .dark) == (0x1C1C1E, 0x3A3A3D, 0xF2F2F2))
        XCTAssertTrue(look(.secondary, .pressed, .dark) == (0x2E2E31, 0x4A4A4E, 0xF2F2F2))
        XCTAssertTrue(look(.key, .normal, .dark) == (0x1C1C1E, 0x232326, 0xF2F2F2))
        XCTAssertEqual(look(.key, .pressed, .dark).fill, 0x3A3A3D)
        XCTAssertEqual(look(.icon, .pressed, .dark).fill, 0x3A3A3D)
        XCTAssertEqual(look(.text, .pressed, .dark).fill, 0x2E2E31)
        XCTAssertTrue(look(.choice(selected: true), .normal, .dark) == (0x8EA4FF, nil, 0x0C0C0D))
        for role in [ControlRole.primary, .secondary, .google, .text, .icon, .key, .tile, .choice(selected: false), .choice(selected: true)] {
            XCTAssertNotEqual(look(role, .pressed, .dark).fill, look(role, .normal, .dark).fill, "\(role)")
        }
        XCTAssertEqual(rgb(CB.bg, .dark), 0x0C0C0D)
        XCTAssertEqual(rgb(CB.bg, .light), 0xFFFFFF)
        XCTAssertEqual(rgb(CB.qrPanel, .dark), 0xFFFFFF) // the QR never inverts
    }

    /// Option A (Paper p-B-0 row A): accent tokens, contrast, and what must never change.
    func testTalaveraAccentTokensAndContrast() {
        func lum(_ v: UInt32) -> Double {
            let c = [Double((v >> 16) & 0xFF), Double((v >> 8) & 0xFF), Double(v & 0xFF)].map { $0 / 255 }
                .map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
            return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
        }
        func ratio(_ a: Color, _ b: Color, _ style: UIUserInterfaceStyle) -> Double {
            let x = lum(rgb(a, style)!), y = lum(rgb(b, style)!)
            return (max(x, y) + 0.05) / (min(x, y) + 0.05)
        }
        XCTAssertEqual(rgb(CB.accent, .light), 0x2447C9)
        XCTAssertEqual(rgb(CB.accent, .dark), 0x8EA4FF)
        for style in [UIUserInterfaceStyle.light, .dark] {
            // Accent as text: page, raised, surface, tab bar, segment thumb.
            for bg in [CB.bg, CB.raised, CB.surface, CB.soft, CB.tabBar, CB.segmentThumb] {
                XCTAssertGreaterThanOrEqual(ratio(CB.accent, bg, style), 4.5, "accent on bg \(style.rawValue)")
            }
            XCTAssertGreaterThanOrEqual(ratio(CB.onAccent, CB.accent, style), 4.5)
            XCTAssertGreaterThanOrEqual(ratio(CB.onAccent, CB.accentPressed, style), 4.5)
        }
        // Accent icon control (active filter) keeps its colour family when pressed; neutral icons unchanged.
        XCTAssertEqual(rgb(ControlAppearance.resolve(.icon, .pressed, base: CB.accent).fill, .light), 0x1B3699)
        XCTAssertEqual(rgb(ControlAppearance.resolve(.icon, .pressed, base: CB.accent).fill, .dark), 0xB4C3FF)
        XCTAssertEqual(rgb(ControlAppearance.resolve(.icon, .pressed).fill, .light), 0xD6D6D6)
        // Paid check is the accent and stays legible over the passing sweep tone.
        XCTAssertEqual(rgb(PaidMotionPalette.check, .light), 0x2447C9)
        XCTAssertEqual(rgb(PaidMotionPalette.check, .dark), 0x8EA4FF)
        for style in [UIUserInterfaceStyle.light, .dark] {
            XCTAssertGreaterThanOrEqual(ratio(PaidMotionPalette.check, PaidMotionPalette.sweep, style), 4.5)
            XCTAssertGreaterThanOrEqual(ratio(PaidMotionPalette.check, PaidMotionPalette.page, style), 4.5)
        }
        // Restraint: primary CTAs stay ink; status, QR and Google never take the accent.
        XCTAssertEqual(look(.primary, .normal).fill, 0x111111)
        XCTAssertEqual(look(.primary, .normal, .dark).fill, 0xF2F2F2)
        XCTAssertEqual(look(.google, .normal).ink, 0x111111)
        XCTAssertEqual(rgb(CB.chipPaidInk, .light), 0x3D6A47)
        XCTAssertEqual(rgb(CB.chipPendingInk, .light), 0x8B651B)
        XCTAssertEqual(rgb(CB.error, .light), 0xB3261E)
        XCTAssertEqual(rgb(CB.qrPanel, .dark), 0xFFFFFF)
    }

    func testPhasePrecedence() {
        // Loading wins: repeat taps are ignored, the control keeps its working look.
        XCTAssertEqual(ControlAppearance.phase(pressed: true, enabled: false, loading: true), .loading)
        XCTAssertEqual(ControlAppearance.phase(pressed: true, enabled: true, loading: true), .loading)
        // Disabled never shows a pressed response.
        XCTAssertEqual(ControlAppearance.phase(pressed: true, enabled: false, loading: false), .disabled)
        XCTAssertEqual(ControlAppearance.phase(pressed: true, enabled: true, loading: false), .pressed)
        XCTAssertEqual(ControlAppearance.phase(pressed: false, enabled: true, loading: false), .normal)
    }

    func testDisabledContrastMeetsAA() {
        // #666666 on #E7E7E7 (disabled primary) and on white (disabled text) stay readable (≥ 4.5:1).
        func luminance(_ v: UInt32) -> Double {
            func c(_ x: UInt32) -> Double { let s = Double(x) / 255; return s <= 0.03928 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4) }
            return 0.2126 * c((v >> 16) & 0xFF) + 0.7152 * c((v >> 8) & 0xFF) + 0.0722 * c(v & 0xFF)
        }
        func ratio(_ a: UInt32, _ b: UInt32) -> Double {
            let (l1, l2) = (luminance(a), luminance(b)); return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
        }
        XCTAssertGreaterThanOrEqual(ratio(0x666666, 0xE7E7E7), 4.5)
        XCTAssertGreaterThanOrEqual(ratio(0x666666, 0xFFFFFF), 4.5)
        XCTAssertGreaterThanOrEqual(ratio(0x111111, 0xFFFFFF), 3) // consent checkbox stroke (non-text ≥ 3:1)
        // Dark: text tokens on bg and surfaces.
        XCTAssertGreaterThanOrEqual(ratio(0xF2F2F2, 0x0C0C0D), 4.5)
        XCTAssertGreaterThanOrEqual(ratio(0xA3A3A8, 0x1C1C1E), 4.5)
        XCTAssertGreaterThanOrEqual(ratio(0x111111, 0xF2F2F2), 4.5) // label on dark primary
        XCTAssertGreaterThanOrEqual(ratio(0xFF7A6E, 0x0C0C0D), 4.5) // error text
        XCTAssertGreaterThanOrEqual(ratio(0x939398, 0x2A2A2D), 4.5) // dark disabled label (review T4)
    }

    func testDecimalKeyIsRejectedAfterADecimal() {
        var e = AmountEntry()
        XCTAssertTrue(e.press("1"))
        XCTAssertTrue(e.press("."))
        XCTAssertTrue(e.text.contains(".")) // the keypad disables "." from here (Paper 7DH)
        XCTAssertFalse(e.press("."))
    }
}

final class AppearanceSettingTests: XCTestCase {
    func testDefaultsToSystemAndPersists() {
        let defaults = UserDefaults(suiteName: "cobo.appearance.tests")!
        defaults.removePersistentDomain(forName: "cobo.appearance.tests")
        XCTAssertEqual(AppearanceSetting.stored(defaults), .system)
        defaults.set("dark", forKey: AppearanceSetting.storageKey)
        XCTAssertEqual(AppearanceSetting.stored(defaults), .dark)
        defaults.set("sepia", forKey: AppearanceSetting.storageKey) // unknown → Sistema
        XCTAssertEqual(AppearanceSetting.stored(defaults), .system)
    }

    func testInterfaceStyles() {
        XCTAssertEqual(AppearanceSetting.system.interfaceStyle, .unspecified)
        XCTAssertEqual(AppearanceSetting.light.interfaceStyle, .light)
        XCTAssertEqual(AppearanceSetting.dark.interfaceStyle, .dark)
        XCTAssertEqual(AppearanceSetting.allCases.map(\.label), ["Sistema", "Claro", "Oscuro"])
    }

    func testAppNoLongerForcesLight() {
        XCTAssertNil(Bundle.main.object(forInfoDictionaryKey: "UIUserInterfaceStyle"))
    }
}

/// Product editor / Acceso rápido: an async save never pops a screen the user already left (nav diagnosis P0).
final class NavigationPopTests: XCTestCase {
    func testPopsOnlyWhenEditorIsOnTop() {
        let editor = MainDestination.productEditor("p1")
        XCTAssertEqual(MainDestination.popping(editor, from: [.quickAccess, editor]), [.quickAccess])
        XCTAssertEqual(MainDestination.popping(.productEditor(nil), from: [.productEditor(nil)]), [])
    }

    func testUserAlreadyLeftIsANoOp() {
        let editor = MainDestination.productEditor("p1")
        XCTAssertEqual(MainDestination.popping(editor, from: []), [])                       // was a removeLast() crash
        XCTAssertEqual(MainDestination.popping(editor, from: [.quickAccess]), [.quickAccess]) // never pops the picker
        XCTAssertEqual(MainDestination.popping(editor, from: [.productEditor("p2")]), [.productEditor("p2")])
    }
}
