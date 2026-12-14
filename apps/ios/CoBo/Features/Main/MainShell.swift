import SwiftUI

struct MainShell: View {
    @Environment(AppModel.self) private var app
    @State private var compactNavigation = false
    @State private var sheetVisible = false

    var body: some View {
        @Bindable var app = app
        NavigationStack(path: $app.mainPath) {
            VStack(spacing: 0) {
                ZStack {
                    CajaView(compactNavigation: $compactNavigation)
                        .opacity(app.tab == .caja ? 1 : 0)
                        .allowsHitTesting(app.tab == .caja)
                        .accessibilityHidden(app.tab != .caja)
                    if app.tab == .ventas { VentasView(compactNavigation: $compactNavigation) }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                if app.tab != .caja || app.cart.isEmpty { TabBar(compact: compactNavigation) }
            }
            .background(CB.bg)
            .onChange(of: app.tab) { _, _ in compactNavigation = false }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: MainDestination.self) { d in
                Group {
                    switch d {
                    case .quickCharge: QuickChargeView()
                    case .quickAccess: InventoryView() // Inventario: Productos | Categorías
                    case .productEditor(let id):
                        if let p = app.products.first(where: { $0.id == id }), p.isImported {
                            ShopifyProductDetails(product: p)
                        } else { ProductEditorView(productId: id) }
                    case .categoryDetail(let id): CategoryDetailView(categoryId: id)
                    case .newProduct(let categoryId): ProductEditorView(productId: nil, presetCategoryId: categoryId)
                    }
                }
                .toolbar(.hidden, for: .navigationBar)
                .background(CB.bg)
                // Every main destination sits directly on the tab shell; its header adds the draft/in-flight rule.
                // Inventario keeps content drags for native category reorder and list scrolling.
                .guardedBack(allowsContentSwipe: d != .quickAccess) { app.mainSwipeAllowed(for: d) }
            }
        }
        .fullScreenCover(item: Binding(get: {
            // A sale can be reopened from a sheet. Wait for its real dismissal, not a guessed delay.
            sheetVisible || app.sheet != nil ? nil : app.charge
        }, set: { app.charge = $0 }), onDismiss: app.chargeCoverDidDismiss) { charge in
            // The QR is not a navigation step: no swipe can leave it. Leaving never cancels a charge; the header's
            // back (also VoiceOver escape) asks first, or finishes a paid one.
            ChargeView(initialCharge: charge)
                .environment(app)
                .interactiveDismissDisabled()
                .guardedBack { false }
        }
        .sheet(item: $app.sheet, onDismiss: { sheetVisible = false }) { sheet in
            MainSheetView(sheet: sheet)
                .environment(app)
                .onAppear { sheetVisible = true }
        }
        .onChange(of: app.charge?.id) { _, id in
            if id != nil { app.sheet = nil }
        }
    }
}

/// Bottom navigation: #F5F5F5, 56pt content + safe area, raised 68pt Cobro rápido circle.
struct TabBar: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var compact = false

    static let contentHeight: CGFloat = 56
    static let circle: CGFloat = 68
    static let circleLabelGap: CGFloat = 7
    static let labelHeight: CGFloat = 16
    static let circleLift: CGFloat = 2
    /// How far the raised circle sticks up above the bar's top edge (circle + gap + label + lift − bar).
    static var overhang: CGFloat { circle + circleLabelGap + labelHeight + circleLift - contentHeight }

    var body: some View {
        HStack(alignment: .bottom) {
            tabItem(.caja, glyph: "icon-tab-caja", title: "Caja")
            Spacer()
            quickCharge
            Spacer()
            tabItem(.ventas, glyph: "icon-tab-ventas", title: "Ventas")
        }
        .padding(.horizontal, 30)
        .frame(height: compact ? 44 : Self.contentHeight, alignment: .bottom)
        .frame(maxWidth: .infinity)
        // The dark hairline lives in the background layer, so the raised Cobro rápido circle draws over it (Paper D02).
        .background(alignment: .top) {
            ZStack(alignment: .top) {
                CB.tabBar.ignoresSafeArea(edges: .bottom)
                    .shadow(color: .black.opacity(0.18), radius: 12, x: 0, y: -4)
                // A dark shadow alone disappears on the dark canvas. Fade the scrolling content into the bar;
                // this background layer stays behind the raised quick-pay button and never intercepts touches.
                LinearGradient(stops: [
                    .init(color: CB.bg.opacity(0), location: 0),
                    .init(color: CB.bg.opacity(0.7), location: 0.55),
                    .init(color: CB.tabBar, location: 1)
                ], startPoint: .top, endPoint: .bottom)
                    .frame(height: compact ? 32 : 48)
                    .offset(y: compact ? -32 : -48)
                    .allowsHitTesting(false)
                Rectangle().fill(CB.tabBarHairline).frame(height: 1)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge) // fixed-height chrome; content scales further
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.24), value: compact)
    }

    private func tabItem(_ tab: MainTab, glyph: String, title: String) -> some View {
        let on = app.tab == tab
        return Button {
            guard !on else { return }
            app.haptics.play(.selection)
            app.tab = tab
        } label: {
            VStack(spacing: 5) {
                Glyph(name: glyph, size: 24, color: on ? CB.accent : CB.textMuted)
                if !compact { Text(title).type(on ? .captionMedium : .caption, on ? CB.accent : CB.textMuted) }
            }
            .frame(width: 70, height: compact ? 44 : 48)
        }
        // Pressed is a moment (#E7E7E7 behind the item); selected stays as accent icon + medium label.
        .buttonStyle(StateButtonStyle(role: .text, radius: 16, scales: false))
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityLabel(title)
    }

    private var quickCharge: some View {
        let enabled = app.paymentsEnabled
        return Button {
            if enabled {
                app.haptics.play(.selection)
                app.mainPath = [.quickCharge]
            } else {
                app.haptics.play(.selection) // light, then the pending sheet
                app.showPaymentAvailability()
            }
        } label: {
            VStack(spacing: compact ? 0 : Self.circleLabelGap) {
                ZStack {
                    QuickChargeCircle(enabled: enabled)
                    Glyph(name: enabled ? "icon-tab-cobro-rapido-bolt" : "icon-tab-cobro-rapido-locked",
                          size: compact ? 22 : 26, color: enabled ? CB.onPrimary : CB.lockedIcon)
                        .contentTransition(.opacity)
                }
                .frame(width: compact ? 44 : Self.circle, height: compact ? 44 : Self.circle)
                if !compact {
                    Text("Cobro rápido").type(enabled ? .captionMedium : .caption, enabled ? CB.ink : CB.textTertiary)
                        .fixedSize()
                }
            }
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: enabled)
        }
        .buttonStyle(StateButtonStyle(role: .bare, scales: false))
        .offset(y: compact ? 0 : -Self.circleLift)
        .accessibilityIdentifier("caja.quickCharge")
        .accessibilityLabel(enabled ? "Cobro rápido" : "Cobro rápido, no disponible")
        .accessibilityHint(enabled ? "Crea un cobro con QR" : "Consulta el estado de activación de tus cobros")
    }
}

/// Observe only the root vertical scroll. Clamp rubber-banding and accumulate movement so small jitter does not
/// toggle the bar. Programmatic layout changes and the hidden Caja behind Ventas cannot change navigation.
struct CompactNavigationOnScroll: ViewModifier {
    @Binding var compact: Bool
    var active: Bool
    // Gesture bookkeeping is not view state: changing it must not redraw the scroll contents.
    @State private var tracking = NavigationScrollTracking()

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            trackedScroll(content)
        } else {
            // iOS 17 has no scroll-phase callback. Observe the existing drag simultaneously, without replacing
            // native scrolling or product taps; direction reversal still expands before reaching the top.
            content.simultaneousGesture(DragGesture(minimumDistance: 12)
                .onChanged { value in
                    guard active, abs(value.translation.height) > abs(value.translation.width) else { return }
                    let position = -value.translation.height
                    updateMovement(position - tracking.previousDrag)
                    tracking.previousDrag = position
                }
                .onEnded { _ in tracking.previousDrag = 0; tracking.movement = 0 })
        }
    }

    private func updateMovement(_ delta: CGFloat) {
        if delta * tracking.movement < 0 { tracking.movement = 0 }
        tracking.movement += delta
        if tracking.movement >= 16 { if !compact { compact = true }; tracking.movement = 0 }
        else if tracking.movement <= -10 { if compact { compact = false }; tracking.movement = 0 }
    }

    @available(iOS 18.0, *)
    private func trackedScroll(_ content: Content) -> some View {
        content
            .onScrollPhaseChange { _, phase in
                tracking.scrolling = phase == .interacting || phase == .decelerating
                if !tracking.scrolling { tracking.movement = 0 }
            }
            .onScrollGeometryChange(for: NavigationScrollPosition.self) { geometry in
                let maximum = max(0, geometry.contentSize.height + geometry.contentInsets.top
                                  + geometry.contentInsets.bottom - geometry.containerSize.height)
                return NavigationScrollPosition(
                    offset: min(maximum, max(0, geometry.contentOffset.y + geometry.contentInsets.top)),
                    viewport: geometry.containerSize.height, content: geometry.contentSize.height)
            } action: { old, new in
                guard active, tracking.scrolling else { return }
                // Resizing this bar changes the viewport, especially at the bottom. It is not an upward swipe.
                guard abs(new.viewport - old.viewport) < 0.5, abs(new.content - old.content) < 0.5 else { return }
                if new.offset <= 4 { if compact { compact = false }; tracking.movement = 0; return }
                updateMovement(new.offset - old.offset)
            }
    }
}

private final class NavigationScrollTracking {
    var scrolling = false
    var movement: CGFloat = 0
    var previousDrag: CGFloat = 0
}

private struct NavigationScrollPosition: Equatable {
    let offset: CGFloat
    let viewport: CGFloat
    let content: CGFloat
}

/// Shared header for tab roots. Title and mode share a centered column so metadata cannot
/// collide with the title at narrow widths or accessibility text sizes.
struct TabHeader<Trailing: View>: View {
    let title: String
    /// Width reserved on BOTH sides, so a wider trailing group (Caja's pending clock) never shifts the title.
    var sideWidth: CGFloat = 44
    @ViewBuilder var trailing: Trailing
    @Environment(AppModel.self) private var app

    @Environment(\.startupLogoHidden) private var startupLogoHidden

    var body: some View {
        HStack(spacing: 12) {
            Button { app.sheet = .profile } label: {
                Group {
                    if let m = app.merchant { Text(m.initials).type(.bodyMedium) }
                    else { Image(systemName: "person").font(.system(size: 20)).foregroundStyle(CB.inkStrong) } // 08c: no profile read yet
                }
                .frame(width: 44, height: 44)
            }
            .buttonStyle(StateButtonStyle(role: .icon, radius: 22, base: CB.surface))
            .accessibilityLabel("Tu perfil")
            .frame(width: sideWidth, alignment: .leading)
            VStack(spacing: 2) {
                CoBoWordmark()
                    .opacity(startupLogoHidden ? 0 : 1)
                    .anchorPreference(key: HeaderLogoFrameKey.self, value: .bounds) { anchor in
                        (title == "Caja" && app.tab == .caja) || (title == "Ventas" && app.tab == .ventas) ? anchor : nil
                    }
                    .accessibilityLabel("CoBo · \(title)")
                    .accessibilityAddTraits(.isHeader)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("tabHeader.title")
            }
            .frame(maxWidth: .infinity)
            trailing.frame(minWidth: sideWidth, minHeight: 44, alignment: .trailing)
        }
        .padding(.horizontal, CB.gutter)
        .frame(height: 64)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

/// Header for pushed screens: back · title · spacer (or demo tag).
struct PushedHeader: View {
    let title: String
    var showsBrand = false
    var linkPreview: (() -> Void)? = nil
    var linkIsDemo = true
    /// Whether an edge swipe may also run `back` right now (false with an unsaved draft). The button is unaffected.
    var swipeBack: Bool = true
    let back: () -> Void
    @Environment(AppModel.self) private var app
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.backChannel) private var backChannel
    var body: some View {
        let _ = backChannel?.update(enabled: isEnabled, allowsSwipe: swipeBack, perform: back)
        ZStack {
            if showsBrand {
                CoBoWordmark()
                    .accessibilityLabel("CoBo · \(title)")
                    .accessibilityAddTraits(.isHeader)
            } else {
                Text(title).type(.navTitleSub, CB.inkStrong).accessibilityAddTraits(.isHeader)
            }
            HStack {
                CircleIconButton(glyph: "icon-nav-back", label: "Atrás", action: back)
                Spacer()
                if app.isDemo || (app.isSandbox && !app.showsSandboxStrip) || app.isCloudDemo { ModeTag() } else { Color.clear.frame(width: 44, height: 44) }
                if let linkPreview {
                    Button(action: linkPreview) {
                        Image(systemName: "link").font(.system(size: 20, weight: .medium))
                            .foregroundStyle(CB.inkStrong).frame(width: 44, height: 44)
                    }
                    .buttonStyle(StateButtonStyle(role: .icon, radius: 22, base: CB.soft))
                    .accessibilityLabel(linkIsDemo ? "Vista previa de enlace (demo)" : "Compartir enlace de pago")
                    .accessibilityHint(linkIsDemo ? "Muestra un ejemplo que no permite pagar." : "Obtiene un enlace para este mismo cobro.")
                    .accessibilityIdentifier("payment.linkPreview")
                }
            }
        }
        .padding(.horizontal, CB.gutter)
        .frame(height: 64)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

/// Cobro rápido circle: primary #111111 → #333333 while pressed (Paper 7BN); locked keeps p-4-2 #DDDDDD.
private struct QuickChargeCircle: View {
    let enabled: Bool
    @Environment(\.controlPressed) private var pressed
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        Circle().fill(enabled ? (pressed ? CB.primaryPressed : CB.inkStrong) : (pressed ? CB.keyPressed : CB.outline))
            .scaleEffect(pressed && !reduceMotion ? ControlMotion.pressScale : 1)
            .animation(ControlMotion.fill, value: pressed)
    }
}
