#if DEBUG
import SwiftUI

/// DEBUG-only design QA board (`-cobo-demo -cobo-scenario states-gallery [-cobo-gallery controls|commerce]
/// [-cobo-reduce-motion]`). Renders the real shared components in each Paper p-8-0 state; "pressed" is forced through
/// `debugForcePressed`, which only exists in DEBUG builds. Never compiled into Release.
struct InteractionStatesGallery: View {
    @Environment(AppModel.self) private var app

    private var page: String {
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-cobo-gallery"), i + 1 < args.count { return args[i + 1] }
        return "buttons"
    }
    private var reduceMotion: Bool { ProcessInfo.processInfo.arguments.contains("-cobo-reduce-motion") }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text(reduceMotion ? "Estados · Reduce Motion" : "Estados").type(.navTitle)
                switch page {
                case "controls": controls
                case "commerce": commerce
                case "text": textActions
                default: buttons
                }
            }
            .padding(.horizontal, CB.gutter)
            .padding(.vertical, 12)
        }
        .background(CB.bg.ignoresSafeArea())
        .environment(\.debugForceReduceMotion, reduceMotion)
    }

    // MARK: Pages

    @ViewBuilder private var buttons: some View {
        grid("Primary") {
            cell("Default") { PrimaryButton(title: "Crear código") {} }
            cell("Pressed") { PrimaryButton(title: "Crear código") {}.environment(\.debugForcePressed, true) }
            cell("Loading") { PrimaryButton(title: "Crear código", loading: true, loadingTitle: "Creando código…") {} }
            cell("Disabled") { PrimaryButton(title: "Crear código", enabled: false, trailingGlyph: "icon-qr-code") {} }
        }
        grid("Secondary · Google", columns: 1) {
            cell("Default") { SocialButton(provider: .google, connecting: false) {} }
            cell("Pressed") { SocialButton(provider: .google, connecting: false) {}.environment(\.debugForcePressed, true) }
            cell("Loading") { SocialButton(provider: .google, connecting: true) {} }
            cell("Disabled") { SocialButton(provider: .google, connecting: false) {}.disabled(true) }
        }
    }

    @ViewBuilder private var textActions: some View {
        grid("Text action") {
            cell("Default") { StrongLink(title: "Actualizar estado") {} }
            cell("Pressed") { StrongLink(title: "Actualizar estado") {}.environment(\.debugForcePressed, true) }
            cell("Loading") { StrongLink(title: "Actualizar estado", loading: true, loadingTitle: "Actualizando…") {} }
            cell("Disabled") { StrongLink(title: "Actualizar estado") {}.disabled(true) }
        }
        grid("Text link (TextLink)") {
            cell("Default") { TextLink(title: "Lo haré después", token: .body, color: CB.ink) {} }
            cell("Pressed") { TextLink(title: "Lo haré después", token: .body, color: CB.ink) {}.environment(\.debugForcePressed, true) }
        }
        // Reduce Motion removes only the 98% scale; the fill change stays (Paper 7BN "Reduced Motion: fill only").
        grid("Pressed · motion vs Reduce Motion") {
            cell("Pressed (98%)") { PrimaryButton(title: "Continuar") {}.environment(\.debugForcePressed, true) }
            cell("Pressed · RM") {
                PrimaryButton(title: "Continuar") {}
                    .environment(\.debugForcePressed, true).environment(\.debugForceReduceMotion, true)
            }
        }
    }

    @ViewBuilder private var controls: some View {
        grid("Keypad", columns: 4) {
            cell("Default") { key("5") }
            cell("Pressed") { key("5").environment(\.debugForcePressed, true) }
            cell("Locked") { key("5").opacity(0.4).disabled(true) }
            cell("Sin decimal") { key(".").disabled(true) }
        }
        grid("Icon / back", columns: 3) {
            cell("Default") { CircleIconButton(glyph: "icon-nav-back", label: "Atrás") {} }
            cell("Pressed") { CircleIconButton(glyph: "icon-nav-back", label: "Atrás") {}.environment(\.debugForcePressed, true) }
            cell("Unavailable") { CircleIconButton(glyph: "icon-nav-back", label: "Atrás") {}.disabled(true) }
        }
        section("Persona / Empresa · selected + idle") {
            ChoicePills(options: AccountEntity.allCases, selection: .constant(.person), title: \.label)
        }
        section("Persona / Empresa · both pressed") {
            ChoicePills(options: AccountEntity.allCases, selection: .constant(.person), title: \.label)
                .environment(\.debugForcePressed, true)
        }
        grid("Consent", columns: 3) {
            cell("Unchecked") { consent(false) }
            cell("Pressed") { consent(false).environment(\.debugForcePressed, true) }
            cell("Checked") { consent(true) }
        }
    }

    @ViewBuilder private var commerce: some View {
        let products = Array(app.products.prefix(2))
        if products.count == 2 {
            grid("Product tile", columns: 2) {
                cell("Default") { ProductTile(product: products[0]) }
                cell("Pressed") { ProductTile(product: products[0]).environment(\.debugForcePressed, true) }
                cell("Selected") { ProductTile(product: products[1]) }
                cell("Selected · pressed") { ProductTile(product: products[1]).environment(\.debugForcePressed, true) }
            }
        }
        section("Ventas filters · selected Todas") {
            ChoicePills(options: SalesFilter.allCases, selection: .constant(.all), title: \.rawValue,
                        height: 44, token: .label, fillsWidth: false)
        }
        section("Tab bar · default") { TabBar() }
        section("Tab bar · pressed (Caja selected, Ventas not)") { TabBar().environment(\.debugForcePressed, true) }
    }

    // MARK: Pieces

    private func key(_ k: String) -> some View {
        Button {} label: {
            Text(k == "⌫" ? "〈" : k).type(.keypadDigit, k == "." ? CB.lockedInk : CB.ink).frame(maxWidth: .infinity, minHeight: 52)
        }
        .buttonStyle(StateButtonStyle(role: .key, radius: 30, scales: false))
    }

    private func consent(_ checked: Bool) -> some View {
        Button {} label: { Checkbox(checked: checked).frame(width: 44, height: 48) }
            .buttonStyle(ConsentButtonStyle())
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).type(.label, CB.textMuted)
            content()
        }
    }

    private func grid<C: View>(_ title: String, columns: Int = 2, @ViewBuilder _ content: () -> C) -> some View {
        section(title) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: columns), spacing: 10) { content() }
        }
    }

    private func cell<C: View>(_ caption: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(spacing: 4) {
            content()
            Text(caption).type(.caption, CB.textMuted)
        }
    }
}
#endif
