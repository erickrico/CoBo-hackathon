import SwiftUI

// MARK: 02 · Cobro rápido · Importe libre

struct QuickChargeView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var entry = AmountEntry()
    @State private var concept = ""
    @State private var loading = false
    @State private var error: String?
    /// The request of a failed attempt. "Reintentar" re-sends it with the same idempotency key while the amount and
    /// concept are unchanged, so a retry can never create a second charge (README "Payment rules").
    @State private var failedRequest: SaleRequest?
    /// Propinas (contract §5.1): Sin propina is the effective default; a positive tip is never preselected.
    @State private var tip = TipSelection()
    @State private var showCustomTip = false
    @FocusState private var conceptFocused: Bool

    private var tipsOn: Bool { app.merchant?.tipsOn ?? false }
    private var tipBreakdown: TipBreakdown { tip.breakdown(subtotalCents: entry.cents) }
    /// A tip pushing subtotal + tip over the backend total limit blocks the charge (no request is sent).
    private var overLimit: Bool { tipsOn && tipBreakdown.exceedsLimit }

    private let keys = [["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"], [".", "0", "⌫"]]

    var body: some View {
        VStack(spacing: 0) {
            // Paper 7HH: while the QR is being created the amount, keypad, concept and back are frozen.
            PushedHeader(title: "Cobro rápido",
                         swipeBack: SwipeBackRule.quickCharge(creating: loading, amountCents: entry.cents, concept: concept)) {
                app.mainPath.removeAll()
            }
                .disabled(loading)
            GeometryReader { geometry in
            ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                TextField("", text: $concept, prompt: Text("Concepto (opcional)").foregroundStyle(CB.textSecondary))
                    .type(.init(size: 15, lineHeight: 18, weight: .regular, trackingEm: 0, relativeTo: .subheadline))
                    .focused($conceptFocused)
                    .submitLabel(.done)
                    .onChange(of: concept) { _, v in
                        if v.count > 40 { concept = String(v.prefix(40)) }
                        if let failed = failedRequest, failed.concept != v.trimmingCharacters(in: .whitespaces) { amountChanged() }
                    }
                    .frame(minHeight: 54)
                    .overlay(alignment: .bottom) { Rectangle().fill(CB.line).frame(height: 1) }
                    .accessibilityLabel("Concepto, opcional")
                    .disabled(loading)
                Spacer(minLength: 0)
                // Above the amount: the spacer absorbs it, so the keypad and CTA never jump (designer B3).
                if let error {
                    Text(error).type(.label, CB.error).fixedSize(horizontal: false, vertical: true)
                }
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(entry.display)
                        .type(.amountKeypad, CB.ink) // Paper 7J4: "$0" stays ink; the CTA carries the unavailable state
                        .lineLimit(1).minimumScaleFactor(0.4)
                        .contentTransition(.numericText())
                        .accessibilityLabel("\(Money.short(entry.cents)) pesos")
                    Text("MXN").type(.body, CB.textMuted)
                }
                if tipsOn {
                    // Paper p-9-0 D03/L03: 10% / 15% / 20% / Otra ⌄ between the amount and the keypad.
                    TipRow(selection: $tip, enabled: !loading, onCustom: { showCustomTip = true }) {
                        app.haptics.play(.selection); amountChanged()
                    }
                    TipSummary(breakdown: tipBreakdown, choice: tip.choice)
                }
                keypad
                    .opacity(loading ? 0.4 : 1) // Paper 7HH: locked keypad at 40%
                    .disabled(loading)
                    .accessibilityHidden(loading)
                PrimaryButton(title: failedRequest == nil ? "Crear código" : "Reintentar", enabled: !entry.isZero && !overLimit,
                              loading: loading, loadingTitle: "Creando código…",
                              trailingGlyph: failedRequest == nil ? "icon-qr-code" : nil) { create() }
            }
            .padding(.horizontal, CB.gutter)
            .padding(.top, 16)
            .padding(.bottom, 12)
            .frame(maxWidth: .infinity, minHeight: geometry.size.height)
            }
            .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
            }
        }
        .sheet(isPresented: $showCustomTip) {
            // Cancelar / swipe-down keeps the previous selection; Aplicar replaces it.
            CustomTipSheet(subtotalCents: entry.cents, initial: tip.lastCustom) { c in
                tip.apply(c); amountChanged()
            }
            .environment(app)
        }
        .onAppear {
            if app.charge == nil && !loading { entry = AmountEntry(); concept = ""; tip = TipSelection() }
            if ScreenshotScenario.wants("quick-185") { ["1", "8", "5"].forEach { entry.press($0) } }
            #if DEBUG
            if ScreenshotScenario.name?.hasPrefix("tip-") == true {
                ["1", "8", "5"].forEach { entry.press($0) }
                switch ScreenshotScenario.name {
                case "tip-preset": tip.apply(.preset(15))
                case "tip-amount": tip.apply(.customAmount(cents: 2500))
                case "tip-percent": tip.apply(.customPercent(basisPoints: 1250))
                case "tip-custom-amount", "tip-custom-percent", "tip-invalid": showCustomTip = true
                default: break
                }
            }
            // Design QA (Paper 7HH / error): the frozen "Creando código…" state, and a failure that kept the amount.
            if ScreenshotScenario.wants("quick-creating") { ["1", "8", "5"].forEach { entry.press($0) }; loading = true }
            if ScreenshotScenario.wants("quick-error") {
                ["1", "8", "5"].forEach { entry.press($0) }
                failedRequest = SaleRequest(idempotencyKey: "shot-error", items: [], amountCents: entry.cents, concept: "")
                error = ServiceError.network.localizedDescription
            }
            #endif
        }
    }

    private var keypad: some View {
        VStack(spacing: 6) {
            ForEach(keys, id: \.self) { row in
                HStack(spacing: 6) {
                    ForEach(row, id: \.self) { k in
                        // Paper 7DH: "Decimal key disabled after a decimal; no false selected state".
                        let available = k != "." || !entry.text.contains(".")
                        Button { press(k) } label: {
                            Text(k == "⌫" ? "〈" : k).type(.keypadDigit, available ? CB.ink : CB.lockedInk)
                                .frame(maxWidth: .infinity, minHeight: 52)
                        }
                        // Paper 7DI: #D6D6D6 while the finger is down (not after release).
                        .buttonStyle(StateButtonStyle(role: .key, radius: 30, scales: false))
                        .disabled(!available)
                        .accessibilityLabel(k == "⌫" ? "Borrar" : (k == "." ? "Punto decimal" : k))
                        .simultaneousGesture(LongPressGesture(minimumDuration: 0.5).onEnded { _ in
                            guard k == "⌫", !loading else { return }
                            entry = AmountEntry(); amountChanged(); app.haptics.play(.selection)
                        })
                    }
                }
            }
        }
    }

    private func press(_ k: String) {
        guard !loading else { return }
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.12)) {
            if entry.press(k) { app.haptics.play(.selection); amountChanged() } // throttled tick; rejected keys stay silent
        }
    }

    /// A different amount is a new charge: the error and the saved retry request no longer apply.
    private func amountChanged() {
        error = nil
        failedRequest = nil
    }

    private func create() {
        guard !loading, !entry.isZero, !overLimit else { return }
        conceptFocused = false
        loading = true
        let concept = concept.trimmingCharacters(in: .whitespaces)
        let tipWire = tip.wire(tipsEnabled: tipsOn)
        // Same key only for the identical request (amount, concept AND tip), so a retry can never double-charge.
        let request = failedRequest.flatMap { $0.amountCents == entry.cents && $0.concept == concept && $0.tip == tipWire ? $0 : nil }
            ?? SaleRequest(idempotencyKey: UUID().uuidString.lowercased(), items: [], amountCents: entry.cents, concept: concept, tip: tipWire)
        error = nil
        // One announcement per attempt: the keypad is hidden from VoiceOver while frozen, so say why once.
        UIAccessibility.post(notification: .announcement, argument: "Creando código")
        Task {
            defer { loading = false }
            do {
                try await app.startCharge(request, origin: .quick)
                entry = AmountEntry(); self.concept = ""; failedRequest = nil; tip = TipSelection()
            } catch ServiceError.paymentsDisabled {
                // pending sheet already shown
            } catch {
                // Amount and concept stay; the CTA becomes "Reintentar" with the same request.
                failedRequest = request
                self.error = error.localizedDescription
                UIAccessibility.post(notification: .announcement,
                                     argument: "\(error.localizedDescription) El importe se conservó. Puedes reintentar.")
            }
        }
    }
}

// MARK: 03 · Cobro (QR) and 04 · Pago recibido

struct ChargeView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showLinkPreview = false
    @State private var now = Date()
    @State private var savedBrightness: CGFloat?
    @Environment(\.scenePhase) private var scenePhase
    @State private var playback = PaymentCelebrationPlayback()
    @State private var showReceipt = false
    @State private var retainedCharge: ActiveCharge?
    @State private var refreshing = false
    @State private var simulating = false

    init(initialCharge: ActiveCharge? = nil) {
        _retainedCharge = State(initialValue: initialCharge)
    }

    var body: some View {
        // Clearing the item starts dismissal; UIKit still displays this view during the animation.
        // Retain its last payload so that transition never renders an empty full-screen cover.
        if let charge = app.charge ?? retainedCharge {
            let sale = charge.sale
            let celebrating = sale.status == .paid && playback.start != nil && !reduceMotion
            ZStack {
            if sale.status == .paid {
                paidCanvas(sale, celebrating: celebrating)
            } else {
            VStack(spacing: 0) {
                // Full-screen cover sits above RootView, so it carries its own strip, laid out like the tab root
                // (a VStack child under the status bar, not a safe-area inset that drifts into it).
                if app.showsSandboxStrip { SandboxStrip() }
                // Paper 8.06: a reopened older sale is titled by its number, so it never reads as the current checkout.
                PushedHeader(title: charge.reopened ? sale.numberLabel : "Cobro", showsBrand: !charge.reopened, linkPreview: canPreviewLink(sale) ? {
                    app.haptics.play(.selection); showLinkPreview = true
                } : nil, linkIsDemo: sale.isDemo) { app.backFromCharge() }
                GeometryReader { geometry in
                ScrollView {
                Group {
                if sale.status == .creationUnknown || sale.status == .creating {
                    VStack(spacing: 20) {
                        Text("Estamos verificando el cobro").type(.titleS)
                        Text("El proveedor podría haber emitido un QR. Revisa esta venta con el operador antes de intentar otro cobro.")
                            .type(.bodyLong, CB.textSecondary)
                        StrongLink(title: "Actualizar estado", loading: refreshing, loadingTitle: "Actualizando…") {
                            refreshing = true
                            Task { await app.pollOnce(saleId: sale.id); refreshing = false } // GET only
                        }
                        PrimaryButton(title: "Volver a Caja") { app.leaveCharge() }
                    }.padding(CB.gutter)
                } else { qr(sale) }
                }
                .frame(maxWidth: .infinity, minHeight: geometry.size.height)
                }
                .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
                }
            }
            }
            }
            .background {
                CB.bg.ignoresSafeArea()
                paymentBackdrop(sale, celebrating: celebrating).ignoresSafeArea()
            }
            .statusBarHidden(false)
            // The confirmation owns the whole canvas in the app's current appearance (Sistema / Claro / Oscuro):
            // no inverted theme. The rings and check carry the payoff (PaidMotionPalette).
            .onAppear {
                retainedCharge = charge
                if sale.status != .paid { boostBrightness() }
                else { beginPaidPresentation(sale) }
                if ScreenshotScenario.wants("share-link"), canPreviewLink(sale) { showLinkPreview = true }
            }
            .onChange(of: sale.status) { before, after in
                if after == .paid { restoreBrightness() }
                if after != .awaitingPayment { showLinkPreview = false }
                if after == .paid { beginPaidPresentation(sale) }
                else { settleMotion() }
            }
            .onChange(of: sale.id) { _, _ in showLinkPreview = false }
            .onChange(of: app.charge) { _, value in
                if let value { retainedCharge = value }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active { settleMotion(); restoreBrightness() }
                else if sale.status == .awaitingPayment { boostBrightness() }
            }
            .onChange(of: reduceMotion) { _, reduced in if reduced { settleMotion() } }
            .onDisappear { settleMotion(); restoreBrightness() }
            .onChange(of: canPreviewLink(sale)) { _, allowed in
                if !allowed { showLinkPreview = false }
            }
            .sheet(isPresented: $showLinkPreview) {
                if sale.isDemo { PaymentLinkPreviewSheet() }
                else {
                    PaymentShareSheet(sale: sale) {
                        guard let service = app.service else { throw ServiceError.unauthorized }
                        return try await service.shareSale(id: sale.id)
                    }.environment(app)
                }
            }
            .sheet(isPresented: $showReceipt) { SaleDetailSheet(saleId: sale.id).environment(app) }
            .task {
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(1))
                    now = Date()
                }
            }
            // A notification for ANOTHER sale while this QR is up (Paper 8.08): its detail opens over the checkout,
            // which keeps polling underneath. The push itself never changes either sale.
            .sheet(isPresented: Binding(get: { app.notificationSaleID != nil && !showReceipt },
                                        set: { if !$0 { app.notificationSaleID = nil } })) {
                if let id = app.notificationSaleID { SaleDetailSheet(saleId: id).environment(app) }
            }
        }
    }

    private func canPreviewLink(_ sale: Sale) -> Bool {
        if sale.isDemo {
            return PaymentLinkPreview.isAvailable(sale: sale, demoControlsAvailable: app.canSimulatePayment(sale), now: now)
        }
        return app.service?.isDemo == false && PaymentShareLink.isPayable(sale, now: now)
    }

    private func beginPaidPresentation(_ sale: Sale) {
        guard app.paidMotionSaleID == sale.id else { return }
        app.paidMotionSaleID = nil // one presentation, including cover replacement before onChange
        playback.transition(before: .awaitingPayment, after: .paid, permitted: true,
                            active: scenePhase == .active, reduceMotion: reduceMotion, haptics: app.haptics) {
            UIAccessibility.post(notification: .announcement, argument: "Detalle de venta y nuevo cobro disponibles.")
        }
    }

    private func isExpired(_ sale: Sale) -> Bool {
        sale.status == .expired || (sale.qr?.expiresAt.map { $0 <= now } ?? false)
    }

    /// One persistent shader instance keeps its accumulated phase through QR → celebration.
    /// Only its canvas size, fade and intensity change; content and the white QR panel stay above it.
    private func paymentBackdrop(_ sale: Sale, celebrating: Bool) -> some View {
        GeometryReader { geometry in
            TimelineView(.animation(minimumInterval: 1 / 30, paused: !celebrating || scenePhase != .active)) { context in
                let elapsed = playback.start.map { context.date.timeIntervalSince($0) } ?? 0
                let waiting = sale.status == .awaitingPayment && !isExpired(sale)
                let shrink = min(1, max(0, (elapsed - 1.05) / 0.85))
                CoBoDitheringBackdrop(intensity: celebrating ? (0.2 - 0.1 * shrink) * (1 - min(1, max(0, (elapsed - 2.35) / 0.5))) : waiting ? 1 : 0,
                                     isVisible: scenePhase == .active && (waiting || celebrating),
                                     // Paper's rotated 482pt field starts at screen y=-3;
                                     // its separate 422pt occlusion gradient starts at screen y=62.
                                     fadeStart: celebrating ? 1 : 65.0 / 482.0,
                                     fadeEnd: celebrating ? 1 : (65.0 + 422.0 * 0.5583) / 482.0)
                    .frame(height: celebrating ? geometry.size.height : 482)
                    .offset(y: celebrating ? 0 : -3)
            }
        }
    }

    @ViewBuilder
    private func qr(_ sale: Sale) -> some View {
        let expired = isExpired(sale)
        let usable = sale.status == .awaitingPayment && !expired
        VStack(spacing: 20) {
            amountHeader(sale)

            VStack(spacing: 8) {
                if let payload = sale.qr?.qrString, let img = QRRenderer.image(for: payload), usable || expired {
                    Image(uiImage: img).interpolation(.none).resizable().scaledToFit()
                        .frame(minWidth: 150, maxWidth: 226, minHeight: 150, maxHeight: 226)
                        // May compress (never below 150pt) instead of pushing the cover past a short screen,
                        // e.g. iPhone SE with the sandbox strip; the amount block yields first.
                        .opacity(expired ? 0.15 : 1)
                        // Both themes keep a static white quiet zone (24 pt + generator margin).
                        // Only the surrounding stroke animates; no transform touches the code or this panel.
                        .padding(24)
                        .background(RoundedRectangle(cornerRadius: 24).fill(CB.qrPanel))
                        .overlay { QRIdleSurround(active: usable && !app.isOffline && scenePhase == .active) }
                        .accessibilityLabel(sale.isDemo ? "QR de muestra, no se puede pagar"
                                            : app.isSandbox ? "QR de sandbox por \(Money.short(sale.totalCents)) pesos, sin dinero real"
                                                            : "Código QR para cobrar \(Money.short(sale.totalCents)) pesos")
                } else {
                    RoundedRectangle(cornerRadius: 12).fill(CB.surface).frame(minWidth: 150, maxWidth: 210, minHeight: 150, maxHeight: 210)
                        .aspectRatio(1, contentMode: .fit)
                        .overlay(Text("Código no disponible").type(.label, CB.textSecondary).multilineTextAlignment(.center))
                }
                // Never truncate the status line (Pass3 F3): wraps to more lines at large sizes. Absent while payable.
                let line = caption(sale, expired: expired)
                if !line.isEmpty {
                    Text(line).type(.caption, sale.isDemo || app.isSandbox ? CB.pendingInk : CB.textMuted)
                        .multilineTextAlignment(.center)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("payment.statusLine")
                }
            }

            if app.isOffline {
                Text("Sin conexión · verificaremos el pago").type(.body, CB.pendingInk)
                    .multilineTextAlignment(.center)
            } else if !usable && !expired && sale.status != .cancelled {
                Text("No se pudo crear el código").type(.body, CB.error)
                    .multilineTextAlignment(.center)
            }

            if app.canSimulatePayment(sale) && usable {
                TextLink(title: "Simular pago (demo)", token: .body, color: CB.pendingInk,
                         loading: simulating, loadingTitle: "Simulando…") {
                    simulating = true
                    Task { await app.demoSimulatePayment(); simulating = false }
                }
                .accessibilityHint("Solo en modo demo. No se mueve dinero.")
                .accessibilityIdentifier("payment.simulate")
                if let e = app.demoError { Text(e).type(.label, CB.error).multilineTextAlignment(.center) }
            }
            Spacer(minLength: 10)
            if expired || sale.status == .cancelled {
                if expired, sale.isDemo && (app.isDemo || app.live?.paymentMode == .demo) {
                    PrimaryButton(title: "Crear nuevo código") { recreate(sale) }
                }
                TextLink(title: "Volver", token: .body, color: CB.textMuted) { app.leaveCharge() }
            } else {
                // Paper 8.03: one tap, no confirmation, no toast. Never cancels or revokes the QR.
                VStack(spacing: 10) {
                    PrimaryButton(title: "Seguir cobrando") { app.continueCharging() }
                        .accessibilityHint("Vuelve a Caja. Este cobro sigue vigente en Cobros pendientes.")
                        .accessibilityIdentifier("payment.continue")
                    Text("Queda guardado en Cobros pendientes.").type(.caption, CB.textSecondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.horizontal, CB.gutter)
        .padding(.top, 16)
        .padding(.bottom, 12)
    }

    /// No countdown or expiry time (product decision 2026-11-26). The server's 600 s QR lifetime is unchanged; the
    /// screen only says so once the code can no longer be paid.
    private func caption(_ sale: Sale, expired: Bool) -> String {
        let expiry = sale.status == .cancelled ? "Cobro cancelado" : expired ? "Código vencido" : ""
        // Pey sandbox: a scannable test QR on a backend that never moves money. Say so next to the code itself.
        if !sale.isDemo && app.isSandbox {
            return expiry.isEmpty ? "Sandbox · sin dinero real" : "Sandbox · sin dinero real · \(expiry.lowercased())"
        }
        // The header's DEMO marker and explicit simulation action retain context without a paragraph.
        return expiry
    }

    private func recreate(_ sale: Sale) {
        // Re-issue the same subtotal and tip choice (never the old total as a new subtotal: no double tip).
        let tipWire: TipWire? = {
            guard app.merchant?.tipsOn == true else { return nil }
            switch sale.tipMode {
            case "percent"?: return sale.tipBasisPoints.map { TipWire(mode: "percent", basisPoints: $0, amountCents: nil) }
            case "amount"?: return sale.hasTip ? TipWire(mode: "amount", basisPoints: nil, amountCents: sale.tipAmountCents) : nil
            default: return nil
            }
        }()
        let request = SaleRequest(idempotencyKey: UUID().uuidString.lowercased(), items: sale.items,
                                  amountCents: sale.items.isEmpty ? sale.subtotalAmountCents : nil, concept: sale.concept, tip: tipWire)
        let origin = app.charge?.origin ?? .quick
        app.leaveCharge()
        Task { try? await app.startCharge(request, origin: origin) }
    }

    private func amountHeader(_ sale: Sale) -> some View {
        VStack(spacing: 8) {
            Text(app.merchant?.businessName ?? "")
                .type(.init(size: 14, lineHeight: 18, weight: .medium, trackingEm: 0, relativeTo: .subheadline),
                      sale.status == .paid ? CB.textSecondary : CB.ink)
                .fixedSize(horizontal: false, vertical: true)
            Text(Money.full(sale.totalCents))
                .type(sale.status == .paid
                      ? .init(size: 54, lineHeight: 64, weight: .regular, trackingEm: -0.05, relativeTo: .largeTitle)
                      : .amountHero).lineLimit(1).minimumScaleFactor(0.5)
                .accessibilityLabel("\(Money.short(sale.totalCents)) pesos")
            if sale.status == .paid { Text("MXN").type(.label, CB.textMuted) }
        }
        .padding(.top, 10)
        .accessibilitySortPriority(2)
    }

    /// One hero survives the entire paid flow. Hidden details reserve their final space.
    private func paidCanvas(_ sale: Sale, celebrating: Bool) -> some View {
        GeometryReader { geometry in
            let compact = geometry.size.height < 700
            ScrollView {
                VStack(spacing: 16) {
                    if app.showsSandboxStrip { SandboxStrip() }
                    amountHeader(sale)
                    PaidMotionSeal(start: playback.start, compact: compact, ringReach: geometry.size.height)
                        .frame(height: compact ? 233 : 274)
                        .accessibilityIdentifier("payment.seal")
                    VStack(spacing: 8) {
                        Text("Pago recibido").type(.titleM)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityIdentifier("payment.successTitle")
                        if sale.isDemo {
                            Text("DEMO · Pago simulado").type(.label, CB.pendingInk)
                                .accessibilityIdentifier("payment.demoContext")
                        }
                    }
                    VStack(spacing: 12) {
                        ShopifySyncIndicator(sale: sale)
                        WooCommerceSyncIndicator(sale: sale)
                        if sale.hasTip {
                            summaryRow("Subtotal", amount: Money.full(sale.subtotalAmountCents))
                            summaryRow("Propina", amount: Money.full(sale.tipAmountCents))
                        }
                        if sale.paymentIssues.contains("duplicate_payment") {
                            Text("Este código se pagó más de una vez. Revisa Ventas.").type(.fine, CB.error)
                        }
                    }
                    .opacity(celebrating ? 0 : 1)
                    .accessibilityHidden(celebrating)
                    Spacer(minLength: 0)
                    paidActions(sale)
                        .opacity(celebrating ? 0 : 1)
                        .allowsHitTesting(!celebrating)
                        .accessibilityHidden(celebrating)
                        .animation(.easeIn(duration: 0.25), value: celebrating)
                }
                .multilineTextAlignment(.center)
                .padding(.horizontal, CB.gutter)
                .padding(.top, 16)
                .frame(maxWidth: .infinity, minHeight: geometry.size.height)
            }
            .accessibilityIdentifier(celebrating ? "payment.celebration" : "payment.settled")
        }
    }

    private func summaryRow(_ title: String, amount: String) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 16) {
                Text(title).fixedSize(); Spacer(minLength: 8); Text(amount).fixedSize()
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(title).fixedSize(horizontal: false, vertical: true)
                Text(amount).lineLimit(1).minimumScaleFactor(0.5)
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
        .type(.body)
        .accessibilityElement(children: .combine)
    }

    private func paidActions(_ sale: Sale) -> some View {
            VStack(spacing: 4) {
                // A reopened older sale returns to the merchant's current Caja draft untouched (Paper 8.06).
                PrimaryButton(title: app.charge?.reopened == true ? "Volver a Caja" : "Nueva venta") {
                    settleMotion()
                    app.finishPaidCharge()
                }
                .accessibilityIdentifier("payment.newCharge")
                TextLink(title: "Ver detalle de venta", token: .body, color: CB.textSecondary) { showReceipt = true }
                    .accessibilityHint("Abre el detalle de esta venta.")
            }
            .padding(.horizontal, CB.gutter)
            .padding(.bottom, 12)
            .background(CB.bg)
    }

    private func settleMotion() {
        playback.stop(haptics: app.haptics)
    }

    private func boostBrightness() {
        guard let screen = (UIApplication.shared.connectedScenes.first as? UIWindowScene)?.screen else { return }
        if savedBrightness == nil { savedBrightness = screen.brightness }
        if screen.brightness < 0.8 { screen.brightness = 0.8 }
    }

    private func restoreBrightness() {
        guard let b = savedBrightness, let screen = (UIApplication.shared.connectedScenes.first as? UIWindowScene)?.screen else { return }
        screen.brightness = b
        savedBrightness = nil
    }
}

/// Asynchronous sharing presentation. Invalidating on dismissal/expiry also rejects a late response.
@MainActor @Observable
final class PaymentSharePresentation {
    enum State: Equatable {
        case idle, loading, ready(PaymentShareLink), failed(ServiceError), unavailable
    }
    private(set) var state: State = .idle
    private var generation = UUID()

    func invalidate() { generation = UUID(); state = .unavailable }

    func load(sale: Sale, now: @escaping () -> Date = Date.init,
              request: () async throws -> PaymentShareLink) async {
        guard state != .loading else { return }
        guard PaymentShareLink.isPayable(sale, now: now()) else { invalidate(); return }
        let current = UUID()
        generation = current
        state = .loading
        do {
            let link = try await request()
            guard generation == current, !Task.isCancelled else { return }
            state = link.isUsable(for: sale, now: now()) ? .ready(link) : .unavailable
        } catch {
            guard generation == current, !Task.isCancelled else { return }
            guard PaymentShareLink.isPayable(sale, now: now()) else { invalidate(); return }
            state = .failed((error as? ServiceError) ?? .network)
        }
    }
}

/// No charge mutations are available here: return, copy and ShareLink only affect presentation.
struct PaymentShareSheet: View {
    let sale: Sale
    let request: () async throws -> PaymentShareLink
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @State private var presentation = PaymentSharePresentation()
    @State private var copied = false
    @State private var now = Date()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                VStack(alignment: .leading, spacing: 12) {
                    Text("Compartir enlace").type(.titleS).accessibilityAddTraits(.isHeader)
                    Text("Comparte el QR de este mismo cobro. Quien reciba el enlace podrá verlo mientras esté vigente.")
                        .type(.bodyLong, CB.textSecondary)
                }
                switch presentation.state {
                case .idle, .loading:
                    ProgressView("Preparando enlace…").frame(maxWidth: .infinity)
                        .accessibilityIdentifier("payment.shareLoading")
                case .ready(let link):
                    if link.isUsable(for: sale, now: now) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(link.url.absoluteString).type(.body, CB.ink)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("payment.shareURL")
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16).background(CB.surface, in: RoundedRectangle(cornerRadius: 16))
                        VStack(spacing: 12) {
                            OutlineButton(title: copied ? "Enlace copiado" : "Copiar enlace") {
                                guard link.isUsable(for: sale, now: Date()) else { expire(); return }
                                UIPasteboard.general.setItems([[UIPasteboard.typeAutomatic: link.url.absoluteString]],
                                    options: [.expirationDate: link.expiresAt])
                                copied = true
                                app.haptics.play(.selection)
                                UIAccessibility.post(notification: .announcement, argument: "Enlace copiado")
                            }.accessibilityIdentifier("payment.copyLink")
                            ShareLink(item: link.url, preview: SharePreview("Cobro CoBo")) {
                                Label("Compartir", systemImage: "square.and.arrow.up")
                                    .type(.body, CB.onPrimary).frame(maxWidth: .infinity, minHeight: 54)
                            }
                            .buttonStyle(StateButtonStyle(role: .primary, radius: 27))
                            .disabled(link.expiresAt <= now || scenePhase != .active)
                            .accessibilityIdentifier("payment.shareLink")
                        }
                        Text("El enlace no confirma el pago. Revisa la confirmación en CoBo. La forma de usar el QR depende del banco.")
                            .type(.caption, CB.textSecondary)
                    }
                case .failed(let error):
                    Text(error.localizedDescription).type(.bodyLong, CB.textSecondary)
                        .accessibilityIdentifier("payment.shareError")
                    if error != .unauthorized && error != .shareNotPayable && error != .sharingNotConfigured {
                        OutlineButton(title: "Reintentar") { Task { await load() } }
                            .accessibilityIdentifier("payment.retryShare")
                    }
                case .unavailable:
                    Text("Este cobro ya no está disponible para compartir.").type(.bodyLong, CB.textSecondary)
                }
                TextLink(title: "Regresar al pago", token: .body, color: CB.ink) {
                    presentation.invalidate(); dismiss()
                }.accessibilityIdentifier("payment.returnFromShare")
            }.padding(.horizontal, CB.gutter).padding(.top, 32).padding(.bottom, 20)
        }
        .background(CB.bg).presentationDetents([.large]).presentationDragIndicator(.visible)
        .task { await load() }
        .task {
            while !Task.isCancelled {
                now = Date()
                if !PaymentShareLink.isPayable(sale, now: now) { expire(); return }
                if case .ready(let link) = presentation.state, !link.isUsable(for: sale, now: now) { expire(); return }
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                now = Date()
                if !PaymentShareLink.isPayable(sale, now: now) { expire() }
            }
        }
        .onDisappear { presentation.invalidate() }
    }

    private func load() async { await presentation.load(sale: sale, request: request) }
    private func expire() { presentation.invalidate(); dismiss() }
}

/// Deliberately no live URL initializer: neither the API DTO nor ChargeQR supplies one.
/// This reserved domain cannot route a payment and contains no merchant/sale/QR data.
enum PaymentLinkPreview {
    static let url = URL(string: "https://example.invalid/cobo-demo")!
    static let message = "DEMO CoBo — ejemplo no válido para pagar. No se mueve dinero."

    static func isAvailable(sale: Sale, demoControlsAvailable: Bool, now: Date) -> Bool {
        sale.isDemo && demoControlsAvailable && sale.status == .awaitingPayment
            && sale.qr?.qrString != nil && (sale.qr?.expiresAt.map { $0 > now } ?? false)
    }
}

/// Self-contained presentation: copy/share/dismiss cannot access or mutate AppModel.
struct PaymentLinkPreviewSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                VStack(alignment: .leading, spacing: 12) {
                    Text("DEMO · NO PERMITE PAGAR").type(.caption, CB.pendingInk)
                    Text("Compartir enlace").type(.titleS).accessibilityAddTraits(.isHeader)
                    Text("Así se verá un enlace de pago. Este ejemplo no abre un cobro ni mueve dinero.")
                        .type(.bodyLong, CB.textSecondary)
                }
                VStack(alignment: .leading, spacing: 8) {
                    Text("Enlace de ejemplo").type(.label, CB.textSecondary)
                    Text(PaymentLinkPreview.url.absoluteString).type(.body, CB.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("payment.exampleURL")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16).background(CB.surface, in: RoundedRectangle(cornerRadius: 16))
                VStack(spacing: 12) {
                    OutlineButton(title: copied ? "Ejemplo copiado" : "Copiar enlace de ejemplo") {
                        UIPasteboard.general.string = PaymentLinkPreview.message + "\n" + PaymentLinkPreview.url.absoluteString
                        copied = true
                        UIAccessibility.post(notification: .announcement, argument: "Enlace de ejemplo copiado. No permite pagar.")
                    }
                    .accessibilityIdentifier("payment.copyExample")
                    ShareLink(item: PaymentLinkPreview.message + "\n" + PaymentLinkPreview.url.absoluteString,
                              preview: SharePreview("DEMO CoBo · No permite pagar")) {
                        Label("Compartir ejemplo", systemImage: "square.and.arrow.up")
                            .type(.body, CB.onPrimary).frame(maxWidth: .infinity, minHeight: 54)
                    }
                    .buttonStyle(StateButtonStyle(role: .primary, radius: 27))
                    .accessibilityHint("Abre las opciones de iOS con un ejemplo no válido para pagar.")
                    .accessibilityIdentifier("payment.shareExample")
                    TextLink(title: "Regresar al pago", token: .body, color: CB.ink) { dismiss() }
                        .accessibilityIdentifier("payment.returnFromShare")
                }
            }
            .padding(.horizontal, CB.gutter).padding(.top, 32).padding(.bottom, 20)
        }
        .background(CB.bg)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }
}
