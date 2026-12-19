import Foundation

func growsAboveStationaryCompanion() {
    let screen = CGRect(x: -1440, y: 72, width: 1440, height: 660)
    let compact = PanelLayout(desktop: screen, showsCompanion: true, contentHeight: 175.5)
    let full = PanelLayout(desktop: screen, showsCompanion: true, contentHeight: 1800)
    precondition(compact.companion == full.companion)
    precondition(compact.panel.height == 196)
    precondition(compact.panel.origin == full.panel.origin)
    precondition(full.panel.minY > full.companion.y + 84)
    precondition(full.panel.maxY == screen.maxY - 10)
    precondition(screen.contains(full.panel))
    let notice = CGSize(width: 348, height: 180)
    precondition(full.notice(size: notice, panelOpen: true).x + notice.width < full.panel.minX)
    precondition(full.notice(size: notice, panelOpen: false).x > full.panel.minX)
}

func hiddenCompanionUsesVisibleDesktop() {
    let screen = CGRect(x: 1920, y: -500, width: 1280, height: 960)
    let layout = PanelLayout(desktop: screen, showsCompanion: false, contentHeight: 1200)
    precondition(layout.panel.minY == screen.minY + 10)
    precondition(layout.panel.height == 740)
    precondition(screen.contains(layout.panel))
}

growsAboveStationaryCompanion()
hiddenCompanionUsesVisibleDesktop()
