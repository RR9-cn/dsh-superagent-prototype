import AppKit
import SwiftUI

struct CompanionView: View {
    let model: MateState
    let open: () -> Void

    /// Held notices while quiet, otherwise what needs you.
    private var badge: Int { model.quiet ? model.heldTickets.count : model.attention.count }

    var body: some View {
        Button(action: open) {
            ZStack(alignment: .topTrailing) {
                Circle().strokeBorder(Palette.work.opacity(0.75), lineWidth: 2)
                    .opacity(model.mood == .working ? 1 : 0)
                    .frame(width: 70, height: 70)
                    .animation(Motion.ease(), value: model.mood)
                Face(mood: model.mood, size: 56)
                    .frame(width: 70, height: 70)
                    .compositingGroup()
                    .shadow(color: .black.opacity(0.35), radius: 7, y: 4)
                if let step = model.countingDown?.step, step.preference == nil, !model.quiet {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        let duration = step.dueAt.timeIntervalSince(step.visibleAt ?? step.proposedAt ?? step.dueAt.addingTimeInterval(-120))
                        Circle().trim(from: 0, to: min(1, max(0, step.dueAt.timeIntervalSince(context.date) / max(duration, 1))))
                            .stroke(Palette.attn, lineWidth: 2).rotationEffect(.degrees(-90)).frame(width: 70,height: 70)
                    }
                } else if model.connected && badge > 0 && !model.quiet {
                    Circle().fill(Palette.attn).frame(width: 10,height: 10).padding(10)
                } else if model.connected && badge > 0 {
                    Text(badge.formatted())
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .padding(.horizontal, 6).frame(minWidth: 18, minHeight: 18)
                        .background(Palette.n0, in: Capsule())
                        .compositingGroup()
                        .shadow(color: .black.opacity(0.3), radius: 3, y: 2)
                        .transition(.scale.combined(with: .opacity))
                }
            }
            .animation(Motion.spring(0.3), value: badge)
            .frame(width: 86, height: 84)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(Palette.n900)
        .accessibilityLabel("Mate 桌面助手")
        .help(model.statusText(model.baseMood))
    }
}

/// A bubble. A reminder needs you and waits; a fresh request fades with a progress line.
struct SuggestionView: View {
    let ticket: Ticket
    let step: Ticket.Step
    let model: MateState
    let hold: () -> Void
    let dismiss: () -> Void
    @State private var why = false
    @State private var sending = false
    @State private var failed = false
    var body: some View {
        VStack(alignment:.leading,spacing:8) {
            Text(ticket.matterTitle ?? ticket.title).font(.system(size:13,weight:.semibold))
            Text(step.quote + " · 我建议" + step.text).lineLimit(4)
            ticket.sourceChip
            if let scope = ticket.scope { ScopeChip(text:scope) }
            Button("为什么能做") { why.toggle() }.buttonStyle(.plain)
                .popover(isPresented:$why) { AuthorityView(ticket:ticket) }
            HStack {
                if step.preference == "ask" {
                    Button("同意执行") {
                        sending = true
                        Task {
                            do { try await model.approve(ticket); dismiss() }
                            catch { failed = true; sending = false }
                        }
                    }.buttonStyle(MateButtonStyle(kind:.go)).disabled(sending)
                }
                Button("不用了",action:hold).buttonStyle(MateButtonStyle())
                Button("稍后",action:dismiss).buttonStyle(MateButtonStyle(kind:.plain))
            }
            if failed { Text("没送达，请核对工单后重试。").foregroundStyle(Palette.failInk) }
        }.font(.system(size:12)).padding(14).frame(width:310,alignment:.leading)
            .foregroundStyle(Palette.n900).background(Palette.n0,in:RoundedRectangle(cornerRadius:14))
            .fixedSize(horizontal:false,vertical:true).environment(\.colorScheme,.light)
    }
}

struct AuthorityView: View {
    let ticket: Ticket
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("为什么能做").font(.system(size: 13, weight: .semibold))
            Text("授权 · " + (ticket.strength == "explicit" ? "明确" : ticket.strength == "inferred" ? "推断" : "未提供"))
            if let scope = ticket.scope { ScopeChip(text: scope) }
            Text("团队规则 · " + ((ticket.ruleNames ?? []).isEmpty ? "无命中记录" : (ticket.ruleNames ?? []).joined(separator: "、")))
            Text("主动程度 · " + levelName(ticket.initiative ?? "announce"))
            Text("合并和发布只提醒。")
            Text("策略版本 · " + (ticket.policyVersion ?? "未提供")).font(.system(size: 11, design: .monospaced))
        }.font(.system(size: 12)).frame(width: 248, alignment: .leading).fixedSize(horizontal: false,vertical: true)
        .padding(14).foregroundStyle(Palette.n900).background(Palette.n0).environment(\.colorScheme,.light)
    }
}

struct NoticeView: View {
    @State private var why = false
    static let width: CGFloat = 316
    static let life: Double = 12

    let ticket: Ticket
    let reminder: Bool
    let at: Date
    let open: () -> Void
    let dismiss: () -> Void
    @State private var shown = false
    @State private var left: CGFloat = 1
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var edge: Color? { ticket.tone == .fail ? Palette.fail : ticket.isBlocked ? Palette.attn : nil }

    var body: some View {
        let shape = UnevenRoundedRectangle(topLeadingRadius: 14, bottomLeadingRadius: 14, bottomTrailingRadius: 4, topTrailingRadius: 14)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text("Mate").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.n900)
                Text(clock(at)).font(.system(size: 11, design: .monospaced))
                Spacer()
                LevelTag(level: ticket.needsYou ? .heavy : .medium)
            }
            .font(.system(size: 11)).foregroundStyle(Palette.n500)
            .padding(.bottom, 6)
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(ticket.matterTitle ?? ticket.title).font(.system(size: 13, weight: .semibold)).lineLimit(2)
                Spacer(minLength: 0)
                ticket.stageTag
            }
            Text(reminder && ticket.remindedAt != nil ? ticket.reminderText : ticket.summary.isEmpty ? "\(ticket.sourceLabel)来的请求在等你。" : ticket.summary)
                .font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(3)
                .padding(.top, 3)
            VStack(alignment: .leading, spacing: 6) {
                ticket.sourceChip
                HStack {
                    if let scope = ticket.scope { ScopeChip(text: scope) }
                    Button("为什么能做") { why.toggle() }
                        .buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(Palette.n600)
                        .fixedSize().popover(isPresented: $why) { AuthorityView(ticket: ticket) }
                }
            }
            .padding(.top, 8)
            HStack(spacing: 6) {
                if let url = ticket.codexURL {
                    Link(destination: url) { HStack(spacing: 5) { MateIcon.codex.image(); Text("打开 Codex") } }
                        .buttonStyle(MateButtonStyle(kind: .go))
                }
                Button(ticket.awaitsAnswer ? "回答" : ticket.awaitsReview ? "查看验收" : "查看工单", action: open)
                    .buttonStyle(MateButtonStyle())
                Button(reminder ? "知道了" : "稍后", action: dismiss).buttonStyle(MateButtonStyle(kind: .plain))
                    .help(reminder ? "关掉提醒，便签还在桌上" : "关掉气泡，它还在面板的要你里")
            }
            .padding(.top, 10)
        }
        .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 14)
        .frame(width: Self.width, alignment: .leading)
        .background(Palette.n0)
        .overlay(alignment: .leading) { if let edge { Rectangle().fill(edge).frame(width: 3) } }
        .overlay(alignment: .bottomLeading) {
            if !ticket.needsYou {
                Rectangle().fill(Palette.n200).frame(height: 2).scaleEffect(x: left, anchor: .leading)
            }
        }
        .clipShape(shape)
        .background { shape.fill(Palette.n0).shadow(color: .black.opacity(0.3), radius: 10, y: 8) }
        .foregroundStyle(Palette.n900)
        .scaleEffect(shown || reduceMotion ? 1 : 0.96, anchor: .bottomTrailing)
        .offset(x: shown || reduceMotion ? 0 : 12, y: shown || reduceMotion ? 0 : 8)
        .opacity(shown || reduceMotion ? 1 : 0)
        .padding(.horizontal, 11).padding(.top, 8).padding(.bottom, 16)
        .fixedSize(horizontal: false, vertical: true)
        .environment(\.colorScheme, .light)
        .onAppear {
            withAnimation(Motion.ease(0.35)) { shown = true }
            if !ticket.needsYou { withAnimation(.linear(duration: Self.life)) { left = 0 } }
        }
    }
}

struct TicketNoteView: View {
    static let width: CGFloat = 260
    static let height: CGFloat = 128

    let model: MateState
    let ticketId: String
    let open: (Ticket) -> Void
    let accept: (Ticket) -> Void

    var body: some View {
        if let ticket = model.notes.first(where: { $0.id == ticketId }) {
            DesktopNoteView(ticket: ticket, accepting: model.acceptingReviews.contains(ticket.id),
                            failed: model.failedReviews[ticket.id] == ticket.updatedAt,
                            open: { open(ticket) }, accept: { accept(ticket) })
                .frame(width: Self.width, height: Self.height)
                .environment(\.colorScheme, .light)
        }
    }
}

private struct NoteDragArea: NSViewRepresentable {
    final class DragView: NSView {
        override func mouseDown(with event: NSEvent) { window?.performDrag(with: event) }
        override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
    }

    func makeNSView(context: Context) -> DragView { DragView() }
    func updateNSView(_ view: DragView, context: Context) {}
}

/// A note it put on your desk, marked with when it was put there.
private struct DesktopNoteView: View {
    let ticket: Ticket
    let accepting: Bool
    let failed: Bool
    let open: () -> Void
    let accept: () -> Void
    @State private var dropped = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 4) {
                HStack(spacing: 4) {
                    MateIcon.desk.image()
                    Text("放你桌上 · ") + Text(ticket.reportAt ?? ticket.updatedAt, format: .dateTime.month().day().hour().minute())
                }
                .font(.system(size: 10, weight: .semibold)).tracking(0.4)
                .opacity(0.65)
                Spacer()
                Text(ticket.displayStatus)
                    .font(.system(size: 11, weight: .medium))
                    .padding(.horizontal, 5).frame(height: 18)
                    .foregroundStyle(.white)
                    .background(ticket.stage == .ended ? Palette.n600 : ticket.tone == .fail ? Palette.fail : Palette.attn, in: RoundedRectangle(cornerRadius: 4))
            }
            .frame(height: 18)
            .overlay { NoteDragArea().frame(maxWidth: .infinity, maxHeight: .infinity).help("按住顶部拖动便签") }
            Button(action: open) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .top) {
                        Text(ticket.matterTitle ?? ticket.title).font(.system(size: 13, weight: .semibold)).lineLimit(2)
                        Spacer(minLength: 4)
                        Image(systemName: "arrow.up.right").font(.system(size: 11, weight: .medium))
                    }
                    if !ticket.summary.isEmpty {
                        Text(ticket.summary).font(.system(size: 11)).lineLimit(1).opacity(0.75)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("打开工单详情")
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                if failed { Text("验收没提交成功").font(.system(size: 11)).foregroundStyle(Palette.failInk) }
                Spacer()
                if let codexURL = ticket.codexURL {
                    Link("打开 Codex", destination: codexURL).buttonStyle(MateButtonStyle(kind: .plain))
                }
                if ticket.canConfirmCompletion {
                    Button(action: accept) {
                        Label(accepting ? "正在验收…" : ticket.awaitsReview ? "完成验收" : "人工确认完成", systemImage: "checkmark")
                    }
                    .buttonStyle(MateButtonStyle(kind: .go))
                    .disabled(accepting)
                } else {
                    Button(ticket.awaitsAnswer ? "回答" : "查看工单", action: open).buttonStyle(MateButtonStyle(kind: .go))
                }
            }
        }
        .padding(11)
        .foregroundStyle(Palette.noteInk)
        .background(Palette.note, in: RoundedRectangle(cornerRadius: 2))
        .offset(y: dropped || reduceMotion ? 0 : -14)
        .opacity(dropped || reduceMotion ? 1 : 0)
        .onAppear { withAnimation(Motion.spring(0.6)) { dropped = true } }
    }
}

struct TicketDetailView: View {
    let model: MateState
    let retry: (Ticket) -> Void
    let accept: (Ticket) -> Void
    let waitLonger: (Ticket) -> Void
    let answer: (Ticket, String) -> Void
    let stop: (Ticket) -> Void
    let close: () -> Void
    @State private var showsWhy = false
    @State private var reply = ""
    @FocusState private var replying: Bool

    /// The live ticket when it is still open, so actions follow its current stage.
    private var ticket: Ticket? {
        guard let selected = model.selected else { return nil }
        return model.feed.linkedTickets.first { $0.id == selected.id } ?? model.feed.tickets.first { $0.id == selected.id } ?? selected
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Face(mood: .listening, size: 26)
                Text("工单详情").font(.system(size: 15, weight: .semibold))
                Spacer()
                Button("关闭详情", systemImage: "xmark", action: close).labelStyle(.iconOnly)
                    .buttonStyle(MateButtonStyle(kind: .plain)).help("关闭详情（Esc）")
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            Rectangle().fill(Palette.n150).frame(height: 1)
            if let ticket {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(ticket.title).font(.system(size: 18, weight: .semibold)).textSelection(.enabled)
                        HStack(spacing: 10) {
                            ticket.stageTag
                            SourceChip(icon: sourceIcon(ticket.source), name: ticket.sourceLabel,
                                       place: model.detail?.origin?.conversationName, who: model.detail?.sender)
                        }
                        HStack(spacing: 10) {
                            if let executor = ticket.executor { SourceChip(icon: .codex, name: executor) }
                            Text(ticket.endedAt ?? ticket.reportAt ?? ticket.updatedAt, format: .dateTime.month().day().hour().minute())
                                .font(.system(size: 11, design: .monospaced)).foregroundStyle(Palette.n500)
                        }
                        if let waiting = ticket.waiting {
                            Text(waiting.promise).font(.system(size: 13)).foregroundStyle(Palette.waitInk)
                        }
                        if ticket.awaitsAnswer && !ticket.summary.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("我想问你").font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.attnInk)
                                Text(ticket.summary).font(.system(size: 13)).textSelection(.enabled)
                            }
                            .padding(.leading, 10)
                            .overlay(alignment: .leading) { Rectangle().fill(Palette.attn).frame(width: 2) }
                        }
                        // The full summary replaces the shortened one once it loads.
                        let summary = model.detail.map(\.summary).flatMap { $0.isEmpty ? nil : $0 } ?? ticket.summary
                        if !summary.isEmpty && !(ticket.awaitsAnswer && summary == ticket.summary) {
                            Text(summary).font(.system(size: 13)).textSelection(.enabled)
                        }
                        if let detail = model.detail {
                            if let mandate = detail.mandate { why(mandate, rules: detail.basis?.rules ?? []) }
                            if !detail.destinations.isEmpty {
                                VStack(alignment: .leading, spacing: 6) {
                                    ForEach(detail.destinations) { destination in
                                        Link(destination: destination.url) {
                                            Label(destination.label, systemImage: "arrow.up.right").font(.system(size: 12))
                                        }
                                    }
                                }
                                .tint(Palette.waitInk)
                            }
                        }
                        if model.detailFailed {
                            Button("重试读取详情") { retry(ticket) }.buttonStyle(MateButtonStyle())
                        } else if model.detail == nil {
                            ProgressView().controlSize(.small)
                        }
                    }
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                if ticket.awaitsAnswer { answers(ticket) }
                else if ticket.canConfirmCompletion || ticket.overdue { actions(ticket) }
            }
        }
        .frame(width: 368, height: 376)
        .background(Palette.n0)
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .background { RoundedRectangle(cornerRadius: 14).fill(Palette.n0).shadow(color: .black.opacity(0.28), radius: 10, y: 8) }
        .foregroundStyle(Palette.n900)
        .frame(width: 388, height: 400)
        .environment(\.colorScheme, .light)
        .onExitCommand(perform: close)
    }

    /// Why it may do this: strength, scope, the team rules it matched and the policy version.
    private func why(_ mandate: TicketDetail.Mandate, rules: [TicketDetail.Basis.Rule]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { withAnimation(Motion.ease()) { showsWhy.toggle() } } label: {
                HStack(spacing: 4) { MateIcon.why.image(); Text("为什么能做").underline(color: Palette.n300) }
                    .font(.system(size: 11)).foregroundStyle(Palette.n500).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if showsWhy {
                Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 4) {
                    GridRow {
                        Text("强度").foregroundStyle(Palette.n500)
                        Text(mandate.strength == "explicit" ? "明确：有人直接交代" : "推断：它从对话里判断出来")
                    }
                    GridRow { Text("主动程度").foregroundStyle(Palette.n500); Text(levelName(model.feed.initiative)) }
                    if !mandate.scope.isEmpty {
                        GridRow { Text("范围").foregroundStyle(Palette.n500); ScopeChip(text: mandate.scope) }
                    }
                    GridRow {
                        Text("团队规则").foregroundStyle(Palette.n500)
                        Text(rules.isEmpty ? "没有命中" : rules.map(\.name).joined(separator: "、"))
                    }
                    GridRow {
                        Text("策略版本").foregroundStyle(Palette.n500)
                        Text(mandate.policyVersion.prefix(8)).font(.system(size: 11, design: .monospaced)).textSelection(.enabled)
                    }
                }
                .font(.system(size: 11)).foregroundStyle(Palette.n800)
                .padding(.horizontal, 10).padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.n100, in: RoundedRectangle(cornerRadius: 6))
            }
        }
    }

    /// Answer its question in one line, or tell it the work is no longer needed.
    private func answers(_ ticket: Ticket) -> some View {
        let busy = model.answering.contains(ticket.id)
        let text = reply.trimmingCharacters(in: .whitespacesAndNewlines)
        let send = { if !text.isEmpty && !busy { answer(ticket, text); reply = "" } }
        return VStack(alignment: .leading, spacing: 8) {
            Rectangle().fill(Palette.n150).frame(height: 1)
            VStack(alignment: .leading, spacing: 8) {
                TextField("回答它的问题，回车发出", text: $reply, axis: .vertical)
                    .lineLimit(1...4)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13))
                    .padding(.horizontal, 8).padding(.vertical, 6)
                    .background(Palette.n0, in: RoundedRectangle(cornerRadius: 6))
                    .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(replying ? Palette.n500 : Palette.n200, lineWidth: 1) }
                    .focused($replying)
                    .onSubmit(send)
                    .disabled(busy)
                HStack(spacing: 6) {
                    if model.failedAnswers[ticket.id] == ticket.updatedAt {
                        Text("没送到，再试一次").font(.system(size: 11)).foregroundStyle(Palette.failInk)
                    }
                    Spacer()
                    Button("不用做了") { stop(ticket) }
                        .buttonStyle(MateButtonStyle(kind: .plain)).disabled(busy)
                        .help("停掉这张工单，它不再做")
                    Button(busy ? "正在发…" : "回答", action: send)
                        .buttonStyle(MateButtonStyle(kind: .go)).disabled(busy || text.isEmpty)
                        .keyboardShortcut(.defaultAction)
                }
            }
            .padding(.horizontal, 16).padding(.bottom, 10)
        }
    }

    private func actions(_ ticket: Ticket) -> some View {
        VStack(spacing: 0) {
            Rectangle().fill(Palette.n150).frame(height: 1)
            HStack(spacing: 6) {
                if model.failedReviews[ticket.id] == ticket.updatedAt {
                    Text("验收没提交成功，再点一次").font(.system(size: 11)).foregroundStyle(Palette.failInk)
                }
                Spacer()
                if ticket.overdue { Button("再等一天") { waitLonger(ticket) }.buttonStyle(MateButtonStyle()) }
                if ticket.canConfirmCompletion {
                    let accepting = model.acceptingReviews.contains(ticket.id)
                    Button(accepting ? "正在验收…" : ticket.awaitsReview ? "完成验收" : "人工确认完成") { accept(ticket) }
                        .buttonStyle(MateButtonStyle(kind: .go)).disabled(accepting)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
        }
    }
}

/// Seconds left as 1:42, for a step counting down.
func countdown(to date: Date, now: Date) -> String {
    let left = max(0, Int(date.timeIntervalSince(now).rounded(.up)))
    return "\(left / 60):" + String(format: "%02d", left % 60)
}

/// 「先说后做」 inside a ticket row: what unlocked the step, what it will do, how long you have, and 「等等」.
struct StepLine: View {
    let quote: String
    let text: String
    let dueAt: Date
    let holding: Bool
    let hold: () -> Void

    init(step: Ticket.Step, holding: Bool, hold: @escaping () -> Void) {
        self.init(quote: step.quote, text: "我让 Codex 接着做：\(step.text)", dueAt: step.dueAt, holding: holding, hold: hold)
    }
    init(step: WatchedMatter.Step, holding: Bool, hold: @escaping () -> Void) {
        self.init(quote: step.quote, text: "我在你的 Codex 会话「\(step.chat)」里接着做：\(step.text)", dueAt: step.dueAt, holding: holding, hold: hold)
    }
    init(quote: String, text: String, dueAt: Date, holding: Bool, hold: @escaping () -> Void) {
        self.quote = quote; self.text = text; self.dueAt = dueAt; self.holding = holding; self.hold = hold
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            VStack(alignment: .leading, spacing: 4) {
                Text("\(quote)。").font(.system(size: 11)).foregroundStyle(Palette.n600).lineLimit(2)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(countdown(to: dueAt, now: context.date)).font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(Palette.attnInk)
                    Text("后\(text)").font(.system(size: 12)).foregroundStyle(Palette.n900).lineLimit(3)
                    Spacer(minLength: 0)
                    Button(holding ? "正在拦…" : "等等", action: hold).buttonStyle(MateButtonStyle()).disabled(holding)
                        .help("先不做这一步")
                }
            }
            .padding(.leading, 8)
            .overlay(alignment: .leading) { Rectangle().fill(Palette.attn).frame(width: 2) }
        }
    }
}

/// The bubble for a step it is about to take. It waits out the countdown with a line, and 「等等」 holds the step.
struct StepNoticeView: View {
    let title: String
    let quote: String
    let action: String
    let dueAt: Date
    var ticket: Ticket? = nil
    @State private var why = false
    let hold: () -> Void
    let open: () -> Void
    let dismiss: () -> Void
    @State private var shown = false
    @State private var left: CGFloat = 1
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let shape = UnevenRoundedRectangle(topLeadingRadius: 14, bottomLeadingRadius: 14, bottomTrailingRadius: 4, topTrailingRadius: 14)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text("Mate").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.n900)
                Text("先说后做").font(.system(size: 11))
                Spacer()
                LevelTag(level: .medium)
            }
            .font(.system(size: 11)).foregroundStyle(Palette.n500)
            .padding(.bottom, 6)
            Text(title).font(.system(size: 13, weight: .semibold)).lineLimit(2)
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text("\(quote)。\(countdown(to: dueAt, now: context.date)) 后\(action)")
                    .font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(4)
            }
            .padding(.top, 3)
            if let ticket {
                HStack {
                    ticket.sourceChip
                    if let scope = ticket.scope { ScopeChip(text: scope) }
                    Button("为什么能做") { why.toggle() }.buttonStyle(.plain).font(.system(size: 11))
                        .fixedSize().popover(isPresented:$why) { AuthorityView(ticket:ticket) }
                }.padding(.top, 6)
            }
            Text("不用回我，要拦就点等等。").font(.system(size: 11)).foregroundStyle(Palette.n500).padding(.top, 4)
            HStack(spacing: 6) {
                Button("等等", action: hold).buttonStyle(MateButtonStyle(kind: .go))
                Button("查看工单", action: open).buttonStyle(MateButtonStyle())
                Button("知道了", action: dismiss).buttonStyle(MateButtonStyle(kind: .plain)).help("关掉气泡，倒计时照常")
            }
            .padding(.top, 10)
        }
        .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 14)
        .frame(width: NoticeView.width, alignment: .leading)
        .background(Palette.n0)
        .overlay(alignment: .bottomLeading) {
            Rectangle().fill(Palette.attn).frame(height: 2).scaleEffect(x: left, anchor: .leading)
        }
        .clipShape(shape)
        .background { shape.fill(Palette.n0).shadow(color: .black.opacity(0.3), radius: 10, y: 8) }
        .foregroundStyle(Palette.n900)
        .scaleEffect(shown || reduceMotion ? 1 : 0.96, anchor: .bottomTrailing)
        .offset(x: shown || reduceMotion ? 0 : 12, y: shown || reduceMotion ? 0 : 8)
        .opacity(shown || reduceMotion ? 1 : 0)
        .padding(.horizontal, 11).padding(.top, 8).padding(.bottom, 16)
        .fixedSize(horizontal: false, vertical: true)
        .environment(\.colorScheme, .light)
        .onAppear {
            withAnimation(Motion.ease(0.35)) { shown = true }
            let remaining = max(0, dueAt.timeIntervalSinceNow)
            if !reduceMotion { withAnimation(.linear(duration: remaining)) { left = 0 } }
        }
    }
}
