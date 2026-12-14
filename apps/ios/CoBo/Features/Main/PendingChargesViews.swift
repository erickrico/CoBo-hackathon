import SwiftUI

// Cobros pendientes (Paper p-C-0 · 8 Cobros pendientes, docs/design/pending-payments-paper.md).

/// Caja header clock (8.02): immediately left of Inventario, only while something is pending. Never disabled, never "0".
struct PendingClockButton: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let count = app.pendingCount
        Button {
            app.haptics.play(.selection)
            app.sheet = .pendingCharges
        } label: {
            Image(systemName: "clock")
                .font(.system(size: 20, weight: .regular))
                .foregroundStyle(CB.pendingInk)
                .frame(width: 44, height: 44)
        }
        .buttonStyle(StateButtonStyle(role: .icon, radius: 22, base: CB.fieldFill))
        .overlay(alignment: .topTrailing) {
            if let badge = PendingPayments.badge(count) {
                Text(badge)
                    .font(.system(size: 11, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(CB.bg)
                    .padding(.horizontal, 4)
                    .frame(minWidth: 18, minHeight: 18)
                    .background(Capsule().fill(CB.pendingInk))
                    .overlay(Capsule().stroke(CB.bg, lineWidth: 2))
                    .offset(x: 2, y: -2)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .accessibilityLabel("Cobros pendientes, \(count)")
        .accessibilityIdentifier("caja.pendingClock")
    }
}

/// 8.04 / 8.05 / 8.09. A large sheet over Caja that lists ONLY pending charges: no countdown, no expiry copy, no
/// Recientes. A row that is paid, expires or is cancelled fades out; its sale stays in Ventas (never deleted).
/// The current Caja draft is untouched while the sheet is open or closed.
struct PendingChargesSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var confirmCancel: Sale?
    @State private var busy: Set<String> = []
    @State private var notice: Notice?
    @State private var noticeTask: Task<Void, Never>?

    struct Notice: Equatable { var text: String; var isError: Bool }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 5)) { context in
            let now = max(context.date, app.pendingNow)
            let open = PendingPayments.attention(app.pending.open, now: now)
            let unresolved = app.pendingLiveCharge.flatMap { p in
                p.saleId == nil || !open.contains(where: { $0.id == p.saleId }) ? p : nil
            }
            VStack(spacing: 0) {
                header
                List {
                    Section {
                        if let unresolved { unresolvedRow(unresolved) }
                        if open.isEmpty && unresolved == nil {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Sin cobros pendientes").type(.section)
                                Text("Los cobros pagados o cerrados están en Ventas.").type(.body, CB.textSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .padding(.vertical, 6)
                            .accessibilityElement(children: .combine)
                            .accessibilityIdentifier("pending.empty")
                            .plainRow()
                            .listRowSeparator(.hidden)
                        }
                        ForEach(open) { sale in row(sale, now: now) }
                    } header: {
                        Text(open.isEmpty && unresolved == nil ? "PENDIENTES" : "PENDIENTES · \(app.pendingCount)")
                            .type(.captionMedium, CB.textSecondary)
                            .tracking(0.4)
                            .textCase(nil)
                            .accessibilityAddTraits(.isHeader)
                            .listRowInsets(EdgeInsets(top: 12, leading: CB.gutter, bottom: 6, trailing: CB.gutter))
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: open.map(\.id))
                .refreshable { await app.refreshPending(reconcile: true) }
            }
            .overlay(alignment: .bottom) { noticeView }
        }
        .background(CB.raised.ignoresSafeArea())
        .presentationBackground(CB.raised)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .task {
            await app.refreshPending(reconcile: true)
            if ScreenshotScenario.wants("pending-cancel-confirm") { confirmCancel = app.pendingAttention.first }
        }
        // 8.09: one truthful native alert. Both choices stay visible (iOS 26 hides a confirmation dialog's cancel
        // button). CoBo-local: never claims the bank or Pey cancelled anything.
        .alert(confirmCancel.map { "¿Cancelar cobro de \(Money.full($0.totalCents))?" } ?? "",
               isPresented: Binding(get: { confirmCancel != nil }, set: { if !$0 { confirmCancel = nil } }),
               presenting: confirmCancel) { sale in
            Button("Mantener", role: .cancel) {}
            Button("Cancelar cobro", role: .destructive) { cancel(sale) }
        } message: { _ in
            Text("El enlace dejará de funcionar. Un QR ya guardado aún podría pagarse.")
        }
        .onDisappear { noticeTask?.cancel() }
    }

    private var header: some View {
        ZStack {
            Text("Cobros pendientes").type(.navTitleSub, CB.inkStrong).accessibilityAddTraits(.isHeader)
            HStack {
                Spacer()
                Button("Listo") { dismiss() }
                    .font(TypeToken.section.font)
                    .foregroundStyle(CB.accent)
                    .frame(minWidth: 44, minHeight: 44)
                    .accessibilityIdentifier("pending.done")
            }
        }
        .padding(.horizontal, CB.gutter)
        .padding(.top, 14)
        .frame(minHeight: 58)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    @ViewBuilder private var noticeView: some View {
        if let notice {
            Text(notice.text)
                .type(.bodyMedium, notice.isError ? CB.onPrimary : CB.bg)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 16).padding(.vertical, 10)
                .background(Capsule().fill(notice.isError ? CB.error : CB.inkStrong))
                .padding(.horizontal, CB.gutter).padding(.bottom, 24)
                .transition(.opacity)
                .accessibilityIdentifier(notice.isError ? "pending.error" : "pending.notice")
        }
    }

    private func show(_ text: String, error: Bool) {
        noticeTask?.cancel()
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { notice = Notice(text: text, isError: error) }
        UIAccessibility.post(notification: .announcement, argument: text)
        noticeTask = Task {
            try? await Task.sleep(for: .seconds(error ? 3.5 : 1.8))
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { notice = nil }
        }
    }

    private func row(_ sale: Sale, now: Date) -> some View {
        let state = PendingDisplayState.of(sale, now: now)
        let working = busy.contains(sale.id)
        return Button { open(sale, state: state) } label: {
            HStack(spacing: 14) {
                statusIcon(state)
                VStack(alignment: .leading, spacing: 2) {
                    Text(Money.full(sale.totalCents))
                        .type(.init(size: 20, lineHeight: 24, weight: .semibold, trackingEm: -0.02, relativeTo: .title3))
                        .lineLimit(1).minimumScaleFactor(0.7)
                    Text("\(sale.numberLabel) · \(Self.age(sale.createdAt, now: now))").type(.label, CB.textSecondary)
                        .lineLimit(2)
                }
                Spacer(minLength: 8)
                if working { ProgressView().controlSize(.small) }
                else { Text(state.title).type(.bodyMedium, CB.pendingInk) }
                Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(CB.textTertiary)
            }
            .padding(.vertical, 12)
            .frame(minHeight: 64)
            .contentShape(Rectangle())
        }
        .buttonStyle(StateButtonStyle(role: .text, radius: 0, scales: false))
        .disabled(working)
        .plainRow()
        .transition(.opacity)
        // 8.04: swipe LEFT. Full swipe never auto-cancels. Unknown creates (review rows) get no actions.
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if state == .pending, !working, app.canCancel(sale) {
                Button { confirmCancel = sale } label: { Label("Cancelar", systemImage: "xmark") }
                    .tint(Color(red: 0xC9 / 255, green: 0x37 / 255, blue: 0x2C / 255))
                    .accessibilityIdentifier("pending.cancel.\(sale.id)")
            }
            if state == .pending, !working, app.canCopyLink(sale) {
                Button { copy(sale) } label: { Label("Copiar enlace", systemImage: "link") }
                    .tint(Color(red: 0x3B / 255, green: 0x4C / 255, blue: 0x8F / 255))
                    .accessibilityIdentifier("pending.copy.\(sale.id)")
            }
        }
        .contextMenu {
            // Demo ledgers only: settle an OLDER sale from here, quietly (it is not on screen, so no celebration).
            if state == .pending, app.canSimulatePayment(sale) {
                Button("Simular pago (demo)") { Task { await app.demoSimulatePayment(sale) } }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityHint(state == .pending ? "Muestra el mismo QR para cobrar o compartir." : "Abre la revisión de este cobro.")
        .accessibilityIdentifier("pending.row.\(sale.id)")
        .accessibilityAction(named: "Cancelar cobro") { if app.canCancel(sale) { confirmCancel = sale } }
        .accessibilityAction(named: "Copiar enlace") { if app.canCopyLink(sale) { copy(sale) } }
    }

    private func cancel(_ sale: Sale) {
        busy.insert(sale.id)
        Task {
            defer { busy.remove(sale.id) }
            do {
                try await app.cancelPendingSale(sale)
                app.haptics.play(.selection)
                show("Cobro cancelado", error: false)
            } catch ServiceError.saleNotCancellable(let reason) {
                app.haptics.play(.warning)
                show(ServiceError.saleNotCancellable(reason).localizedDescription, error: true)
            } catch ServiceError.notConfigured(let message) {
                app.haptics.play(.warning)
                show(message, error: true)
            } catch is CancellationError {
            } catch {
                app.haptics.play(.warning)
                show("No se pudo cancelar. Intenta de nuevo.", error: true)
            }
        }
    }

    private func copy(_ sale: Sale) {
        busy.insert(sale.id)
        Task {
            defer { busy.remove(sale.id) }
            do {
                try await app.copyShareLink(sale)
                app.haptics.play(.selection)
                show("Enlace copiado", error: false)
            } catch is CancellationError {
            } catch let error as ServiceError {
                app.haptics.play(.warning)
                show(error == .network ? "Sin conexión. No se copió el enlace." : error.localizedDescription, error: true)
            } catch {
                app.haptics.play(.warning)
                show("No se pudo copiar el enlace. Intenta de nuevo.", error: true)
            }
        }
    }

    /// A create whose outcome is still unknown (no sale yet). Only an explicit tap retries, with the ORIGINAL key.
    private func unresolvedRow(_ p: PendingLiveCharge) -> some View {
        let subtotal = p.request.amountCents ?? p.request.items.reduce(0) { $0 + $1.quantity * $1.unitPriceCents }
        let tip = p.request.tip?.amountCents ?? TipMath.tipCents(subtotalCents: subtotal, basisPoints: p.request.tip?.basisPoints ?? 0)
        return Button {
            dismiss()
            Task { try? await app.resumePendingCharge() }
        } label: {
            HStack(spacing: 14) {
                statusIcon(.review)
                VStack(alignment: .leading, spacing: 2) {
                    Text(Money.full(subtotal + tip))
                        .type(.init(size: 20, lineHeight: 24, weight: .semibold, trackingEm: -0.02, relativeTo: .title3))
                    Text("Cobro sin confirmar").type(.label, CB.textSecondary)
                }
                Spacer(minLength: 8)
                Text("En revisión").type(.bodyMedium, CB.pendingInk)
                Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(CB.textTertiary)
            }
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(StateButtonStyle(role: .text, radius: 0, scales: false))
        .plainRow()
        .accessibilityElement(children: .combine)
        .accessibilityHint(p.saleId == nil ? "Reintenta el cobro original, sin crear otro." : "Consulta el estado de la venta.")
        .accessibilityIdentifier("pending.unresolved")
    }

    private func statusIcon(_ state: PendingDisplayState) -> some View {
        Image(systemName: state == .review ? "exclamationmark" : "clock")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(CB.pendingInk)
            .frame(width: 36, height: 36)
            .background(Circle().fill(CB.chipPendingBg))
            .accessibilityHidden(true)
    }

    static func age(_ date: Date, now: Date) -> String {
        let minutes = max(0, Int(now.timeIntervalSince(date) / 60))
        if minutes < 1 { return "ahora" }
        if minutes < 60 { return "\(minutes) min" }
        return date.formatted(date: .omitted, time: .shortened)
    }

    private func open(_ sale: Sale, state: PendingDisplayState) {
        app.haptics.play(.selection)
        switch state {
        case .pending:
            // 8.06: the SAME existing charge (same QR, same share token). Never sales-create.
            dismiss()
            Task {
                try? await Task.sleep(for: .milliseconds(350))
                app.reopenCharge(sale, fromPendingList: true)
            }
        case .review where app.pendingLiveCharge?.saleId == sale.id:
            dismiss()
            Task { try? await app.resumePendingCharge() } // existing read-only recovery (GET)
        default:
            app.sheet = .saleDetail(sale.id)
        }
    }
}

private extension View {
    /// List rows that look like the rest of CoBo: gutter insets, sheet background, hairline separators.
    func plainRow() -> some View {
        listRowInsets(EdgeInsets(top: 0, leading: CB.gutter, bottom: 0, trailing: CB.gutter))
            .listRowBackground(CB.raised)
            .listRowSeparatorTint(CB.divider)
    }
}

/// 8.07. Offered once, after the first Seguir cobrando, only when the server said it can deliver to this device.
struct PaymentAlertsSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var requesting = false

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Image(systemName: "bell")
                .font(.system(size: 20, weight: .regular))
                .foregroundStyle(CB.accent)
                .frame(width: 52, height: 52)
                .background(Circle().fill(CB.accent.opacity(0.16)))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 8) {
                Text("¿Te avisamos cuando te paguen?").type(.titleS).accessibilityAddTraits(.isHeader)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Mientras sigues cobrando, te enviamos un aviso cuando se pague un cobro pendiente.")
                    .type(.subtitle, CB.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            VStack(spacing: 4) {
                PrimaryButton(title: "Activar avisos", loading: requesting) {
                    requesting = true
                    Task { await app.enablePaymentAlerts(); requesting = false; dismiss() }
                }
                .accessibilityIdentifier("alerts.enable")
                TextLink(title: "Ahora no", token: .body, color: CB.textSecondary) { dismiss() }
                    .accessibilityIdentifier("alerts.later")
            }
        }
        .padding(.horizontal, CB.gutter)
        .padding(.top, 28)
        .padding(.bottom, 12)
        .presentationDetents([.height(360), .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(CB.raised)
    }
}
