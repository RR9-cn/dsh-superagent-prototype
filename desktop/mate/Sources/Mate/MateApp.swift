import AppKit
import SwiftUI

@MainActor
@Observable
final class MateState {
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
    /// Notices held back while do-not-disturb is on.
    var held = 0
    /// Matters dismissed on the panel, hidden until the next snapshot drops them.
    var dismissing: Set<String> = []

    var attention: [Ticket] { feed.tickets.filter(\.needsYou) }
    var working: [Ticket] { feed.tickets.filter { $0.stage == .working } }
    /// Waiting on someone else and not yet overdue.
    var watching: [Ticket] { feed.tickets.filter { $0.stage == .idle && !$0.overdue } }
    var reviews: [Ticket] { feed.tickets.filter(\.awaitsReview) }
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
    private var bubble: NSPanel?
    private var noteWindows: [String: NSPanel] = [:]
    private var polling: Task<Void, Never>?
    private var detailRequest: Task<Void, Never>?
    private var dismissNotice: Task<Void, Never>?
    private var previous: [String: String]?
    private var pending: [String: Ticket] = [:]
    /// Tickets whose pending notice is a reminder. A desktop note does not replace it, so the bubble still appears.
    private var reminders = Set<String>()
    private var previousReminders: [String: Date]?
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
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "Mate"
        item.button?.setAccessibilityLabel("Mate")
        item.button?.target = self
        item.button?.action = #selector(togglePanel)
        statusItem = item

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
        if panelWindow?.isVisible == true { closePanel(); return }
        clearNotice()
        if panelWindow == nil {
            let panel = floating(size: NSSize(width: 380, height: 580), interactive: true)
            panel.title = "Mate"
            panel.contentView = NSHostingView(rootView: PanelView(model: model,
                open: { [weak self] in self?.open($0) }, accept: { [weak self] in self?.acceptReview($0) },
                waitLonger: { [weak self] in self?.waitLonger($0) }, dismiss: { [weak self] in self?.dismiss($0) },
                close: { [weak self] in self?.closePanel() }, toggleQuiet: { [weak self] in self?.toggleQuiet() },
                toggleCompanion: { [weak self] in self?.toggleCompanion() }, toggleNotes: { [weak self] in self?.toggleNotes() },
                quit: { NSApp.terminate(nil) }))
            panelWindow = panel
        }
        placeWindows()
        panelWindow?.makeKeyAndOrderFront(nil)
    }

    private func closePanel() {
        panelWindow?.orderOut(nil)
        showNextNotice()
    }

    @objc private func quit() { NSApp.terminate(nil) }

    private func refresh() async {
        do {
            let feed = try await client.snapshot()
            guard !Task.isCancelled else { return }
            let tickets = feed.tickets + feed.results
            let current = Dictionary(feed.tickets.compactMap { ticket in ticket.noticeKey.map { (ticket.id, $0) } },
                uniquingKeysWith: { first, _ in first })
            pending = pending.filter { current[$0.key] == $0.value.noticeKey }
            if let previous {
                for ticket in feed.tickets where current[ticket.id] != nil && current[ticket.id] != previous[ticket.id] {
                    pending[ticket.id] = ticket
                }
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
            model.feed = feed
            let reviews = Dictionary(uniqueKeysWithValues: model.reviews.map { ($0.id, $0.updatedAt) })
            model.acceptingReviews.formIntersection(reviews.keys)
            model.failedReviews = model.failedReviews.filter { reviews[$0.key] == $0.value }
            model.connected = true
            syncNotes()
            model.held = model.quiet ? pending.count : 0
            if let selected = model.selected, let fresh = tickets.first(where: { $0.id == selected.id }), fresh != selected {
                select(fresh)
            }
            let count = model.attention.count
            statusItem?.button?.title = count > 0 ? "Mate · \(count)" : "Mate"
            showNextNotice()
        } catch {
            model.connected = false
            statusItem?.button?.title = "Mate"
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
        let pointer = NSEvent.mouseLocation
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(pointer) }) ?? NSScreen.main else { return }
        let frame = screen.visibleFrame
        companion?.setFrameOrigin(NSPoint(x: frame.maxX - 104, y: frame.minY + 18))
        if let detailWindow {
            detailWindow.setFrameOrigin(NSPoint(x: frame.maxX - detailWindow.frame.width - 26,
                y: max(frame.minY + 10, frame.minY + min(108, frame.height - detailWindow.frame.height - 10))))
        }
        bubble?.setFrameOrigin(NSPoint(x: frame.maxX - 366, y: frame.minY + 104))
        panelWindow?.setFrameOrigin(NSPoint(x: frame.maxX - 396, y: max(frame.minY + 10, min(frame.minY + 96, frame.maxY - 590))))
        placeNotes()
    }

    private func defaultNoteOrigin(_ index: Int, on screen: NSScreen) -> NSPoint {
        let desktop = screen.visibleFrame
        let rows = max(1, Int((desktop.height - 62 + 8) / (TicketNoteView.height + 8)))
        let column = index / rows
        let row = index % rows
        return NSPoint(x: max(desktop.minX + 16, desktop.maxX - TicketNoteView.width - 24
                              - CGFloat(column) * (TicketNoteView.width + 8)),
                       y: max(desktop.minY + 16, desktop.maxY - TicketNoteView.height - 34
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
        for (index, ticket) in model.attention.enumerated() {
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
        let current = Set(model.attention.map(\.id))
        for id in noteWindows.keys.filter({ !current.contains($0) }) {
            noteWindows.removeValue(forKey: id)?.close()
        }
        guard model.showsNotes else {
            for panel in noteWindows.values { panel.orderOut(nil) }
            return
        }
        let level: NSWindow.Level = model.quiet
            ? NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopIconWindow)) + 1)
            : .floating
        for (index, ticket) in model.attention.enumerated() {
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
            if !panel.isVisible { panel.orderFrontRegardless() }
        }
        if !model.quiet {
            // A new note already shows a new request. A reminder means the note went unnoticed, so it keeps its bubble.
            for ticket in model.attention where !reminders.contains(ticket.id) {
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

    private func waitLonger(_ ticket: Ticket) {
        Task {
            try? await client.waitLonger(ticket)
            await refresh()
        }
    }

    private func open(_ ticket: Ticket) {
        panelWindow?.orderOut(nil)
        clearNotice()
        select(ticket)
        if detailWindow == nil {
            let panel = floating(size: NSSize(width: 388, height: 400), interactive: true)
            panel.title = "Mate 工单详情"
            panel.contentView = NSHostingView(rootView: TicketDetailView(model: model,
                retry: { [weak self] ticket in self?.select(ticket) },
                close: { [weak self] in self?.closeDetail() }))
            detailWindow = panel
        }
        placeWindows()
        detailWindow?.makeKeyAndOrderFront(nil)
    }

    private func closeDetail() {
        detailWindow?.orderOut(nil)
        detailRequest?.cancel()
        model.selected = nil
        model.detail = nil
        model.detailFailed = false
        showNextNotice()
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
        model.quiet.toggle()
        UserDefaults.standard.set(model.quiet, forKey: "quiet")
        if model.quiet {
            if let presented { pending[presented.id] = presented; if presentedReminder { reminders.insert(presented.id) } }
            clearNotice()
        }
        syncNotes()
        model.held = model.quiet ? pending.count : 0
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
        }
    }

    private func clearNotice() {
        dismissNotice?.cancel()
        dismissNotice = nil
        bubble?.orderOut(nil)
        bubble = nil
        presented = nil
        presentedReminder = false
    }

    private func showNextNotice() {
        guard model.connected, !model.quiet, detailWindow?.isVisible != true, panelWindow?.isVisible != true, presented == nil,
              let ticket = pending.values.max(by: { $0.updatedAt < $1.updatedAt }) else { return }
        pending.removeValue(forKey: ticket.id)
        let reminder = reminders.remove(ticket.id) != nil
        let panel = floating(size: NSSize(width: 338, height: 128), interactive: false)
        panel.title = "Mate 工单提醒"
        panel.contentView = NSHostingView(rootView: NoticeView(ticket: ticket, reminder: reminder, open: { [weak self] in
            self?.open(ticket)
        }, dismiss: { [weak self] in
            self?.clearNotice()
        }))
        presented = ticket
        presentedReminder = reminder
        bubble = panel
        placeWindows()
        panel.orderFrontRegardless()
        // A reminder needs the person and waits until dismissed or opened.
        if reminder { return }
        dismissNotice = Task { [weak self] in
            try? await Task.sleep(for: .seconds(12))
            if !Task.isCancelled { self?.clearNotice() }
        }
    }
}
