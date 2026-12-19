import CoreGraphics
import Foundation

struct PanelLayout {
    let desktop: CGRect
    let showsCompanion: Bool
    let contentHeight: CGFloat

    var companion: CGPoint { CGPoint(x: desktop.maxX - 104, y: desktop.minY + 18) }

    var panel: CGRect {
        let bottom = desktop.minY + (showsCompanion ? 106 : 10)
        let height = min(740, ceil(contentHeight) + 20, max(0, desktop.maxY - bottom - 10))
        let width = min(368, desktop.width)
        return CGRect(x: max(desktop.minX, desktop.maxX - width - 14), y: bottom, width: width, height: height)
    }

    func notice(size: CGSize, panelOpen: Bool) -> CGPoint {
        let right = panelOpen ? panel.minX - 8 : desktop.maxX - 18
        return CGPoint(x: max(desktop.minX, right - size.width),
                       y: max(desktop.minY, min(panel.minY, desktop.maxY - size.height)))
    }
}
