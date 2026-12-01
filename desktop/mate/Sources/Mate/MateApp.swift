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

    var attention: [Ticket] { feed.tickets.filter { $0.stage == .person } }
    var working: [Ticket] { feed.tickets.filter { $0.stage == .working } }
}

private final class MatePanel: NSPanel {
    var acceptsKeyboard = false
    override var canBecomeKey: Bool { acceptsKeyboard }
}

@main
@MainActor
final class MateApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let model = MateState()
    private let client = DSHClient(endpointFile: {
        if let path = ProcessInfo.processInfo.environment["MATE_ENDPOINT_FILE"] { return URL(fileURLWithPath: path) }
        return FileManager.default.homeDirectoryForCurrentUser
            .appending(path: ".dsh/state/superagent-desktop/mate-endpoint.json")
    }())
    private let menu = NSMenu()
    private var statusItem: NSStatusItem?
    private var companion: NSPanel?
    private var detailWindow: NSPanel?
    private var bubble: NSPanel?
    private var noteWindows: [String: (ticket: Ticket, panel: NSPanel)] = [:]
    private var takenNotes = UserDefaults.standard.stringArray(forKey: "takenDesktopNotes") ?? []
    private var polling: Task<Void, Never>?
    private var detailRequest: Task<Void, Never>?
    private var dismissNotice: Task<Void, Never>?
    private var previous: [String: String]?
    private var pending: [String: Ticket] = [:]
    private var presented: Ticket?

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
        menu.delegate = self
        menu.autoenablesItems = false
        item.menu = menu
        statusItem = item

        let companion = floating(size: NSSize(width: 86, height: 84), interactive: false)
        companion.title = "Mate 桌面助手"
        companion.contentView = NSHostingView(rootView: CompanionView(model: model) { [weak self] in self?.openMenu() })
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

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let status = NSMenuItem(title: model.connected ? "已连接 DSH" : "正在连接 DSH", action: nil, keyEquivalent: "")
        status.isEnabled = false
        menu.addItem(status)
        addTickets(model.feed.tickets, titled: "当前工单", to: menu)
        addTickets(model.feed.results, titled: "最近成果", to: menu)
        menu.addItem(.separator())
        menu.addItem(menuItem(model.quiet ? "结束勿扰" : "勿扰", #selector(toggleQuiet)))
        menu.addItem(menuItem(model.showsCompanion ? "隐藏桌面角色" : "显示桌面角色", #selector(toggleCompanion)))
        menu.addItem(menuItem(model.showsNotes ? "隐藏桌面便签" : "显示桌面便签", #selector(toggleNotes)))
        menu.addItem(.separator())
        menu.addItem(menuItem("退出 Mate", #selector(quit)))
    }

    private func menuItem(_ title: String, _ action: Selector) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        return item
    }

    private func addTickets(_ tickets: [Ticket], titled title: String, to menu: NSMenu) {
        guard !tickets.isEmpty else { return }
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        let submenu = NSMenu(title: title)
        for ticket in tickets {
            let entry = menuItem(ticket.title, #selector(openMenuTicket(_:)))
            entry.representedObject = ticket.id
            submenu.addItem(entry)
        }
        item.submenu = submenu
        menu.addItem(item)
    }

    private func openMenu() {
        guard let view = companion?.contentView else { return }
        menu.popUp(positioning: nil, at: NSPoint(x: view.bounds.midX, y: view.bounds.maxY), in: view)
    }

    @objc private func openMenuTicket(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String,
              let ticket = (model.feed.tickets + model.feed.results).first(where: { $0.id == id }) else { return }
        open(ticket)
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
            if let presented, current[presented.id] != presented.noticeKey { clearNotice() }
            previous = current
            model.feed = feed
            model.connected = true
            syncNotes()
            if let selected = model.selected, let fresh = tickets.first(where: { $0.id == selected.id }), fresh != selected {
                select(fresh)
            }
            let count = model.attention.count
            statusItem?.button?.title = count > 0 ? "Mate · \(count)" : "Mate"
            showNextNotice()
        } catch {
            model.connected = false
            statusItem?.button?.title = "Mate"
            if let presented { pending[presented.id] = presented }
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
        placeNotes()
    }

    private func placeNotes() {
        guard let desktop = NSScreen.screens.first?.visibleFrame else { return }
        for (index, ticket) in pinnedTickets.enumerated() {
            guard let panel = noteWindows[ticket.id]?.panel else { continue }
            panel.setFrameOrigin(NSPoint(
                x: max(desktop.minX + 20, desktop.maxX - panel.frame.width - 124),
                y: desktop.maxY - panel.frame.height - 34 - CGFloat(index) * (panel.frame.height + 8)
            ))
        }
    }

    private var pinnedTickets: [Ticket] {
        guard model.showsNotes else { return [] }
        return Array(model.feed.results.prefix(2)).filter { !takenNotes.contains(noteKey($0)) }
    }

    private func noteKey(_ ticket: Ticket) -> String {
        "\(ticket.id)/\((ticket.endedAt ?? ticket.updatedAt).timeIntervalSince1970)"
    }

    private func syncNotes() {
        let tickets = pinnedTickets
        let ids = Set(tickets.map(\.id))
        for id in Array(noteWindows.keys) where !ids.contains(id) {
            noteWindows.removeValue(forKey: id)?.panel.orderOut(nil)
        }
        for ticket in tickets where noteWindows[ticket.id]?.ticket != ticket {
            let panel = noteWindows[ticket.id]?.panel ?? floating(size: NSSize(width: 236, height: 126), interactive: false)
            panel.title = "成果便签 · \(ticket.title)"
            panel.isFloatingPanel = false
            panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopIconWindow)) + 1)
            panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
            panel.contentView = NSHostingView(rootView: DesktopNoteView(ticket: ticket) { [weak self] in
                self?.takeNote(ticket)
            })
            noteWindows[ticket.id] = (ticket, panel)
        }
        placeNotes()
        for ticket in tickets {
            if let panel = noteWindows[ticket.id]?.panel, !panel.isVisible { panel.orderFrontRegardless() }
        }
    }

    private func takeNote(_ ticket: Ticket) {
        takenNotes.append(noteKey(ticket))
        takenNotes = Array(takenNotes.suffix(64))
        UserDefaults.standard.set(takenNotes, forKey: "takenDesktopNotes")
        syncNotes()
        open(ticket)
    }

    private func open(_ ticket: Ticket) {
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
            if let presented { pending[presented.id] = presented }
            clearNotice()
        } else {
            showNextNotice()
        }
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
    }

    private func showNextNotice() {
        guard model.connected, !model.quiet, detailWindow?.isVisible != true, presented == nil,
              let ticket = pending.values.max(by: { $0.updatedAt < $1.updatedAt }) else { return }
        pending.removeValue(forKey: ticket.id)
        let panel = floating(size: NSSize(width: 338, height: 128), interactive: false)
        panel.title = "Mate 工单提醒"
        panel.contentView = NSHostingView(rootView: NoticeView(ticket: ticket, open: { [weak self] in
            self?.open(ticket)
        }, dismiss: { [weak self] in
            self?.clearNotice()
        }))
        presented = ticket
        bubble = panel
        placeWindows()
        panel.orderFrontRegardless()
        dismissNotice = Task { [weak self] in
            try? await Task.sleep(for: .seconds(12))
            if !Task.isCancelled { self?.clearNotice() }
        }
    }
}
