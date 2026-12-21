import Foundation

/// A lead the daemon runs, started from the composer (docs/app-leads.md).
struct AppLead: Codable, Sendable, Identifiable, Equatable {
    var id: String
    var project: String
    var root: String
    var host: String
    /// As the user chose; absent means the host's own default.
    var model: String?
    var effort: String?
    /// As the host reports.
    var resolvedModel: String?
    var resolvedEffort: String?
    var session: String?
    var title: String
    var state: String
    var phase: String
    var latest: String
    var error: String?
    var approvals: [LeadApproval]
    var startedAt: Double
    var activeAt: Double
    var turns: Int

    var projectPath: String { root.isEmpty ? project : root }
    var isBusy: Bool { state == "working" || state == "starting" }
    /// A turn is open, or waits on an approval.
    var isOpen: Bool { isBusy || state == "waiting" }
    /// The state in the words and colors a session's has.
    var status: String { state == "starting" ? "working" : state == "stopped" ? "idle" : state }
    var statusTitle: String {
        switch state {
        case "starting", "working": String(localized: "Working")
        case "waiting": String(localized: "Needs you")
        case "stopped": String(localized: "Released")
        case "failed": String(localized: "Failed")
        default: String(localized: "Idle")
        }
    }
    /// What it last said or is doing, in one line: what it needs from the user first.
    var line: String {
        if let approval = approvals.first {
            let command = approval.detail.split(separator: "\n").first.map(String.init) ?? approval.tool
            return String(localized: "Asks to run \(command)")
        }
        if state == "failed", let error, !error.isEmpty { return error }
        return latest.isEmpty ? phase : latest
    }
    var resumeCommand: String? { session.map { host == "codex" ? "codex resume \($0)" : "claude --resume \($0)" } }
    /// The lead without what it rewrites as it works; see `BoardState.rearranges`.
    var placed: AppLead {
        var lead = self
        lead.phase = phase.isEmpty ? "" : "-"; lead.latest = latest.isEmpty ? "" : "-"; lead.activeAt = 0
        return lead
    }
    func approvalKey(_ approval: LeadApproval) -> String { "answer:\(id):\(approval.id)" }
}

struct LeadApproval: Codable, Sendable, Identifiable, Equatable {
    var id: String
    var tool: String
    var detail: String
    var reason: String?
    var at: Double
    var canAllowForLead: Bool
}

/// One entry of a lead's conversation; which of the optional fields it has follows from `kind`.
struct LeadEntry: Codable, Sendable, Identifiable, Equatable {
    var seq: Int
    var at: Double
    /// "user", "lead", "crew" (news that opened a turn), "approval", or "error".
    var kind: String
    var text: String?
    var images: Int?
    var queued: Bool?
    var jobs: [String]?
    var approvalId: String?
    var tool: String?
    var detail: String?
    var decision: String?
    var id: Int { seq }
    /// A message not yet sent on, or an approval not yet decided.
    var isPending: Bool { kind == "user" && queued == true || kind == "approval" && decision == nil }
    /// How many of a conversation's entries are kept, as in the daemon; pending ones stay beyond it.
    static let limit = 200
}
/// Entries by their place in the conversation, the newest of them; one sent again replaces its earlier copy.
func mergeEntries(_ held: [LeadEntry], _ incoming: [LeadEntry]) -> [LeadEntry] {
    let entries = Dictionary((held + incoming).map { ($0.seq, $0) }, uniquingKeysWith: { _, new in new }).values.sorted { $0.seq < $1.seq }
    var excess = entries.count - LeadEntry.limit
    return entries.filter { entry in
        guard excess > 0, !entry.isPending else { return true }
        excess -= 1
        return false
    }
}

struct LeadChoice: Codable, Sendable, Equatable {
    var host: String
    var model: String?
    var effort: String?
}
struct LeadHost: Codable, Sendable, Equatable {
    var available: Bool
    var models: [ModelChoice]
    var defaultEffort: String?
    var defaultModel: String?
}
let leadHostOrder = ["codex", "claude"]

/// A model as its host's list names it, or "Opus 5.5" for a Claude model ID, which no list has.
func modelName(_ id: String, among models: [ModelChoice]) -> String {
    if let listed = models.first(where: { $0.id == id }) { return listed.name }
    guard let match = id.prefixMatch(of: /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/) else { return id }
    return "\(match.1.capitalized) \(match.2)" + (match.3.map { ".\($0)" } ?? "")
}

extension BoardState {
    /// The lead Crew runs in a session; a released one is the user's own session again.
    func lead(ofSession session: String?) -> AppLead? {
        session.flatMap { id in leads?.first { $0.session == id && $0.state != "stopped" } }
    }
    /// Sessions that stand for themselves: an app lead stands for its own, which its hooks may report too.
    var ownSessions: [ClaudeSession] { leads?.isEmpty == false ? claude.filter { lead(ofSession: $0.id) == nil } : claude }
    var waitingLeads: [AppLead] { (leads ?? []).filter { !$0.approvals.isEmpty } }
    /// Leads that need a card of their own: those with no open mission, whose card would stand for them. An idle or
    /// failed one leaves a day after its last activity, unless `now` is nil, as in a search.
    func looseLeads(now: Double?) -> [AppLead] {
        (leads ?? []).filter { lead in
            lead.state != "stopped" && (lead.isOpen || now.map { $0 - lead.activeAt < 24 * 3_600_000 } ?? true)
                && !missions.contains { $0.state == "active" && $0.owner != nil && $0.owner == lead.session }
        }.sorted { $0.activeAt > $1.activeAt }
    }
    func leadModels(_ host: String) -> [ModelChoice] { leadHosts?[host]?.models ?? [] }
    /// What a lead runs on: the model its host reports, else the one the user chose.
    func modelName(of lead: AppLead) -> String? {
        (lead.resolvedModel ?? lead.model).map { Crew.modelName($0, among: leadModels(lead.host)) }
    }
    /// A choice in one line after its host's name: "Opus 5.5 · High".
    func detail(of choice: LeadChoice) -> String {
        let model = choice.model ?? leadHosts?[choice.host]?.defaultModel
        return [model.map { Crew.modelName($0, among: leadModels(choice.host)) } ?? String(localized: "Default model"),
                choice.effort.map { localizedCrewLabel($0.capitalized) }].compactMap { $0 }.joined(separator: " · ")
    }
}
