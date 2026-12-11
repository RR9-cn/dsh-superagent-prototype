import AppKit
import SwiftUI

/// The panel of design-prototypes/mate. Sections keep a fixed order, and one thing appears in only one of them.
struct PanelView: View {
    let model: MateState
    let open: (Ticket) -> Void
    let accept: (Ticket) -> Void
    let waitLonger: (Ticket) -> Void
    let hold: (Ticket) -> Void
    let holdMatter: (WatchedMatter) -> Void
    let dismiss: ([WatchedMatter]) -> Void
    let close: () -> Void
    let toggleQuiet: () -> Void
    let toggleCompanion: () -> Void
    let toggleNotes: () -> Void
    let quit: () -> Void
    @State private var showsResults = false
    @State private var showsStale = false
    @State private var confirmsStale = false

    private var matters: [WatchedMatter] { model.feed.matters.filter { !model.dismissing.contains($0.id) } }
    private var staleMatters: [WatchedMatter] { model.feed.staleMatters.filter { !model.dismissing.contains($0.id) } }
    private var staleCount: Int { max(0, model.feed.staleCount - model.feed.staleMatters.count + staleMatters.count) }
    private var noticing: Bool { !matters.isEmpty || staleCount > 0 || !model.feed.proposals.isEmpty }
    private var nothing: Bool {
        model.attention.isEmpty && model.working.isEmpty && model.watching.isEmpty && !noticing && model.heldTickets.isEmpty
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            hairline
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if !model.connected {
                        message("连不上 DSH。它恢复后这里会自动更新。", ink: Palette.failInk)
                    } else if nothing {
                        message("手上没事，也没有要你处理的。", ink: Palette.n500)
                    }
                    if !model.attention.isEmpty {
                        section(.why, "要你", count: model.attention.count) { rows(model.attention, needsYou) }
                    }
                    if !model.working.isEmpty {
                        section(.ticket, "手上在做", count: model.working.count) { rows(model.working, working) }
                    }
                    if !model.watching.isEmpty {
                        section(.waiting, "替你盯着", count: model.watching.count) { rows(model.watching, watched) }
                    }
                    if noticing { watching }
                    if !model.heldTickets.isEmpty { held }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            hairline
            footer
        }
        .frame(width: 360, height: 560)
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .background { RoundedRectangle(cornerRadius: 14).fill(Palette.n0).shadow(color: .black.opacity(0.28), radius: 10, y: 8) }
        .foregroundStyle(Palette.n900)
        .frame(width: 380, height: 580)
        .environment(\.colorScheme, .light)
        .onExitCommand(perform: close)
    }

    private var hairline: some View { Rectangle().fill(Palette.n150).frame(height: 1) }

    private func message(_ text: String, ink: Color) -> some View {
        Text(text).font(.system(size: 12)).foregroundStyle(ink).padding(.horizontal, 16).padding(.vertical, 14)
    }

    private var header: some View {
        HStack(spacing: 10) {
            Face(mood: model.connected ? .listening : .offline, size: 32)
            VStack(alignment: .leading, spacing: 1) {
                Text("Mate").font(.system(size: 15, weight: .semibold))
                Text(model.statusText(model.baseMood)).font(.system(size: 11))
                    .foregroundStyle(model.connected ? Palette.n500 : Palette.failInk).lineLimit(1)
            }
            Spacer(minLength: 8)
            Button(action: toggleQuiet) {
                HStack(spacing: 5) { MateIcon.dnd.image(); Text(model.quiet ? "勿扰中" : "勿扰") }
            }
            .buttonStyle(MateButtonStyle(pressed: model.quiet))
            .help(model.quiet ? "结束勿扰，把攒着的一次说完" : "勿扰：不弹气泡，便签退到桌面底层")
            Button("关闭", systemImage: "xmark", action: close).labelStyle(.iconOnly)
                .buttonStyle(MateButtonStyle(kind: .plain)).help("关闭面板（Esc）")
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    private func section<Content: View>(_ icon: MateIcon, _ title: String, count: Int, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                icon.image()
                Text(title).font(.system(size: 11, weight: .semibold)).tracking(0.6)
                Text("\(count)").font(.system(size: 11, design: .monospaced))
            }
            .foregroundStyle(Palette.n500)
            content()
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { hairline }
    }

    /// Rows of a section, divided by hairlines.
    private func rows<Item: Identifiable, Row: View>(_ items: [Item], _ row: @escaping (Item) -> Row) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 { hairline }
                row(item)
            }
        }
    }

    private func line<Trailing: View>(_ title: String, open ticket: Ticket? = nil, @ViewBuilder trailing: () -> Trailing) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if let ticket {
                Button { open(ticket) } label: {
                    Text(title).font(.system(size: 13, weight: .medium)).lineLimit(2).multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                }
                .buttonStyle(.plain).help("打开工单详情")
            } else {
                Text(title).font(.system(size: 13, weight: .medium)).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            }
            trailing()
        }
    }

    private func sub<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 10, content: content).font(.system(size: 11)).foregroundStyle(Palette.n500).lineLimit(1)
    }

    private func detail(_ text: String) -> some View {
        Text(text).font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(2)
    }

    private func ago(_ date: Date) -> some View {
        Text(elapsed(since: date) + "前").font(.system(size: 11, design: .monospaced))
    }

    private func needsYou(_ ticket: Ticket) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            line(ticket.title, open: ticket) { ticket.stageTag }
            sub {
                ticket.sourceChip
                ago(ticket.reportAt ?? ticket.updatedAt)
                if let hours = ticket.waitedHours, !ticket.overdue {
                    Text("已放 \(hours) 小时").foregroundStyle(Palette.attnInk)
                }
            }
            if let waiting = ticket.waiting, ticket.overdue {
                detail("\(waiting.promise)，到现在没动静。")
                messages(waiting)
            } else if !ticket.summary.isEmpty {
                detail(ticket.summary)
            }
            stepLine(ticket)
            HStack(spacing: 6) {
                if model.failedReviews[ticket.id] == ticket.updatedAt {
                    Text("验收没提交成功，再点一次").font(.system(size: 11)).foregroundStyle(Palette.failInk)
                }
                Spacer(minLength: 0)
                if let codexURL = ticket.codexURL {
                    Link(destination: codexURL) { HStack(spacing: 5) { MateIcon.codex.image(); Text("打开 Codex") } }
                        .buttonStyle(MateButtonStyle())
                }
                if ticket.overdue {
                    Button("再等一天") { waitLonger(ticket) }.buttonStyle(MateButtonStyle()).help("一天后再回头看")
                }
                if ticket.canConfirmCompletion {
                    let accepting = model.acceptingReviews.contains(ticket.id)
                    Button(accepting ? "正在验收…" : ticket.awaitsReview ? "完成验收" : "人工确认完成") { accept(ticket) }
                        .buttonStyle(MateButtonStyle(kind: .go)).disabled(accepting)
                } else if !ticket.overdue {
                    Button(ticket.awaitsAnswer ? "回答" : "处理") { open(ticket) }.buttonStyle(MateButtonStyle(kind: .go))
                }
            }
            .padding(.top, 2)
        }
    }

    private func working(_ ticket: Ticket) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            line(ticket.title, open: ticket) { ticket.stageTag }
            sub {
                if let executor = ticket.executor { SourceChip(icon: .codex, name: executor) }
                if let startedAt = ticket.startedAt, ticket.stage == .working, ticket.action != "queued" {
                    Text("已做 " + elapsed(since: startedAt)).font(.system(size: 11, design: .monospaced))
                }
            }
            if let next = ticket.next, !next.isEmpty { detail("下一步：\(next)") }
            stepLine(ticket)
        }
    }

    @ViewBuilder private func stepLine(_ ticket: Ticket) -> some View {
        if let step = ticket.step {
            StepLine(step: step, holding: model.holdingSteps.contains(step.id)) { hold(ticket) }.padding(.top, 2)
        }
    }

    private func messages(_ waiting: Ticket.Waiting) -> some View {
        Group {
            if waiting.newMessages > 0 {
                Text("原会话之后有 \(waiting.newMessages) 条新消息" + (waiting.latestMessage.map { "，最新：「\($0)」" } ?? ""))
                    .foregroundStyle(Palette.waitInk)
            } else {
                Text("原会话之后没有新消息").foregroundStyle(Palette.n500)
            }
        }
        .font(.system(size: 11)).lineLimit(2)
    }

    private func watched(_ ticket: Ticket) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            line(ticket.title, open: ticket) {
                Tag(text: ticket.waiting == nil ? ticket.status : "在等对方", tone: .wait, icon: .waiting)
            }
            sub {
                ticket.sourceChip
                if let waiting = ticket.waiting {
                    Text((waiting.until == nil ? "没约定时间，" : "") + "\(clock(waiting.due)) 回头看")
                        .font(.system(size: 11, design: .monospaced))
                }
            }
            if let waiting = ticket.waiting {
                detail(waiting.promise)
                messages(waiting)
            } else if !ticket.summary.isEmpty {
                detail(ticket.summary)
            }
            stepLine(ticket)
        }
    }

    private var watching: some View {
        let count = matters.count + model.feed.mattersMore + model.feed.proposals.count + staleCount
        return section(.matter, "在留意的事", count: count) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(model.feed.proposals) { proposal in
                    VStack(alignment: .leading, spacing: 5) {
                        line(proposal.title) { Tag(text: "本来会接", tone: .neutral, outline: true) }
                        sub {
                            if let source = proposal.source { SourceChip(icon: sourceIcon(source), name: sourceName(source)) }
                            ago(proposal.at)
                        }
                        if let scope = proposal.scope { ScopeChip(text: scope) }
                        if let request = proposal.request {
                            Text("「\(request)」").font(.system(size: 11)).foregroundStyle(Palette.n500).lineLimit(2)
                        }
                    }
                    hairline
                }
                rows(matters, matterRow)
                if model.feed.mattersMore > 0 {
                    Text("另有 \(model.feed.mattersMore) 件，先显示最新的。").font(.system(size: 11)).foregroundStyle(Palette.n500)
                }
                if staleCount > 0 { stale }
            }
        }
    }

    private var stale: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { withAnimation(Motion.ease()) { showsStale.toggle() } } label: {
                Label("另有 \(staleCount) 件超过 3 天没更新", systemImage: showsStale ? "chevron.down" : "chevron.right")
                    .font(.system(size: 12)).foregroundStyle(Palette.n600).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if showsStale {
                rows(staleMatters, matterRow)
                if staleCount > staleMatters.count {
                    Text("还有 \(staleCount - staleMatters.count) 件没列出，处理完这些后会接着显示。")
                        .font(.system(size: 11)).foregroundStyle(Palette.n500)
                }
                Button("这 \(staleMatters.count) 件都不用跟了") { confirmsStale = true }
                    .buttonStyle(MateButtonStyle())
                    .confirmationDialog("这 \(staleMatters.count) 件都不用跟了？", isPresented: $confirmsStale) {
                        Button("都不用跟了", role: .destructive) { dismiss(staleMatters) }
                        Button("取消", role: .cancel) {}
                    } message: {
                        Text("它们会从在留意的事里关掉，不会进入夜间整理。")
                    }
            }
        }
    }

    private func matterRow(_ matter: WatchedMatter) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            line(matter.title) {
                Tag(text: matter.label, tone: matter.judgement == .ready ? .attn : .wait, outline: true)
            }
            sub {
                if let source = matter.source { SourceChip(icon: sourceIcon(source), name: sourceName(source)) }
                if let waitingFor = matter.waitingFor { Text("在等 \(waitingFor)").foregroundStyle(Palette.waitInk) }
                ago(matter.at)
            }
            if !matter.next.isEmpty { detail(matter.next) }
            if let step = matter.step {
                StepLine(step: step, holding: model.holdingSteps.contains(step.id)) { holdMatter(matter) }.padding(.top, 2)
            }
            HStack {
                Spacer()
                Button("不用跟了") { dismiss([matter]) }.buttonStyle(MateButtonStyle(kind: .plain)).help("关掉这件事，不再留意")
            }
        }
    }

    private var held: some View {
        section(.queue, "攒着等你空", count: model.heldTickets.count) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(model.heldTickets) { ticket in
                    HStack(spacing: 8) {
                        Button { open(ticket) } label: {
                            Text(ticket.title).font(.system(size: 13)).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        Text(clock(ticket.reportAt ?? ticket.updatedAt)).font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(Palette.n500)
                    }
                }
                Text("结束勿扰后我一件件说。").font(.system(size: 11)).foregroundStyle(Palette.n500)
            }
        }
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !model.feed.results.isEmpty {
                Button { withAnimation(Motion.ease()) { showsResults.toggle() } } label: {
                    Label("最近完成 \(model.feed.results.count) 件", systemImage: showsResults ? "chevron.down" : "chevron.right")
                        .font(.system(size: 12)).foregroundStyle(Palette.n600).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if showsResults {
                    ForEach(model.feed.results) { ticket in
                        Button { open(ticket) } label: {
                            HStack {
                                Text(ticket.title).font(.system(size: 12)).lineLimit(1)
                                Spacer()
                                ago(ticket.endedAt ?? ticket.updatedAt).foregroundStyle(Palette.n500)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            HStack(spacing: 2) {
                Button(model.showsCompanion ? "隐藏角色" : "显示角色", action: toggleCompanion)
                Button(model.showsNotes ? "隐藏便签" : "显示便签", action: toggleNotes)
                Spacer()
                Button("退出", action: quit)
            }
            .buttonStyle(MateButtonStyle(kind: .plain))
            .padding(.horizontal, -6)
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
    }
}
