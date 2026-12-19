import Foundation

@MainActor
func completedTicketsStayInHistoryWithoutDesktopNotes() throws {
    let state = MateState()
    state.connected = true
    state.quiet = false
    func ticket(_ id: String, _ stage: String, _ action: String) throws -> Ticket {
        let json = #"{"id":"\#(id)","title":"归档测试","stage":"\#(stage)","action":"\#(action)","source":"Codex","updatedAt":1,"summary":"结果"}"#
        return try JSONDecoder().decode(Ticket.self, from: Data(json.utf8))
    }
    func feed(_ active: [Ticket], _ results: [Ticket]) -> TicketFeed {
        TicketFeed(tickets: active, results: results, matters: [], mattersMore: 0, staleMatters: [], staleCount: 0, proposals: [])
    }
    let review = try ticket("a", "person", "review")
    let failed = try ticket("b", "person", "acceptance_failed")
    let complete = try ticket("a", "ended", "review")
    state.feed = feed([review, failed], [])
    precondition(state.notes.map(\.id) == ["a", "b"])
    state.feed = feed([failed], [complete])
    precondition(state.notes.map(\.id) == ["b"])
    state.feed = feed([], [complete, try ticket("b", "ended", "completed")])
    precondition(state.notes.isEmpty)
    precondition(state.attention.isEmpty)
    precondition(state.feed.results.count == 2)
    precondition(state.baseMood == .idle)
}

try MainActor.assumeIsolated { try completedTicketsStayInHistoryWithoutDesktopNotes() }
