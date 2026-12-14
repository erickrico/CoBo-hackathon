import SwiftUI

// Tokens from design/ios-spec.md §1 (extracted from Paper get_jsx). Light mode only.
extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255,
                  blue: Double(hex & 0xFF) / 255, opacity: alpha)
    }
}

extension Color {
    /// Light/dark pair resolved by the current trait collection (system, or the in-app Apariencia override).
    init(light: UInt32, dark: UInt32) {
        self.init(uiColor: UIColor { traits in
            let v = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255,
                           blue: CGFloat(v & 0xFF) / 255, alpha: 1)
        })
    }
}

/// Semantic tokens. Light values are the shipped Paper values (p-4-2, p-7-2, p-8-0), unchanged.
/// Dark values: Paper p-9-0 "Dark mode" (palette handoff from the dark-mode author).
enum CB {
    // Colors
    static let bg = Color(light: 0xFFFFFF, dark: 0x0C0C0D)
    /// Sheets, cards and other raised white surfaces.
    static let raised = Color(light: 0xFFFFFF, dark: 0x242426)
    static let ink = Color(light: 0x000000, dark: 0xF2F2F2)
    static let inkStrong = Color(light: 0x111111, dark: 0xF2F2F2)
    /// Text/glyphs drawn on `inkStrong` fills (primary CTA, selected chip, count badge).
    static let onPrimary = Color(light: 0xFFFFFF, dark: 0x111111)
    static let textSecondary = Color(light: 0x777777, dark: 0xA3A3A8)
    static let textTertiary = Color(light: 0x888888, dark: 0x8C8C91)
    static let textMuted = Color(light: 0x666666, dark: 0xA3A3A8)
    static let iconProduct = Color(light: 0x555555, dark: 0xC7C7CC)
    static let fieldFill = Color(light: 0xF7F7F7, dark: 0x1C1C1E)
    static let surface = Color(light: 0xF6F6F6, dark: 0x1C1C1E)
    static let segmentTrack = Color(light: 0xF3F3F3, dark: 0x1C1C1E)
    static let segmentThumb = Color(light: 0xFFFFFF, dark: 0x3A3A3D)
    static let tabBar = Color(light: 0xF5F5F5, dark: 0x141415)
    /// Top hairline of the tab bar: dark only (light keeps the shipped borderless bar).
    static let tabBarHairline = Color(uiColor: UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 0x2A / 255, green: 0x2A / 255, blue: 0x2D / 255, alpha: 1) : .clear })
    static let divider = Color(light: 0xEEEEEE, dark: 0x2A2A2D)
    static let line = Color(light: 0xE5E5E5, dark: 0x2A2A2D)
    static let outline = Color(light: 0xDDDDDD, dark: 0x3A3A3D)
    static let reminderBorder = Color(light: 0xE6E6E6, dark: 0x2A2A2D)
    static let checkboxBorder = Color(light: 0xCCCCCC, dark: 0x5A5A5F)
    static let disabled = Color(light: 0xBBBBBB, dark: 0x5A5A5F)
    static let keyBorder = Color(light: 0xF2F2F2, dark: 0x232326)
    static let lockedIcon = Color(light: 0x999999, dark: 0x7C7C82)
    /// Toggle knob (white in light; light gray in dark so it reads on both tracks).
    static let knob = Color(light: 0xFFFFFF, dark: 0xF2F2F2)
    static let pendingBg = Color(light: 0xFFF6E5, dark: 0x2E2610)
    static let pendingInk = Color(light: 0x866323, dark: 0xF0C062)
    static let chipPendingBg = Color(light: 0xFFF4DE, dark: 0x2E2610)
    static let chipPendingInk = Color(light: 0x8B651B, dark: 0xF0C062)
    static let chipPaidBg = Color(light: 0xEEF5EF, dark: 0x0F2A1B)
    static let chipPaidInk = Color(light: 0x3D6A47, dark: 0x5FD08B)
    /// Approved (coordinator): inline error text and OTP error border only.
    static let error = Color(light: 0xB3261E, dark: 0xFF7A6E)
    /// v2 banner/notes (Paper p-7-2): #737373 secondary text, #FDECEA error banner, #DADADA Google outline, #080808 Apple.
    static let textBanner = Color(light: 0x737373, dark: 0xA3A3A8)
    static let errorBg = Color(light: 0xFDECEA, dark: 0x3A1A17)
    static let socialOutline = Color(light: 0xDADADA, dark: 0x3A3A3D)
    static let appleBlack = Color(hex: 0x080808)
    static let benefitCircle = Color(light: 0xF5F5F5, dark: 0x1C1C1E)
    /// DEMO / DEMO NUBE / SANDBOX tag (dark: neutral, not status-colored).
    static let demoTagBg = Color(light: 0xFFF6E5, dark: 0x2A2A2D)
    static let demoTagInk = Color(light: 0x866323, dark: 0xC7C7CC)
    /// Talavera accent (owner-approved Option A, Paper p-B-0 row A). Restrained: selection (selected choices,
    /// segment, active tab, toggles), links, and data/feedback highlights. Primary CTAs stay ink; status
    /// colors, the QR panel and the Google button never use it. 7.45:1 on white, 8.29:1 on #0C0C0D.
    static let accent = Color(light: 0x2447C9, dark: 0x8EA4FF)
    /// Text/glyphs on an `accent` fill (white 7.45:1 in light, near-black 8.29:1 in dark).
    static let onAccent = Color(light: 0xFFFFFF, dark: 0x0C0C0D)
    /// Pressed selected choice (onAccent stays ≥ 4.5:1: white 10.3:1 on #1B3699, #0C0C0D 11.3:1 on #B4C3FF).
    static let accentPressed = Color(light: 0x1B3699, dark: 0xB4C3FF)
    /// The QR panel never inverts: black modules on white in every appearance.
    static let qrPanel = Color.white

    static let gutter: CGFloat = 20
}

// MARK: Typography (Inter, Dynamic Type aware via relativeTo)

enum InterWeight: String { case regular = "Inter-Regular", medium = "Inter-Medium", semibold = "Inter-SemiBold" }

struct TypeToken {
    let size: CGFloat
    let lineHeight: CGFloat
    let weight: InterWeight
    let trackingEm: CGFloat
    let relativeTo: Font.TextStyle

    var font: Font { .custom(weight.rawValue, size: size, relativeTo: relativeTo) }
    var tracking: CGFloat { trackingEm * size }

    static let amountKeypad = TypeToken(size: 80, lineHeight: 96, weight: .regular, trackingEm: -0.055, relativeTo: .largeTitle)
    static let amountHero = TypeToken(size: 64, lineHeight: 76, weight: .regular, trackingEm: -0.05, relativeTo: .largeTitle)
    static let statTotal = TypeToken(size: 38, lineHeight: 44, weight: .medium, trackingEm: -0.05, relativeTo: .largeTitle)
    static let titleXL = TypeToken(size: 34, lineHeight: 40, weight: .medium, trackingEm: -0.05, relativeTo: .largeTitle)
    static let titleL = TypeToken(size: 32, lineHeight: 38, weight: .medium, trackingEm: -0.05, relativeTo: .largeTitle)
    static let titleM = TypeToken(size: 30, lineHeight: 38, weight: .medium, trackingEm: -0.04, relativeTo: .title)
    static let titleS = TypeToken(size: 25, lineHeight: 30, weight: .medium, trackingEm: -0.04, relativeTo: .title2)
    static let otpDigit = TypeToken(size: 26, lineHeight: 32, weight: .medium, trackingEm: 0, relativeTo: .title2)
    static let keypadDigit = TypeToken(size: 24, lineHeight: 30, weight: .medium, trackingEm: 0, relativeTo: .title2)
    static let phoneLarge = TypeToken(size: 20, lineHeight: 24, weight: .regular, trackingEm: 0, relativeTo: .title3)
    static let navTitle = TypeToken(size: 18, lineHeight: 22, weight: .medium, trackingEm: 0, relativeTo: .headline)
    static let navTitleSub = TypeToken(size: 17, lineHeight: 22, weight: .medium, trackingEm: 0, relativeTo: .headline)
    static let section = TypeToken(size: 17, lineHeight: 22, weight: .medium, trackingEm: 0, relativeTo: .headline)
    static let input = TypeToken(size: 17, lineHeight: 22, weight: .regular, trackingEm: 0, relativeTo: .body)
    static let button = TypeToken(size: 16, lineHeight: 20, weight: .medium, trackingEm: 0, relativeTo: .body)
    static let buttonRegular = TypeToken(size: 16, lineHeight: 20, weight: .regular, trackingEm: 0, relativeTo: .body)
    static let cardTitle = TypeToken(size: 16, lineHeight: 20, weight: .medium, trackingEm: 0, relativeTo: .body)
    static let subtitle = TypeToken(size: 15, lineHeight: 22, weight: .regular, trackingEm: 0, relativeTo: .subheadline)
    static let rowTitle = TypeToken(size: 15, lineHeight: 18, weight: .medium, trackingEm: 0, relativeTo: .subheadline)
    static let rowValue = TypeToken(size: 15, lineHeight: 21, weight: .regular, trackingEm: 0, relativeTo: .subheadline)
    static let body = TypeToken(size: 14, lineHeight: 18, weight: .regular, trackingEm: 0, relativeTo: .callout)
    static let bodyMedium = TypeToken(size: 14, lineHeight: 18, weight: .medium, trackingEm: 0, relativeTo: .callout)
    static let bodyLong = TypeToken(size: 14, lineHeight: 21, weight: .regular, trackingEm: 0, relativeTo: .callout)
    static let label = TypeToken(size: 13, lineHeight: 16, weight: .regular, trackingEm: 0, relativeTo: .footnote)
    static let fine = TypeToken(size: 13, lineHeight: 19, weight: .regular, trackingEm: 0, relativeTo: .footnote)
    static let tileName = TypeToken(size: 13, lineHeight: 16, weight: .medium, trackingEm: 0, relativeTo: .footnote)
    static let caption = TypeToken(size: 12, lineHeight: 16, weight: .regular, trackingEm: 0, relativeTo: .caption)
    static let captionMedium = TypeToken(size: 12, lineHeight: 16, weight: .medium, trackingEm: 0, relativeTo: .caption)
    static let captionLong = TypeToken(size: 12, lineHeight: 18, weight: .regular, trackingEm: 0, relativeTo: .caption)
    static let chip = TypeToken(size: 11, lineHeight: 14, weight: .regular, trackingEm: 0, relativeTo: .caption2)
    // Onboarding v2 (Paper p-7-2)
    static let benefitTitle = TypeToken(size: 16, lineHeight: 22, weight: .medium, trackingEm: 0, relativeTo: .body)
    static let note = TypeToken(size: 14, lineHeight: 20, weight: .regular, trackingEm: 0, relativeTo: .callout)
    static let noteStrong = TypeToken(size: 14, lineHeight: 20, weight: .medium, trackingEm: 0, relativeTo: .callout)
    static let bannerTitle = TypeToken(size: 15, lineHeight: 21, weight: .medium, trackingEm: 0, relativeTo: .subheadline)
    static let bannerAction = TypeToken(size: 14, lineHeight: 22, weight: .medium, trackingEm: 0, relativeTo: .callout)
    static let linkStrong = TypeToken(size: 14, lineHeight: 18, weight: .medium, trackingEm: 0, relativeTo: .callout)
    static let step = TypeToken(size: 16, lineHeight: 23, weight: .regular, trackingEm: 0, relativeTo: .body)
    static let legalHint = TypeToken(size: 13, lineHeight: 20, weight: .regular, trackingEm: 0, relativeTo: .footnote)
    static let demoTag = TypeToken(size: 11, lineHeight: 14, weight: .medium, trackingEm: 0.04, relativeTo: .caption2)
}

extension View {
    /// Applies an Inter token: font, tracking and Paper's fixed line height.
    func type(_ t: TypeToken, _ color: Color = CB.ink) -> some View {
        modifier(TypeModifier(token: t, color: color))
    }
}

private struct TypeModifier: ViewModifier {
    let token: TypeToken
    let color: Color
    func body(content: Content) -> some View {
        let natural = UIFont(name: token.weight.rawValue, size: token.size)?.lineHeight ?? token.size * 1.21
        content
            .font(token.font)
            .tracking(token.tracking)
            .lineSpacing(max(0, token.lineHeight - natural))
            .foregroundStyle(color)
    }
}

// MARK: Icons

struct Glyph: View {
    let name: String
    var size: CGFloat = 24
    var color: Color = CB.inkStrong
    var body: some View {
        Image(name)
            .renderingMode(.template)
            .resizable()
            .interpolation(.high)
            .scaledToFit()
            .frame(width: size, height: size)
            .foregroundStyle(color)
            .accessibilityHidden(true)
    }
}
