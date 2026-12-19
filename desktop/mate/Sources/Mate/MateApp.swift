import AppKit
import SwiftUI

@MainActor
@Observable
final class MateState {
    var supplement: (String,String) async throws -> Void = { _,_ in throw URLError(.notConnectedToInternet) }
    var setLevel: (String) async throws -> Void = { _ in throw URLError(.notConnectedToInternet) }
    var approve: (Ticket) async throws -> Void = { _ in throw URLError(.notConnectedToInternet) }
    var picked: [String:Date] = [:]
    var notes: [Ticket] { (feed.tickets.filter(\.canConfirmCompletion) + feed.results).filter { picked[$0.id] != $0.updatedAt } }
    var feed = TicketFeed.empty
    var connected = false
    var selected: Ticket?
    var detail: TicketDetail?
    var detailFailed = false
    var quiet = UserDefaults.standard.bool(forKey: "quiet")
    var showsCompanion = UserDefaults.standard.object(forKey: "showsCompanion") as? Bool ?? true
    var showsNotes = UserDefaults.standard.object(forKey: "showsDesktopNotes") as? Bool ?? true
    var acceptingReviews: Set<String> = []
    var failedReviews: [String: Date] = [:]
    /// Tickets whose answer or stop is on its way, and the ticket version a failed one was sent for.
    var answering: Set<String> = []
    var failedAnswers: [String: Date] = [:]
    /// Notices held back while do-not-disturb is on, newest first.
    var heldTickets: [Ticket] = []
    /// Matters dismissed on the panel, hidden until the next snapshot drops them.
    var dismissing: Set<String> = []
    /// Steps whose 「等等」 is on its way.
    var holdFailed = false
    var holdingSteps: Set<String> = []
    var panelOpen = false
    /// Set for about two seconds after a ticket ends, so it shows that something just finished.
    var finishedAt: Date?

    var attention: [Ticket] { feed.tickets.filter { ticket in (ticket.needsYou || ticket.step != nil) && !heldTickets.contains { $0.id == ticket.id } } }
    var working: [Ticket] { feed.tickets.filter { $0.stage == .working && $0.step == nil } }
    /// Waiting on someone else and not yet overdue.
    var watching: [Ticket] { feed.tickets.filter { $0.stage == .idle && !$0.overdue && $0.step == nil } }
    var reviews: [Ticket] { feed.tickets.filter(\.awaitsReview) }
    var blocked: Ticket? { attention.first(where: \.isBlocked) }
    /// A ticket with a step counting down, which it wants to tell you about.
    var countingDown: Ticket? { feed.tickets.first { $0.step != nil } }
    /// A matter whose own Codex chat it is about to continue.
    var countingMatter: WatchedMatter? { feed.matters.first { $0.step != nil } }

    /// What it is doing, without the panel being open. While quiet it holds everything back.
    var baseMood: Face.Mood {
        if !connected { return .offline }
        if quiet { return .holding }
        if finishedAt != nil { return .done }
        if blocked != nil { return .blocked }
        if !attention.isEmpty || countingDown != nil || countingMatter != nil { return .wants }
        return working.contains(where: { $0.action != "queued" }) ? .working : .idle
    }
    var mood: Face.Mood { panelOpen && connected ? .listening : baseMood }

    /// One line in its own words, for the menu bar and the panel header.
    func statusText(_ mood: Face.Mood) -> String {
        func short(_ text: String) -> String { text.count > 14 ? text.prefix(14) + "…" : text }
        switch mood {
        case .offline: return "连不上 DSH"
        case .holding: return heldTickets.isEmpty ? "勿扰中" : "勿扰中，攒着 \(heldTickets.count) 件"
        case .done: return "刚做完一件"
        case .blocked: return "卡住了：\(short(blocked?.title ?? ""))"
        case .wants:
            if attention.isEmpty, let ticket = countingDown { return "先说后做：\(short(ticket.title))" }
            if attention.isEmpty, let matter = countingMatter { return "先说后做：\(short(matter.title))" }
            return attention.count == 1 ? "要你：\(short(attention[0].title))" : "\(attention.count) 件要你"
        case .working:
            let running = working.filter { $0.action != "queued" }
            return "在做：\(short(running.first?.title ?? ""))" + (running.count > 1 ? " 等 \(running.count) 件" : "")
        case .idle, .listening: return "在旁边"
        }
    }
}

private final class MatePanel: NSPanel {
    var acceptsKeyboard = false
    override var canBecomeKey: Bool { acceptsKeyboard }
}

@main
@MainActor
final class MateApp: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let model = MateState()
    private let client = DSHClient(endpointFile: {
        if let path = ProcessInfo.processInfo.environment["MATE_ENDPOINT_FILE"] { return URL(fileURLWithPath: path) }
        return FileManager.default.homeDirectoryForCurrentUser
            .appending(path: ".dsh/state/superagent-desktop/mate-endpoint.json")
    }())
    private var statusItem: NSStatusItem?
    private var companion: NSPanel?
    private var detailWindow: NSPanel?
    private var panelWindow: NSPanel?
    private var panelContentHeight: CGFloat = 208
    private var monitors: [Any] = []
    private var retract: Task<Void, Never>?
    private var isSuggestion = false
    private var bubble: NSPanel?
    /// The step whose countdown bubble is up, and the steps seen in the last snapshot.
    private var presentedStep: String?
    private var previousSteps: Set<String>?
    private var noteWindows: [String: NSPanel] = [:]
    private var polling: Task<Void, Never>?
    private var detailRequest: Task<Void, Never>?
    private var dismissNotice: Task<Void, Never>?
    private var previous: [String: String]?
    private var pending: [String: Ticket] = [:]
    /// Tickets whose pending notice is a reminder. A desktop note does not replace it, so the bubble still appears.
    private var reminders = Set<String>()
    private var previousReminders: [String: Date]?
    private var previousResults: Set<String>?
    private var finishFlash: Task<Void, Never>?
    private var presented: Ticket?
    private var presentedReminder = false

    static func main() {
        let app = NSApplication.shared
        let delegate = MateApp()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        model.supplement = { [weak self] id,text in try await self?.client.supplement(id,text:text); await self?.refresh() }
        model.setLevel = { [weak self] level in try await self?.client.setLevel(level); await self?.refresh() }
        model.approve = { [weak self] ticket in try await self?.client.approve(ticket); await self?.refresh() }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.setAccessibilityLabel("Mate")
        item.button?.imagePosition = .imageLeading
        item.button?.target = self
        item.button?.action = #selector(togglePanel)
        statusItem = item
        observeStatus()

        let companion = floating(size: NSSize(width: 86, height: 84), interactive: false)
        companion.title = "Mate 桌面助手"
        companion.contentView = NSHostingView(rootView: CompanionView(model: model) { [weak self] in self?.togglePanel() })
        self.companion = companion
        NotificationCenter.default.addObserver(self, selector: #selector(placeWindows),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)
        placeWindows()
        if model.showsCompanion { companion.orderFrontRegardless() }
        polling = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: .seconds(4))
            }
        }
    }

    @objc private func togglePanel() {
        if model.panelOpen { closePanel(); return }
        retract?.cancel()
        if isSuggestion || (presented != nil && !presentedReminder && presented?.needsYou != true) { clearNotice() }
        if detailWindow?.isVisible == true { closeDetail(showsNotice: false) }
        if panelWindow == nil {
            let panel = floating(size: NSSize(width: 368, height: panelContentHeight + 20), interactive: true)
            panel.title = "Mate"
            let host = NSHostingView(rootView: PanelView(measured: { [weak self] height in
                guard let self, panelContentHeight != height else { return }
                panelContentHeight = height
                placeWindows()
            }, model: model,
                open: { [weak self] in self?.open($0) }, accept: { [weak self] in self?.acceptReview($0) },
                waitLonger: { [weak self] in self?.waitLonger($0) }, hold: { [weak self] in self?.holdStep($0) },
                holdMatter: { [weak self] in self?.holdMatterStep($0) },
                dismiss: { [weak self] in self?.dismiss($0) },
                close: { [weak self] in self?.closePanel() }, toggleQuiet: { [weak self] in self?.toggleQuiet() },
                toggleCompanion: { [weak self] in self?.toggleCompanion() }, toggleNotes: { [weak self] in self?.toggleNotes() },
                quit: { NSApp.terminate(nil) }))
            host.sizingOptions = []
            panel.contentView = host
            panelWindow = panel
        }
        placeWindows()
        panelWindow?.contentView?.layoutSubtreeIfNeeded()
        panelWindow?.ignoresMouseEvents = false
        panelWindow?.makeKeyAndOrderFront(nil)
        model.panelOpen = true
        placeWindows()
        bubble?.orderFrontRegardless()
        watchOutsideClicks()
    }

    private func watchOutsideClicks() {
        let clicks: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
        if let global = NSEvent.addGlobalMonitorForEvents(matching: clicks, handler: { [weak self] _ in
            self?.closePanel()
        }) { monitors.append(global) }
        if let local = NSEvent.addLocalMonitorForEvents(matching: clicks.union(.keyDown), handler: { [weak self] event in
            guard let self, let window = event.window else { return event }
            if event.type == .keyDown {
                if window === panelWindow, event.keyCode == 53,
                   (window.firstResponder as? NSTextView)?.hasMarkedText() != true {
                    closePanel()
                    return nil
                }
            } else if window !== panelWindow && window !== companion && window !== statusItem?.button?.window
                        && window.parent !== panelWindow && window.level < .popUpMenu {
                closePanel()
            }
            return event
        }) { monitors.append(local) }
    }

    private func closePanel(immediate: Bool = false) {
        monitors.forEach(NSEvent.removeMonitor)
        monitors.removeAll()
        retract?.cancel()
        model.panelOpen = false
        panelWindow?.ignoresMouseEvents = true
        if immediate || Motion.reduced {
            panelWindow?.orderOut(nil)
            placeWindows()
            if !immediate { showNextNotice() }
            return
        }
        retract = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(220))
            guard !Task.isCancelled, let self else { return }
            panelWindow?.orderOut(nil)
            placeWindows()
            showNextNotice()
        }
    }

    /// Fades a window in over 220ms, or shows it at once when the person asked for reduced motion.
    private func reveal(_ window: NSWindow, key: Bool) {
        let animate = !Motion.reduced && !window.isVisible
        if animate { window.alphaValue = 0 }
        if key { window.makeKeyAndOrderFront(nil) } else { window.orderFrontRegardless() }
        guard animate else { window.alphaValue = 1; return }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.22
            context.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.7, 0.2, 1)
            window.animator().alphaValue = 1
        }
    }

    /// Keeps the menu bar item in step with its mood: a glyph, a colored dot and one line of status.
    private func observeStatus() {
        withObservationTracking { updateStatusItem() } onChange: {
            Task { @MainActor [weak self] in self?.observeStatus() }
        }
    }

    private func updateStatusItem() {
        guard let button = statusItem?.button else { return }
        let mood = model.baseMood
        let renderer = ImageRenderer(content: MenuGlyph(mood: mood))
        renderer.scale = 2
        if let image = renderer.nsImage {
            image.isTemplate = true
            button.image = image
        }
        let dot: NSColor? = switch mood {
        case .wants, .blocked: NSColor(Palette.attn)
        case .working, .done: NSColor(Palette.work)
        case .offline: NSColor(Palette.fail)
        default: nil
        }
        let font = NSFont.menuBarFont(ofSize: 0)
        let title = NSMutableAttributedString()
        if let dot { title.append(NSAttributedString(string: " ●", attributes: [.foregroundColor: dot, .font: NSFont.systemFont(ofSize: 7)])) }
        if mood != .idle { title.append(NSAttributedString(string: " " + model.statusText(mood), attributes: [.font: font])) }
        button.attributedTitle = title
        button.toolTip = "Mate · " + model.statusText(mood)
    }

    /// Shows for about two seconds that a ticket just ended.
    private func flashDone() {
        model.finishedAt = .now
        finishFlash?.cancel()
        finishFlash = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2.2))
            if !Task.isCancelled { self?.model.finishedAt = nil }
        }
    }

    @objc private func quit() { NSApp.terminate(nil) }

    private func refresh() async {
        do {
            let feed = try await client.snapshot()
            guard !Task.isCancelled else { return }
            if let quiet = feed.quiet, quiet != model.quiet { applyQuiet(quiet) }
            let tickets = feed.linkedTickets + feed.tickets + feed.results
            let current = Dictionary(feed.tickets.compactMap { ticket in ticket.noticeKey.map { (ticket.id, $0) } },
                uniquingKeysWith: { first, _ in first })
            pending = pending.filter { current[$0.key] == $0.value.noticeKey }
            for ticket in feed.tickets where current[ticket.id] != nil && current[ticket.id] != previous?[ticket.id] {
                pending[ticket.id] = ticket
            }
            let reminded = Dictionary(feed.tickets.compactMap { ticket in ticket.remindedAt.map { (ticket.id, $0) } },
                uniquingKeysWith: { first, _ in first })
            if let previousReminders {
                for ticket in feed.tickets where reminded[ticket.id] != nil && reminded[ticket.id] != previousReminders[ticket.id] {
                    pending[ticket.id] = ticket
                    reminders.insert(ticket.id)
                }
            }
            reminders.formIntersection(pending.keys)
            previousReminders = reminded
            if let presented, current[presented.id] != presented.noticeKey { clearNotice() }
            previous = current
            let finished = Set(feed.results.map(\.id))
            if let previousResults, !finished.subtracting(previousResults).isEmpty { flashDone() }
            previousResults = finished
            model.connected = true
            model.feed = feed
            let steps = Set(feed.tickets.compactMap(\.step?.id) + feed.matters.compactMap(\.step?.id))
            model.holdingSteps.formIntersection(steps)
            if let presentedStep, !steps.contains(presentedStep) { clearNotice() }
            if !model.quiet, presentedStep == nil, let fresh = feed.tickets.first(where: { $0.step.map { $0.preference == nil && !(previousSteps ?? []).contains($0.id) } ?? false }) {
                presentStep(fresh)
            } else if !model.quiet, presentedStep == nil, let previousSteps, let fresh = feed.matters.first(where: { $0.step.map { !previousSteps.contains($0.id) } ?? false }) {
                presentMatterStep(fresh)
            }
            previousSteps = model.quiet ? [] : (previousSteps ?? []).intersection(steps)
            if let presentedStep { previousSteps?.insert(presentedStep) }
            if !model.quiet && !model.panelOpen && detailWindow?.isVisible != true && presentedStep == nil,
               let suggestion = feed.tickets.first(where: { $0.step.map { $0.preference != nil && !(previousSteps ?? []).contains($0.id) } ?? false }),
               let step = suggestion.step {
                previousSteps?.insert(step.id)
                clearNotice()
                let view = NSHostingView(rootView: SuggestionView(ticket: suggestion, step: step, model: model,
                    hold: { [weak self] in self?.holdStep(suggestion); self?.clearNotice() },
                    dismiss: { [weak self] in self?.clearNotice() }))
                let panel = floating(size: view.fittingSize, interactive: false)
                panel.contentView = view
                isSuggestion = true
                presentedStep = step.id
                bubble = panel
                placeWindows()
                panel.orderFrontRegardless()
            }
            let reviews = Dictionary(uniqueKeysWithValues: model.reviews.map { ($0.id, $0.updatedAt) })
            model.acceptingReviews.formIntersection(reviews.keys)
            model.failedReviews = model.failedReviews.filter { reviews[$0.key] == $0.value }
            syncNotes()
            updateHeld()
            if let selected = model.selected {
                if let fresh = tickets.first(where: { $0.id == selected.id }) {
                    if fresh != selected { select(fresh) }
                } else { closeDetail() }
            }
            showNextNotice()
        } catch {
            model.connected = false
            if let presented { pending[presented.id] = presented; if presentedReminder { reminders.insert(presented.id) } }
            clearNotice()
        }
    }

    private func floating(size: NSSize, interactive: Bool) -> NSPanel {
        let panel = MatePanel(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered, defer: false)
        panel.acceptsKeyboard = interactive
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = true
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
        panel.isReleasedWhenClosed = false
        return panel
    }

    @objc private func placeWindows() {
        let screens = NSScreen.screens
        let anchor = model.showsCompanion && companion?.isVisible == true ? companion?.screen
            : panelWindow?.isVisible == true ? panelWindow?.screen : nil
        guard let screen = anchor.flatMap({ screens.contains($0) ? $0 : nil })
                ?? screens.first(where: { $0.frame.contains(NSEvent.mouseLocation) }) ?? NSScreen.main else { return }
        let frame = screen.visibleFrame
        let layout = PanelLayout(desktop: frame, showsCompanion: model.showsCompanion, contentHeight: panelContentHeight)
        companion?.setFrameOrigin(layout.companion)
        if let detailWindow {
            detailWindow.setFrameOrigin(NSPoint(x: frame.maxX - detailWindow.frame.width - 26,
                y: max(frame.minY + 10, frame.minY + min(108, frame.height - detailWindow.frame.height - 10))))
        }
        if let bubble { bubble.setFrameOrigin(layout.notice(size: bubble.frame.size, panelOpen: model.panelOpen)) }
        if let panelWindow, panelWindow.frame != layout.panel { panelWindow.setFrame(layout.panel, display: true) }
        placeNotes()
    }

    private func defaultNoteOrigin(_ index: Int, on screen: NSScreen) -> NSPoint {
        let desktop = screen.visibleFrame
        let rows = max(1, Int((desktop.height - 62 + 8) / (TicketNoteView.height + 8)))
        let column = index / rows
        let row = index % rows
        return NSPoint(x: max(desktop.minX + 16, desktop.minX + 50
                              + CGFloat(column) * (TicketNoteView.width + 8)),
                       y: max(desktop.minY + 16, desktop.maxY - TicketNoteView.height - 100
                              - CGFloat(row) * (TicketNoteView.height + 8)))
    }

    private func noteOrigin(_ id: String, index: Int) -> NSPoint? {
        guard let first = NSScreen.screens.first else { return nil }
        guard let saved = UserDefaults.standard.string(forKey: "notePosition.\(id)") else {
            return defaultNoteOrigin(index, on: first)
        }
        let point = NSPointFromString(saved)
        let center = NSPoint(x: point.x + TicketNoteView.width / 2, y: point.y + TicketNoteView.height / 2)
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(center) }) else {
            return defaultNoteOrigin(index, on: first)
        }
        let desktop = screen.visibleFrame
        return NSPoint(x: min(max(point.x, desktop.minX + 8), max(desktop.minX + 8, desktop.maxX - TicketNoteView.width - 8)),
                       y: min(max(point.y, desktop.minY + 8), max(desktop.minY + 8, desktop.maxY - TicketNoteView.height - 8)))
    }

    private func placeNotes() {
        for (index, ticket) in model.notes.enumerated() {
            guard let panel = noteWindows[ticket.id], let origin = noteOrigin(ticket.id, index: index),
                  panel.frame.origin != origin else { continue }
            panel.setFrameOrigin(origin)
        }
    }

    func windowDidMove(_ notification: Notification) {
        guard let panel = notification.object as? NSPanel,
              let id = noteWindows.first(where: { $0.value === panel })?.key else { return }
        UserDefaults.standard.set(NSStringFromPoint(panel.frame.origin), forKey: "notePosition.\(id)")
    }

    private func syncNotes() {
        let current = Set(model.notes.map(\.id))
        for id in noteWindows.keys.filter({ !current.contains($0) }) {
            noteWindows.removeValue(forKey: id)?.close()
        }
        guard model.showsNotes, !model.quiet else {
            for panel in noteWindows.values { panel.orderOut(nil) }
            return
        }
        let level: NSWindow.Level = model.quiet
            ? NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopIconWindow)) + 1)
            : .floating
        for (index, ticket) in model.notes.enumerated() {
            let panel: NSPanel
            if let existing = noteWindows[ticket.id] {
                panel = existing
            } else {
                panel = floating(size: NSSize(width: TicketNoteView.width, height: TicketNoteView.height), interactive: false)
                panel.title = "Mate 工单便签 · \(ticket.title)"
                panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
                let view = NSHostingView(rootView: TicketNoteView(model: model, ticketId: ticket.id,
                    open: { [weak self] in self?.open($0) }, accept: { [weak self] in self?.acceptReview($0) }))
                view.sizingOptions = []
                panel.contentView = view
                noteWindows[ticket.id] = panel
                if let origin = noteOrigin(ticket.id, index: index) { panel.setFrameOrigin(origin) }
                panel.delegate = self
            }
            panel.isFloatingPanel = !model.quiet
            if panel.level != level { panel.level = level }
            if !panel.isVisible { reveal(panel, key: false) }
        }
        if !model.quiet {
            // A new note already shows a new request. A reminder means the note went unnoticed, so it keeps its bubble.
            for ticket in model.notes where !reminders.contains(ticket.id) {
                pending.removeValue(forKey: ticket.id)
                if presented?.id == ticket.id && !presentedReminder { clearNotice() }
            }
        }
    }

    private func acceptReview(_ ticket: Ticket) {
        let reason: String?
        if ticket.action == "acceptance_failed" {
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "人工确认这张工单已完成？"
            alert.informativeText = "自动验收未通过。请核对实际结果并写明确认依据；原失败记录会保留。"
            alert.addButton(withTitle: "确认完成")
            alert.addButton(withTitle: "取消")
            let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
            field.placeholderString = "确认依据（必填，最多 350 字）"
            alert.accessoryView = field
            var entered = ""
            while entered.isEmpty || entered.count > 350 {
                guard alert.runModal() == .alertFirstButtonReturn else { return }
                entered = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
                if entered.isEmpty || entered.count > 350 { NSSound.beep() }
            }
            reason = entered
        } else {
            reason = nil
        }
        guard model.acceptingReviews.insert(ticket.id).inserted else { return }
        model.failedReviews.removeValue(forKey: ticket.id)
        Task {
            do {
                try await client.acceptReview(ticket, reason: reason)
            } catch {
                model.acceptingReviews.remove(ticket.id)
                model.failedReviews[ticket.id] = ticket.updatedAt
            }
        }
    }

    private func dismiss(_ matters: [WatchedMatter]) {
        model.dismissing.formUnion(matters.map(\.id))
        Task {
            do { try await client.dismiss(matters) } catch { model.dismissing.subtract(matters.map(\.id)) }
            await refresh()
        }
    }

    private func holdStep(_ ticket: Ticket) {
        guard let step = ticket.step, model.holdingSteps.insert(step.id).inserted else { return }
        Task {
            do {
                try await client.holdStep(ticket, step: step)
                model.holdFailed = false
            } catch {
                model.holdFailed = true
                model.holdingSteps.remove(step.id)
                previousSteps?.remove(step.id)
                if !model.quiet && !model.panelOpen { togglePanel() }
            }
            await refresh()
        }
    }

    private func holdMatterStep(_ matter: WatchedMatter) {
        guard let step = matter.step, model.holdingSteps.insert(step.id).inserted else { return }
        Task {
            do { try await client.holdStep(step) }
            catch { model.holdingSteps.remove(step.id); model.holdFailed = true }
            await refresh()
        }
    }

    /// Shows a step about to be taken at once, ahead of any other notice: it only has its countdown to be held.
    private func presentStep(_ ticket: Ticket) {
        guard let step = ticket.step else { return }
        present(step: step.id, StepNoticeView(title: ticket.title, quote: step.quote, action: "我让 Codex 接着做：\(step.text)",
            dueAt: step.visibleAt == nil ? Date().addingTimeInterval(step.dueAt.timeIntervalSince(step.proposedAt ?? .now)) : step.dueAt, ticket: ticket, hold: { [weak self] in self?.holdStep(ticket); self?.clearNotice() },
            open: { [weak self] in self?.open(ticket) }, dismiss: { [weak self] in self?.clearNotice() }))
        if !model.quiet, presentedStep == step.id, bubble?.isVisible == true {
            Task {
                do { try await client.visibleStep(ticket, step: step) }
                catch {
                    previousSteps?.remove(step.id)
                    if presentedStep == step.id { clearNotice() }
                }
            }
        }
    }

    private func presentMatterStep(_ matter: WatchedMatter) {
        guard let step = matter.step else { return }
        present(step: step.id, StepNoticeView(title: matter.title, quote: step.quote,
            action: "我在你的 Codex 会话「\(step.chat)」里接着做：\(step.text)", dueAt: step.dueAt,
            hold: { [weak self] in self?.holdMatterStep(matter); self?.clearNotice() },
            open: { [weak self] in if self?.model.panelOpen == false { self?.togglePanel() } }, dismiss: { [weak self] in self?.clearNotice() }))
    }

    private func present(step id: String, _ notice: StepNoticeView) {
        guard model.connected, !model.quiet else { return }
        clearNotice()
        let view = NSHostingView(rootView: notice)
        let panel = floating(size: view.fittingSize, interactive: false)
        panel.title = "Mate 先说后做"
        panel.contentView = view
        presentedStep = id
        bubble = panel
        placeWindows()
        panel.orderFrontRegardless()
    }

    private func waitLonger(_ ticket: Ticket) {
        Task {
            try? await client.waitLonger(ticket)
            await refresh()
        }
    }

    private func answer(_ ticket: Ticket, text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, model.answering.insert(ticket.id).inserted else { return }
        model.failedAnswers.removeValue(forKey: ticket.id)
        Task {
            do { try await client.answer(ticket, text: text) } catch { model.failedAnswers[ticket.id] = ticket.updatedAt }
            model.answering.remove(ticket.id)
            await refresh()
        }
    }

    private func stop(_ ticket: Ticket) {
        let alert = NSAlert()
        alert.messageText = "停掉「\(ticket.title)」？"
        alert.informativeText = "停掉后我不再做这件事，之后也不能接着做。"
        alert.addButton(withTitle: "停掉")
        alert.addButton(withTitle: "先不停")
        guard alert.runModal() == .alertFirstButtonReturn, model.answering.insert(ticket.id).inserted else { return }
        model.failedAnswers.removeValue(forKey: ticket.id)
        Task {
            do {
                try await client.stop(ticket)
                if model.selected?.id == ticket.id { closeDetail() }
            } catch { model.failedAnswers[ticket.id] = ticket.updatedAt }
            model.answering.remove(ticket.id)
            await refresh()
        }
    }

    private func open(_ ticket: Ticket) {
        model.picked[ticket.id] = ticket.updatedAt
        syncNotes()
        closePanel(immediate: true)
        clearNotice()
        select(ticket)
        if detailWindow == nil {
            let panel = floating(size: NSSize(width: 388, height: 400), interactive: true)
            panel.title = "Mate 工单详情"
            panel.contentView = NSHostingView(rootView: TicketDetailView(model: model,
                retry: { [weak self] ticket in self?.select(ticket) },
                accept: { [weak self] in self?.acceptReview($0) },
                waitLonger: { [weak self] in self?.waitLonger($0) },
                answer: { [weak self] in self?.answer($0, text: $1) },
                stop: { [weak self] in self?.stop($0) },
                close: { [weak self] in self?.closeDetail() }))
            detailWindow = panel
        }
        placeWindows()
        if let detailWindow { reveal(detailWindow, key: true) }
    }

    private func closeDetail(showsNotice: Bool = true) {
        detailWindow?.orderOut(nil)
        detailRequest?.cancel()
        model.selected = nil
        model.detail = nil
        model.detailFailed = false
        if showsNotice { showNextNotice() }
    }

    private func updateHeld() {
        model.heldTickets = model.quiet ? model.feed.tickets.filter { pending[$0.id] != nil || $0.step != nil }.sorted { $0.updatedAt > $1.updatedAt } : []
    }

    private func select(_ ticket: Ticket) {
        pending.removeValue(forKey: ticket.id)
        reminders.remove(ticket.id)
        detailRequest?.cancel()
        if model.selected?.id != ticket.id { model.detail = nil }
        model.selected = ticket
        model.detailFailed = false
        detailRequest = Task { [weak self] in
            guard let self else { return }
            do {
                let detail = try await client.detail(ticket.id)
                if !Task.isCancelled { model.detail = detail }
            } catch {
                if !Task.isCancelled { model.detailFailed = true }
            }
        }
    }

    @objc private func toggleQuiet() {
        let quiet = !model.quiet
        applyQuiet(quiet)
        Task { do { try await client.setQuiet(quiet) } catch { NSSound.beep() } }
    }

    private func applyQuiet(_ quiet: Bool) {
        model.quiet = quiet
        UserDefaults.standard.set(model.quiet, forKey: "quiet")
        if model.quiet {
            previousSteps = []
            if let presented { pending[presented.id] = presented; if presentedReminder { reminders.insert(presented.id) } }
            clearNotice()
        }
        syncNotes()
        updateHeld()
        if !model.quiet { showNextNotice() }
    }

    @objc private func toggleNotes() {
        model.showsNotes.toggle()
        UserDefaults.standard.set(model.showsNotes, forKey: "showsDesktopNotes")
        syncNotes()
    }

    @objc private func toggleCompanion() {
        model.showsCompanion.toggle()
        UserDefaults.standard.set(model.showsCompanion, forKey: "showsCompanion")
        if model.showsCompanion {
            placeWindows()
            companion?.orderFrontRegardless()
        } else {
            companion?.orderOut(nil)
            placeWindows()
        }
    }

    private func clearNotice() {
        dismissNotice?.cancel()
        dismissNotice = nil
        if let bubble {
            // Bubbles retract over 300ms.
            if Motion.reduced { bubble.orderOut(nil) } else {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.3
                    context.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.7, 0.2, 1)
                    bubble.animator().alphaValue = 0
                } completionHandler: { Task { @MainActor in bubble.orderOut(nil) } }
            }
        }
        bubble = nil
        presented = nil
        isSuggestion = false
        presentedStep = nil
        presentedReminder = false
    }

    private func showNextNotice() {
        guard model.connected, !model.quiet, detailWindow?.isVisible != true,
              presented == nil, presentedStep == nil else { return }
        let eligible = pending.values.filter { ticket in
            panelWindow?.isVisible != true || ticket.needsYou || reminders.contains(ticket.id)
        }
        guard let ticket = eligible.max(by: { $0.updatedAt < $1.updatedAt }) else { return }
        pending.removeValue(forKey: ticket.id)
        let reminder = reminders.remove(ticket.id) != nil
        let view = NSHostingView(rootView: NoticeView(ticket: ticket, reminder: reminder, at: .now, open: { [weak self] in
            self?.open(ticket)
        }, dismiss: { [weak self] in
            self?.clearNotice()
        }))
        let panel = floating(size: view.fittingSize, interactive: false)
        panel.title = "Mate 工单提醒"
        panel.contentView = view
        presented = ticket
        presentedReminder = reminder
        bubble = panel
        placeWindows()
        panel.orderFrontRegardless()
        // A reminder needs the person and waits until dismissed or opened.
        if reminder || ticket.needsYou { return }
        dismissNotice = Task { [weak self] in
            try? await Task.sleep(for: .seconds(NoticeView.life))
            if !Task.isCancelled { self?.clearNotice() }
        }
    }
}
