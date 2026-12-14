import SwiftUI

// MARK: Propinas · pure state (unit-tested in CoBoTests/TipTests.swift)

/// "Otra propina" editor entry. Keypad-only input, so negatives and letters cannot be typed; a second "." or a
/// third decimal is rejected. Switching Monto ↔ Porcentaje clears the entry instead of reinterpreting it.
struct CustomTipEntry: Equatable {
    enum Mode: String, CaseIterable, Hashable { case amount = "Monto ($)", percent = "Porcentaje (%)" }

    private(set) var mode: Mode = .amount
    private(set) var text = ""

    init(mode: Mode = .amount, text: String = "") { self.mode = mode; self.text = text }

    /// Pre-fill from an applied custom tip (reopening the sheet shows the last custom value).
    init(from choice: TipChoice) {
        switch choice {
        case .customAmount(let c): self.init(mode: .amount, text: Self.plain(cents: c))
        case .customPercent(let bp): self.init(mode: .percent, text: Self.plain(cents: bp))
        default: self.init()
        }
    }

    mutating func setMode(_ m: Mode) {
        guard m != mode else { return }
        mode = m
        text = "" // never silently reinterpret "25" as $25 ↔ 25 %
    }

    @discardableResult
    mutating func press(_ key: String) -> Bool {
        switch key {
        case "⌫":
            guard !text.isEmpty else { return false }
            text.removeLast(); return true
        case ".":
            guard !text.contains(".") else { return false }
            text = text.isEmpty ? "0." : text + "."; return true
        default:
            guard key.count == 1, key.first?.isNumber == true else { return false }
            if let dot = text.firstIndex(of: "."), text.distance(from: dot, to: text.endIndex) > 2 { return false }
            if text == "0" { text = key; return true }
            let candidate = text + key
            // Hard bound on what can be typed: 7 whole digits (≥ the 9 999 999-centavo total limit).
            guard (candidate.split(separator: ".").first?.count ?? 0) <= 7 else { return false }
            text = candidate; return true
        }
    }

    /// Exact integer value: centavos for Monto, basis points for Porcentaje. nil when empty or zero.
    var minorUnits: Int? {
        guard !text.isEmpty else { return nil }
        let v = mode == .amount ? TipMath.parseAmount(text) : TipMath.parsePercent(text)
        return (v ?? 0) > 0 ? v : nil
    }

    var choice: TipChoice? {
        guard let v = minorUnits else { return nil }
        return mode == .amount ? .customAmount(cents: v) : .customPercent(basisPoints: v)
    }

    var display: String {
        if text.isEmpty { return mode == .amount ? "$0" : "0%" }
        if mode == .percent { return text + "%" }
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        var s = "$" + Money.grouped(Int(parts[0]) ?? 0)
        if parts.count > 1 { s += "." + parts[1] }
        return s
    }

    private static func plain(cents: Int) -> String {
        cents % 100 == 0 ? String(cents / 100) : String(format: "%d.%02d", cents / 100, cents % 100)
    }
}

/// What the charge screen needs to render and submit the tip. Zero tip ("Sin propina") is the effective default;
/// a positive tip is never preselected.
struct TipSelection: Equatable {
    var choice: TipChoice = .none
    /// Last applied custom tip, so reopening "Otra cantidad…" pre-fills it.
    var lastCustom: TipChoice? = nil

    mutating func apply(_ c: TipChoice) {
        choice = c
        if case .customAmount = c { lastCustom = c }
        if case .customPercent = c { lastCustom = c }
    }

    func breakdown(subtotalCents: Int) -> TipBreakdown { TipMath.breakdown(subtotalCents: subtotalCents, choice: choice) }

    /// The `SaleRequest.tip` to send, given whether the merchant has tips on. Off → never sent.
    func wire(tipsEnabled: Bool) -> TipWire? { tipsEnabled ? choice.wire : nil }

    /// Fourth chip label (Paper p-9-0): "Sin propina" / "Otra" / "$25" / "12.5%".
    var otherChipTitle: String {
        switch choice {
        case .none: return "Sin propina"
        case .preset: return "Otra"
        case .customAmount, .customPercent: return choice.label
        }
    }
    var otherChipSelected: Bool {
        if case .preset = choice { return false }
        return true
    }
}

enum TipCopy {
    static let limit = "Máximo por cobro \(Money.full(TipMath.maxTotalCents))"

    /// "Propina 15% · $27.75" / "Propina 13.5% · $25.00" (an amount shows its equivalent percent).
    static func tipLine(_ b: TipBreakdown, choice: TipChoice) -> String {
        "Propina \(percentText(b, choice: choice))· \(Money.full(b.tipCents))"
    }

    static func percentText(_ b: TipBreakdown, choice: TipChoice) -> String {
        switch choice {
        case .none: return ""
        case .preset(let p): return "\(p)% "
        case .customPercent(let bp): return TipMath.percentLabel(basisPoints: bp) + " "
        case .customAmount(let c):
            guard b.subtotalCents > 0 else { return "" }
            // Display only: equivalent percent rounded to one decimal.
            let tenths = (c * 1000 + b.subtotalCents / 2) / b.subtotalCents
            return tenths % 10 == 0 ? "\(tenths / 10)% " : "\(tenths / 10).\(tenths % 10)% "
        }
    }

    /// For a persisted sale (Ventas / detail): "15%", "12.5%" or "" for a fixed amount / no tip.
    static func salePercent(_ s: Sale) -> String? {
        guard s.tipMode == "percent", let bp = s.tipBasisPoints else { return nil }
        return TipMath.percentLabel(basisPoints: bp)
    }
}

/// Reuse an ambiguous cart attempt only while every line snapshot and the tip are unchanged.
/// A tip is request metadata, never an inventory line or an increased product unit price.
enum CartChargeRequest {
    static func make(cart: Cart, products: [Product], tip: TipWire?, retry: SaleRequest?) -> SaleRequest {
        let items = cart.items(in: products)
        if let retry, retry.items == items, retry.tip == tip, retry.amountCents == nil, retry.concept == nil {
            return retry
        }
        return SaleRequest(idempotencyKey: UUID().uuidString.lowercased(), items: items,
                           amountCents: nil, concept: nil, tip: tip)
    }
}

// MARK: Tip row · 10% / 15% / 20% / Otra ⌄

struct TipRow: View {
    @Binding var selection: TipSelection
    var enabled = true
    var onCustom: () -> Void
    var onChange: () -> Void = {}
    @Environment(\.dynamicTypeSize) private var dynamicType

    var body: some View {
        let layout = dynamicType.isAccessibilitySize
            ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        layout {
            HStack(spacing: 6) {
            ForEach(TipChoice.presetPercents, id: \.self) { p in
                let on = selection.choice == .preset(p)
                Button {
                    guard !on else { return }
                    selection.apply(.preset(p)); onChange()
                } label: { chip("\(p)%", on: on) }
                .buttonStyle(StateButtonStyle(role: .choice(selected: on), scales: false))
                .accessibilityLabel("Propina \(p) por ciento")
                .accessibilityAddTraits(on ? [.isSelected, .isButton] : .isButton)
            }
            }
            Menu {
                Button {
                    selection.apply(.none); onChange()
                } label: {
                    if selection.choice == .none { Label("Sin propina", systemImage: "checkmark") } else { Text("Sin propina") }
                }
                Button { onCustom() } label: { Text("Otra cantidad…  $ o %") }
            } label: {
                chip(selection.otherChipTitle, on: selection.otherChipSelected, chevron: true)
                    .background(RoundedRectangle(cornerRadius: 22).fill(selection.otherChipSelected ? CB.accent : CB.soft))
            }
            .accessibilityLabel(otherA11y)
            .accessibilityAddTraits(selection.otherChipSelected ? [.isSelected, .isButton] : .isButton)
            .frame(width: dynamicType.isAccessibilitySize ? nil : 128)
        }
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.4)
    }

    private var otherA11y: String {
        switch selection.choice {
        case .none: return "Sin propina. Otras opciones"
        case .preset: return "Otra propina"
        default: return "Propina \(selection.choice.label). Cambiar"
        }
    }

    private func chip(_ title: String, on: Bool, chevron: Bool = false) -> some View {
        HStack(spacing: 4) {
            if on { Glyph(name: "icon-checkmark-small", size: 14, color: CB.onAccent) }
            Text(title).type(.label, on ? CB.onAccent : CB.inkStrong).lineLimit(1).minimumScaleFactor(0.7)
            if chevron { Text("⌄").type(.label, on ? CB.onAccent : CB.inkStrong) }
        }
        .padding(.horizontal, 8)
        .frame(maxWidth: .infinity, minHeight: 44)
        .contentShape(Rectangle())
    }
}

/// "Propina 15% · $27.75" + "Total $212.75"; limit error when subtotal + tip exceeds the backend total limit.
struct TipSummary: View {
    let breakdown: TipBreakdown
    let choice: TipChoice
    @Environment(\.dynamicTypeSize) private var dynamicType

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            let layout = dynamicType.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout())
            layout {
                Text(TipCopy.tipLine(breakdown, choice: choice)).type(.label, CB.textSecondary)
                if !dynamicType.isAccessibilitySize { Spacer() }
                Text("Total \(Money.full(breakdown.totalCents))")
                    .type(.bodyMedium, breakdown.exceedsLimit ? CB.error : CB.inkStrong)
            }
            if breakdown.exceedsLimit { Text(TipCopy.limit).type(.label, CB.error) }
        }
        .accessibilityElement(children: .combine)
    }
}

/// Subtotal / Propina / Total lines (QR, paid confirmation, sale detail).
struct TipBreakdownLines: View {
    let subtotalCents: Int
    let tipCents: Int
    let totalCents: Int
    var percent: String? = nil
    var totalLabel = "Total"

    var body: some View {
        VStack(spacing: 0) {
            line("Subtotal", Money.full(subtotalCents))
            line(percent.map { "Propina · \($0)" } ?? "Propina", Money.full(tipCents))
            line(totalLabel, Money.full(totalCents), strong: true)
        }
    }

    private func line(_ a: String, _ b: String, strong: Bool = false) -> some View {
        let label = Text(a).type(strong ? .bodyMedium : .rowValue, strong ? CB.inkStrong : CB.textSecondary)
        // Amounts never wrap mid-number ("$185.0 / 0"): side by side when both fit, else label above amount.
        let amount = Text(b).type(strong ? .bodyMedium : .rowValue).lineLimit(1).fixedSize(horizontal: true, vertical: false)
        return ViewThatFits(in: .horizontal) {
            HStack {
                label.lineLimit(1).fixedSize(horizontal: true, vertical: false)
                Spacer(minLength: 8)
                amount
            }
            VStack(alignment: .leading, spacing: 2) {
                label.fixedSize(horizontal: false, vertical: true)
                amount.frame(maxWidth: .infinity, alignment: .trailing)
            }
            .padding(.vertical, 6)
        }
        .frame(minHeight: 44)
        .overlay(alignment: .bottom) { Rectangle().fill(CB.divider).frame(height: 1) }
        .accessibilityElement(children: .combine)
    }
}

// MARK: Otra propina sheet

struct CustomTipSheet: View {
    let subtotalCents: Int
    let initial: TipChoice?
    var onApply: (TipChoice) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var entry = CustomTipEntry()
    @State private var mode: CustomTipEntry.Mode = .amount

    private let keys = [["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"], [".", "0", "⌫"]]

    private var preview: TipBreakdown? { entry.choice.map { TipMath.breakdown(subtotalCents: subtotalCents, choice: $0) } }
    private var canApply: Bool { (preview.map { !$0.exceedsLimit }) ?? false }

    var body: some View {
        GeometryReader { geometry in
        ScrollView {
        VStack(spacing: 16) {
            if dynamicType.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 8) {
                    Button("Cancelar") { dismiss() }.type(.button, CB.inkStrong).frame(minHeight: 44)
                    Text("Otra propina").type(.navTitle)
                }.frame(maxWidth: .infinity, alignment: .leading)
                Picker("Tipo de propina", selection: $mode) {
                    ForEach(CustomTipEntry.Mode.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.menu)
                .tint(CB.accent)
                .onChange(of: mode) { _, value in entry.setMode(value); app.haptics.play(.selection) }
            } else {
            HStack {
                Button("Cancelar") { dismiss() }.type(.button, CB.inkStrong).frame(minHeight: 44)
                Spacer()
                Text("Otra propina").type(.navTitle)
                Spacer()
                Color.clear.frame(width: 70, height: 44)
            }
            Segmented(options: CustomTipEntry.Mode.allCases, selection: $mode, title: \.rawValue) {
                entry.setMode(mode); app.haptics.play(.selection)
            }
            }
            VStack(spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(entry.display).type(.amountHero, CB.ink).lineLimit(1).minimumScaleFactor(0.4)
                        .contentTransition(.numericText())
                    Text(entry.mode == .amount ? "MXN" : "del subtotal").type(.body, CB.textMuted)
                }
                previewText
            }
            .frame(maxWidth: .infinity)
            .accessibilityElement(children: .combine)
            Spacer(minLength: 0)
            keypad
            PrimaryButton(title: "Aplicar propina", enabled: canApply) {
                guard canApply, let c = entry.choice else { return }
                app.haptics.play(.selection)
                onApply(c)
                dismiss()
            }
        }
        .padding(.horizontal, CB.gutter)
        .padding(.top, 8)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, minHeight: geometry.size.height)
        }
        .defaultScrollAnchor(ScreenshotScenario.wantsScrolledToBottom ? .bottom : .top)
        }
        .background(CB.raised)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .onAppear {
            if let initial { entry = CustomTipEntry(from: initial); mode = entry.mode }
            #if DEBUG
            switch ScreenshotScenario.name {
            case "tip-custom-amount", "tip-cart-custom-amount": entry = CustomTipEntry(text: "25")
            case "tip-custom-percent", "tip-cart-custom-percent": entry = CustomTipEntry(mode: .percent, text: "12.5")
            case "tip-invalid", "tip-cart-invalid": entry = CustomTipEntry(text: "99900")
            default: break
            }
            mode = entry.mode
            #endif
        }
    }

    @ViewBuilder private var previewText: some View {
        if let b = preview, let c = entry.choice {
            let tip: String = {
                if case .customAmount = c { return "\(TipCopy.percentText(b, choice: c))de \(Money.full(subtotalCents))" }
                return "Propina \(Money.full(b.tipCents)) de \(Money.full(subtotalCents))"
            }()
            VStack(spacing: 2) {
                Text(tip).type(.label, CB.textSecondary)
                Text("Total \(Money.full(b.totalCents))").type(.bodyMedium, b.exceedsLimit ? CB.error : CB.inkStrong)
                if b.exceedsLimit { Text(TipCopy.limit).type(.label, CB.error) }
            }
            .multilineTextAlignment(.center)
        } else {
            Text("Subtotal \(Money.full(subtotalCents))").type(.label, CB.textSecondary)
        }
    }

    private var keypad: some View {
        VStack(spacing: 6) {
            ForEach(keys, id: \.self) { row in
                HStack(spacing: 6) {
                    ForEach(row, id: \.self) { k in
                        let available = k != "." || !entry.text.contains(".")
                        Button {
                            if entry.press(k) { app.haptics.play(.selection) }
                        } label: {
                            Text(k == "⌫" ? "〈" : k).type(.keypadDigit, available ? CB.ink : CB.lockedInk)
                                .frame(maxWidth: .infinity, minHeight: 52)
                        }
                        .buttonStyle(StateButtonStyle(role: .key, radius: 30, scales: false))
                        .disabled(!available)
                        .accessibilityLabel(k == "⌫" ? "Borrar" : (k == "." ? "Punto decimal" : k))
                    }
                }
            }
        }
    }
}
