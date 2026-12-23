import AppKit
import Foundation

struct Ticket: Decodable, Identifiable, Equatable {
    enum Stage: String, Decodable {
        case person, working, idle, ended
    }

    let id: String
    let title: String
    let stage: Stage
    let matterId: String?
    let matterTitle: String?
    let matterProgress: String?
    let mine: Bool?
    let paused: Bool?
    let action: String?
    let executionTarget: String?
    let source: String
    /// What its Mandate allows, and whether the request was explicit or inferred. An older DSH sends neither.
    let scope: String?
    let policyVersion: String?
    let ruleNames: [String]?
    let initiative: String?
    let strength: String?
    let codexThreadId: String?
    let updatedAt: Date
    let reportAt: Date?
    let endedAt: Date?
    let remindedAt: Date?
    let summary: String
    /// The ticket note's next step, when it has one.
    let next: String?
    let startedAt: Date?
    /// What the ticket waits for from someone else, while its latest report says it is waiting.
    let waiting: Waiting?
    /// A step it announced and will send to Codex when `dueAt` passes, unless you hold it.
    let step: Step?

    struct Step: Decodable, Equatable {
        let preference: String?
        let proposedAt: Date?
        let visibleAt: Date?
        let id: String
        let text: String
        /// What was said that unlocked it, such as 原会话里对方说「已发布预发」.
        let quote: String
        let reason: String
        let dueAt: Date
    }

    struct Waiting: Decodable, Equatable {
        let party: String
        let what: String
        let until: Date?
        let due: Date
        let overdue: Bool
        let newMessages: Int
        let latestMessage: String?
        private enum CodingKeys: String, CodingKey { case party = "for", what, until, due, overdue, newMessages, latestMessage }

        /// 「李想约定 12-09 18:00 前给导出样本」
        var promise: String { "\(party)\(until.map { "约定 \(clock($0)) 前" } ?? "")给\(what)" }
    }

    var overdue: Bool { waiting?.overdue == true }
    var needsYou: Bool { stage == .person || overdue }
    /// The status shown where it needs you; an overdue wait is not one of the ticket stages.
    var displayStatus: String { overdue ? "到期未兑现" : status }
    var reminderText: String {
        if let waiting, waiting.overdue { return "\(waiting.promise)，到现在没动静。" }
        return "这张\(status)已经放了 \(waitedHours ?? 4) 小时，还没人处理。"
    }

    /// Blocked or failed: it needs a hand rather than an answer or a review.
    var isBlocked: Bool { stage == .person && !["answer", "review", "delivery"].contains(action ?? "") }
    var awaitsReview: Bool { stage == .person && action == "review" }
    /// It asked you a question, shown as its summary.
    var awaitsAnswer: Bool { stage == .person && action == "answer" }
    var canConfirmCompletion: Bool { stage == .person && (action == "review" || action == "acceptance_failed") }

    var codexURL: URL? {
        guard let codexThreadId, UUID(uuidString: codexThreadId) != nil else { return nil }
        return URL(string: "codex://threads/\(codexThreadId)")
    }

    var status: String {
        switch (stage, action) {
        case (.person, "answer"): "待回答"
        case (.person, "review"): "待验收"
        case (.person, "delivery"): "输入未送达"
        case (.person, "failed"): "执行失败"
        case (.person, "acceptance_failed"): "验收未通过"
        case (.person, _): "受阻"
        case (.working, "queued"): "排队中"
        case (.working, _): "执行中"
        case (.idle, _): "等待新触发"
        case (.ended, _): "已完成"
        }
    }

    var executor: String? {
        switch executionTarget {
        case "codex": "Codex"
        default: nil
        }
    }

    var sourceLabel: String { sourceName(source) }

    /** Whole hours the ticket had waited unchanged when DSH sent its one reminder. */
    var waitedHours: Int? {
        guard let remindedAt else { return nil }
        return max(1, Int(remindedAt.timeIntervalSince(updatedAt) / 3600))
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
    struct Localized: Decodable { let zh: String }
    struct Actor: Decodable { let source: String; let id: String; let name: Localized? }

    /// Why it may do this: the Mandate of docs/001-domain.md.
    struct Mandate: Decodable {
        let strength: String
        let policyVersion: String
        let scope: String
        let actor: Actor
    }

    struct Basis: Decodable {
        struct Rule: Decodable { let id: String; let name: String }
        struct Fact: Decodable {
            let name: String
            let rules: [Rule]
            private enum CodingKeys: String, CodingKey { case name, value }
            init(from decoder: Decoder) throws {
                let container = try decoder.container(keyedBy: CodingKeys.self)
                name = try container.decode(String.self, forKey: .name)
                rules = name == "rules" ? (try? container.decode([Rule].self, forKey: .value)) ?? [] : []
            }
        }
        let facts: [Fact]
        var rules: [Rule] { facts.flatMap(\.rules) }
    }

    /// The message a ticket came from, with the conversation and sender names when DingTalk could resolve them.
    struct Origin: Decodable {
        let source: String
        let conversationName: String?
        let senderName: String?
        let actor: Actor?
    }

    let summary: String
    let channels: [Channel]
    let codex: Codex?
    let mandate: Mandate?
    let basis: Basis?
    let originMessages: [Origin]?

    var origin: Origin? { originMessages?.first }
    var sender: String? { origin?.senderName ?? origin?.actor?.name?.zh ?? mandate?.actor.name?.zh }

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

/// Something it noticed that is not a ticket yet.
struct WatchedMatter: Decodable, Identifiable, Equatable {
    enum Judgement: String, Decodable { case ready, waiting }
    let id: String
    let title: String
    let judgement: Judgement
    let next: String
    let at: Date
    let waitingFor: String?
    let source: String?
    /// A step it announced for your own Codex chat about this matter, sent when `dueAt` passes unless you hold it.
    let step: Step?
    /// The version the server compares before dismissing, exactly as it sent it.
    let atText: String

    struct Step: Decodable, Equatable {
        let id: String
        let workId: String
        let text: String
        let quote: String
        let reason: String
        let dueAt: Date
        /// The title of your Codex chat it will continue.
        let chat: String
    }
    var label: String { judgement == .ready ? "可推进" : "等变化" }

    private enum CodingKeys: String, CodingKey { case id, title, judgement, next, at, waitingFor, source, step }
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        title = try container.decode(String.self, forKey: .title)
        judgement = try container.decode(Judgement.self, forKey: .judgement)
        next = try container.decode(String.self, forKey: .next)
        at = try container.decode(Date.self, forKey: .at)
        atText = try container.decode(String.self, forKey: .at)
        waitingFor = try container.decodeIfPresent(String.self, forKey: .waitingFor)
        source = try container.decodeIfPresent(String.self, forKey: .source)
        step = try container.decodeIfPresent(Step.self, forKey: .step)
    }
}

/// A request the assessment would have accepted while proactive work is only recorded.
struct Proposal: Decodable, Identifiable, Equatable {
    let id: String
    let title: String
    let scope: String?
    let at: Date
    let source: String?
    let request: String?
}

struct TicketFeed: Decodable {
    var quiet: Bool?
    var initiative = "announce"
    let linkedTickets: [Ticket]
    let tickets: [Ticket]
    let results: [Ticket]
    let matters: [WatchedMatter]
    let mattersMore: Int
    /// Matters not updated for three days, folded apart for clearing up.
    let staleMatters: [WatchedMatter]
    let staleCount: Int
    let proposals: [Proposal]
    static let empty = TicketFeed(tickets: [], results: [], matters: [], mattersMore: 0, staleMatters: [], staleCount: 0, proposals: [])

    init(tickets: [Ticket], results: [Ticket], matters: [WatchedMatter], mattersMore: Int, staleMatters: [WatchedMatter],
         staleCount: Int, proposals: [Proposal]) {
        self.linkedTickets = []
        self.tickets = tickets
        self.results = results
        self.matters = matters
        self.mattersMore = mattersMore
        self.staleMatters = staleMatters
        self.staleCount = staleCount
        self.proposals = proposals
    }

    private enum CodingKeys: String, CodingKey { case version, quiet, initiative, linkedTickets, tickets, results, matters, mattersMore, staleMatters, staleCount, proposals }
    /// Require a matching matter protocol before exposing any actions.
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        guard try container.decode(Int.self, forKey: .version) == 2 else {
            throw DecodingError.dataCorruptedError(forKey: .version, in: container, debugDescription: "事项协议版本不匹配，请更新 Mate 和插件。")
        }
        quiet = try container.decodeIfPresent(Bool.self, forKey: .quiet)
        initiative = try container.decodeIfPresent(String.self, forKey: .initiative) ?? "announce"
        linkedTickets = try container.decode([Ticket].self, forKey: .linkedTickets)
        tickets = try container.decode([Ticket].self, forKey: .tickets)
        results = try container.decode([Ticket].self, forKey: .results)
        matters = try container.decodeIfPresent([WatchedMatter].self, forKey: .matters) ?? []
        mattersMore = try container.decodeIfPresent(Int.self, forKey: .mattersMore) ?? 0
        staleMatters = try container.decodeIfPresent([WatchedMatter].self, forKey: .staleMatters) ?? []
        staleCount = try container.decodeIfPresent(Int.self, forKey: .staleCount) ?? 0
        proposals = try container.decodeIfPresent([Proposal].self, forKey: .proposals) ?? []
    }
}

private let clockFormat: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.dateFormat = "MM-dd HH:mm"
    return formatter
}()
/// A time to check against, such as 12-09 18:00.
func clock(_ date: Date) -> String { clockFormat.string(from: date) }

/// Plain elapsed time, such as 刚刚, 40 分钟, 3 小时 or 5 天.
func elapsed(since date: Date, now: Date = .now) -> String {
    let minutes = max(0, Int(now.timeIntervalSince(date) / 60))
    if minutes < 1 { return "刚刚" }
    if minutes < 60 { return "\(minutes) 分钟" }
    if minutes < 24 * 60 { return "\(minutes / 60) 小时" }
    return "\(minutes / (24 * 60)) 天"
}

@MainActor
final class DSHClient: NSObject, URLSessionTaskDelegate {
    private struct Endpoint: Decodable {
        let version: Int
        let port: Int
        let token: String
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

    struct Change: Decodable { let changed: Bool }
    func setQuiet(_ quiet: Bool) async throws {
        let _: Change = try await send("mate/quiet", body: JSONEncoder().encode(["quiet":quiet]))
    }
    func setLevel(_ level: String) async throws {
        let _: Change = try await send("mate/initiative", body: JSONEncoder().encode(["level": level]))
    }

    func approve(_ ticket: Ticket) async throws {
        guard let step = ticket.step else { throw URLError(.badURL) }
        let _: Change = try await send("mate/steps/approve", body: JSONEncoder().encode(["workId":ticket.id,"stepId":step.id]))
    }

    func supplement(_ id: String, text: String) async throws {
        struct Work: Decodable {
            struct Aggregate: Decodable { let revision: Int }
            let aggregate: Aggregate
        }
        struct Request: Encodable {
            let revision: Int
            let text: String
            let action = "supplement"
            let type = "fact"
        }
        let key = try ticketPathSegment(id)
        let work: Work = try await send("works/\(key)")
        let request = Request(revision: work.aggregate.revision, text: text)
        let _: Change = try await send("matters/\(key)/change", body: JSONEncoder().encode(request))
    }

    func snapshot() async throws -> TicketFeed { try await send("mate/snapshot") }

    func detail(_ id: String) async throws -> TicketDetail {
        try await send("tickets/\(ticketPathSegment(id))")
    }

    func acceptReview(_ ticket: Ticket, reason: String? = nil) async throws {
        struct Acceptance: Decodable { let completed: Bool }
        let updatedAtMs = Int64((ticket.updatedAt.timeIntervalSince1970 * 1000).rounded())
        struct Request: Encodable { let updatedAtMs: Int64; let reason: String? }
        let body = try JSONEncoder().encode(Request(updatedAtMs: updatedAtMs, reason: reason))
        let result: Acceptance = try await send("mate/tickets/\(ticketPathSegment(ticket.id))/accept-review", body: body)
        guard result.completed else { throw URLError(.cannotParseResponse) }
    }

    func dismiss(_ matters: [WatchedMatter]) async throws {
        struct Item: Encodable { let id: String; let at: String }
        struct Request: Encodable { let items: [Item] }
        struct Dismissed: Decodable { let dismissed: [String] }
        let body = try JSONEncoder().encode(Request(items: matters.map { Item(id: $0.id, at: $0.atText) }))
        let _: Dismissed = try await send("mate/matters/dismiss", body: body)
    }

    func waitLonger(_ ticket: Ticket) async throws {
        struct Extended: Decodable { let until: Date }
        let updatedAtMs = Int64((ticket.updatedAt.timeIntervalSince1970 * 1000).rounded())
        let body = try JSONEncoder().encode(["updatedAtMs": updatedAtMs])
        let _: Extended = try await send("mate/tickets/\(ticketPathSegment(ticket.id))/wait-longer", body: body)
    }

    func visibleStep(_ ticket: Ticket, step: Ticket.Step) async throws {
        struct Receipt: Decodable { let visible: Bool }
        let body = try JSONEncoder().encode(["stepId": step.id])
        let receipt: Receipt = try await send("mate/tickets/\(ticketPathSegment(ticket.id))/visible-step", body: body)
        guard receipt.visible else { throw URLError(.cannotParseResponse) }
    }

    func holdStep(_ ticket: Ticket, step: Ticket.Step) async throws {
        struct Held: Decodable { let held: Bool }
        let body = try JSONEncoder().encode(["stepId": step.id])
        let result: Held = try await send("mate/tickets/\(ticketPathSegment(ticket.id))/hold-step", body: body)
        guard result.held else { throw URLError(.cannotParseResponse) }
    }

    func holdStep(_ step: WatchedMatter.Step) async throws {
        struct Held: Decodable { let held: Bool }
        let body = try JSONEncoder().encode(["workId": step.workId, "stepId": step.id])
        let result: Held = try await send("mate/steps/hold", body: body)
        guard result.held else { throw URLError(.cannotParseResponse) }
    }

    func answer(_ ticket: Ticket, text: String) async throws {
        struct Answered: Decodable { let answered: Bool }
        struct Request: Encodable { let updatedAtMs: Int64; let text: String }
        let updatedAtMs = Int64((ticket.updatedAt.timeIntervalSince1970 * 1000).rounded())
        let body = try JSONEncoder().encode(Request(updatedAtMs: updatedAtMs, text: text))
        let result: Answered = try await send("mate/tickets/\(ticketPathSegment(ticket.id))/answer", body: body)
        guard result.answered else { throw URLError(.cannotParseResponse) }
    }

    func stop(_ ticket: Ticket) async throws {
        struct Stopped: Decodable { let stopped: Bool }
        let result: Stopped = try await send("tickets/\(ticketPathSegment(ticket.id))/stop", body: Data("{}".utf8))
        guard result.stopped else { throw URLError(.cannotParseResponse) }
    }

    private func ticketPathSegment(_ id: String) throws -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        guard let escaped = id.addingPercentEncoding(withAllowedCharacters: allowed) else {
            throw URLError(.badURL)
        }
        return escaped
    }

    private func send<T: Decodable>(_ path: String, body: Data? = nil) async throws -> T {
        let endpoint = try decoder.decode(Endpoint.self, from: Data(contentsOf: endpointFile))
        guard endpoint.version == 2, UUID(uuidString: endpoint.token) != nil, (1...65535).contains(endpoint.port),
              let url = URL(string: "http://127.0.0.1:\(endpoint.port)/orchestrator/api/\(path)") else {
            throw URLError(.badURL)
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4)
        request.setValue("1", forHTTPHeaderField: "x-orchestrator-request")
        request.setValue(endpoint.token, forHTTPHeaderField: "x-mate-token")
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try decoder.decode(T.self, from: data)
    }
}
