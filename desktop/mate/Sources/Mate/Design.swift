import AppKit
import SwiftUI

/// Tokens from design-prototypes/mate/tokens.css. One color has one meaning.
enum Palette {
    static let n0 = Color.white
    static let n50 = hex(0xFBFAF8), n100 = hex(0xF3F2EF), n150 = hex(0xEFEDE9), n200 = hex(0xE3E1DC), n300 = hex(0xC9C6BF)
    static let n500 = hex(0x90949B), n600 = hex(0x5B5F66), n800 = hex(0x33363B), n900 = hex(0x1F2124)
    static let paper = n50
    /// It, and the primary button.
    static let body = hex(0x24272C), eye = hex(0xF2EFE8)
    /// Needs you: hand up, a decision, blocked.
    static let attn = hex(0xE2683C), attnSoft = hex(0xFBE6DC), attnInk = hex(0xB44A22)
    /// It is working. Never "success".
    static let work = hex(0x4C9A6A), workSoft = hex(0xE1F0E6), workInk = hex(0x2F6E48)
    /// Waiting on someone else or on a change.
    static let wait = hex(0x5C7CA3), waitSoft = hex(0xE4EBF3), waitInk = hex(0x3D5A80)
    /// Failed, or input not delivered.
    static let fail = hex(0xB83A2E), failSoft = hex(0xF6DEDA), failInk = hex(0x8F2A20)
    /// Results put on your desk.
    static let note = hex(0xF6E7A8), noteInk = hex(0x3B3520)

    private static func hex(_ value: Int) -> Color {
        Color(red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }
}

/// Curves and durations from tokens.css. Motion only says what just happened or where its attention is.
enum Motion {
    static func ease(_ duration: Double = 0.22) -> Animation { .timingCurve(0.2, 0.7, 0.2, 1, duration: duration) }
    static func spring(_ duration: Double = 0.35) -> Animation { .timingCurve(0.3, 1.5, 0.5, 1, duration: duration) }
    static var reduced: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
}

/// The ICONS of design-prototypes/mate/assets.js, drawn with the closest line-only SF Symbol.
enum MateIcon: String {
    case dingtalk = "bubble.left", feishu = "paperplane", codex = "chevron.left.forwardslash.chevron.right"
    case matter = "leaf", ticket = "ticket", rule = "doc.text"
    case progress = "timer", waiting = "hourglass", ready = "checkmark.circle", blocked = "minus.circle", failed = "xmark.circle"
    case queue = "line.3.horizontal", why = "info.circle", desk = "note.text", dnd = "moon", check = "checkmark"

    func image(_ size: CGFloat = 11) -> some View {
        Image(systemName: rawValue).font(.system(size: size, weight: .regular)).imageScale(.small)
    }
}

/// Solid tags show a state, outlined tags show a judgement.
struct Tag: View {
    enum Tone { case attn, work, wait, fail, neutral }
    let text: String
    let tone: Tone
    var icon: MateIcon?
    var outline = false

    var body: some View {
        let (stroke, soft, ink): (Color, Color, Color) = switch tone {
        case .attn: (Palette.attn, Palette.attnSoft, Palette.attnInk)
        case .work: (Palette.work, Palette.workSoft, Palette.workInk)
        case .wait: (Palette.wait, Palette.waitSoft, Palette.waitInk)
        case .fail: (Palette.fail, Palette.failSoft, Palette.failInk)
        case .neutral: (Palette.n200, Palette.n150, Palette.n600)
        }
        HStack(spacing: 4) {
            if let icon { icon.image(10) }
            Text(text).lineLimit(1)
        }
        .font(.system(size: 11, weight: .medium))
        .padding(.horizontal, 7)
        .frame(height: 20)
        .foregroundStyle(ink)
        .background {
            RoundedRectangle(cornerRadius: 4)
                .fill(outline ? Color.clear : soft)
                .strokeBorder(outline ? stroke : Color.clear, lineWidth: 1)
        }
        .fixedSize()
    }
}

/// Where it learned something: icon, place, person. Everything it says carries one.
struct SourceChip: View {
    let icon: MateIcon
    let name: String
    var place: String?
    var who: String?

    var body: some View {
        HStack(spacing: 5) {
            icon.image(10)
            (Text(name).fontWeight(.medium).foregroundColor(Palette.n600)
             + Text([place, who].compactMap { $0 }.map { " · \($0)" }.joined()))
                .lineLimit(1)
        }
        .font(.system(size: 11))
        .foregroundStyle(Palette.n500)
    }
}

/// A dashed box marks the boundary of what it was asked to do.
struct ScopeChip: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.system(size: 11))
            .foregroundStyle(Palette.n600)
            .lineLimit(2)
            .padding(.horizontal, 7).padding(.vertical, 3)
            .background(RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.n300, style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
    }
}

/// How much a bubble interrupts: light fades by itself, medium fades with a progress line, heavy waits for you.
struct LevelTag: View {
    enum Level { case light, medium, heavy }
    let level: Level

    var body: some View {
        let (text, ink, fill, line): (String, Color, Color, Color) = switch level {
        case .light: ("轻", Palette.n500, .clear, Palette.n200)
        case .medium: ("中", Palette.n600, Palette.n150, .clear)
        case .heavy: ("要你", .white, Palette.attn, .clear)
        }
        Text(text)
            .font(.system(size: 10, weight: .semibold)).tracking(0.4)
            .padding(.horizontal, 5).frame(height: 16)
            .foregroundStyle(ink)
            .background(RoundedRectangle(cornerRadius: 3).fill(fill).strokeBorder(line, lineWidth: 1))
    }
}

/// `.btn`, `.btn.go` and `.btn.plain` of components.css.
struct MateButtonStyle: ButtonStyle {
    enum Kind { case normal, go, plain }
    var kind: Kind = .normal
    var pressed = false

    func makeBody(configuration: Configuration) -> some View { Styled(configuration: configuration, kind: kind, pressed: pressed) }

    private struct Styled: View {
        let configuration: Configuration
        let kind: Kind
        let pressed: Bool
        @State private var hover = false
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            configuration.label
                .font(.system(size: 12, weight: kind == .go ? .medium : .regular))
                .lineLimit(1)
                .padding(.horizontal, kind == .plain ? 6 : 10)
                .frame(height: 26)
                .foregroundStyle(kind == .go ? Color.white : kind == .plain ? (hover ? Palette.n900 : Palette.n600) : Palette.n900)
                .background {
                    let shape = RoundedRectangle(cornerRadius: 6)
                    switch kind {
                    case .go: shape.fill(hover ? Palette.n800 : Palette.body)
                    case .normal: shape.fill(pressed ? Palette.n150 : Palette.n0).strokeBorder(hover ? Palette.n500 : Palette.n200, lineWidth: 1)
                    case .plain: Color.clear
                    }
                }
                .contentShape(RoundedRectangle(cornerRadius: 6))
                .offset(y: configuration.isPressed ? 1 : 0)
                .opacity(enabled ? 1 : 0.55)
                .onHover { hover = $0 }
                .animation(Motion.ease(0.12), value: hover)
        }
    }
}

/// A charcoal rounded square with two upright eyes. Its mood shows only in the eyes and an orange hand.
struct Face: View {
    enum Mood: Equatable { case idle, working, wants, listening, done, blocked, holding, offline }

    let mood: Mood
    let size: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var jumps = 0
    @State private var jumpKind = Mood.wants

    private struct Jump { var y: CGFloat = 0; var angle: Double = 0 }
    private var blinks: Bool { !reduceMotion && [.idle, .working, .wants].contains(mood) }
    private var handUp: Bool { mood == .wants || mood == .blocked }

    var body: some View {
        TimelineView(.animation(minimumInterval: 0.12, paused: !blinks)) { time in
            let blinking = blinks && time.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 6) < 0.18
            drawing(blinking)
        }
        .keyframeAnimator(initialValue: Jump(), trigger: jumps) { view, jump in
            view.rotationEffect(.degrees(jump.angle)).offset(y: jump.y)
        } keyframes: { _ in
            let done = jumpKind == .done
            KeyframeTrack(\.y) {
                CubicKeyframe(done ? -6 : -8, duration: done ? 0.24 : 0.27)
                CubicKeyframe(0, duration: done ? 0.36 : 0.63)
            }
            KeyframeTrack(\.angle) {
                CubicKeyframe(done ? 0 : -4, duration: 0.27)
                CubicKeyframe(done ? 0 : 2, duration: 0.27)
                CubicKeyframe(0, duration: 0.36)
            }
        }
        .frame(width: 56, height: 56)
        .scaleEffect(size / 56)
        .frame(width: size, height: size)
        .onChange(of: mood) { _, mood in
            // The hand goes up with a single nudge, and a finished job hops once. Neither loops.
            guard !reduceMotion, mood == .wants || mood == .done else { return }
            jumpKind = mood
            jumps += 1
        }
        .accessibilityHidden(true)
    }

    private func drawing(_ blinking: Bool) -> some View {
        let height: CGFloat = blinking ? 1.2 : mood == .listening ? 13.8 : mood == .holding ? 2.2 : 12
        let look: CGSize = switch mood {
        case .working: CGSize(width: 0, height: 4)
        case .wants: CGSize(width: -2, height: -3)
        case .listening: CGSize(width: 1.5, height: -1)
        default: .zero
        }
        return ZStack {
            RoundedRectangle(cornerRadius: 16).fill(Palette.body).opacity(mood == .offline ? 0.7 : 1)
            ZStack {
                Capsule().fill(Palette.eye).frame(width: 6, height: height).position(x: 22, y: 26)
                Capsule().fill(Palette.eye).frame(width: 6, height: height).position(x: 34, y: 26)
            }
            .offset(look)
            .opacity(mood == .done || mood == .blocked ? 0 : mood == .offline ? 0.5 : 1)
            Path { path in
                path.move(to: CGPoint(x: 18.5, y: 29)); path.addQuadCurve(to: CGPoint(x: 25.5, y: 29), control: CGPoint(x: 22, y: 23))
                path.move(to: CGPoint(x: 30.5, y: 29)); path.addQuadCurve(to: CGPoint(x: 37.5, y: 29), control: CGPoint(x: 34, y: 23))
            }
            .stroke(Palette.eye, style: StrokeStyle(lineWidth: 3, lineCap: .round))
            .opacity(mood == .done ? 1 : 0)
            ZStack {
                RoundedRectangle(cornerRadius: 3).fill(Palette.eye).frame(width: 6, height: 11).position(x: 22, y: 26.5)
                RoundedRectangle(cornerRadius: 3).fill(Palette.eye).frame(width: 6, height: 6).position(x: 34, y: 28)
            }
            .opacity(mood == .blocked ? 1 : 0)
            Circle().fill(Palette.attn).frame(width: 10, height: 10)
                .scaleEffect(handUp ? 1 : 0.01).opacity(handUp ? 1 : 0)
                .position(x: 47, y: 9)
                .animation(reduceMotion ? nil : Motion.spring(), value: handUp)
        }
        .frame(width: 56, height: 56)
        .animation(reduceMotion ? nil : Motion.ease(0.35), value: mood)
    }
}

/// The 16px menu bar glyph: a template body with the eyes cut out, so it reads in light and dark menu bars.
struct MenuGlyph: View {
    let mood: Face.Mood

    var body: some View {
        let height: CGFloat = mood == .holding ? 2.5 : 12
        let look: CGFloat = mood == .working ? 4 : mood == .wants || mood == .blocked ? -3 : 0
        ZStack {
            RoundedRectangle(cornerRadius: 16).fill(.black).opacity(mood == .offline ? 0.45 : 1)
            ZStack {
                Capsule().frame(width: 7, height: height).position(x: 22, y: 26 + look)
                Capsule().frame(width: 7, height: height).position(x: 34, y: 26 + look)
            }
            .blendMode(.destinationOut)
        }
        .frame(width: 56, height: 56)
        .compositingGroup()
        .scaleEffect(16 / 56)
        .frame(width: 16, height: 16)
    }
}

extension Ticket {
    var tone: Tag.Tone {
        if overdue { return .attn }
        return switch (stage, action) {
        case (.person, "failed"), (.person, "acceptance_failed"): .fail
        case (.person, _): .attn
        case (.working, "queued"): .neutral
        case (.working, _): .work
        case (.idle, _): .wait
        case (.ended, _): .neutral
        }
    }

    /// The STAGES icons of assets.js.
    var stageIcon: MateIcon {
        if overdue { return .waiting }
        return switch (stage, action) {
        case (.person, "answer"): .why
        case (.person, "review"): .ready
        case (.person, "delivery"), (.person, "failed"), (.person, "acceptance_failed"): .failed
        case (.person, _): .blocked
        case (.working, "queued"): .queue
        case (.working, _): .progress
        case (.idle, _): .waiting
        case (.ended, _): .check
        }
    }

    var stageTag: Tag { Tag(text: displayStatus, tone: tone, icon: stageIcon) }
    var sourceChip: SourceChip { SourceChip(icon: sourceIcon(source), name: sourceLabel) }
}

func sourceIcon(_ source: String) -> MateIcon {
    switch source.lowercased() {
    case "feishu": .feishu
    case "codex": .codex
    default: .dingtalk
    }
}

func sourceName(_ source: String) -> String {
    switch source.lowercased() {
    case "dingtalk": "钉钉"
    case "feishu": "飞书"
    case "codex": "Codex"
    default: source
    }
}
