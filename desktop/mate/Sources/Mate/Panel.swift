import AppKit
import SwiftUI

/// Tokens from design-prototypes/mate/tokens.css. One color has one meaning.
enum Palette {
    static let body = hex(0x24272C)
    static let paper = hex(0xFBFAF8)
    static let n150 = hex(0xEFEDE9)
    static let n200 = hex(0xE3E1DC)
    static let n500 = hex(0x90949B)
    static let n600 = hex(0x5B5F66)
    static let attn = hex(0xE2683C), attnSoft = hex(0xFBE6DC), attnInk = hex(0xB44A22)
    static let work = hex(0x4C9A6A), workSoft = hex(0xE1F0E6), workInk = hex(0x2F6E48)
    static let wait = hex(0x5C7CA3), waitSoft = hex(0xE4EBF3), waitInk = hex(0x3D5A80)
    static let fail = hex(0xB83A2E), failSoft = hex(0xF6DEDA), failInk = hex(0x8F2A20)

    private static func hex(_ value: Int) -> Color {
        Color(red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }
}

/// Solid tags show a state, outlined tags show a judgement.
struct Tag: View {
    enum Tone { case attn, work, wait, fail, neutral }
    let text: String
    let tone: Tone
    var outline = false

    var body: some View {
        let (stroke, soft, ink): (Color, Color, Color) = switch tone {
        case .attn: (Palette.attn, Palette.attnSoft, Palette.attnInk)
        case .work: (Palette.work, Palette.workSoft, Palette.workInk)
        case .wait: (Palette.wait, Palette.waitSoft, Palette.waitInk)
        case .fail: (Palette.fail, Palette.failSoft, Palette.failInk)
        case .neutral: (Palette.n200, Palette.n150, Palette.n600)
        }
        Text(text)
            .font(.system(size: 11, weight: .medium))
            .padding(.horizontal, 7)
            .frame(height: 20)
            .foregroundStyle(ink)
            .background {
                RoundedRectangle(cornerRadius: 4)
                    .fill(outline ? Color.clear : soft)
                    .strokeBorder(outline ? stroke : Color.clear, lineWidth: 1)
            }
    }
}

extension Ticket {
    var tone: Tag.Tone {
        switch (stage, action) {
        case (.person, "failed"), (.person, "acceptance_failed"): .fail
        case (.person, _): .attn
        case (.working, "queued"): .neutral
        case (.working, _): .work
        case (.idle, _): .wait
        case (.ended, _): .neutral
        }
    }
}

struct PanelView: View {
    let model: MateState
    let open: (Ticket) -> Void
    let accept: (Ticket) -> Void
    let waitLonger: (Ticket) -> Void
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

    private var inHand: [Ticket] { model.working }
    private var nothing: Bool {
        model.attention.isEmpty && inHand.isEmpty && model.watching.isEmpty && matters.isEmpty && staleCount == 0 && model.feed.proposals.isEmpty
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if !model.connected {
                        Text("连不上 DSH。它恢复后这里会自动更新。").font(.system(size: 12)).foregroundStyle(Palette.failInk)
                    } else if nothing {
                        Text("手上没事，也没有要你处理的。").font(.system(size: 13)).foregroundStyle(Palette.n600)
                    }
                    if !model.attention.isEmpty { section("要你", count: model.attention.count) { ForEach(model.attention) { needsYou($0) } } }
                    if !inHand.isEmpty { section("手上在做", count: inHand.count) { ForEach(inHand) { working($0) } } }
                    if !model.watching.isEmpty { section("替你盯着", count: model.watching.count) { ForEach(model.watching) { watched($0) } } }
                    if !matters.isEmpty || staleCount > 0 || !model.feed.proposals.isEmpty { watching }
                    if model.quiet && model.held > 0 {
                        section("攒着等你空", count: model.held) {
                            Text("勿扰期间攒着 \(model.held) 件，结束勿扰后再一件件说。").font(.system(size: 12)).foregroundStyle(Palette.n600)
                        }
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            Divider()
            footer
        }
        .frame(width: 360, height: 560)
        .background(Palette.paper, in: RoundedRectangle(cornerRadius: 14))
        .foregroundStyle(Palette.body)
        .shadow(color: .black.opacity(0.22), radius: 7, y: 5)
        .frame(width: 380, height: 580)
        .environment(\.colorScheme, .light)
        .onExitCommand(perform: close)
    }

    private var header: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Mate").font(.system(size: 15, weight: .semibold))
                Text(model.connected ? "要你 \(model.attention.count) · 在做 \(inHand.count)" : "DSH 未连接")
                    .font(.system(size: 11)).foregroundStyle(model.connected ? Palette.n600 : Palette.failInk)
            }
            Spacer()
            Button("关闭", systemImage: "xmark", action: close).labelStyle(.iconOnly).buttonStyle(.plain).help("关闭面板")
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    private func section<Content: View>(_ title: String, count: Int, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text(title).font(.system(size: 12, weight: .semibold))
                Text("\(count)").font(.system(size: 11, design: .monospaced)).foregroundStyle(Palette.n500)
            }
            content()
        }
    }

    private func row<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 4, content: content)
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.white, in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.n200, lineWidth: 1))
    }

    private func titleButton(_ ticket: Ticket) -> some View {
        Button { open(ticket) } label: {
            Text(ticket.title).font(.system(size: 13, weight: .semibold)).lineLimit(2).multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
        }
        .buttonStyle(.plain).help("打开工单详情")
    }

    private func needsYou(_ ticket: Ticket) -> some View {
        row {
            HStack {
                Tag(text: ticket.displayStatus, tone: ticket.overdue ? .attn : ticket.tone)
                if let hours = ticket.waitedHours, !ticket.overdue {
                    Text("已放 \(hours) 小时").font(.system(size: 11)).foregroundStyle(Palette.attnInk)
                }
                Spacer()
                Text(elapsed(since: ticket.reportAt ?? ticket.updatedAt) + "前").font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Palette.n500)
            }
            titleButton(ticket)
            if let waiting = ticket.waiting, ticket.overdue {
                Text("\(waiting.promise)，到现在没动静。").font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(2)
                messages(waiting)
            } else if !ticket.summary.isEmpty {
                Text(ticket.summary).font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(2)
            }
            HStack(spacing: 10) {
                if model.failedReviews[ticket.id] == ticket.updatedAt {
                    Text("验收没提交成功，再试一次").font(.system(size: 11)).foregroundStyle(Palette.failInk)
                }
                Spacer()
                if let codexURL = ticket.codexURL { Link("打开 Codex", destination: codexURL).font(.system(size: 11, weight: .medium)) }
                if ticket.overdue {
                    Button { waitLonger(ticket) } label: {
                        Text("再等一天").font(.system(size: 11, weight: .medium)).padding(.horizontal, 8).padding(.vertical, 5)
                            .foregroundStyle(.white).background(Palette.body, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .buttonStyle(.plain).help("一天后再回头看")
                }
                if ticket.canConfirmCompletion {
                    let accepting = model.acceptingReviews.contains(ticket.id)
                    Button { accept(ticket) } label: {
                        Text(accepting ? "正在验收…" : ticket.awaitsReview ? "完成验收" : "人工确认完成")
                            .font(.system(size: 11, weight: .medium)).padding(.horizontal, 8).padding(.vertical, 5)
                            .foregroundStyle(.white).background(Palette.body, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .buttonStyle(.plain).disabled(accepting)
                }
            }
        }
    }

    private func working(_ ticket: Ticket) -> some View {
        row {
            HStack {
                Tag(text: ticket.status, tone: ticket.tone)
                Spacer()
                if let startedAt = ticket.startedAt, ticket.stage == .working {
                    Text("已做 " + elapsed(since: startedAt)).font(.system(size: 11, design: .monospaced)).foregroundStyle(Palette.n500)
                }
            }
            titleButton(ticket)
            if let next = ticket.next, !next.isEmpty {
                Text("下一步：\(next)").font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(2)
            }
        }
    }

    private func messages(_ waiting: Ticket.Waiting) -> some View {
        Group {
            if waiting.newMessages > 0 {
                Text("原会话之后有 \(waiting.newMessages) 条新消息" + (waiting.latestMessage.map { "，最新：「\($0)」" } ?? ""))
                    .font(.system(size: 11)).foregroundStyle(Palette.waitInk).lineLimit(2)
            } else {
                Text("原会话之后没有新消息").font(.system(size: 11)).foregroundStyle(Palette.n500)
            }
        }
    }

    private func watched(_ ticket: Ticket) -> some View {
        row {
            HStack {
                Tag(text: ticket.waiting == nil ? ticket.status : "在等对方", tone: .wait)
                Spacer()
                if let waiting = ticket.waiting {
                    Text((waiting.until == nil ? "没约定时间，" : "") + "\(clock(waiting.due)) 回头看")
                        .font(.system(size: 11, design: .monospaced)).foregroundStyle(Palette.n500)
                }
            }
            titleButton(ticket)
            if let waiting = ticket.waiting {
                Text(waiting.promise).font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(2)
                messages(waiting)
            } else if !ticket.summary.isEmpty {
                Text(ticket.summary).font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(2)
            }
        }
    }

    private var watching: some View {
        let count = matters.count + model.feed.mattersMore + model.feed.proposals.count + staleCount
        return section("在留意的事", count: count) {
            ForEach(model.feed.proposals) { proposal in
                row {
                    HStack {
                        Tag(text: "本来会接", tone: .neutral, outline: true)
                        Spacer()
                        Text(elapsed(since: proposal.at) + "前").font(.system(size: 11, design: .monospaced)).foregroundStyle(Palette.n500)
                    }
                    Text(proposal.title).font(.system(size: 13, weight: .semibold)).lineLimit(2)
                    if let scope = proposal.scope { Text("范围：\(scope)").font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(2) }
                    if let request = proposal.request {
                        Text("「\(request)」").font(.system(size: 11)).foregroundStyle(Palette.n500).lineLimit(2)
                    }
                }
            }
            ForEach(matters) { matterRow($0) }
            if model.feed.mattersMore > 0 {
                Text("另有 \(model.feed.mattersMore) 件，先显示最新的。").font(.system(size: 11)).foregroundStyle(Palette.n500)
            }
            if staleCount > 0 {
                Button { showsStale.toggle() } label: {
                    Label("另有 \(staleCount) 件超过 3 天没更新", systemImage: showsStale ? "chevron.down" : "chevron.right")
                        .font(.system(size: 12)).foregroundStyle(Palette.n600)
                }
                .buttonStyle(.plain)
                if showsStale {
                    ForEach(staleMatters) { matterRow($0) }
                    if staleCount > staleMatters.count {
                        Text("还有 \(staleCount - staleMatters.count) 件没列出，处理完这些后会接着显示。")
                            .font(.system(size: 11)).foregroundStyle(Palette.n500)
                    }
                    Button("这 \(staleMatters.count) 件都不用跟了") { confirmsStale = true }
                        .font(.system(size: 12, weight: .medium)).buttonStyle(.plain).foregroundStyle(Palette.attnInk)
                        .confirmationDialog("这 \(staleMatters.count) 件都不用跟了？", isPresented: $confirmsStale) {
                            Button("都不用跟了", role: .destructive) { dismiss(staleMatters) }
                            Button("取消", role: .cancel) {}
                        } message: {
                            Text("它们会从在留意的事里关掉，不会进入夜间整理。")
                        }
                }
            }
        }
    }

    private func matterRow(_ matter: WatchedMatter) -> some View {
        row {
            HStack {
                Tag(text: matter.label, tone: matter.judgement == .ready ? .attn : .wait, outline: true)
                if let waitingFor = matter.waitingFor {
                    Text("在等 \(waitingFor)").font(.system(size: 11)).foregroundStyle(Palette.waitInk).lineLimit(1)
                }
                Spacer()
                Text(elapsed(since: matter.at) + "前").font(.system(size: 11, design: .monospaced)).foregroundStyle(Palette.n500)
            }
            Text(matter.title).font(.system(size: 13, weight: .semibold)).lineLimit(2)
            if !matter.next.isEmpty { Text(matter.next).font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(2) }
            HStack {
                Spacer()
                Button("不用跟了") { dismiss([matter]) }
                    .font(.system(size: 11, weight: .medium)).buttonStyle(.plain).foregroundStyle(Palette.n600)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.n200, lineWidth: 1))
                    .help("关掉这件事，不再留意")
            }
        }
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !model.feed.results.isEmpty {
                Button { showsResults.toggle() } label: {
                    Label("最近完成 \(model.feed.results.count) 件", systemImage: showsResults ? "chevron.down" : "chevron.right")
                        .font(.system(size: 12))
                }
                .buttonStyle(.plain)
                if showsResults {
                    ForEach(model.feed.results) { ticket in
                        Button { open(ticket) } label: {
                            HStack {
                                Text(ticket.title).font(.system(size: 12)).lineLimit(1)
                                Spacer()
                                Text(elapsed(since: ticket.endedAt ?? ticket.updatedAt) + "前").font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(Palette.n500)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            HStack(spacing: 14) {
                Button(model.quiet ? "结束勿扰" : "勿扰", action: toggleQuiet)
                Button(model.showsCompanion ? "隐藏角色" : "显示角色", action: toggleCompanion)
                Button(model.showsNotes ? "隐藏便签" : "显示便签", action: toggleNotes)
                Spacer()
                Button("退出", action: quit)
            }
            .buttonStyle(.plain)
            .font(.system(size: 12))
            .foregroundStyle(Palette.n600)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }
}
