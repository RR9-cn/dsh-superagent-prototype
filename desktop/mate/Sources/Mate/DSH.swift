import AppKit
import Foundation

struct Ticket: Decodable, Identifiable, Equatable {
    enum Stage: String, Decodable {
        case person, working, idle, ended
    }

    let id: String
    let title: String
    let stage: Stage
    let action: String?
    let executionTarget: String?
    let source: String
    let updatedAt: Date
    let reportAt: Date?
    let endedAt: Date?
    let summary: String

    var status: String {
        switch (stage, action) {
        case (.person, "answer"): "等你回答"
        case (.person, "review"): "等你验收"
        case (.person, "delivery"): "输入未送达"
        case (.person, "failed"): "执行失败"
        case (.person, _): "受阻"
        case (.working, "queued"): "排队"
        case (.working, _): "在做"
        case (.idle, _): "等变化"
        case (.ended, _): "已完成"
        }
    }

    var executor: String? {
        switch executionTarget {
        case "codex": "Codex"
        case "hifox": "HiFox"
        default: nil
        }
    }

    var sourceLabel: String {
        switch source {
        case "dingtalk": "钉钉"
        case "feishu": "飞书"
        default: source
        }
    }

    var noticeKey: String? {
        if stage == .person {
            return "\(stage.rawValue)/\(action ?? "")/\((reportAt ?? updatedAt).timeIntervalSince1970)"
        }
        return nil
    }
}

struct TicketDetail: Decodable {
    struct Channel: Decodable {
        let url: String
        let label: Label

        struct Label: Decodable { let zh: String }
    }

    struct Codex: Decodable { let threadId: String? }

    let summary: String
    let channels: [Channel]
    let codex: Codex?

    struct Destination: Identifiable {
        var id: URL { url }
        let label: String
        let url: URL
    }

    var destinations: [Destination] {
        var links: [Destination] = []
        if let id = codex?.threadId, UUID(uuidString: id) != nil,
           let url = URL(string: "codex://threads/\(id)") {
            links.append(Destination(label: "打开 Codex 会话", url: url))
        }
        for channel in channels {
            if let url = URL(string: channel.url), url.scheme == "https", url.host != nil {
                links.append(Destination(label: channel.label.zh, url: url))
            }
        }
        if let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) {
            for result in detector.matches(in: summary, range: NSRange(summary.startIndex..., in: summary)) {
                if let url = result.url, url.scheme == "https", let host = url.host {
                    links.append(Destination(label: "打开交付链接 · \(host)", url: url))
                }
            }
        }
        var seen = Set<URL>()
        return links.filter { seen.insert($0.url).inserted }
    }
}

struct TicketFeed: Decodable {
    let tickets: [Ticket]
    let results: [Ticket]

    static let empty = TicketFeed(tickets: [], results: [])
}

@MainActor
final class DSHClient: NSObject, URLSessionTaskDelegate {
    private struct Endpoint: Decodable {
        let version: Int
        let port: Int
    }

    private let endpointFile: URL
    private lazy var session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
    private let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { data in
            let text = try data.singleValueContainer().decode(String.self)
            let clock = ISO8601DateFormatter()
            clock.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = clock.date(from: text) { return date }
            clock.formatOptions = [.withInternetDateTime]
            if let date = clock.date(from: text) { return date }
            throw URLError(.cannotParseResponse)
        }
        return decoder
    }()

    init(endpointFile: URL) { self.endpointFile = endpointFile }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask,
                                willPerformHTTPRedirection response: HTTPURLResponse,
                                newRequest request: URLRequest,
                                completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func snapshot() async throws -> TicketFeed { try await get("mate/snapshot") }

    func detail(_ id: String) async throws -> TicketDetail {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        guard let escaped = id.addingPercentEncoding(withAllowedCharacters: allowed) else {
            throw URLError(.badURL)
        }
        return try await get("tickets/\(escaped)")
    }

    private func get<T: Decodable>(_ path: String) async throws -> T {
        let endpoint = try decoder.decode(Endpoint.self, from: Data(contentsOf: endpointFile))
        guard endpoint.version == 1, (1...65535).contains(endpoint.port),
              let url = URL(string: "http://127.0.0.1:\(endpoint.port)/orchestrator/api/\(path)") else {
            throw URLError(.badURL)
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4)
        request.setValue("1", forHTTPHeaderField: "x-orchestrator-request")
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try decoder.decode(T.self, from: data)
    }
}
