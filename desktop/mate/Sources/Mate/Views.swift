import AppKit
import SwiftUI

private let bodyInk = Color(red: 36/255, green: 39/255, blue: 44/255)
private let paper = Color(red: 251/255, green: 250/255, blue: 248/255)
private let eyes = Color(red: 242/255, green: 239/255, blue: 232/255)
private let attention = Color(red: 226/255, green: 104/255, blue: 60/255)
private let work = Color(red: 76/255, green: 154/255, blue: 106/255)
private let note = Color(red: 246/255, green: 231/255, blue: 168/255)

private struct Face: View {
    enum Mood { case idle, working, asking, quiet, disconnected }

    let mood: Mood
    let size: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.12)) { time in
            let blinking = !reduceMotion && time.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 6) < 0.18
            RoundedRectangle(cornerRadius: size * 0.29).fill(bodyInk)
                .overlay {
                    HStack(spacing: size * 0.16) {
                        eye(blinking)
                        eye(blinking)
                    }
                    .offset(y: mood == .working ? size * 0.09 : mood == .asking ? -size * 0.08 : 0)
                }
                .overlay(alignment: .topTrailing) {
                    if mood == .asking {
                        Capsule().fill(attention).frame(width: size * 0.13, height: size * 0.27)
                            .rotationEffect(.degrees(-18)).offset(x: size * 0.03, y: -size * 0.09)
                    }
                }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func eye(_ blinking: Bool) -> some View {
        Capsule().fill(eyes.opacity(mood == .disconnected ? 0.5 : 1))
            .frame(width: size * 0.12, height: size * (blinking || mood == .quiet ? 0.07 : 0.24))
    }
}

struct CompanionView: View {
    let model: MateState
    let open: () -> Void

    private var mood: Face.Mood {
        if !model.connected { return .disconnected }
        if model.quiet { return .quiet }
        if !model.attention.isEmpty { return .asking }
        return model.working.contains(where: { $0.action != "queued" }) ? .working : .idle
    }

    var body: some View {
        Button(action: open) {
            ZStack(alignment: .topTrailing) {
                Circle().strokeBorder(work.opacity(0.75), lineWidth: 2)
                    .opacity(mood == .working ? 1 : 0)
                    .frame(width: 70, height: 70)
                Face(mood: mood, size: 54)
                    .frame(width: 70, height: 70)
                    .shadow(color: .black.opacity(0.26), radius: 6, y: 4)
                if model.connected && !model.attention.isEmpty {
                    Text(model.attention.count.formatted())
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .padding(.horizontal, 6).padding(.vertical, 3)
                        .background(paper, in: Capsule())
                }
            }
            .frame(width: 86, height: 84)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(bodyInk)
        .accessibilityLabel("Mate 桌面助手")
        .help(model.connected ? "Mate 菜单" : "Mate 菜单 · DSH 未连接")
    }
}

struct NoticeView: View {
    let ticket: Ticket
    let open: () -> Void
    let dismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Face(mood: .asking, size: 20)
                Text(ticket.status)
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                Button("关闭", systemImage: "xmark", action: dismiss).labelStyle(.iconOnly)
                    .buttonStyle(.plain).help("关闭气泡")
            }
            Text(ticket.title).font(.system(size: 15, weight: .semibold)).lineLimit(1)
            HStack(spacing: 12) {
                Text(ticket.summary.isEmpty ? ticket.sourceLabel : ticket.summary)
                    .font(.system(size: 12)).lineLimit(2)
                Spacer(minLength: 0)
                Button("查看工单", action: open).controlSize(.small)
            }
        }
        .padding(13)
        .frame(width: 316, height: 105, alignment: .leading)
        .background(paper, in: RoundedRectangle(cornerRadius: 14))
        .foregroundStyle(bodyInk)
        .shadow(color: .black.opacity(0.22), radius: 6, y: 4)
        .frame(width: 338, height: 128)
        .environment(\.colorScheme, .light)
    }
}

struct DesktopNoteView: View {
    let ticket: Ticket
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Text(ticket.endedAt ?? ticket.updatedAt, format: .dateTime.month().day().hour().minute())
                        .font(.system(size: 11, design: .monospaced))
                    Spacer()
                    Image(systemName: "arrow.up.right").font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(bodyInk.opacity(0.65))
                Text(ticket.title).font(.system(size: 13, weight: .semibold)).lineLimit(2)
                if !ticket.summary.isEmpty {
                    Text(ticket.summary).font(.system(size: 11)).lineLimit(2)
                }
            }
            .padding(12)
            .frame(width: 220, height: 108, alignment: .topLeading)
            .background(note, in: RoundedRectangle(cornerRadius: 3))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(bodyInk)
        .shadow(color: .black.opacity(0.26), radius: 6, y: 4)
        .frame(width: 236, height: 126)
        .accessibilityHint("打开工单并收起便签")
        .help("打开工单并收起便签")
        .environment(\.colorScheme, .light)
    }
}

struct TicketDetailView: View {
    let model: MateState
    let retry: (Ticket) -> Void
    let close: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Face(mood: .idle, size: 26)
                Text("工单详情").font(.system(size: 15, weight: .semibold))
                Spacer()
                Button("关闭详情", systemImage: "xmark", action: close).labelStyle(.iconOnly)
                    .buttonStyle(.plain).help("关闭详情")
            }
            .padding(14)
            Divider()
            if let ticket = model.selected {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(ticket.title).font(.system(size: 18, weight: .semibold)).textSelection(.enabled)
                        Text([ticket.status, ticket.sourceLabel, ticket.executor].compactMap { $0 }.joined(separator: " · "))
                            .font(.system(size: 12)).foregroundStyle(.secondary)
                        Text(ticket.endedAt ?? ticket.reportAt ?? ticket.updatedAt, format: .dateTime.month().day().hour().minute())
                            .font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                        if !ticket.summary.isEmpty {
                            Text(ticket.summary).font(.system(size: 13)).textSelection(.enabled)
                        }
                        if let detail = model.detail {
                            if !detail.summary.isEmpty && detail.summary != ticket.summary {
                                Text(detail.summary).font(.system(size: 13)).textSelection(.enabled)
                            }
                            ForEach(detail.destinations) { destination in
                                Link(destination.label, destination: destination.url)
                            }
                        }
                        if model.detailFailed {
                            Button("重试读取详情") { retry(ticket) }
                        } else if model.detail == nil {
                            ProgressView().controlSize(.small)
                        }
                    }
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .frame(width: 368, height: 376)
        .background(paper, in: RoundedRectangle(cornerRadius: 14))
        .foregroundStyle(bodyInk)
        .shadow(color: .black.opacity(0.22), radius: 7, y: 5)
        .frame(width: 388, height: 400)
        .environment(\.colorScheme, .light)
    }
}
