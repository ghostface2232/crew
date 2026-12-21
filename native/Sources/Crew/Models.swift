import Foundation

/// Job payload decoded from list summaries (`/api/state`, SSE `state`/`job`; see `plugin/bridge/job-summary.ts`)
/// and full job responses (`/api/jobs/:id`). Detail-only fields are optional so one type covers both.
struct Job: Codable, Sendable, Identifiable, Equatable {
    var id: String
    var kind: String
    var role: String?
    var preset: String?
    var agent: String
    var title: String
    var state: String
    var phase: String
    var project: String
    var root: String?
    var mission: String?
    var missionStep: Int?
    /// The lead session that handed it out; absent on a job sent without one.
    var lead: String?
    var cwd: String
    var worktree: Worktree?
    var sessionId: String?
    var createdAt: Double
    var activeAt: Double
    var endedAt: Double?
    var turns: Int
    var stalled: Bool
    var waiting: Waiting?
    var report: String?
    var result: JobResult?
    var notes: [String]?
    var error: JobError?
    var tokens: Int?
    var tokenUse: TokenUse?
    /// How full the worker's context window is; absent from older daemons and before the agent reports it.
    var context: ContextUse?
    /// Set while a running Codex turn has a diff so far; its text comes from `/api/jobs/:id/diff`.
    var liveDiff: LiveDiff?
    var seq: Int
    /// Last `seq` the lead has read; absent from older daemons.
    var delivered: Int?
    var prompt: String?
    var shared: [String]?
    /// Each of `shared`'s scope, by position: every, or project. Absent on jobs from before it was recorded.
    var sharedScopes: [String]?
    var model: String?
    var effort: String?
    var resolvedModel: String?
    var resolvedEffort: String?
    var outcome: String?
    var outcomeContradiction: String?
    var refusals: [Refusal]?
    var retrying: [String]?
    var runsApp: Bool?
    var exclusive: Bool?
    var rounds: [Round]?
    var ask: Bool?
    var evidence: [Evidence]?
    /// What each finished turn left behind and what was checked against it; absent on older jobs.
    var receipts: [TurnReceipt]?
    /// What the worker's runtime was set up to allow.
    var capabilities: Capabilities?
    /// Approvals the lead relayed for actions the automatic reviewer refused.
    var approvals: [RelayedApproval]?
    /// The lead's messages and the worker's report for each turn.
    var exchange: [ExchangeEntry]?
    var debate: DebateLimit?
    var tier: String?
    /// The latest turn's receipt when it has something to show: a check the bridge ran, or what a review read.
    /// An older turn's check would speak for a branch that has moved on, so it is not shown in its place.
    var latestReceipt: TurnReceipt? { receipts?.last.flatMap { $0.check != nil || $0.reviewed != nil ? $0 : nil } }
    var hasVerification: Bool { latestReceipt != nil || capabilities != nil || !(approvals ?? []).isEmpty }
    /// The lead and the worker have exchanged more than the first task and report: a debate, or a job the lead followed up.
    var hasConversation: Bool { debate != nil ? !(exchange ?? []).isEmpty : (exchange ?? []).contains { $0.from == "lead" && $0.turn > 1 } }
    /// A debate that has used all its rounds and stopped, in whatever state: the daemon refuses another reply.
    var debateConcluded: Bool { debate.map { state != "running" && state != "waiting" && turns >= $0.rounds } ?? false }
    /// Ended, but its worktree still awaits a merge or discard, or the lead has not read its result.
    var isUnsettled: Bool { worktree != nil || seq > (delivered ?? seq) }
    /// Projection used by `BoardState.rearranges` to ignore in-place turn updates.
    /// Masks changing values (`phase` text, `activeAt`, `tokens` count, `seq`, `delivered`) while keeping
    /// field presence (which adds or removes rows) and `isUnsettled` (which the summary counts).
    var placed: Job {
        var job = self
        job.seq = isUnsettled ? 1 : 0; job.delivered = 0
        job.phase = phase.isEmpty ? "" : "-"; job.activeAt = 0
        job.tokens = tokens.map { _ in 0 }
        // Keep only summary-level fields so a full job from an action response and the summary replacing it compare equal.
        job.worktree = worktree.map { Worktree(path: $0.path) }
        job.result = result.map { JobResult(stat: $0.stat) }
        job.receipts = nil; job.report = nil; job.notes = nil; job.preset = nil; job.sessionId = nil
        job.tokenUse = nil; job.context = nil; job.liveDiff = nil; job.prompt = nil; job.shared = nil; job.sharedScopes = nil
        job.model = nil; job.effort = nil; job.resolvedModel = nil; job.resolvedEffort = nil; job.tier = nil
        job.outcome = nil; job.outcomeContradiction = nil; job.refusals = nil; job.retrying = nil; job.rounds = nil
        job.evidence = nil; job.capabilities = nil; job.approvals = nil; job.exchange = nil
        return job
    }
    var kindTitle: String { debate != nil ? String(localized: "Debate") : ask == true ? String(localized: "Question") : roleNames[kind].map(localizedCrewLabel) ?? kind }
    var assignedRole: String { role ?? (debate != nil ? "debate" : kind == "review" && runsApp == true ? "verify" : kind) }
    var roundUnavailableReason: String? {
        if state == "running" || state == "waiting" { return String(localized: "Wait until the job has stopped before changing rounds.") }
        if worktree == nil { return String(localized: "This job has no worktree.") }
        return nil
    }
    func roundActionKey(_ turn: Int) -> String { "round:\(id):\(turn)" }
    var projectPath: String { root ?? project }
    var isActive: Bool { endedAt == nil }
    var status: String {
        if state == "waiting" { return waiting?.lead == true ? String(localized: "Lead is deciding") : waiting?.type == "approval" ? String(localized: "Needs approval") : String(localized: "Has a question") }
        if stalled { return String(localized: "May be stuck") }
        if error?.limit == true { return String(localized: "Usage limit reached") }
        if error?.budget == true { return String(localized: "Budget reached") }
        return ["running": String(localized: "Working"), "done": String(localized: "Done"), "failed": String(localized: "Failed"), "cancelled": String(localized: "Cancelled")][state] ?? state
    }
    var requestKey: String { "answer:\(id):\(waiting?.id ?? "")" }
    /// Waiting on the user: an approval the user left to the lead waits on the lead instead.
    var waitsOnUser: Bool { state == "waiting" && waiting?.lead != true }
}
struct TokenUse: Codable, Sendable, Equatable { var input: Int; var cachedInput: Int; var output: Int; var turn: Int }
struct LiveDiff: Codable, Sendable, Equatable { var turn: Int; var at: Double; var chars: Int }
struct LiveDiffText: Decodable, Sendable { var diff: String }
struct ContextUse: Codable, Sendable, Equatable {
    var used: Int
    var size: Int
    /// As the board shows it: "84,250 of 258,400 (33%)".
    var label: String {
        let percent = "\(size > 0 ? Int((Double(used) / Double(size) * 100).rounded()) : 0)%"
        return String(localized: "\(used.formatted()) of \(size.formatted()) (\(percent))")
    }
}
struct Round: Codable, Sendable, Equatable {
    var turn: Int
    var commit: String
    var files: [String]
    var stat: String
    var state: String
    var revert: String?
    var at: Double
}
/// A screenshot or recording kept with a job; the daemon runs on this Mac, so `path` is a local file.
struct Evidence: Codable, Sendable, Equatable {
    var file: String
    var path: String
    var turn: Int
    var from: String
    var bytes: Int
    var modified: Double
    var isVideo: Bool { ["webm", "mp4"].contains((file as NSString).pathExtension.lowercased()) }
    /// Which turn it is from, against how many the job has had: one from an earlier turn may not show the final state.
    func turnLabel(of turns: Int) -> String {
        from == "lead" ? String(localized: "Attached by the lead") : turns > 1 ? String(localized: "Turn \(turn) of \(turns)") : String(localized: "Turn \(turn)")
    }
    /// At most this many captures at once: three in a row, or four in a grid of two by two.
    static let maxCompared = 4
    /// The view a capture shows and which side of a change, from a name such as `hero-before.png` or `after_hero.png`.
    var side: (view: String, after: Bool)? {
        let stem = ((file as NSString).deletingPathExtension).lowercased()
        let separators = CharacterSet(charactersIn: "-_. ")
        let words = [("before", false), ("after", true)]
        // A leading word wins over a trailing one, as on the board.
        for (word, after) in words where stem.hasPrefix(word) {
            let rest = stem.dropFirst(word.count)
            let view = rest.trimmingCharacters(in: separators)
            if let next = rest.unicodeScalars.first, separators.contains(next), !view.isEmpty { return (view, after) }
        }
        for (word, after) in words where stem.hasSuffix(word) {
            let rest = stem.dropLast(word.count)
            let view = rest.trimmingCharacters(in: separators)
            if let previous = rest.unicodeScalars.last, separators.contains(previous), !view.isEmpty { return (view, after) }
        }
        return nil
    }
    /// Left to right: what the lead attached, then the worker's by turn, with a before ahead of its after.
    static func ordered(_ items: [Evidence]) -> [Evidence] {
        items.sorted { a, b in
            let keys = [(a.from == "lead" ? 0 : 1, b.from == "lead" ? 0 : 1), (a.turn, b.turn), (a.side?.after == true ? 1 : 0, b.side?.after == true ? 1 : 0)]
            for (left, right) in keys where left != right { return left < right }
            return a.file < b.file
        }
    }
}
/// Job summaries include only `path`; remaining fields come from full job responses.
struct Worktree: Codable, Sendable, Equatable { var path: String; var branch: String?; var base: String? }
struct Waiting: Codable, Sendable, Equatable {
    var type: String; var reason: String; var id: String; var since: Double
    /// What "Allow for This Job" covers; present only on plugin tool approvals that name their target.
    var grant: String?
    /// The user left this job's approvals to the lead, so the request waits on the lead; an older daemon sends none.
    var lead: Bool?
}
/// Job summaries include only `stat`; remaining fields come from full job responses.
struct JobResult: Codable, Sendable, Equatable { var files: [String]?; var stat: String; var commit: String?; var outOfScope: [String]? }
/// `budget` is set when the bridge stopped a turn at its token or time cap; an older daemon sends none.
struct JobError: Codable, Sendable, Equatable { var message: String; var limit: Bool; var budget: Bool? }
struct Refusal: Codable, Sendable, Equatable { var action: String; var reason: String; var turn: Int }
/// Summary receipts include only `exit` and `skipped`; remaining fields come from full job responses.
struct CheckResult: Codable, Sendable, Equatable {
    var command: String?
    var exit: Int?
    var timedOut: Bool?
    var output: String?
    var ms: Double?
    var sandboxed: Bool?
    var skipped: String?
}
struct ReviewedTarget: Codable, Sendable, Equatable { var target: String; var diff: String? }
struct TurnReceipt: Codable, Sendable, Equatable {
    var turn: Int?
    var head: String?
    var check: CheckResult?
    var reviewed: ReviewedTarget?
    var stale: String?
    var at: Double?
}
/// `confined`: the session is in a store the agent's own CLI cannot open, so there is no command to resume it with.
struct Capabilities: Codable, Sendable, Equatable { var filesystem: String; var network: String; var plugins: [String]; var confined: Bool? }
struct RelayedApproval: Codable, Sendable, Equatable { var turn: Int; var quote: String; var matched: Bool; var recorded: Int; var at: Double }
struct ExchangeEntry: Codable, Sendable, Equatable { var turn: Int; var from: String; var text: String; var at: Double }
struct DebateLimit: Codable, Sendable, Equatable { var rounds: Int }
struct CrewEvent: Codable, Sendable, Identifiable, Equatable {
    var seq: Int
    var ts: String
    var agent: String
    var session_id: String?
    var job_id: String?
    var project: String?
    var kind: String
    var detail: String
    var id: Int { seq }
    /// The timestamp up to its minute.
    var minute: Substring { ts.prefix(16) }
}
struct Mission: Codable, Sendable, Identifiable, Equatable {
    var id: String
    var title: String
    var project: String
    var root: String
    var owner: String?
    /// The agent whose session opened it; absent on missions opened before it was recorded.
    var lead: String?
    var stage: String
    var state: String
    var outcome: String
    var createdAt: Double
    var updatedAt: Double
    var endedAt: Double?
    var notes: [MissionNote]?
    var stages: [String]?
    var stageIndex: Int?
    /// The lead's own names for stops, one entry per stage; missing when no stop has one.
    var labels: [String?]?
    var preset: PresetName?
    var tasks: [MissionTask]?
    /// The lead's wrap-up of finished work, in Markdown; absent on missions without one.
    var summary: String?
    private static let stopOfStage = ["plan": 0, "implement": 1, "self-review": 2, "cross-review": 2, "fix": 3, "polish": 4, "final": 5]
    var step: Int { stages.map { stageIndex ?? $0.firstIndex(of: stage) ?? 0 } ?? Self.stopOfStage[stage] ?? 0 }
    static let steps = ["Plan", "Build", "Review", "Fix", "Polish", "Final"]
    var stops: [String] {
        var rounds: [String: Int] = [:]
        return stages?.enumerated().map { index, stage in
            // A stop the lead named goes by that name and takes no number: the numbers tell apart stops that share one.
            if let labels, labels.indices.contains(index), let label = labels[index], !label.isEmpty { return label }
            let name = Self.steps[Self.stopOfStage[stage] ?? 0]
            let round = (rounds[name] ?? 0) + 1
            rounds[name] = round
            let title = localizedCrewLabel(name)
            return round > 1 ? String(localized: "\(title) \(round)") : title
        } ?? Self.steps.map(localizedCrewLabel)
    }
    /// Locks the mission's own controls per state: Stop Tracking and Mark Done exclude each other while it runs,
    /// and once it is abandoned, Mark Done takes a fresh lock.
    var actionKey: String { "mission:\(id):\(state)" }
    func passed(_ index: Int) -> Bool { state == "done" || index < step }
    func jobStep(_ job: Job) -> Int {
        if stages != nil, let index = job.missionStep, stops.indices.contains(index) { return index }
        let stop = ["delegate": 1, "review": 2, "polish": 4][job.kind] ?? 1
        let kinds = stages?.map { Self.stopOfStage[$0] ?? 0 } ?? Array(Self.steps.indices)
        // Jobs without a recorded occurrence use current matching stop, first match, then current.
        if kinds[step] == stop { return step }
        return kinds.firstIndex(of: stop) ?? step
    }
    /// A lead working alone touches neither the mission nor any job, so its own session must be quiet too.
    func looksFinished(jobs: [Job], now: Double, lead: ClaudeSession? = nil) -> Bool {
        state == "active" && now - updatedAt >= 20 * 60_000
            && (lead == nil || lead?.state == "idle" || lead?.state == "error")
            && tasks?.contains { $0.state == "todo" || $0.state == "doing" } != true
            && !jobs.contains { $0.mission == id && ($0.state == "running" || $0.state == "waiting") }
    }
}
struct MissionNote: Codable, Sendable, Equatable { var text: String; var at: Double }
/// What the user lets Crew do in one project without asking, where every switch is off unless set, its sidebar
/// icon (`ProjectIcons`), the folder unless set, and when it was pinned to the sidebar, in milliseconds, if it is.
struct ProjectSettings: Codable, Sendable, Equatable { var autonomy: Bool?; var watchAway: Bool?; var autoResume: Bool?; var icon: String?; var pinned: Double? }
/// GET /api/issues: open issues of a project's repository that are the user's to start, theirs first.
struct IssueList: Decodable, Sendable, Equatable {
    struct Issue: Decodable, Sendable, Equatable, Identifiable {
        var number: Int
        var title: String
        var url: String
        var assignees: [String]
        var labels: [String]
        var id: String { url }
    }
    var project: String
    var repo: String?
    var issues: [Issue]
    var checkedAt: Double?
    var error: String?
}
struct MissionTask: Codable, Sendable, Equatable {
    var id: String
    var title: String
    var after: [String]?
    var state: String
    var result: String?
}

/// A watched pull request as the board shows it; the daemon sends more, which the app does not read.
struct MissionPull: Codable, Sendable, Identifiable, Equatable {
    var id: String
    var url: URL
    var repo: String
    var number: Int
    var title: String
    var mission: String
    var state: String
    var ended: Bool?
    var checks: String
    var review: String
    var conflict: Bool
    var checkedAt: Double
    var error: String?

    func isStale(now: Double) -> Bool {
        state == "open" && (ended != nil || error != nil || now - checkedAt > 15 * 60_000)
    }
    /// Most urgent first, as the web board orders them: what the lead must fix before what it must weigh, and a
    /// conflict first of all, since resolving it moves the head and reruns the checks. Waiting and good news follow.
    var statuses: [PullStatus] {
        switch state {
        case "merged": return [PullStatus(word: "Merged", tone: "merged")]
        case "closed": return [PullStatus(word: "Closed", tone: "")]
        default: return [
            conflict ? PullStatus(word: "Conflict", tone: "failed", needsLead: true) : nil,
            checks == "failing" ? PullStatus(word: "Checks failing", tone: "failed", needsLead: true) : nil,
            review == "changes_requested" ? PullStatus(word: "Changes requested", tone: "waiting", needsLead: true) : nil,
            checks == "pending" ? PullStatus(word: "Checks running", tone: "running") : nil,
            review == "approved" ? PullStatus(word: "Approved", tone: "done") : nil,
            checks == "passing" ? PullStatus(word: "Checks passed", tone: "done") : nil,
        ].compactMap { $0 }
        }
    }
}
/// A pull request's status as a card shows it: a word, and the state whose color it takes (as `StatusStyle`'s).
struct PullStatus: Equatable {
    var localizedWord: String { localizedCrewLabel(word) }
    var word: String
    var tone: String
    var needsLead = false
}

/// A lead session, reported by Claude Code's hooks or, with host "codex", by Codex's.
struct ClaudeSession: Codable, Sendable, Identifiable, Equatable {
    var id: String
    /// "codex" for a Codex session; absent for Claude Code.
    var host: String?
    var mission: String?
    var cwd: String
    var root: String?
    var title: String
    var state: String
    var phase: String
    var waitingFor: String?
    var waitingId: String?
    /// When the current wait began; missing from a daemon that predates it.
    var waitingSince: Double?
    var inTool: Bool
    var stalled: Bool
    var startedAt: Double
    var activeAt: Double
    /// Missing from a daemon older than sub-agent tracking, as are the workflows.
    var agents: [SubAgent]?
    var workflows: [WorkflowRun]?
    /// The id the session's desktop app opens it by: Claude's local_…, or a Codex desktop thread's own id; absent for a
    /// session in a terminal.
    var desktopId: String?
    /// What the waiting prompt asks beyond its one line; present only while waiting.
    var ask: ClaudeAsk?
    var projectPath: String { root ?? cwd }
    /// The session without what it rewrites as it works; see `BoardState.rearranges`.
    var placed: ClaudeSession {
        var session = self
        session.phase = phase.isEmpty ? "" : "-"; session.activeAt = 0; session.inTool = false
        session.agents = agents?.map { var agent = $0; agent.phase = agent.phase.isEmpty ? "" : "-"; return agent }
        session.workflows = workflows?.map { var run = $0; run.activeAt = 0; run.done = 0; return run }
        return session
    }
    /// The agent the session runs in, as jobs name theirs.
    var agent: String { host ?? "claude" }
    var resumeCommand: String { agent == "codex" ? "codex resume \(id)" : "claude --resume \(id)" }
    /// The link that opens the session in its desktop app; a session in a terminal has none, Claude's or Codex's.
    /// Claude's needs a well-formed local_ id, Codex's the desktop thread's id.
    var appURL: URL? {
        if agent == "codex" {
            guard let desktopId, UUID(uuidString: desktopId) != nil else { return nil }
            return URL(string: "codex://threads/\(desktopId)")
        }
        guard agent == "claude", let desktopId, desktopId.wholeMatch(of: /local_[A-Za-z0-9-]{1,64}/) != nil else { return nil }
        return URL(string: "claude://code/continue?session=\(desktopId)")
    }
    func leadMission(in missions: [Mission]) -> Mission? {
        let active = missions.filter { $0.owner == id && $0.state == "active" }
        return active.first { $0.id == mission } ?? active.max { $0.createdAt < $1.createdAt }
    }
    /// "2 sub-agents · review 12 running", or nil with none running.
    var agentSummary: String? {
        let agents = self.agents ?? []
        let plain = agents.filter { $0.workflow == nil }.count
        let runs = (workflows ?? []).filter { run in agents.contains { $0.workflow == run.id } }
        let running = agents.count - plain
        let subagents = plain == 1 ? String(localized: "1 sub-agent") : String(localized: "\(plain) sub-agents")
        let workflows = runs.count == 1 ? runs[0].name : String(localized: "\(runs.count) workflows")
        let parts = [plain > 0 ? subagents : nil, runs.isEmpty ? nil : String(localized: "\(workflows) \(running) running")]
        let summary = parts.compactMap { $0 }.joined(separator: " · ")
        return summary.isEmpty ? nil : summary
    }
    var notificationKey: String { "session:\(id):\(waitingId ?? waitingFor ?? "")" }
}
/// A waiting prompt's questions and choices, or the tool call an approval is for.
struct ClaudeAsk: Codable, Sendable, Equatable {
    struct Question: Codable, Sendable, Equatable {
        var header: String?
        var question: String
        var options: [String]
        var multiSelect: Bool?
    }
    var questions: [Question]?
    var tool: String?
    var input: String?
}
struct SubAgent: Codable, Sendable, Identifiable, Equatable {
    var id: String
    var type: String
    var title: String
    var phase: String
    var startedAt: Double
    /// The id of the workflow run it belongs to.
    var workflow: String?
    /// The workflow phase it was started in.
    var stage: String?
}
/// A run's running agents are the session's agents that name it; the total is not known ahead.
struct WorkflowRun: Codable, Sendable, Identifiable, Equatable {
    var id: String
    var name: String
    var startedAt: Double
    var activeAt: Double
    var done: Int
}
struct ModelChoice: Codable, Sendable, Identifiable, Equatable { var id: String; var name: String; var efforts: [String]?; var defaultEffort: String? }
struct Worker: Codable, Sendable, Equatable { var name: String; var resume: String; var enabled: Bool; var models: [ModelChoice]? }
/// Claude Code's aliases for its newest model of each family, and the efforts `claude --effort` takes, as the daemon
/// validates them. The daemon lists no Claude models: Claude Code has no listing to read.
let claudeModels = [("haiku", "Haiku"), ("sonnet", "Sonnet"), ("opus", "Opus")]
    .map { ModelChoice(id: $0.0, name: $0.1, efforts: ["low", "medium", "high", "xhigh", "max"]) }
struct RoleAssignment: Codable, Sendable, Equatable {
    static let holderOrder = ["codex", "antigravity", "claude"]
    var agents: [String]
    var codex: RoleAgentSettings?
    var antigravity: RoleAgentSettings?
    /// Claude's settings apply when it runs as a worker, under a Codex lead; a Claude Code lead does the work itself.
    var claude: RoleAgentSettings?
    var holders: [String] { Self.holderOrder.filter { agents.contains($0) } }
    /// The holders a role can set a model and effort for: every one of them.
    var workerHolders: [String] { holders }
    init(agents: [String], codex: RoleAgentSettings? = nil, antigravity: RoleAgentSettings? = nil, claude: RoleAgentSettings? = nil) {
        self.agents = Self.holderOrder.filter { agents.contains($0) }
        self.codex = codex; self.antigravity = antigravity; self.claude = claude
    }
    init(from decoder: Decoder) throws {
        let setting = try RoleSetting(from: decoder)
        guard let agents = setting.agents, !agents.isEmpty else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: String(localized: "A resolved role needs at least one holder.")))
        }
        self.init(agents: agents, codex: setting.codex, antigravity: setting.antigravity, claude: setting.claude)
    }
    func encode(to encoder: Encoder) throws { try RoleSetting(self).encode(to: encoder) }
}
struct RoleAgentSettings: Codable, Sendable, Equatable {
    var model: String?
    var effort: String?
    func normalized() -> Self? {
        let clean = Self(model: model?.isEmpty == true ? nil : model, effort: effort?.isEmpty == true ? nil : effort)
        return clean == Self() ? nil : clean
    }
}
struct RoleSetting: Codable, Sendable, Equatable {
    var agents: [String]?
    var codex: RoleAgentSettings?
    var antigravity: RoleAgentSettings?
    var claude: RoleAgentSettings?
    init(agents: [String]? = nil, codex: RoleAgentSettings? = nil, antigravity: RoleAgentSettings? = nil, claude: RoleAgentSettings? = nil) {
        self.agents = agents; self.codex = codex; self.antigravity = antigravity; self.claude = claude
    }
    init(_ assignment: RoleAssignment) {
        agents = assignment.holders; codex = assignment.codex; antigravity = assignment.antigravity; claude = assignment.claude
    }
    subscript(agent: String) -> RoleAgentSettings? {
        get { agent == "codex" ? codex : agent == "antigravity" ? antigravity : agent == "claude" ? claude : nil }
        set {
            switch agent {
            case "codex": codex = newValue
            case "antigravity": antigravity = newValue
            case "claude": claude = newValue
            default: break
            }
        }
    }
    var normalized: Self {
        Self(agents: agents.map { agents in RoleAssignment.holderOrder.filter { agents.contains($0) } },
             codex: codex?.normalized(), antigravity: antigravity?.normalized(), claude: claude?.normalized())
    }
    private enum CodingKeys: String, CodingKey { case agents, codex, antigravity, claude, agent, also, model, effort }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        agents = try values.decodeIfPresent([String].self, forKey: .agents)
        codex = try values.decodeIfPresent(RoleAgentSettings.self, forKey: .codex)
        antigravity = try values.decodeIfPresent(RoleAgentSettings.self, forKey: .antigravity)
        claude = try values.decodeIfPresent(RoleAgentSettings.self, forKey: .claude)
        if agents == nil, let agent = try values.decodeIfPresent(String.self, forKey: .agent) {
            agents = [agent] + (try values.decodeIfPresent([String].self, forKey: .also) ?? [])
        }
        if values.contains(.model) || values.contains(.effort) {
            // Legacy entries without an agent used the role's default worker, or Codex for a following child.
            let owner = try values.decodeIfPresent(String.self, forKey: .agent) ?? (decoder.codingPath.last?.stringValue == "polish" ? "antigravity" : "codex")
            // A legacy effort was Codex's alone, and a legacy model never Claude's, as the daemon reads them.
            if owner != "claude" { self[owner] = try RoleAgentSettings(model: values.decodeIfPresent(String.self, forKey: .model), effort: owner == "codex" ? values.decodeIfPresent(String.self, forKey: .effort) : nil) }
        }
        self = normalized
    }
    func encode(to encoder: Encoder) throws {
        let clean = normalized
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encodeIfPresent(clean.agents, forKey: .agents)
        try values.encodeIfPresent(clean.codex, forKey: .codex)
        try values.encodeIfPresent(clean.antigravity, forKey: .antigravity)
        try values.encodeIfPresent(clean.claude, forKey: .claude)
    }
}
struct RoleInfo: Codable, Sendable, Identifiable, Equatable {
    var role: String
    var kind: String
    var parent: String?
    var label: String
    var summary: String
    var unable: [String]?
    var id: String { role }
    var localizedLabel: String { localizedCrewLabel(label) }
    var localizedSummary: String { localizedCrewLabel(summary) }
    /// Fixing review findings sits with the reviews it answers, though it runs as a build job.
    var group: String { role == "fix" || kind == "review" ? "Review" : kind == "delegate" ? "Build" : "Edit" }
    static let legacy = [
        RoleInfo(role: "delegate", kind: "delegate", label: "Implementation", summary: "Builds separable pieces of a change."),
        RoleInfo(role: "review", kind: "review", label: "Read-only review", summary: "Reviews a change without modifying it."),
        RoleInfo(role: "polish", kind: "polish", label: "Wording polish", summary: "Improves UI strings, comments, and docs."),
    ]
}
struct RoleState: Decodable, Sendable {
    var roles: [String: RoleAssignment]
    var roleSettings: [String: RoleSetting]
    private enum CodingKeys: String, CodingKey { case roles, roleSettings }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        if values.contains(.roles) {
            roles = try values.decode([String: RoleAssignment].self, forKey: .roles)
            roleSettings = try values.decodeIfPresent([String: RoleSetting].self, forKey: .roleSettings) ?? roles.mapValues(RoleSetting.init)
        } else {
            roles = try [String: RoleAssignment](from: decoder)
            roleSettings = roles.mapValues(RoleSetting.init)
        }
    }
}
// The legacy limit event reports a window length only when the provider does.
struct LimitWindow: Codable, Sendable, Equatable { var usedPercent: Double; var minutes: Double? }
struct LimitUsage: Codable, Sendable, Equatable { var windows: [LimitWindow]? }
enum UsageStatus: String, Codable, Sendable {
    case ok, tight, exhausted, stale, unknown
    /// A status this build does not know reads as unknown, so one from a newer daemon cannot fail the whole snapshot.
    init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}
struct UsageWindow: Codable, Sendable, Equatable {
    var key: String
    var kind: String
    var group: String?
    var usedRatio: Double
    var resetTime: Double?
    var durationSec: Double?
    var projectedExhaustion: Double?
    var status: UsageStatus
    var name: String {
        switch kind.lowercased() {
        case "fivehour", "five-hour", "5-hour": return String(localized: "5-hour")
        case "weekly": return String(localized: "Weekly")
        case "billingcycle", "billing-cycle", "billing cycle", "monthly": return String(localized: "Billing cycle")
        default: return kind
        }
    }
}
struct ProviderUsage: Codable, Sendable, Equatable {
    var agent: String
    var plan: String?
    var capturedAt: Double?
    var status: UsageStatus
    var reason: String
    var windows: [UsageWindow]
    var accountWindows: [UsageWindow] { windows.filter { $0.group == nil } }
    /// What the board shows: the account-wide windows, or for Antigravity, which reports only per model family,
    /// its own Gemini family's 5-hour and weekly windows, whichever of the two it has.
    var shownWindows: [UsageWindow] {
        if agent != "antigravity" || !accountWindows.isEmpty { return accountWindows }
        let gemini = windows.filter { $0.group == "Gemini" }
        return ["fiveHour", "weekly"].compactMap { kind in gemini.first { $0.kind == kind } }
    }
}
struct Usage: Codable, Sendable, Equatable {
    var generatedAt: Double
    var source: String
    var providers: [ProviderUsage]
}
enum PresetName: String, Codable, Sendable, CaseIterable {
    case economy, balanced, best
    var summary: String {
        switch self {
        case .economy: String(localized: "Lower cost and faster runs for straightforward tasks.")
        case .balanced: String(localized: "Everyday balance of quality, speed, and cost.")
        case .best: String(localized: "Maximum reasoning depth for complex work.")
        }
    }
}
extension KeyedDecodingContainer {
    /// The decoding Swift writes for a `PresetName?` field resolves to this. A preset this build does not know reads as
    /// none, so one from a newer daemon cannot fail the whole snapshot, and no picker has to offer it.
    func decodeIfPresent(_ type: PresetName.Type, forKey key: Key) throws -> PresetName? {
        try decodeIfPresent(String.self, forKey: key).flatMap(PresetName.init(rawValue:))
    }
}
struct Preset: Codable, Sendable, Equatable {
    struct Agent: Codable, Sendable, Equatable { var model: String?; var effort: String? }
    var codex: Agent?
    var claude: Agent?
    var antigravity: Agent?
    var subagentModel: String?
    var subagentMax: String?
    var maxTier: String?
    /// Structured rows for the Model Presets settings page.
    var details: [(label: String, value: String)] {
        var rows: [(String, String)] = []
        for (name, agent) in [("Codex", codex), ("Claude", claude), ("Antigravity", antigravity)] {
            guard let agent else { continue }
            let value = [agent.model ?? String(localized: "Default model"), agent.effort.map { String(localized: "\(localizedCrewLabel($0.capitalized)) effort") }].compactMap { $0 }.joined(separator: " · ")
            rows.append((name, value))
        }
        let subagent = Self.formatModelName(subagentModel ?? "inherit")
        let subagentValue = subagentMax.map { String(localized: "\(subagent) (max \(Self.formatModelName($0)))") } ?? subagent
        rows.append((String(localized: "Subagents"), subagentValue))
        if let maxTier { rows.append((String(localized: "Worker cap"), String(localized: "Up to \(localizedCrewLabel(maxTier.capitalized)) tier"))) }
        return rows
    }
    var description: String {
        details.map { "\($0.label): \($0.value)" }.joined(separator: "; ")
    }
    private static func formatModelName(_ name: String) -> String {
        if name == "inherit" { return String(localized: "Same as lead") }
        return name.contains("-") || name.contains(".") || name.contains("/") ? name : name.capitalized
    }
}
struct PresetState: Codable, Sendable, Equatable { var preset: PresetName?; var presets: [String: Preset] }
/// The user's cap on a worker turn's tokens (`turnTokenBudget` in config.json). JSON null sets it by job difficulty.
enum TurnTokenBudget: Codable, Sendable, Hashable {
    case byDifficulty, unlimited, tokens(Int)
    /// The daemon's TURN_TOKEN_CHOICES (plugin/bridge/config.ts).
    static let choices: [TurnTokenBudget] = [1, 5, 10, 20, 30, 50, 100].map { .tokens($0 * 1_000_000) }
    /// The caps a turn gets by difficulty: routine, standard, hard.
    static let byDifficultyCaps = (routine: 60_000_000, standard: 80_000_000, hard: 120_000_000)
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .byDifficulty }
        else if let tokens = try? value.decode(Int.self) { self = .tokens(tokens) }
        else if try value.decode(String.self) == "unlimited" { self = .unlimited }
        else { throw DecodingError.dataCorruptedError(in: value, debugDescription: "Unknown turn token budget.") }
    }
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .byDifficulty: try value.encodeNil()
        case .unlimited: try value.encode("unlimited")
        case .tokens(let tokens): try value.encode(tokens)
        }
    }
    var label: String {
        switch self {
        case .byDifficulty: String(localized: "By Difficulty")
        case .unlimited: String(localized: "Unlimited")
        case .tokens(let tokens): Self.count(tokens)
        }
    }
    var footnote: String {
        let caps = Self.byDifficultyCaps
        return switch self {
        case .byDifficulty: String(localized: "A worker turn's token cap depends on job difficulty: \(Self.count(caps.routine)) for routine, \(Self.count(caps.standard)) for standard, and \(Self.count(caps.hard)) for hard. A turn also stops after 2 to 4 hours.")
        case .unlimited: String(localized: "Tokens never stop a turn; only the 2-to-4-hour time limit does.")
        case .tokens: String(localized: "Besides this token cap, a turn also stops after 2 to 4 hours.")
        }
    }
    /// Brief, in the language the app shows: 80M, or 8000만.
    static func count(_ tokens: Int) -> String {
        tokens.formatted(.number.notation(.compactName).locale(Locale(identifier: Bundle.main.preferredLocalizations.first ?? "en")))
    }
}
extension KeyedDecodingContainer {
    /// The decoding Swift writes for a `TurnTokenBudget?` field resolves to this: an absent key (a daemon that predates
    /// the setting) reads as nil, and null as by difficulty.
    func decodeIfPresent(_ type: TurnTokenBudget.Type, forKey key: Key) throws -> TurnTokenBudget? {
        contains(key) ? try decode(TurnTokenBudget.self, forKey: key) : nil
    }
}
/// One model's standing from its review notes (plugin/bridge/notes.ts).
struct ModelScore: Codable, Sendable, Equatable, Identifiable {
    var model: String
    var agent: String
    var score: Double?
    var build: Double?
    var fix: Double?
    var samples: Int
    /// Absent from a daemon that predates split counts.
    var buildSamples: Int?
    var fixSamples: Int?
    /// Absent from a daemon that predates peer ratings, as `items` is.
    var reviewSamples: Int?
    /// Each item out of 10 from the evidence and the peer ratings together; `score` is correctness.
    var items: Items?
    struct Items: Codable, Sendable, Equatable { var correctness: Double?; var brief: Double?; var report: Double?; var findings: Double? }
    /// How the lead took the model's delegated work; absent from an older daemon, null when none says.
    var adoption: Adoption?
    struct Adoption: Codable, Sendable, Equatable { var judged: Int; var asIs: Int; var afterReply: Int; var partly: Int; var rejected: Int; var rounds: Int }
    var status: String
    var summary: String
    var id: String { model }
}
struct NotificationPreferences: Codable, Sendable, Equatable { var enabled: Bool; var onDone: Bool }
struct BoardState: Codable, Sendable, Equatable {
    var now: Double = 0
    var jobs: [Job] = []
    var missions: [Mission] = []
    var pulls: [MissionPull]?
    var claude: [ClaudeSession] = []
    var agents: [String: Worker] = [:]
    var roles: [String: RoleAssignment] = [:]
    var roleSettings: [String: RoleSetting]?
    var roleInfo: [RoleInfo]?
    var limits: [String: LimitUsage?] = [:]
    var events: [CrewEvent] = []
    var notifications: NotificationPreferences?
    var usage: Usage?
    var preset: PresetName?
    var presets: [String: Preset]?
    /// Whether the lead and the workers rate each other's work; absent from a daemon that predates peer ratings.
    var peerRatings: Bool?
    /// Whether a lead's chat shows mission progress as a card; absent from a daemon that predates the setting.
    var progressCards: Bool?
    /// The interface language ("en" or "ko"), or nil to follow macOS.
    var language: String?
    /// Whether the daemon has the language setting. One that predates it sends no `language`, which decoding cannot
    /// tell from null, so `receive` looks for the key itself.
    var hasLanguageSetting: Bool?
    /// Absent from a daemon that predates model notes.
    var modelScores: [ModelScore]?
    /// Each project's switches by its canonical path; absent from a daemon that predates them.
    var projects: [String: ProjectSettings]?
    /// Absent (nil) from a daemon that predates the setting.
    var turnTokenBudget: TurnTokenBudget?
    /// Leads the daemon runs; absent, with the three after it, from a daemon that cannot start them.
    var leads: [AppLead]?
    /// Absent until the user has chosen.
    var leadDefault: LeadChoice?
    var leadHosts: [String: LeadHost]?
    /// Folders added with Open Folder, which may have no work yet.
    var openedProjects: [String]?
    var availableRoles: [RoleInfo] { roleInfo ?? RoleInfo.legacy }
    var editableRoleSettings: [String: RoleSetting] { roleSettings ?? roles.mapValues(RoleSetting.init) }
    func roleLabel(_ role: String) -> String {
        availableRoles.first { $0.role == role }?.localizedLabel ?? roleNames[role].map(localizedCrewLabel) ?? role.capitalized
    }
    var projectPaths: [String] {
        let work = jobs.map(\.projectPath) + missions.map(\.root) + claude.map(\.projectPath) + (leads ?? []).map(\.projectPath)
        return Array(Set(work + (openedProjects ?? []))).filter { !$0.isEmpty }.sorted()
    }
    /// Projects by their latest job, session, or mission activity, most recent first.
    var recentProjectPaths: [String] {
        var latest: [String: Double] = [:]
        let seen = jobs.map { ($0.projectPath, $0.activeAt) } + claude.map { ($0.projectPath, $0.activeAt) }
            + (leads ?? []).map { ($0.projectPath, $0.activeAt) } + missions.map { ($0.root, $0.updatedAt) }
        for (path, at) in seen where !path.isEmpty { latest[path] = latest[path].map { max($0, at) } ?? at }
        return latest.sorted { $0.value != $1.value ? $0.value > $1.value : $0.key < $1.key }.map(\.key)
    }
    var waitingJobs: [Job] { jobs.filter(\.waitsOnUser).sorted { ($0.waiting?.since ?? 0) < ($1.waiting?.since ?? 0) } }
    var waitingSessions: [ClaudeSession] { ownSessions.filter { $0.state == "waiting" } }
    var pendingCount: Int { waitingProjectPaths.count }
    /// The project of every request waiting on the user, one for each request.
    var waitingProjectPaths: [String] {
        waitingJobs.map(\.projectPath) + waitingSessions.map(\.projectPath)
            + waitingLeads.flatMap { lead in lead.approvals.map { _ in lead.projectPath } }
    }

    /// Whether this differs from `old` in what is shown where. Running jobs and sessions rewrite their
    /// status line, clock, and counters many times a second in place; any other change may add, remove, or
    /// move something.
    func rearranges(_ old: BoardState) -> Bool {
        let leads = leads ?? [], oldLeads = old.leads ?? []
        guard jobs.count == old.jobs.count, claude.count == old.claude.count, leads.count == oldLeads.count else { return true }
        if zip(jobs, old.jobs).contains(where: { $0 != $1 && $0.placed != $1.placed }) { return true }
        if zip(claude, old.claude).contains(where: { $0 != $1 && $0.placed != $1.placed }) { return true }
        if zip(leads, oldLeads).contains(where: { $0 != $1 && $0.placed != $1.placed }) { return true }
        var rest = self, before = old
        rest.leads = nil; before.leads = nil
        rest.jobs = []; before.jobs = []
        rest.claude = []; before.claude = []
        return rest != before
    }

    func leadRow(for mission: Mission) -> ClaudeSession? {
        // An app lead has its own line on the card, in place of its session's row.
        guard mission.state == "active", lead(ofSession: mission.owner) == nil, let owner = claude.first(where: { $0.id == mission.owner }),
              owner.leadMission(in: missions)?.id == mission.id else { return nil }
        return owner
    }

    @discardableResult mutating func receive(_ event: ServerEvent) throws -> String? {
        let decoder = JSONDecoder()
        switch event.name {
        case "state":
            self = try decoder.decode(Self.self, from: event.data)
            hasLanguageSetting = try decoder.decode(LanguageKey.self, from: event.data).present
        case "job":
            let job = try decoder.decode(Job.self, from: event.data)
            upsert(&jobs, job)
            return job.id
        case "mission": upsert(&missions, try decoder.decode(Mission.self, from: event.data))
        case "pull":
            var items = pulls ?? []
            upsert(&items, try decoder.decode(MissionPull.self, from: event.data))
            pulls = items
        case "claude":
            let change = try decoder.decode(SessionChange.self, from: event.data)
            if change.removed == true { claude.removeAll { $0.id == change.session.id } }
            else { upsert(&claude, change.session) }
        case "lead":
            var items = leads ?? []
            upsert(&items, try decoder.decode(AppLead.self, from: event.data))
            leads = items
        case "leadDefault": leadDefault = try decoder.decode(LeadChoice?.self, from: event.data)
        case "leadHosts": leadHosts = try decoder.decode([String: LeadHost].self, from: event.data)
        case "openedProjects": openedProjects = try decoder.decode([String].self, from: event.data)
        case "usage": usage = try decoder.decode(Usage.self, from: event.data)
        case "preset":
            let change = try decoder.decode(PresetState.self, from: event.data)
            preset = change.preset; presets = change.presets
        case "modelScores": modelScores = try decoder.decode([ModelScore].self, from: event.data)
        case "peerRatings": peerRatings = try decoder.decode(Bool.self, from: event.data)
        case "progressCards": progressCards = try decoder.decode(Bool.self, from: event.data)
        case "projects": projects = try decoder.decode([String: ProjectSettings].self, from: event.data)
        case "turnTokenBudget": turnTokenBudget = try decoder.decode(TurnTokenBudget.self, from: event.data)
        case "language":
            language = try decoder.decode(LanguageState.self, from: event.data).language
            hasLanguageSetting = true
        case "agents": agents = try decoder.decode([String: Worker].self, from: event.data)
        case "roles": roles = try decoder.decode([String: RoleAssignment].self, from: event.data)
        case "roleSettings": roleSettings = try decoder.decode([String: RoleSetting].self, from: event.data)
        default: break
        }
        return nil
    }
}
private struct SessionChange: Decodable, Sendable { var session: ClaudeSession; var removed: Bool? }
struct LanguageState: Codable, Sendable { var language: String? }
private struct LanguageKey: Decodable {
    var present: Bool
    private enum Key: CodingKey { case language }
    init(from decoder: Decoder) throws { present = try decoder.container(keyedBy: Key.self).contains(.language) }
}
func upsert<T: Identifiable>(_ items: inout [T], _ value: T) {
    if let index = items.firstIndex(where: { $0.id == value.id }) { items[index] = value }
    else { items.append(value) }
}
func mergeEvents(_ previous: [CrewEvent], _ incoming: [CrewEvent], limit: Int = 400) -> [CrewEvent] {
    var byID = Dictionary(previous.map { ($0.seq, $0) }, uniquingKeysWith: { _, new in new })
    for event in incoming { byID[event.seq] = event }
    return Array(byID.values.sorted { $0.seq < $1.seq }.suffix(limit))
}
func agentName(_ id: String) -> String { ["claude": "Claude", "codex": "Codex", "antigravity": "Antigravity"][id] ?? id }
let roleNames = ["delegate": "Implementation", "refactor": "Refactoring", "release": "Release preparation", "debate": "Debate", "review": "Read-only review", "verify": "Review that runs the app", "fix": "Fix", "polish": "Wording polish"]
let roleOrder = ["delegate", "review", "polish"]
/// The folder name; when another project shares it, as many parent folders as tell them apart, as the board names
/// them. The whole path would be cut short in the sidebar before the part that differs. Names that differ only in
/// case read as the same name.
func projectName(_ path: String, among paths: [String]) -> String {
    let parts = { (path: String) in path.split(separator: "/").map { $0.lowercased() } }
    let mine = path.split(separator: "/")
    let others = paths.filter { $0 != path }.map(parts)
    for count in stride(from: 1, through: mine.count, by: 1) {
        let tail = mine.suffix(count)
        let key = tail.map { $0.lowercased() }
        if !others.contains(where: { Array($0.suffix(count)) == key }) { return tail.joined(separator: "/") }
    }
    return path
}
func elapsed(_ milliseconds: Double) -> String {
    let seconds = max(0, Int(milliseconds / 1000))
    if seconds < 60 { return String(localized: "<1m") }
    if seconds < 3600 { return String(localized: "\(seconds / 60)m") }
    return String(localized: "\(seconds / 3600)h \((seconds % 3600) / 60)m")
}

/// One numbered point of a debater's reply, as its role asks it to end each message.
struct DebatePoint: Equatable, Sendable {
    enum Stance: String, Sendable { case agree, disagree, alternative }
    var number: Int
    var stance: Stance
    var title: String
}

/// The points a reply marks agree, disagree or alternative: "1. **[agree]** Title…", "2. [disagree] …", "3. **disagree** — …",
/// optionally followed by how it is known, which the headline leaves out: "4. agree · inferred — …".
/// Only the first sentence of each is kept, as a headline; the full reply stays one disclosure away.
func debatePoints(_ text: String) -> [DebatePoint] {
    let pattern = /^\s*(?:[-*]\s*)?(\d+)\.\s*(?:\*\*)?\[?(agree|disagree|alternative)\b\]?(?:\*\*)?[\s:.\-—–·,]*(.*)$/.ignoresCase()
    // A basis must be followed by a separator, so a headline that starts with "Read" stays whole.
    let basisPattern = /^[(\[]?(?:\*\*)?(?:verified|read|inferred)(?:\*\*)?[)\]]?\s*[:\-—–·,]+\s*(.*)$/.ignoresCase()
    var points: [DebatePoint] = []
    for line in text.split(separator: "\n", omittingEmptySubsequences: true) {
        guard let match = String(line).wholeMatch(of: pattern), let number = Int(match.1),
              let stance = DebatePoint.Stance(rawValue: match.2.lowercased()) else { continue }
        var title = String(match.3)
        if let found = title.wholeMatch(of: basisPattern) { title = String(found.1) }
        title = title.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "")
            .trimmingCharacters(in: .whitespaces)
        if let end = title.firstIndex(where: { ".!?。".contains($0) }), title.distance(from: title.startIndex, to: end) > 12 {
            title = String(title[...end])
        }
        if title.count > 140 { title = String(title.prefix(139)) + "…" }
        points.append(DebatePoint(number: number, stance: stance, title: title))
    }
    return points
}

func localizedCrewLabel(_ english: String) -> String {
    Bundle.main.localizedString(forKey: english, value: english, table: nil)
}
