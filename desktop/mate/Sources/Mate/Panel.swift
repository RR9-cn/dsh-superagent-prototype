import AppKit
import SwiftUI

/// The panel of design-prototypes/mate. Sections keep a fixed order, and one thing appears in only one of them.
func levelName(_ key: String) -> String {
    key == "scope" ? "按自主范围执行" : key == "direct" ? "直接做" : key == "remind" ? "只提醒" : key == "ask" ? "先问我" : "先说后做"
}

struct PanelView: View {
    @State private var expanded: String?
    @State private var destination = ""
    @State private var draft = ""
    @State private var composing = false
    @State private var saving = false
    @State private var feedback = ""

    private func compact(_ ticket: Ticket) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Button { expanded = expanded == ticket.id ? nil : ticket.id } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .top) {
                        Text(ticket.matterTitle ?? ticket.title).font(.system(size: 13, weight: .semibold)).lineLimit(2)
                        Spacer(minLength: 4)
                        if ticket.mine == true { Tag(text:"你在推进", tone:.wait, outline:true) }
                        else if ticket.paused == true { Tag(text: "已暂停", tone: .neutral) }
                        else if ticket.stage == .idle && !ticket.overdue { Tag(text: "等变化", tone: .wait, outline: true) }
                        else { ticket.stageTag }
                    }
                    let text = ticket.mine == true ? ticket.next ?? ticket.summary : ticket.needsYou ? ticket.summary : ticket.matterProgress ?? ticket.next ?? ticket.summary
                    if !text.isEmpty { Text(text).font(.system(size: 12)).foregroundStyle(Palette.n600).lineLimit(2) }
                }.multilineTextAlignment(.leading).contentShape(Rectangle())
            }.buttonStyle(.plain)
            if expanded == ticket.id {
                if ticket.needsYou { needsYou(ticket) }
                else if ticket.stage == .working { working(ticket) }
                else { watched(ticket) }
                Button("查看工单") { open(ticket) }.buttonStyle(MateButtonStyle())
            } else { stepLine(ticket) }
        }
    }

    private var targets: [String:String] {
        var result = Dictionary(matters.map { ($0.id, $0.title) }, uniquingKeysWith: { a,_ in a })
        for item in model.feed.tickets {
            if let id = item.matterId { result[id] = item.matterTitle ?? item.title }
        }
        return result
    }

    private func save(_ operation: @escaping @MainActor () async throws -> Void) {
        saving = true
        feedback = ""
        Task {
            defer { saving = false }
            do { try await operation() }
            catch { feedback = "没保存成功，请核对事项和连接后重试。" }
        }
    }

    private var preferences: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("主动程度").font(.system(size: 12))
                Spacer()
                Menu {
                    ForEach(["remind","ask","announce"], id: \.self) { key in
                        Button(levelName(key)) { save { try await model.setLevel(key) } }
                    }
                    Button("按自主范围执行") { save { try await model.setLevel("scope") } }
                    Divider()
                    Text("只影响授权工单的主动步骤。切换时拦下已有倒计时。合并和发布只提醒。")
                } label: {
                    HStack(spacing: 5) {
                        HStack(spacing: 2) {
                            ForEach(0..<4) { i in
                                RoundedRectangle(cornerRadius: 1).fill(i < (model.feed.initiative == "scope" ? 4 : model.feed.initiative == "announce" ? 3 : model.feed.initiative == "ask" ? 2 : 1) ? Palette.n900 : Palette.n200).frame(width: 3, height: 10)
                            }
                        }
                        Text(levelName(model.feed.initiative)).font(.system(size: 11))
                    }.padding(4).overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.n200))
                }.menuStyle(.borderlessButton).fixedSize().disabled(saving || !model.connected)
            }
            if composing {
                Picker("事项", selection: $destination) {
                    Text("选择事项").tag("")
                    ForEach(targets.keys.sorted(), id: \.self) { id in Text(targets[id] ?? "").tag(id) }
                }
                TextField("只补充到事项记忆", text: $draft, axis: .vertical).lineLimit(1...3)
                HStack {
                    Button("取消") { composing = false }.buttonStyle(MateButtonStyle(kind: .plain))
                    Spacer()
                    Button("补充信息") {
                        let id = destination, text = draft
                        save {
                            try await model.supplement(id, text)
                            feedback = "已记到事项里。"
                            draft = ""
                            composing = false
                        }
                    }.buttonStyle(MateButtonStyle(kind: .go))
                    .disabled(targets[destination] == nil || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || draft.count > 500 || saving)
                }
            } else {
                Button {
                    destination = targets.keys.first ?? ""
                    composing = true
                    feedback = ""
                } label: {
                    HStack { MateIcon.reply.image(); Text(targets.isEmpty ? "暂无可补充的事项" : "跟它说话…"); Spacer() }
                        .font(.system(size: 13)).foregroundStyle(Palette.n500).padding(10)
                        .background(.white, in: RoundedRectangle(cornerRadius: 6))
                        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.n200))
                }.buttonStyle(.plain).disabled(targets.isEmpty || !model.connected)
            }
            if !feedback.isEmpty { Text(feedback).font(.system(size: 12)) }
        }
    }

    let measured: (CGFloat) -> Void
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
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header
                hairline
                if model.holdFailed {
                    message("没确认拦截成功。请核对这一步的状态，仍在倒计时就再点等等。", ink: Palette.failInk)
                }
                if !model.connected {
                    message("连不上 DSH。它恢复后这里会自动更新。", ink: Palette.failInk)
                } else if nothing {
                    message("手上没事，也没有要你处理的。", ink: Palette.n500)
                }
                if !model.attention.isEmpty {
                    section(.why, "要你", count: model.attention.count) { rows(model.attention, compact) }
                }
                if !model.working.isEmpty {
                    section(.ticket, "手上在做", count: model.working.count) { rows(model.working, compact) }
                }
                if !model.watching.isEmpty {
                    section(.waiting, "替你盯着", count: model.watching.count) { rows(model.watching, compact) }
                }
                if noticing { watching }
                if !model.heldTickets.isEmpty { held }
                hairline
                footer
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measured($0) }
        }
        .scrollBounceBehavior(.basedOnSize)
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .background { RoundedRectangle(cornerRadius: 14).fill(Palette.n0).shadow(color: .black.opacity(0.28), radius: 10, y: 8) }
        .foregroundStyle(Palette.n900)
        .scaleEffect(model.panelOpen ? 1 : 0.92, anchor: .bottomTrailing)
        .offset(y: model.panelOpen ? 0 : 10)
        .opacity(model.panelOpen ? 1 : 0)
        .animation(Motion.reduced ? nil : Motion.ease(), value: model.panelOpen)
        .padding(10)
        .environment(\.colorScheme, .light)
        .onExitCommand(perform: close)
    }

    private var hairline: some View { Rectangle().fill(Palette.n150).frame(height: 1) }

    private func message(_ text: String, ink: Color) -> some View {
        Text(text).font(.system(size: 12)).foregroundStyle(ink).padding(.horizontal, 16).padding(.vertical, 14)
    }

    private var header: some View {
        HStack(spacing: 10) {
            Face(mood: model.connected ? .listening : .offline, size: 24)
            Text("超级助手").font(.system(size: 15, weight: .semibold))
            Menu {
                Button(model.showsCompanion ? "隐藏角色" : "显示角色", action: toggleCompanion)
                Button(model.showsNotes ? "隐藏便签" : "显示便签", action: toggleNotes)
                Divider()
                Button("退出", action: quit)
            } label: { Image(systemName: "ellipsis") }.menuStyle(.borderlessButton).fixedSize()
            Spacer(minLength: 8)
            Button(action: toggleQuiet) {
                HStack(spacing: 5) { MateIcon.dnd.image(); Text(model.quiet ? "勿扰中" : "勿扰") }
            }
            .buttonStyle(MateButtonStyle(pressed: model.quiet))
            .help(model.quiet ? "结束勿扰，把攒着的一次说完" : "勿扰时收起气泡和便签")
            Button("关闭", systemImage: "xmark", action: close).labelStyle(.iconOnly)
                .buttonStyle(MateButtonStyle(kind: .plain)).help("关闭面板（Esc）")
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    private func section<Content: View>(_ icon: MateIcon, _ title: String, count: Int, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {

                Text(title).font(.system(size: 12, weight: .semibold)).tracking(0.6)
                Text("\(count)").font(.system(size: 11, design: .monospaced)).padding(4).background(Palette.n100, in: RoundedRectangle(cornerRadius: 4))
            }
            .foregroundStyle(Palette.n500)
            content()
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)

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
                    Text(ticket.matterTitle ?? title).font(.system(size: 13, weight: .medium)).lineLimit(2).multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                }
                .buttonStyle(.plain).help("打开工单详情")
            } else {
                Text(title).font(.system(size: 13, weight: .medium)).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            }
            trailing()
        }
    }

    @ViewBuilder private func linked(_ id: String?) -> some View {
        if let id {
            let children = model.feed.linkedTickets.filter { $0.matterId == id }
            if children.count > 1 || children.contains(where: { child in child.awaitsAnswer && model.feed.tickets.contains { $0.id == child.id && $0.stage == .idle } }) {
                DisclosureGroup("关联工单 · \(children.count)") {
                    ForEach(children) { child in
                        Button { open(child) } label: {
                            HStack {
                                Text(child.title).lineLimit(2)
                                Spacer()
                                child.stageTag
                            }
                        }.buttonStyle(.plain)
                    }
                }.font(.system(size: 12))
            }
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

            linked(ticket.matterId)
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

            linked(ticket.matterId)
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
            if let preference = step.preference {
                Text(step.quote + " · 我建议" + step.text).font(.system(size: 12))
                HStack {
                    if preference == "ask" {
                        Button("同意执行") { save { try await model.approve(ticket) } }.buttonStyle(MateButtonStyle(kind: .go)).disabled(saving)
                    }
                    Button("不用了") { hold(ticket) }.buttonStyle(MateButtonStyle())
                }
            } else {
                StepLine(step: step, holding: model.holdingSteps.contains(step.id)) { hold(ticket) }.padding(.top, 2)
            }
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
            linked(ticket.matterId)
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
            Button { expanded = expanded == matter.id ? nil : matter.id } label: {
                line(matter.title) {
                    Tag(text: matter.label, tone: matter.judgement == .ready ? .attn : .wait, outline: true)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            if !matter.next.isEmpty { detail(matter.next) }
            if expanded == matter.id || matter.step != nil {
            sub {
                if let source = matter.source { SourceChip(icon: sourceIcon(source), name: sourceName(source)) }
                if let waitingFor = matter.waitingFor { Text("在等 \(waitingFor)").foregroundStyle(Palette.waitInk) }
                ago(matter.at)
            }

            linked(matter.id)
            if let step = matter.step {
                StepLine(step: step, holding: model.holdingSteps.contains(step.id)) { holdMatter(matter) }.padding(.top, 2)
            }
            HStack {
                Spacer()
                Button("不用跟了") { dismiss([matter]) }.buttonStyle(MateButtonStyle(kind: .plain)).help("关掉这件事，不再留意")
            }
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
                Text("结束勿扰后，我会把待处理的事放回上面。").font(.system(size: 11)).foregroundStyle(Palette.n500)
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
            preferences
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
    }
}
