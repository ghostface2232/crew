import CoreGraphics
import Foundation
import SwiftUI
import Synchronization
import Testing
@testable import Crew

func fixture(_ name: String = "state") throws -> BoardState {
    let file = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures")!
    return try JSONDecoder().decode(BoardState.self, from: Data(contentsOf: file))
}
func event<T: Encodable>(_ name: String, _ value: T) throws -> ServerEvent {
    ServerEvent(name: name, data: try JSONEncoder().encode(value))
}

@Suite struct StreamTests {
    @Test func endedJobsLeaveTheTotalsOnceSettled() throws {
        var job = try fixture().jobs[0]
        job.worktree = nil
        job.seq = 4
        job.delivered = 3
        #expect(job.isUnsettled)
        job.delivered = 4
        #expect(!job.isUnsettled)
        // An older daemon sends no delivered count; only the worktree decides then.
        job.delivered = nil
        #expect(!job.isUnsettled)
    }
    @Test func shortElapsedLabelsDoNotJumpInSeconds() {
        #expect(elapsed(12_000) == "<1m")
        #expect(elapsed(59_999) == "<1m")
        #expect(elapsed(60_000) == "1m")
    }
    @Test func profileIdentifiersAreStablePathSafeAndDistinct() {
        let first = InstanceLock.profileID(home: URL(fileURLWithPath: "/tmp/crew/../crew-test"))
        #expect(first == InstanceLock.profileID(home: URL(fileURLWithPath: "/tmp/crew-test")))
        #expect(first.count == 64)
        #expect(first.allSatisfy { $0.isHexDigit })
        #expect(first != InstanceLock.profileID(home: URL(fileURLWithPath: "/tmp/crew-other")))
    }
    @Test func completionOwnershipFollowsDaemonTimeAcrossReconnectGaps() {
        var leases = CompletionLeases()
        leases.record(from: 1000, until: 16000)
        #expect(leases.owns(3000))
        #expect(!leases.owns(16000))
        leases.record(from: 21000, until: 36000)
        #expect(leases.owns(3000))
        #expect(!leases.owns(19000))
        leases.record(from: 26000, until: 41000)
        #expect(leases.owns(39000))
        #expect(!leases.owns(41000))
        leases.accept(DesktopLease(completionNotifications: false, from: 30000, until: 45000))
        #expect(leases.owns(29000))
        #expect(!leases.owns(30000))
        leases.accept(DesktopLease(completionNotifications: true, from: 26000, until: 41000))
        #expect(!leases.owns(39000))
    }
    @Test func delayedLeasePreservesHistoricalCompletionOwnership() {
        var leases = CompletionLeases()
        leases.record(from: 21000, until: 36000)
        leases.record(from: 1000, until: 16000)
        #expect(leases.owns(3000))
        #expect(!leases.owns(19000))
        #expect(leases.owns(22000))
    }
    @Test func delayedRevocationsPreserveLaterGrantsWithoutRestoringRevokedTime() {
        let changes = [
            DesktopLease(completionNotifications: true, from: 1000, until: 16000),
            DesktopLease(completionNotifications: false, from: 4000, until: 19000),
            DesktopLease(completionNotifications: true, from: 7000, until: 22000),
            DesktopLease(completionNotifications: true, from: 27000, until: 42000),
        ]
        for order in [[0, 1, 2, 3], [3, 2, 1, 0], [2, 0, 3, 1], [1, 3, 0, 2]] {
            var leases = CompletionLeases()
            for index in order { leases.accept(changes[index]) }
            leases.accept(changes[0])
            #expect(!leases.owns(999))
            #expect(leases.owns(1000))
            #expect(leases.owns(3999))
            #expect(!leases.owns(4000))
            #expect(!leases.owns(6999))
            #expect(leases.owns(7000))
            #expect(leases.owns(21999))
            #expect(!leases.owns(22000))
            #expect(!leases.owns(26999))
            #expect(leases.owns(27000))
            #expect(!leases.owns(42000))
        }
    }
    @Test func completionsIgnoreHistoryAndNotifyOncePerTurn() throws {
        var tracker = CompletionTracker()
        var job = try fixture().jobs[0]
        job.state = "done"; job.endedAt = 5_000
        #expect(tracker.finished(in: [job]).isEmpty)
        job.state = "running"; job.endedAt = nil; job.turns += 1
        #expect(tracker.finished(in: [job]).isEmpty)
        job.state = "done"; job.endedAt = 5_000
        #expect(tracker.finished(in: [job]).map(\.id) == [job.id])
        #expect(tracker.finished(in: [job]).isEmpty)
        job.state = "failed"
        #expect(tracker.finished(in: [job]).isEmpty)
        job.state = "done"; job.turns += 1
        #expect(tracker.finished(in: [job]).count == 1)
        job.state = "running"; job.endedAt = nil
        #expect(tracker.finished(in: [job]).isEmpty)
        job.state = "done"; job.endedAt = 5_000
        #expect(tracker.finished(in: [job]).count == 1)
        #expect(tracker.finished(in: [job]).isEmpty)
    }
    @Test(.enabled(if: ProcessInfo.processInfo.environment["CREW_STREAM_TEST_PORT"] != nil))
    @MainActor func realStreamDecodesSnapshotsAndCancelsConnection() async throws {
        let port = Int(ProcessInfo.processInfo.environment["CREW_STREAM_TEST_PORT"]!)!
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("crew-test-\(UUID())")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: home) }
        let api = CrewAPI(environment: ["CREW_HOME": home.path, "CREW_PORT": String(port)])
        let store = CrewStore(api: api)
        let stream = Task {
            try await api.stream { event in try store.receive(event) }
        }
        defer { stream.cancel() }
        for _ in 0..<200 {
            if store.state.jobs.first?.phase == "실제 스트림 연결 확인 🙂" { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(store.connected)
        #expect(store.state.jobs.first?.phase == "실제 스트림 연결 확인 🙂")
        #expect(store.ownsCompletion(at: 5000))
        #expect(store.state.jobs.count == (try fixture()).jobs.count)
        stream.cancel()
        do { try await stream.value; Issue.record("Cancelled stream unexpectedly completed") }
        catch { #expect(error is CancellationError || (error as? URLError)?.code == .cancelled) }
        struct Connections: Decodable, Sendable { var count: Int }
        var active = 1
        for _ in 0..<100 {
            let reply: Connections = try await api.request("/active")
            active = reply.count
            if active == 0 { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(active == 0)
    }
    @Test func parsesChunksIncludingSplitKoreanAndCRLF() throws {
        var parser = SSEParser()
        let wire = Data(": heartbeat\r\nevent: job\r\ndata: {\"message\":\r\ndata: \"한글🙂\"}\r\n\r\nevent: roles\ndata: {}\n\n".utf8)
        var events: [ServerEvent] = []
        for byte in wire { events += try parser.feed(Data([byte])) }
        #expect(events.count == 2)
        #expect(events[0].name == "job")
        #expect(String(data: events[0].data, encoding: .utf8) == "{\"message\":\n\"한글🙂\"}")
        #expect(events[1].name == "roles")
    }
    @Test func acceptsAStateSnapshotLargerThanSixteenMegabytes() throws {
        var parser = SSEParser()
        let payload = Data(repeating: 65, count: 20 * 1024 * 1024)
        var events = try parser.feed(Data("event: state\ndata: ".utf8))
        for start in stride(from: 0, to: payload.count, by: 1 << 20) { events += try parser.feed(payload.subdata(in: start..<min(payload.count, start + (1 << 20)))) }
        events += try parser.feed(Data("\n\n".utf8))
        #expect(events.count == 1 && events[0].data.count == payload.count)
    }
    @Test func processesLargeSnapshotInChunks() throws {
        var parser = SSEParser()
        let payload = String(repeating: "한글 state ", count: 100_000)
        let wire = Data("event: state\ndata: \(payload)\n\n".utf8)
        var events: [ServerEvent] = []
        for start in stride(from: 0, to: wire.count, by: 16384) {
            events += try parser.feed(wire.subdata(in: start..<min(wire.count, start + 16384)))
        }
        #expect(events.count == 1)
        #expect(events[0].data == Data(payload.utf8))
    }
    @Test func rejectsOversizedOrInvalidEvents() throws {
        var parser = SSEParser()
        #expect(throws: CrewFailure.self) { try parser.feed(Data(repeating: 65, count: SSEParser.limit)) }
        var invalid = SSEParser()
        #expect(throws: CrewFailure.self) { try invalid.feed(Data([0xff, 10])) }
    }
    @Test func reconnectReplacesSnapshotAndRestartedSequence() throws {
        var state = try fixture()
        var changed = state.jobs[0]
        changed.phase = "New phase"
        try state.receive(event("job", changed))
        #expect(state.jobs[0].phase == "New phase")
        var fresh = try fixture()
        fresh.jobs = []
        fresh.events = [CrewEvent(seq: 1, ts: "2026-11-13T00:00:00.000Z", agent: "codex", kind: "started", detail: "Restarted")]
        try state.receive(event("state", fresh))
        #expect(state.jobs.isEmpty)
        #expect(state.events.count == 1)
        #expect(state.events[0].detail == "Restarted")
    }
    @Test func usageWindowWithoutLengthStillDecodes() throws {
        let wire = #"{"codex":{"windows":[{"minutes":null,"usedPercent":42,"resetsAt":null}]}}"#
        let limits = try JSONDecoder().decode([String: LimitUsage?].self, from: Data(wire.utf8))
        #expect(limits["codex"]??.windows?.first?.minutes == nil)
        #expect(limits["codex"]??.windows?.first?.usedPercent == 42)
    }
    @Test func reportsShowHeadingsButLeaveCodeBlocksAsWritten() {
        let report = "## Result\r\nDone.\r\n```bash\r\n# install\r\nnpm i\r\n```\r\n## Open points ##\r\nNone"
        let rendered = ReportText.render(report)
        #expect(String(rendered.characters) == "Result\n\nDone.\n\n# install\nnpm i\n\nOpen points\n\nNone")
        let headings = rendered.runs.filter { $0.font == Typeface.bodyStrong }.map { String(rendered[$0.range].characters) }
        #expect(headings == ["Result", "Open points"])
    }
    @Test func panelWidthKeepsToItsRangeAndLeavesThePageRoom() {
        // A wide page takes the wanted width within the panel's own range.
        #expect(WorkspaceStyle.panelWidth(500, page: 1400) == 500)
        #expect(WorkspaceStyle.panelWidth(100, page: 1400) == WorkspaceStyle.panelMinWidth)
        #expect(WorkspaceStyle.panelWidth(2000, page: 1400) == WorkspaceStyle.panelMaxWidth)
        // A narrower page lowers the limit so the page keeps its room beside the panel and its inset.
        #expect(WorkspaceStyle.panelWidth(2000, page: 800) == 800 - WorkspaceStyle.panelPageRoom - WorkspaceStyle.windowInset)
        // At the page's minimum width, the minimum panel and the page room both still fit.
        let narrowest = WorkspaceStyle.contentMinWidth
        #expect(narrowest - WorkspaceStyle.panelWidth(2000, page: narrowest) - WorkspaceStyle.windowInset >= WorkspaceStyle.panelPageRoom)
        // Never wider than the page itself, and never negative before the page is measured.
        #expect(WorkspaceStyle.panelWidth(500, page: 300) == 300 - WorkspaceStyle.windowInset * 2)
        #expect(WorkspaceStyle.panelWidth(500, page: 0) == 0)
    }
    @Test func antigravityShowsItsGeminiWindowsWhenItHasNoAccountWide() {
        let window = { (key: String, kind: String, group: String?) in
            UsageWindow(key: key, kind: kind, group: group, usedRatio: 0.5, resetTime: nil, durationSec: nil, projectedExhaustion: nil, status: .ok)
        }
        let families = [window("gemini-weekly", "weekly", "Gemini"), window("gemini-5h", "fiveHour", "Gemini"),
                        window("3p-5h", "fiveHour", "Claude/GPT"), window("argon", "weekly", "Gemini 4 Argon")]
        let both = ProviderUsage(agent: "antigravity", status: .ok, reason: "", windows: families)
        #expect(both.shownWindows.map(\.key) == ["gemini-5h", "gemini-weekly"])
        let weekly = ProviderUsage(agent: "antigravity", status: .ok, reason: "", windows: families.filter { $0.key != "gemini-5h" })
        #expect(weekly.shownWindows.map(\.key) == ["gemini-weekly"])
        // Only Antigravity falls back to a family.
        #expect(ProviderUsage(agent: "codex", status: .ok, reason: "", windows: families).shownWindows.isEmpty)
    }
    @Test func valuesANewerDaemonAddsDoNotFailTheSnapshot() throws {
        let current = try fixture("state-extended")
        let wire = try #require(String(data: JSONEncoder().encode(current), encoding: .utf8))
            .replacingOccurrences(of: #""status":"tight""#, with: #""status":"throttled""#)
            .replacingOccurrences(of: #""preset":"balanced""#, with: #""preset":"turbo""#)
            .replacingOccurrences(of: #""preset":"best""#, with: #""preset":"turbo""#)
        #expect(wire.contains("throttled") && wire.components(separatedBy: "turbo").count == 3)
        var state = BoardState()
        try state.receive(ServerEvent(name: "state", data: Data(wire.utf8)))
        let claude = try #require(state.usage?.providers.first)
        #expect(claude.status == .unknown)
        #expect(claude.windows.map(\.status) == [.ok, .unknown, .exhausted])
        // No preset rather than one no picker offers.
        #expect(state.preset == nil && state.missions[0].preset == nil)
        #expect(state.jobs == current.jobs && state.presets == current.presets)
        state.preset = .best
        try state.receive(ServerEvent(name: "preset", data: Data(#"{"preset":"turbo","presets":{}}"#.utf8)))
        #expect(state.preset == nil)
    }
    @Test func jobSummariesFromTheStateAndTheStreamDecode() throws {
        // As plugin/bridge/job-summary.ts sends a job in lists: no report, notes, or prompt, and trimmed nested values.
        let summary = #"{"id":"cx-1","kind":"delegate","role":"delegate","agent":"codex","title":"Build","state":"done","phase":"finished","project":"/p","root":"/p","cwd":"/w","lead":"s","mission":"m-1","missionStep":1,"taskId":"t","exclusive":false,"runsApp":false,"createdAt":1,"activeAt":2,"endedAt":3,"turns":2,"stalled":false,"waiting":null,"error":null,"tokens":40,"seq":5,"delivered":4,"cleanupPending":false,"worktree":{"path":"/w"},"result":{"stat":"1 file changed"},"receipts":[{"check":{"exit":1}}],"news":[{"acked":false}]}"#
        var state = BoardState()
        try state.receive(ServerEvent(name: "state", data: Data(#"{"now":0,"jobs":[\#(summary)],"missions":[],"claude":[],"agents":{},"roles":{},"limits":{},"events":[]}"#.utf8)))
        let job = try #require(state.jobs.first)
        #expect(job.report == nil && job.notes == nil && job.worktree?.path == "/w" && job.worktree?.branch == nil)
        #expect(job.result?.stat == "1 file changed" && job.result?.files == nil && job.receipts?.last?.check?.exit == 1)
        #expect(job.isUnsettled && job.status == String(localized: "Done"))
        let running = summary.replacingOccurrences(of: #""state":"done""#, with: #""state":"running""#)
        #expect(try state.receive(ServerEvent(name: "job", data: Data(running.utf8))) == "cx-1")
        #expect(state.jobs.count == 1 && state.jobs[0].state == "running")
        // An action's response brings the full job into the list until the next summary replaces it; lists show the same.
        var full = job
        full.report = "Done."; full.notes = ["note"]; full.worktree = Worktree(path: "/w", branch: "crew-cx-1", base: "abc")
        full.result = JobResult(files: ["a"], stat: "1 file changed", outOfScope: []); full.exchange = [ExchangeEntry(turn: 1, from: "lead", text: "Go", at: 1)]
        full.receipts = [TurnReceipt(turn: 2, check: CheckResult(command: "true", exit: 1, timedOut: false, output: "", ms: 1, sandboxed: true), at: 3)]
        #expect(full != job && full.placed == job.placed)
    }
    @Test func languageSettingIsReadFromStateAndEventsAndAbsentFromAnOlderDaemon() throws {
        var state = try fixture()
        #expect(state.language == nil && state.hasLanguageSetting == nil)
        // A daemon with the setting sends null when it follows the system; an older one sends no key.
        var snapshot = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? [String: Any])
        snapshot["language"] = NSNull()
        try state.receive(ServerEvent(name: "state", data: JSONSerialization.data(withJSONObject: snapshot)))
        #expect(state.language == nil && state.hasLanguageSetting == true)
        try state.receive(ServerEvent(name: "language", data: Data(#"{"language":"ko"}"#.utf8)))
        #expect(state.language == "ko")
        try state.receive(ServerEvent(name: "language", data: Data(#"{}"#.utf8)))
        #expect(state.language == nil && state.hasLanguageSetting == true)
        snapshot["language"] = nil
        snapshot["hasLanguageSetting"] = nil
        try state.receive(ServerEvent(name: "state", data: JSONSerialization.data(withJSONObject: snapshot)))
        #expect(state.hasLanguageSetting == false)
    }
    @MainActor @Test func languageSettingWritesAppleLanguagesAndClearsOnlyItsOwnWrite() throws {
        let suite = "crew-tests-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = CrewStore(api: CrewAPI(port: 0), defaults: defaults)
        // Read the suite's own domain: the global domain also holds AppleLanguages.
        let written = { defaults.persistentDomain(forName: suite)?["AppleLanguages"] as? [String] }
        try store.receive(ServerEvent(name: "language", data: Data(#"{"language":"ko"}"#.utf8)))
        #expect(written() == ["ko"])
        // A daemon that predates the setting sends no key and leaves Crew's write alone.
        try store.receive(event("state", fixture()))
        #expect(store.state.hasLanguageSetting == false)
        #expect(written() == ["ko"])
        #expect(defaults.persistentDomain(forName: suite)?[CrewStore.appliedLanguageKey] as? String == "ko")
        store.applyLanguage("en")
        #expect(written() == ["en"])
        try store.receive(ServerEvent(name: "language", data: Data(#"{"language":null}"#.utf8)))
        #expect(written() == nil)
        #expect(defaults.persistentDomain(forName: suite)?[CrewStore.appliedLanguageKey] == nil)
        // A language picked for Crew in System Settings is not Crew's to clear, before or after Crew wrote its own.
        defaults.set(["ja"], forKey: "AppleLanguages")
        store.applyLanguage(nil)
        #expect(written() == ["ja"])
        store.applyLanguage("ko")
        defaults.set(["ja"], forKey: "AppleLanguages")
        store.applyLanguage(nil)
        #expect(written() == ["ja"])
        #expect(defaults.persistentDomain(forName: suite)?[CrewStore.appliedLanguageKey] == nil)
    }
    @Test func optionalContractFieldsDecodeAndLegacyStateStillWorks() throws {
        let legacy = try fixture()
        #expect(legacy.usage == nil && legacy.preset == nil && legacy.presets == nil)
        #expect(legacy.jobs.allSatisfy { $0.rounds == nil && $0.ask == nil && $0.context == nil && $0.liveDiff == nil })
        #expect(legacy.missions.allSatisfy { $0.notes == nil })
        #expect(legacy.jobs.compactMap(\.waiting).allSatisfy { $0.grant == nil })
        let granted = try JSONDecoder().decode(Waiting.self, from: Data(#"{"type":"approval","reason":"r","id":"w","since":1,"grant":"Computer Use using \"App\""}"#.utf8))
        #expect(granted.grant == #"Computer Use using "App""#)
        #expect(legacy.limits["codex"]??.windows?.first?.usedPercent == 42)
        let current = try fixture("state-extended")
        #expect(current.usage?.providers.count == 3)
        let claude = try #require(current.usage?.providers.first)
        #expect(claude.status == .tight)
        #expect(claude.accountWindows.map(\.name) == ["5-hour", "Weekly"])
        #expect(claude.shownWindows == claude.accountWindows)
        #expect(claude.windows.last?.group == "sonnet")
        #expect(claude.windows.last?.status == .exhausted)
        #expect(current.preset == .balanced)
        #expect(current.presets?["best"]?.subagentModel == "large")
        #expect(current.presets?["economy"]?.description.contains("Low effort") == true)
        let capped = Preset(subagentModel: "haiku", subagentMax: "sonnet", maxTier: "standard")
        #expect(capped.description == "Subagents: Haiku (max Sonnet); Worker cap: Up to Standard tier")
        #expect(current.jobs[0].rounds?.map(\.state) == ["kept", "undone"])
        #expect(current.jobs[0].rounds?.last?.revert == "revert2")
        #expect(current.jobs[0].kindTitle == "Question")
        #expect(current.jobs[0].liveDiff == LiveDiff(turn: 1, at: 1_795_000_000_000, chars: 18))
        #expect(current.jobs[0].context?.label == "\(84_250.formatted()) of \(258_400.formatted()) (33%)")
        #expect(current.missions[0].notes?.first?.text == "Preserve compatibility.")
    }
    @Test func evidenceSaysWhichTurnItIsFromOnceAJobHasSeveral() {
        var capture = Evidence(file: "a.png", path: "/x/a.png", turn: 1, from: "worker", bytes: 1, modified: 1)
        #expect(capture.turnLabel(of: 1) == "Turn 1")
        #expect(capture.turnLabel(of: 3) == "Turn 1 of 3")
        capture.from = "lead"
        #expect(capture.turnLabel(of: 3) == "Attached by the lead")
    }
    @Test func capturesReadTheirSideAndOrderAsOnTheBoard() {
        let item = { (file: String, turn: Int, from: String) in Evidence(file: file, path: "/x/\(file)", turn: turn, from: from, bytes: 1, modified: 1) }
        #expect(item("fox-before.png", 1, "worker").side?.view == "fox")
        #expect(item("After_Fox Idle.PNG", 1, "worker").side.map { "\($0.view)|\($0.after)" } == "fox idle|true")
        // A leading word wins over a trailing one.
        #expect(item("after-x-before.png", 1, "worker").side.map { "\($0.view)|\($0.after)" } == "x-before|true")
        #expect(item("before.png", 1, "worker").side == nil)
        #expect(item("aftermath.png", 1, "worker").side == nil)
        let items = [
            item("fox-after.png", 3, "worker"), item("fox-before.png", 1, "worker"), item("rock-after.png", 3, "worker"), item("rock-before.png", 2, "worker"),
            item("notes.png", 3, "worker"), item("lead-1-concept.png", 1, "lead"), item("lead-2-concept.png", 2, "lead"),
        ]
        #expect(Evidence.ordered(items).map(\.file)
            == ["lead-1-concept.png", "lead-2-concept.png", "fox-before.png", "rock-before.png", "notes.png", "fox-after.png", "rock-after.png"])
    }
    @Test func shortPlansSetStopOrderPassedStepsAndJobAttachment() throws {
        var mission = try fixture().missions[0]
        var job = try fixture().jobs[0]
        #expect(mission.stages == nil)
        #expect(mission.stops == Mission.steps)
        mission.stages = ["implement", "self-review", "final"]; mission.stage = "self-review"
        #expect(mission.stops == ["Build", "Review", "Final"])
        #expect(mission.step == 1)
        #expect(mission.stops.indices.map { mission.passed($0) } == [true, false, false])
        job.kind = "delegate"
        #expect(mission.jobStep(job) == 0)
        job.kind = "review"
        #expect(mission.jobStep(job) == 1)
        job.kind = "polish"
        #expect(mission.jobStep(job) == 1)
        mission.stage = "final"
        mission.state = "done"
        #expect(mission.stops.indices.allSatisfy { mission.passed($0) })
        mission.state = "active"; mission.stages = ["final"]
        mission.stages = ["cross-review", "implement", "self-review"]; mission.stage = "cross-review"
        #expect(mission.stops == ["Review", "Build", "Review 2"])
        // A named stop goes by its name and is left out of the numbering; unnamed ones arrive as null.
        mission.labels = ["Sample check", nil, nil]
        #expect(mission.stops == ["Sample check", "Build", "Review"])
        #expect(try JSONDecoder().decode(Mission.self, from: JSONEncoder().encode(mission)).labels == mission.labels)
        mission.labels = nil
        job.kind = "review"
        #expect(mission.jobStep(job) == 0)
        mission.stage = "self-review"
        job.kind = "review"
        #expect(mission.jobStep(job) == 2)
        let loaded = try JSONDecoder().decode(Mission.self, from: JSONEncoder().encode(mission))
        #expect(loaded.stages == mission.stages)
        mission.stages = nil
        #expect(mission.step == 2)
    }
    @Test func repeatedStopsUseThePersistedIndexAndKeepJobsOnTheirOriginalRound() throws {
        var mission = try fixture().missions[0]
        var job = try fixture().jobs[0]
        mission.stages = ["implement", "self-review", "fix", "cross-review", "fix", "final"]
        mission.stage = "fix"; mission.stageIndex = 4
        #expect(mission.step == 4)
        #expect(mission.stops == ["Build", "Review", "Fix", "Review 2", "Fix 2", "Final"])
        job.kind = "review"; job.missionStep = 1
        #expect(mission.jobStep(job) == 1)
        job.missionStep = 3
        #expect(mission.jobStep(job) == 3)
        job.kind = "delegate"; job.missionStep = 4
        #expect(mission.jobStep(job) == 4)
        mission.stages = ["implement", "self-review", "fix", "cross-review", "fix", "polish", "cross-review", "final"]
        job.missionStep = 1
        #expect(mission.jobStep(job) == 1)
        let decoded = try JSONDecoder().decode(Mission.self, from: JSONEncoder().encode(mission))
        #expect(decoded.stageIndex == 4 && decoded.stage == "fix")
        let decodedJob = try JSONDecoder().decode(Job.self, from: JSONEncoder().encode(job))
        #expect(decodedJob.missionStep == 1)
    }
    @MainActor @Test func busyPassedStagesFoldOnceNothingInThemIsLiveOrSelectedUntilTheUserPicks() throws {
        let defaults = UserDefaults(suiteName: "crew-tests-\(UUID())")!
        let store = CrewStore(api: CrewAPI(port: 0), defaults: defaults)
        var mission = try fixture().missions[0]
        mission.stages = ["implement", "cross-review"]; mission.stage = "cross-review"
        var job = try fixture().jobs[0]
        job.state = "done"; job.endedAt = 1_000; job.waiting = nil
        let busy = (0...CrewStore.stageOpensUpTo).map { at in var ended = job; ended.id = "\(job.id)-\(at)"; return ended }
        // A passed stage with few jobs stays open; one with more folds.
        #expect(store.isStageOpen(mission, 0, jobs: Array(busy.dropLast()), hasLead: false))
        #expect(!store.isStageOpen(mission, 0, jobs: busy, hasLead: false))
        #expect(store.isStageOpen(mission, 1, jobs: busy, hasLead: false))
        #expect(store.isStageOpen(mission, 0, jobs: busy, hasLead: true))
        store.selectedJob = busy[0].id
        #expect(store.isStageOpen(mission, 0, jobs: busy, hasLead: false))
        store.selectedJob = nil
        var live = busy
        live[0].endedAt = nil
        #expect(store.isStageOpen(mission, 0, jobs: live, hasLead: false))
        // The user's choice holds either way.
        store.stageExpanded["\(mission.id):0"] = true
        #expect(store.isStageOpen(mission, 0, jobs: busy, hasLead: false))
        store.stageExpanded["\(mission.id):1"] = false
        #expect(!store.isStageOpen(mission, 1, jobs: [job], hasLead: false))
    }
    @Test func verificationAndDebateFieldsDecodeAndOlderJobsShowNone() throws {
        let plain = try fixture().jobs[0]
        #expect(!plain.hasVerification && plain.latestReceipt == nil && !plain.debateConcluded)
        var object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(plain)) as! [String: Any]
        object["receipts"] = [
            ["turn": 1, "head": "1111111122", "check": ["command": "npm test", "exit": 0, "timedOut": false, "output": "", "ms": 4000, "sandboxed": true], "at": 1],
            ["turn": 2, "head": "2222222233", "at": 2],
        ]
        object["capabilities"] = ["filesystem": "read-only", "network": "agent-managed", "plugins": []]
        object["approvals"] = [["turn": 2, "quote": "ok", "matched": false, "recorded": 1, "at": 3]]
        object["debate"] = ["rounds": 2]
        object["exchange"] = [["turn": 1, "from": "lead", "text": "Batch?", "at": 1], ["turn": 1, "from": "worker", "text": "No.", "at": 2]]
        object["tier"] = "frontier"
        object["state"] = "done"
        object["turns"] = 2
        let job = try JSONDecoder().decode(Job.self, from: JSONSerialization.data(withJSONObject: object))
        // An older turn's check does not stand in for a latest turn that has nothing to show.
        #expect(job.latestReceipt == nil)
        #expect(job.hasVerification && job.debateConcluded && job.kindTitle == "Debate" && job.tier == "frontier")
        object["receipts"] = [["turn": 2, "head": "2222222233", "check": ["command": "npm test", "exit": 0, "timedOut": false, "output": "", "ms": 4000, "sandboxed": true], "at": 2]]
        #expect(try JSONDecoder().decode(Job.self, from: JSONSerialization.data(withJSONObject: object)).latestReceipt?.check?.command == "npm test")
        // The daemon refuses a reply once a debate has had its rounds, however it ended, but not mid-turn.
        for (state, concluded) in [("failed", true), ("cancelled", true), ("running", false), ("waiting", false)] {
            object["state"] = state
            #expect(try JSONDecoder().decode(Job.self, from: JSONSerialization.data(withJSONObject: object)).debateConcluded == concluded)
        }
        object["state"] = "done"
        #expect(job.exchange?.map(\.from) == ["lead", "worker"])
        // A job is a conversation once the lead followed it up; a first task and report alone are not.
        object["debate"] = nil
        let single = try JSONDecoder().decode(Job.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(!single.hasConversation)
        object["exchange"] = (object["exchange"] as! [[String: Any]]) + [["turn": 2, "from": "lead", "text": "Fix the race.", "at": 3]]
        let followed = try JSONDecoder().decode(Job.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(followed.hasConversation)
    }
    @Test func debatePointsReadTheNumberedStanceLinesOfAReply() {
        let reply = """
        ## Result
        Mostly agree.

        1. **[agree] The ledger belongs to the daemon.** It survives restarts.
        2. **[disagree]** A later hook event is not proof of receipt: the watcher can die first.
        3. [alternative] Use a lease with generation
        - 4. **alternative** — cap the digest
        5. Plain point without a stance
        6. **agree** · **inferred** — split the registry from the job kinds.
        7. disagree — Read the docs before choosing.
        """
        let points = debatePoints(reply)
        #expect(points.map(\.number) == [1, 2, 3, 4, 6, 7])
        #expect(points.map(\.stance) == [.agree, .disagree, .alternative, .alternative, .agree, .disagree])
        #expect(points[4].title == "split the registry from the job kinds.")
        #expect(points[5].title == "Read the docs before choosing.")
        #expect(points[0].title == "The ledger belongs to the daemon.")
        #expect(points[1].title == "A later hook event is not proof of receipt: the watcher can die first.")
        #expect(points[3].title == "cap the digest")
        #expect(debatePoints("no points here").isEmpty)
        // A stance must be a whole word: these are prose that starts with one.
        #expect(debatePoints("1. Agreed, the ledger belongs to the daemon.\n2. Alternatively, cap the digest.\n3. Disagreement remains on leases.").isEmpty)
    }
    @Test func looksFinishedRequiresAnActiveMissionQuietForTwentyMinutesWithoutBusyJobs() throws {
        var mission = try fixture().missions[0]
        var job = try fixture().jobs[0]
        let now = mission.updatedAt + 20 * 60_000
        #expect(!mission.looksFinished(jobs: [], now: now - 1))
        #expect(mission.looksFinished(jobs: [], now: now))
        if var lead = try fixture().claude.first {
            lead.state = "working"
            #expect(!mission.looksFinished(jobs: [], now: now, lead: lead))
            lead.state = "idle"
            #expect(mission.looksFinished(jobs: [], now: now, lead: lead))
        }
        for state in ["running", "waiting", "done", "failed", "cancelled"] {
            job.state = state; job.endedAt = nil
            #expect(mission.looksFinished(jobs: [job], now: now) == (state != "running" && state != "waiting"))
            job.mission = "other"
            #expect(mission.looksFinished(jobs: [job], now: now))
            job.mission = mission.id
        }
        for state in ["done", "abandoned"] {
            mission.state = state
            #expect(!mission.looksFinished(jobs: [], now: now))
        }
    }
    @Test func eventHistoryDeduplicatesAndStaysBounded() {
        let events = (0..<500).map { CrewEvent(seq: $0, ts: "", agent: "codex", kind: "progress", detail: String($0)) }
        let merged = mergeEvents(Array(events.prefix(350)), Array(events.suffix(200)))
        #expect(merged.count == 400)
        #expect(merged.first?.seq == 100)
        #expect(merged.last?.seq == 499)
    }
    @Test func repeatedClaudeQuestionsHaveDifferentKeys() throws {
        var session = try fixture().claude[0]
        session.waitingId = "first"; session.waitingFor = "Same question"
        let key = session.notificationKey
        session.waitingId = "second"
        #expect(session.notificationKey != key)
    }
    @Test func sessionSummarizesItsSubAgentsAndWorkflows() throws {
        var session = try fixture().claude[0]
        #expect(session.agentSummary == nil)
        let agent = SubAgent(id: "a", type: "Explore", title: "Find it", phase: "started", startedAt: 0)
        session.agents = [agent, { var a = agent; a.id = "w1"; a.workflow = "wf"; return a }(), { var a = agent; a.id = "w2"; a.workflow = "wf"; return a }()]
        session.workflows = [WorkflowRun(id: "wf", name: "review", startedAt: 0, activeAt: 0, done: 3)]
        #expect(session.agentSummary == "1 sub-agent · review 2 running")
        session.agents = [agent, agent]
        #expect(session.agentSummary == "2 sub-agents")
    }

    @Test func desktopSessionsHaveAppLinksAndAsksDecode() throws {
        var session = try fixture().claude[0]
        #expect(session.appURL == nil)
        session.desktopId = "local_e97eb8b4-b9ff-4551-b625-3c06c77253c7"
        #expect(session.appURL?.absoluteString == "claude://code/continue?session=local_e97eb8b4-b9ff-4551-b625-3c06c77253c7")
        session.desktopId = "local_x&q=1"
        #expect(session.appURL == nil)
        // A Codex session links to its thread only once the daemon knows it is a desktop thread.
        session.host = "codex"
        session.id = "e97eb8b4-b9ff-4551-b625-3c06c77253c7"
        session.desktopId = nil
        #expect(session.appURL == nil)
        session.desktopId = session.id
        #expect(session.appURL?.absoluteString == "codex://threads/e97eb8b4-b9ff-4551-b625-3c06c77253c7")
        session.desktopId = session.id + "?x=1"
        #expect(session.appURL == nil)
        let json = #"{"questions":[{"header":"Layout","question":"Which?","options":["Tabs","Single"]}]}"#
        let ask = try JSONDecoder().decode(ClaudeAsk.self, from: Data(json.utf8))
        #expect(ask.questions?.first?.options == ["Tabs", "Single"])
        #expect(ask.tool == nil)
    }
    @Test func codexSessionsAreCodexsAndHaveNoClaudeLink() throws {
        var session = try fixture().claude[0]
        #expect(session.agent == "claude")
        #expect(session.resumeCommand == "claude --resume \(session.id)")
        session.host = "codex"
        session.desktopId = "local_e97eb8b4-b9ff-4551-b625-3c06c77253c7"
        session = try JSONDecoder().decode(ClaudeSession.self, from: JSONEncoder().encode(session))
        #expect(session.agent == "codex")
        #expect(session.resumeCommand == "codex resume \(session.id)")
        #expect(session.appURL == nil)
    }
}

private final class MockProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (Int, Data, TimeInterval)
    static let handler = Mutex<Handler?>(nil)
    private let cancelled = Mutex(false)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            let handler = Self.handler.withLock { $0 }
            let (status, data, delay) = try handler!(request)
            DispatchQueue.global().asyncAfter(deadline: .now() + delay) { [self] in
                guard !cancelled.withLock({ $0 }) else { return }
                client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: data)
                client?.urlProtocolDidFinishLoading(self)
            }
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() { cancelled.withLock { $0 = true } }
}

@Suite(.serialized) @MainActor struct ActionTests {
    private func api(_ handler: @escaping MockProtocol.Handler) -> CrewAPI {
        MockProtocol.handler.withLock { $0 = handler }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockProtocol.self]
        return CrewAPI(port: 0, configuration: config, environment: ["CREW_HOME": FileManager.default.temporaryDirectory.appendingPathComponent("crew-test-\(UUID())").path])
    }
    private func store(api: CrewAPI = CrewAPI(port: 0)) throws -> CrewStore {
        let suite = "crew-tests-\(UUID())"
        let defaults = UserDefaults(suiteName: suite)!
        let store = CrewStore(api: api, defaults: defaults)
        try store.receive(event("state", fixture()))
        return store
    }
    @Test func rawRoleSettingsRoundTripWithoutSavingAnInheritedAgent() async throws {
        let state = try fixture("state-extended")
        let normalized = try #require(state.roleSettings)
        let response = try JSONEncoder().encode(state)
        let api = api { request in
            #expect(request.url?.path == "/api/roles")
            let body = try requestBody(request)
            let roles = try #require(body["roles"] as? [String: [String: Any]])
            #expect(roles["refactor"] == nil)
            #expect(roles["verify"]?["agents"] == nil)
            #expect(roles["release"]?["agents"] == nil)
            #expect((roles["release"]?["codex"] as? [String: String])?["model"] == "release-model")
            #expect(roles["verify"] == nil)
            for role in roles.values {
                #expect(Set(role.keys).isSubset(of: ["agents", "codex", "antigravity"]))
            }
            return (200, response, 0.05)
        }
        let settings = SettingsModel(api: api, roles: state.roles, roleSettings: normalized, roleInfo: state.roleInfo)
        settings.roleSettings["verify"] = RoleSetting(codex: .init(model: ""), antigravity: .init())
        let save = Task { await settings.saveRoles() }
        try await Task.sleep(for: .milliseconds(10))
        settings.roleSettings["polish"] = RoleSetting(agents: ["codex"])
        await save.value
        #expect(settings.roleSettings["polish"]?.agents == ["codex"])
        #expect(settings.savedRoleSettings == SettingsModel.normalized(normalized))
        #expect(settings.dirty && settings.roleStatus == "Saved")
        settings.roleSettings = normalized
        await settings.saveRoles()
        #expect(!settings.dirty && settings.roleSettings["verify"]?.agents == nil)
    }
    @Test func legacyRoleSaveUsesResolvedAssignmentsAsRawSettings() async throws {
        let state = try fixture()
        let response = Data(#"{"delegate":{"agent":"codex"},"review":{"agent":"codex"},"polish":{"agent":"antigravity"}}"#.utf8)
        let api = api { request in
            let body = try requestBody(request)
            let roles = try #require(body["roles"] as? [String: [String: Any]])
            #expect(roles["delegate"]?["agents"] as? [String] == state.roles["delegate"]?.holders)
            #expect(Set(roles.keys) == Set(roleOrder))
            return (200, response, 0)
        }
        let settings = SettingsModel(api: api, roles: state.roles)
        #expect(settings.roleInfo == RoleInfo.legacy)
        await settings.saveRoles()
        #expect(settings.roleSettings == state.editableRoleSettings)
        #expect(settings.savedRoleSettings == settings.roleSettings && !settings.dirty)
        #expect(settings.roleStatus == "Saved")
    }
    @Test func roleSaveWritesTheWholeCanonicalTableWithPerAgentSettings() async throws {
        var state = try fixture("state-extended")
        let draft = ["delegate": RoleSetting(agents: ["claude", "antigravity", "codex", "codex"], codex: .init(model: "", effort: "high"), antigravity: .init(model: "agy-model")),
                     "release": RoleSetting(codex: .init(model: "release-model")), "verify": RoleSetting(antigravity: .init())]
        state.roleSettings = SettingsModel.normalized(draft)
        let response = try JSONEncoder().encode(state)
        let api = api { request in
            #expect(request.url?.path == "/api/roles")
            let body = try requestBody(request)
            #expect(Set(body.keys) == ["roles"])
            let roles = try #require(body["roles"] as? [String: [String: Any]])
            #expect(Set(roles.keys) == ["delegate", "release"])
            let delegate = try #require(roles["delegate"])
            #expect(Set(delegate.keys) == ["agents", "codex", "antigravity"])
            #expect(delegate["agents"] as? [String] == RoleAssignment.holderOrder)
            #expect(delegate["codex"] as? [String: String] == ["effort": "high"])
            #expect(delegate["antigravity"] as? [String: String] == ["model": "agy-model"])
            #expect(roles["release"]?["agents"] == nil)
            #expect((roles["release"]?["codex"] as? [String: String]) == ["model": "release-model"])
            return (200, response, 0)
        }
        let settings = SettingsModel(api: api, roles: state.roles, roleSettings: [:], roleInfo: state.roleInfo)
        settings.roleSettings = draft
        await settings.saveRoles()
        #expect(!settings.dirty && settings.roleStatus == "Saved")
        #expect(settings.roleSettings == state.roleSettings)
    }
    @Test func failedRoleSaveRetainsInheritedDraftAndCanRetry() async throws {
        let state = try fixture("state-extended")
        var updated = state
        updated.roleSettings?["verify"] = RoleSetting(antigravity: .init(model: "verify-model"))
        let response = try JSONEncoder().encode(updated)
        let calls = Mutex(0)
        let api = api { request in
            let body = try requestBody(request)
            let roles = try #require(body["roles"] as? [String: [String: Any]])
            #expect(roles["verify"]?["agents"] == nil && (roles["verify"]?["antigravity"] as? [String: String])?["model"] == "verify-model")
            if calls.withLock({ $0 += 1; return $0 }) == 1 {
                return (400, Data(#"{"error":"Cannot save roles"}"#.utf8), 0)
            }
            return (200, response, 0)
        }
        let settings = SettingsModel(api: api, roles: state.roles, roleSettings: state.roleSettings, roleInfo: state.roleInfo)
        settings.roleSettings["verify"] = RoleSetting(antigravity: .init(model: "verify-model"))
        await settings.saveRoles()
        #expect(settings.savedRoleSettings == SettingsModel.normalized(state.roleSettings ?? [:]))
        #expect(settings.roleSettings["verify"] == RoleSetting(antigravity: .init(model: "verify-model")))
        #expect(settings.dirty && !settings.busy && settings.roleStatus == "Cannot save roles")
        await settings.saveRoles()
        #expect(calls.withLock { $0 } == 2)
        #expect(!settings.dirty && !settings.busy && settings.roleStatus == "Saved")
    }
    @Test func aRoleTableStoredElsewhereIsTakenUnlessAChangeHereIsPending() async throws {
        let state = try fixture("state-extended")
        let api = api { _ in (200, Data("{}".utf8), 0) }
        let settings = SettingsModel(api: api, roles: state.roles, roleSettings: state.roleSettings, roleInfo: state.roleInfo)
        var elsewhere = state.roleSettings ?? [:]
        elsewhere["review"] = RoleSetting(codex: .init(model: "remote-review"))
        settings.adopt(roleSettings: elsewhere)
        #expect(settings.roleSettings["review"] == RoleSetting(codex: .init(model: "remote-review")))
        #expect(!settings.dirty)
        // A change made here and not yet stored is not replaced; it goes out as it was made.
        settings.roleSettings["verify"] = RoleSetting(antigravity: .init(model: "local-verify"))
        var later = elsewhere
        later["review"] = RoleSetting(codex: .init(model: "later-review"))
        settings.adopt(roleSettings: later)
        #expect(settings.roleSettings["verify"] == RoleSetting(antigravity: .init(model: "local-verify")))
        #expect(settings.roleSettings["review"] == RoleSetting(codex: .init(model: "remote-review")))
    }
    @Test func aPresetStoredElsewhereIsTakenUnlessAChangeHereIsPending() async throws {
        let api = api { _ in (200, Data("{}".utf8), 0) }
        let table = ["economy": Preset(), "best": Preset()]
        let settings = SettingsModel(api: api, roles: [:], preset: nil, presets: table)
        settings.adopt(preset: .best, presets: table)
        #expect(settings.preset == .best && settings.savedPreset == .best && !settings.dirty)
        // A daemon without presets leaves the page as it is.
        settings.adopt(preset: nil, presets: nil)
        #expect(settings.preset == .best && settings.presets == table)
        // A pick made here and not yet stored is not replaced; it goes out as it was made.
        settings.preset = .economy
        settings.adopt(preset: nil, presets: table)
        #expect(settings.preset == .economy && settings.savedPreset == .best)
    }
    @Test func aPresetStoredElsewhereDuringASaveIsTakenOnceItSettles() async throws {
        let table = ["economy": Preset(), "best": Preset()]
        let api = api { _ in (200, try JSONEncoder().encode(PresetState(preset: .economy, presets: table)), 0.05) }
        let settings = SettingsModel(api: api, roles: [:], preset: nil, presets: table)
        settings.preset = .economy
        let apply = Task { await settings.applyPreset() }
        try await Task.sleep(for: .milliseconds(10))
        #expect(settings.savingPreset)
        // The board stored another after this one; the stream says so while this one is under way, and not again.
        settings.adopt(preset: .best, presets: table)
        #expect(settings.preset == .economy)
        await apply.value
        #expect(settings.preset == .best && settings.savedPreset == .best && !settings.dirty)
    }
    @Test func appliedRolesStoreAChangeMadeWhileSavingAndUndoOneThatFails() async throws {
        let state = try fixture("state-extended")
        let first = RoleSetting(antigravity: .init(model: "verify-model"))
        var stored = state
        stored.roleSettings?["verify"] = first
        let firstResponse = try JSONEncoder().encode(stored), lastResponse = try JSONEncoder().encode(state)
        let calls = Mutex(0)
        let api = api { request in
            let roles = try #require(try requestBody(request)["roles"] as? [String: [String: Any]])
            let model = (roles["verify"]?["antigravity"] as? [String: String])?["model"]
            switch calls.withLock({ $0 += 1; return $0 }) {
            case 1:
                #expect(model == "verify-model")
                return (200, firstResponse, 0.05)
            case 2:
                #expect(model == "second-model")
                return (400, Data(#"{"error":"Cannot save roles"}"#.utf8), 0)
            default:
                #expect(model == nil)
                return (200, lastResponse, 0)
            }
        }
        let settings = SettingsModel(api: api, roles: state.roles, roleSettings: state.roleSettings, roleInfo: state.roleInfo)
        settings.roleSettings["verify"] = first
        let apply = Task { await settings.applyRoles() }
        try await Task.sleep(for: .milliseconds(10))
        #expect(settings.busy)
        // A change made while one is being stored goes out when that returns, from the apply already running.
        settings.roleSettings["verify"] = RoleSetting(antigravity: .init(model: "second-model"))
        await settings.applyRoles()
        await apply.value
        #expect(calls.withLock { $0 } == 2)
        #expect(settings.roleSettings["verify"] == first && settings.savedRoleSettings["verify"] == first)
        #expect(!settings.dirty && !settings.busy && settings.roleError == "Cannot save roles")
        settings.roleSettings["verify"] = nil
        await settings.applyRoles()
        #expect(calls.withLock { $0 } == 3)
        #expect(!settings.dirty && settings.roleError.isEmpty)
    }
    @Test func roleEventsKeepResolvedAndRawTablesSeparateAndReconnectClearsNewFields() throws {
        let store = try store()
        let state = try fixture("state-extended")
        try store.receive(event("state", state))
        let raw = ["delegate": RoleSetting(agents: ["antigravity"]), "refactor": RoleSetting()]
        try store.receive(event("roleSettings", raw))
        #expect(store.state.roleSettings == raw)
        #expect(store.state.roles == state.roles)
        let resolved = ["delegate": RoleAssignment(agents: ["antigravity"])]
        try store.receive(event("roles", resolved))
        #expect(store.state.roles == resolved && store.state.roleSettings == raw)
        try store.receive(event("state", fixture()))
        #expect(store.state.roleSettings == nil && store.state.roleInfo == nil)
        #expect(store.state.availableRoles == RoleInfo.legacy)
    }
    @Test func modelScoresArriveByEventAndFixSitsWithReviews() throws {
        let store = try store()
        try store.receive(event("state", fixture()))
        #expect(store.state.modelScores == nil)
        let scores = [ModelScore(model: "gpt-x", agent: "codex", score: 8.4, build: 8.6, fix: nil, samples: 12, status: "settled", summary: "Solid.")]
        try store.receive(event("modelScores", scores))
        #expect(store.state.modelScores == scores)
        // Items and the peer ratings switch come from a daemon that has them; an older one sends neither.
        #expect(store.state.peerRatings == nil)
        let rated = try JSONDecoder().decode([ModelScore].self, from: Data(#"[{"model":"gpt-x","agent":"codex","score":8.1,"build":8.6,"fix":null,"samples":3,"buildSamples":1,"fixSamples":0,"reviewSamples":2,"items":{"correctness":8.1,"brief":7.5,"report":null,"findings":6.4},"status":"settled","summary":""}]"#.utf8))
        // A row shows its status and build count; a model that only reviewed shows its reviews and its findings item.
        #expect(rated[0].countsText == "Settled · 1 build")
        let reviewer = try JSONDecoder().decode([ModelScore].self, from: Data(#"[{"model":"gpt-r","agent":"codex","score":null,"build":null,"fix":null,"samples":2,"buildSamples":0,"fixSamples":0,"reviewSamples":2,"items":{"correctness":null,"brief":null,"report":null,"findings":6.4},"status":"too few samples","summary":""}]"#.utf8))
        #expect(reviewer[0].countsText == "Too few reviews · 2 reviews" && reviewer[0].ringValue == 6.4)
        try store.receive(event("peerRatings", false))
        #expect(store.state.peerRatings == false)
        #expect(RoleInfo(role: "fix", kind: "delegate", label: "Fix", summary: "").group == "Review")
        #expect(RoleInfo(role: "release", kind: "delegate", label: "Release", summary: "").group == "Build")
    }
    @Test func recentProjectsFollowTheLatestActivityOfJobsSessionsAndMissions() throws {
        var state = try fixture()
        guard !state.jobs.isEmpty, !state.missions.isEmpty else { Issue.record("fixture lacks jobs or missions"); return }
        let latest = (state.jobs.map(\.activeAt) + state.claude.map(\.activeAt) + state.missions.map(\.updatedAt)).max() ?? 0
        state.jobs[0].root = "/work/stale"
        state.jobs[0].activeAt = -1
        state.missions[0].root = "/work/fresh"
        state.missions[0].updatedAt = latest + 1
        #expect(state.recentProjectPaths.first == "/work/fresh")
        #expect(state.recentProjectPaths.last == "/work/stale")
        // A project counts its latest activity from any source: a fresh session lifts a stale job's project.
        guard !state.claude.isEmpty else { Issue.record("fixture lacks sessions"); return }
        state.claude[0].root = "/work/stale"
        state.claude[0].activeAt = latest + 2
        let recent = state.recentProjectPaths
        #expect(Array(recent.prefix(2)) == ["/work/stale", "/work/fresh"])
        #expect(Set(recent) == Set(state.projectPaths))
    }
    @Test func projectSwitchesAndWrapUpDecodeAndArriveByEvent() throws {
        let store = try store()
        try store.receive(event("state", fixture()))
        // A daemon that predates them sends no switches or wrap-up.
        #expect(store.state.projects == nil)
        #expect(store.state.missions[0].summary == nil)
        let switches = try JSONDecoder().decode([String: ProjectSettings].self, from: Data(#"{"/work/app":{"autonomy":true,"autoResume":false},"/work/other":{}}"#.utf8))
        try store.receive(event("projects", switches))
        #expect(store.state.projects?["/work/app"] == ProjectSettings(autonomy: true, watchAway: nil, autoResume: false))
        #expect(store.state.projects?["/work/other"]?.watchAway == nil)
        // The key no longer names the list of project paths, which still comes from jobs, missions and sessions.
        #expect(store.state.projectPaths.contains(store.state.missions[0].root))
        var mission = store.state.missions[0]
        let data = try JSONEncoder().encode(mission)
        var object = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        object["summary"] = "## Changed\n- One thing"
        mission = try JSONDecoder().decode(Mission.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(mission.summary == "## Changed\n- One thing")
        let issues = try JSONDecoder().decode(IssueList.self, from: Data(#"{"project":"/work/app","repo":"me/app","issues":[{"number":7,"title":"Crash on start","url":"https://github.com/me/app/issues/7","assignees":["me"],"labels":["bug"]}],"checkedAt":3}"#.utf8))
        #expect(issues.issues.map(\.id) == ["https://github.com/me/app/issues/7"] && issues.error == nil)
        let failed = try JSONDecoder().decode(IssueList.self, from: Data(#"{"project":"/work/app","issues":[],"error":"gh is not signed in"}"#.utf8))
        #expect(failed.repo == nil && failed.issues.isEmpty)
    }
    @Test func aJobStoppedAtItsBudgetSaysSoAndAnOlderErrorStillDecodes() throws {
        var job = try fixture().jobs[0]
        var object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(job)) as! [String: Any]
        object["state"] = "failed"
        object["error"] = ["message": "Stopped at the turn's token budget.", "limit": false, "budget": true]
        job = try JSONDecoder().decode(Job.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(job.error?.budget == true)
        #expect(job.status == "Budget reached")
        // A daemon from before budgets sends no flag, and the job reads as failed.
        object["error"] = ["message": "Turn failed.", "limit": false]
        job = try JSONDecoder().decode(Job.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(job.error?.budget == nil)
        #expect(job.status == "Failed")
    }
    @Test func projectSwitchesAndIssuesCallTheDaemon() async throws {
        let issue = #"{"number":7,"title":"Crash","url":"https://github.com/me/app/issues/7","assignees":[],"labels":[]}"#
        let api = api { request in
            let url = try #require(request.url)
            switch url.path {
            case "/api/project-settings":
                let body = try requestBody(request)
                #expect(body["project"] as? String == "/work/a+b")
                #expect(body["changes"] as? [String: Bool] == ["watchAway": true])
                return (200, Data(#"{"projects":{"/work/a+b":{"watchAway":true}}}"#.utf8), 0)
            case "/api/issues":
                // A "+" in the path must reach the daemon as itself, not as a space.
                #expect(url.query == "project=/work/a%2Bb")
                return (200, Data(#"{"project":"/work/a+b","issues":[\#(issue)]}"#.utf8), 0)
            case "/api/issues/dismiss":
                #expect(try requestBody(request)["url"] as? String == "https://github.com/me/app/issues/7")
                return (200, Data("{}".utf8), 0)
            default:
                Issue.record("Unexpected request to \(url.path)")
                return (404, Data(), 0)
            }
        }
        let store = try store(api: api)
        try store.receive(event("state", fixture()))
        await store.setProjectSwitch("/work/a+b", "watchAway", on: true)
        #expect(store.state.projects?["/work/a+b"]?.watchAway == true)
        await store.loadIssues("/work/a+b")
        #expect(store.issues["/work/a+b"]?.issues.count == 1)
        await store.dismissIssue("https://github.com/me/app/issues/7", project: "/work/a+b")
        #expect(store.issues["/work/a+b"]?.issues.isEmpty == true)
    }
    @Test func aProjectIconIsSavedAndResetWithNull() async throws {
        let sent = Mutex<[String]>([])
        let api = api { request in
            #expect(request.url?.path == "/api/project-settings")
            let changes = try #require(try requestBody(request)["changes"] as? [String: Any])
            // The folder is stored as no icon, so a reset must reach the daemon as null rather than leave the key out.
            #expect(changes.keys.sorted() == ["icon"])
            sent.withLock { $0.append(changes["icon"] is NSNull ? "null" : changes["icon"] as? String ?? "?") }
            let icon = changes["icon"] as? String
            return (200, Data(#"{"projects":{"/work/app":\#(icon.map { #"{"icon":"\#($0)"}"# } ?? "{}")}}"#.utf8), 0)
        }
        let store = try store(api: api)
        try store.receive(event("state", fixture()))
        await store.setProjectIcon("/work/app", "star")
        #expect(store.state.projects?["/work/app"]?.icon == "star")
        await store.setProjectIcon("/work/app", nil)
        #expect(store.state.projects?["/work/app"]?.icon == nil)
        let values = sent.withLock { $0 }
        #expect(values == ["star", "null"])
    }
    @Test func anIconPickedWhileASaveIsPendingIsSentAfterIt() async throws {
        let sent = Mutex<[String]>([])
        let release = DispatchSemaphore(value: 0)
        let api = api { request in
            let changes = try #require(try requestBody(request)["changes"] as? [String: Any])
            let icon = changes["icon"] as? String ?? "null"
            // Hold the first save open so the next pick arrives while it is pending.
            if sent.withLock({ $0.append(icon); return $0.count == 1 }) { release.wait() }
            return (200, Data(#"{"projects":{"/work/app":{"icon":"\#(icon)"}}}"#.utf8), 0)
        }
        let store = try store(api: api)
        let first = Task { await store.setProjectIcon("/work/app", "star") }
        while store.actions[CrewStore.projectIconKey("/work/app")]?.pending != true { await Task.yield() }
        await store.setProjectIcon("/work/app", "heart")
        release.signal()
        await first.value
        #expect(sent.withLock { $0 } == ["star", "heart"])
        #expect(store.state.projects?["/work/app"]?.icon == "heart")
    }
    @Test func aPinOnAnotherProjectIsSentWhileOneIsPendingAndAFailureIsKeptForTheSidebar() async throws {
        let sent = Mutex<[String]>([])
        let api = api { request in
            let project = try #require(try requestBody(request)["project"] as? String)
            sent.withLock { $0.append(project) }
            if project == "/work/gone" { return (400, Data(#"{"error":"unknown project"}"#.utf8), 0) }
            // The first project's save answers late, so the second project's pin is made while it is pending.
            return (200, Data(#"{"projects":{"\#(project)":{"pinned":1700000000000}}}"#.utf8), project == "/work/app" ? 0.3 : 0)
        }
        let store = try store(api: api)
        let slow = Task { await store.setProjectPinned("/work/app", true) }
        while store.actions[CrewStore.projectPinKey("/work/app")]?.pending != true { await Task.yield() }
        await store.setProjectPinned("/work/other", true)
        // The second save came back while the first was still out, and both reached the daemon.
        #expect(store.actions[CrewStore.projectPinKey("/work/app")]?.pending == true)
        await slow.value
        #expect(sent.withLock { $0.sorted() } == ["/work/app", "/work/other"])
        #expect(store.pinError == nil)
        await store.setProjectPinned("/work/gone", true)
        #expect(store.pinError?.contains("unknown project") == true)
        // The next pin tried clears it.
        await store.setProjectPinned("/work/app", false)
        #expect(store.pinError == nil)
    }
    /// The checklist is loaded by the store, not by the card, which is empty until the checklist arrives.
    @Test func setupChecklistLoadsIntoTheStore() async throws {
        let api = api { request in
            #expect(request.url?.path == "/api/setup")
            return (200, Data(#"{"items":[{"id":"codex-hooks","label":"Crew hooks in Codex","ok":false,"detail":"Select Trust Hooks.","trustable":true}],"registering":false}"#.utf8), 0)
        }
        let store = try store(api: api)
        #expect(store.setup == nil)
        await store.loadSetup()
        #expect(store.setup?.items.first?.trustable == true)
    }
    @Test func turnTokenBudgetIsAbsentFromAnOlderDaemonAndNullMeansByDifficulty() async throws {
        var snapshot = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(fixture())) as? [String: Any])
        #expect(snapshot["turnTokenBudget"] == nil)
        let api = api { request in
            #expect(request.url?.path == "/api/turn-token-budget")
            // Echoed back, so the stored value shows what was sent: null for by difficulty.
            let budget = try #require(try requestBody(request)["budget"])
            return (200, try JSONSerialization.data(withJSONObject: ["turnTokenBudget": budget]), 0)
        }
        let store = try store(api: api)
        try store.receive(ServerEvent(name: "state", data: JSONSerialization.data(withJSONObject: snapshot)))
        #expect(store.state.turnTokenBudget == nil)
        snapshot["turnTokenBudget"] = NSNull()
        try store.receive(ServerEvent(name: "state", data: JSONSerialization.data(withJSONObject: snapshot)))
        #expect(store.state.turnTokenBudget == .byDifficulty)
        try store.receive(ServerEvent(name: "turnTokenBudget", data: Data("5000000".utf8)))
        #expect(store.state.turnTokenBudget == .tokens(5_000_000))
        try store.receive(ServerEvent(name: "turnTokenBudget", data: Data(#""unlimited""#.utf8)))
        #expect(store.state.turnTokenBudget == .unlimited)
        await store.setTurnTokenBudget(.byDifficulty)
        #expect(store.state.turnTokenBudget == .byDifficulty)
        await store.setTurnTokenBudget(.tokens(20_000_000))
        #expect(store.state.turnTokenBudget == .tokens(20_000_000))
        #expect(TurnTokenBudget.choices.first == .tokens(1_000_000) && TurnTokenBudget.choices.last == .tokens(100_000_000))
    }
    @Test func missionPresetSendsNameOrNullAndOnlyChangesActiveMissions() async throws {
        let original = try fixture().missions[0]
        let calls = Mutex(0)
        let api = api { request in
            #expect(request.url?.path == "/api/missions/\(original.id)")
            let body = try requestBody(request)
            #expect(body.count == 1)
            let count = calls.withLock { $0 += 1; return $0 }
            if count == 1 { #expect(body["preset"] as? String == "best") }
            else { #expect(body["preset"] is NSNull) }
            var updated = original
            updated.preset = count == 1 ? .best : nil
            return (200, try JSONEncoder().encode(updated), 0.05)
        }
        let store = try store(api: api)
        let save = Task { await store.setPreset(.best, for: original) }
        try await Task.sleep(for: .milliseconds(10))
        await store.setPreset(.economy, for: original)
        await save.value
        #expect(calls.withLock { $0 } == 1)
        #expect(store.state.missions[0].preset == .best)
        await store.setPreset(nil, for: store.state.missions[0])
        #expect(store.state.missions[0].preset == nil)
        for state in ["done", "abandoned"] {
            var closed = original
            closed.state = state
            await store.setPreset(.best, for: closed)
        }
        #expect(calls.withLock { $0 } == 2)
    }
    @Test func answerLocksAcrossSurfacesAndNewRequestGetsNewLock() async throws {
        var job = try fixture().waitingJobs[0]
        let response = try JSONEncoder().encode(job)
        let calls = Mutex(0)
        let jobID = job.id
        let api = api { request in
            #expect(request.url?.path == "/api/jobs/\(jobID)/reply")
            calls.withLock { $0 += 1 }
            return (200, response, 0.05)
        }
        let store = try store(api: api)
        let original = job
        let first = Task { await store.answer(original, decision: "approve") }
        await Task.yield()
        await store.answer(original, decision: "deny")
        await first.value
        await store.answer(original, decision: "approve")
        #expect(calls.withLock { $0 } == 1)
        #expect(store.actions[original.requestKey]?.accepted == true)
        job.waiting?.id = "next-request"
        #expect(store.actions[job.requestKey]?.locked != true)
    }
    @Test func stopTrackingLeavesMarkDoneAvailableAndItReopens() async throws {
        var active = try #require(fixture().missions.first)
        active.state = "active"
        let mission = active
        // What each post said about reopening: nil when the key was left out.
        let reopens = Mutex<[Bool?]>([])
        let api = api { request in
            let reopen = try requestBody(request)["reopen"] as? Bool
            var reply = mission
            reply.state = reopens.withLock { $0.append(reopen); return $0.count == 1 ? "abandoned" : "done" }
            return (200, try! JSONEncoder().encode(reply), 0)
        }
        let store = try store(api: api)
        await store.dismiss(mission)
        let stopped = try #require(store.state.missions.first { $0.id == mission.id })
        #expect(stopped.state == "abandoned")
        #expect(store.actions[stopped.actionKey]?.locked != true)
        await store.markDone(stopped)
        #expect(store.state.missions.first { $0.id == mission.id }?.state == "done")
        #expect(reopens.withLock { $0 } == [nil, true])
    }
    @Test func failedAnswersKeepDraftAndAllowRetry() async throws {
        let calls = Mutex(0)
        let job = try fixture().waitingJobs[0]
        let response = try JSONEncoder().encode(job)
        let api = api { _ in
            let count = calls.withLock { $0 += 1; return $0 }
            return count == 1 ? (400, Data("{\"error\":\"Try again\"}".utf8), 0) : (200, response, 0)
        }
        let store = try store(api: api)
        store.drafts[job.requestKey] = "한글 답변"
        await store.answer(job, message: store.drafts[job.requestKey])
        #expect(store.drafts[job.requestKey] == "한글 답변")
        #expect(store.actions[job.requestKey]?.error == "Try again")
        await store.answer(job, message: store.drafts[job.requestKey])
        #expect(calls.withLock { $0 } == 2)
        #expect(store.drafts[job.requestKey] == nil)
    }
    @Test func lateHTTPReplyCannotOverwriteNewerStream() throws {
        let store = try store()
        var current = store.state.jobs[0]
        let old = current
        current.seq += 1; current.state = "done"
        store.applyJob(current); store.applyJob(old)
        #expect(store.state.jobs[0].state == "done")
    }
    @Test func sameSequenceStreamUpdateWinsOverInFlightHTTP() throws {
        let store = try store()
        let old = store.state.jobs[0]
        let version = store.jobVersion(old.id)
        var current = old
        current.phase = "A newer phase without a new event"
        try store.receive(event("job", current))
        store.applyJob(old, since: version)
        #expect(store.state.jobs[0].phase == current.phase)
        let beforeReconnect = store.jobVersion(old.id)
        var snapshot = try fixture()
        snapshot.jobs = []
        try store.receive(event("state", snapshot))
        store.applyJob(old, since: beforeReconnect)
        #expect(store.state.jobs.isEmpty)
    }
    @Test func pendingAcrossProjectsAndSavedFilterRemainReachable() throws {
        let store = try store()
        store.project = "/missing/project"
        store.selection = "history"
        #expect(store.projects.contains("/missing/project"))
        #expect(store.state.pendingCount == 1)
        store.openJob("cx-question", navigate: true)
        #expect(store.project == "/workspace/Crew")
        #expect(store.selection == "overview")
        #expect(store.selectedJob == "cx-question")
        store.openJob("missing", navigate: true)
        #expect(store.project.isEmpty)
        #expect(store.selection == "overview")
    }
    @Test func savedProjectSelectionMigratesToOverview() throws {
        let suite = "crew-tests-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("project:/workspace/Crew", forKey: "selection")
        let store = CrewStore(api: CrewAPI(port: 0), defaults: defaults)
        #expect(store.selection == "overview")
        #expect(store.project == "/workspace/Crew")
        #expect(defaults.string(forKey: "selection") == "overview")
        #expect(defaults.string(forKey: "project") == "/workspace/Crew")
    }
    @Test func choosingProjectKeepsPageAndPersistsBothChoices() throws {
        let store = try store()
        store.selection = "activity"
        store.openJob("cx-question")
        store.project = "/workspace/Crew"
        #expect(store.selection == "activity")
        #expect(!store.detailOpen)
        store.persistSelection()
        let restored = CrewStore(api: CrewAPI(port: 0), defaults: store.defaults)
        #expect(restored.selection == "activity")
        #expect(restored.project == "/workspace/Crew")
        store.defaults.set("obsolete", forKey: "selection")
        let recovered = CrewStore(api: CrewAPI(port: 0), defaults: store.defaults)
        #expect(recovered.selection == "overview")
        #expect(recovered.project == "/workspace/Crew")
    }
    @Test func pendingListsAndCountFollowProjectScope() throws {
        let store = try store()
        let index = try #require(store.state.claude.firstIndex { $0.id == "lead-2" })
        store.state.claude[index].state = "waiting"
        #expect(store.scopedWaitingJobs.map(\.id) == ["cx-question"])
        #expect(store.scopedWaitingSessions.map(\.id) == ["lead-2"])
        #expect(store.scopedPendingCount == 2)

        store.project = "/workspace/Crew"
        #expect(store.scopedWaitingJobs.map(\.id) == ["cx-question"])
        #expect(store.scopedWaitingSessions.isEmpty)
        #expect(store.scopedPendingCount == 1)

        store.project = "/workspace/Other"
        #expect(store.scopedWaitingJobs.isEmpty)
        #expect(store.scopedWaitingSessions.map(\.id) == ["lead-2"])
        #expect(store.scopedPendingCount == 1)

        store.project = "/workspace/Empty"
        #expect(store.scopedWaitingJobs.isEmpty)
        #expect(store.scopedWaitingSessions.isEmpty)
        #expect(store.scopedPendingCount == 0)
        #expect(store.pendingCount == 2)
        #expect(store.state.pendingCount == 2)
    }
    @Test func activityPrefersLiveProjectsAndFallsBackToRecordedProject() throws {
        let store = try store()
        let other = try #require(store.state.claude.firstIndex { $0.id == "lead-1" })
        store.state.claude[other].root = "/workspace/Other"
        let index = try #require(store.state.claude.firstIndex { $0.id == "lead-2" })
        store.state.claude[index].root = "/workspace/Crew"
        store.events = try JSONDecoder().decode([CrewEvent].self, from: Data("""
            [
                {"seq":1,"ts":"","agent":"codex","job_id":"cx-question","session_id":"lead-1","project":"/workspace/Other","kind":"progress","detail":""},
                {"seq":2,"ts":"","agent":"claude","job_id":"missing","session_id":"lead-2","project":"/workspace/Other","kind":"progress","detail":""},
                {"seq":3,"ts":"","agent":"claude","session_id":"gone","project":"/workspace/Crew","kind":"progress","detail":""},
                {"seq":4,"ts":"","agent":"claude","session_id":"gone","kind":"progress","detail":""},
                {"seq":5,"ts":"","agent":"claude","session_id":"gone","project":"/workspace/Crew/app","kind":"progress","detail":""},
                {"seq":6,"ts":"","agent":"claude","session_id":"gone","project":"/workspace/Crewmate","kind":"progress","detail":""}
            ]
            """.utf8))
        #expect(store.scopedEvents.map(\.id) == [1, 2, 3, 4, 5, 6])

        // A session's folder recorded before git named its root counts for the project it sits in.
        store.project = "/workspace/Crew"
        #expect(store.scopedEvents.map(\.id) == [1, 2, 3, 5])

        store.state.claude.remove(at: index)
        #expect(store.scopedEvents.map(\.id) == [1, 3, 5])
        #expect(CrewStore.path("C:\\work\\app", isInside: "C:\\work"))
        store.project = "/workspace/Other"
        #expect(store.scopedEvents.map(\.id) == [2])

        // A nested repository known only by its mission keeps its events, and its subfolders', from the one around it.
        let mission = try JSONDecoder().decode(Mission.self, from: Data("""
            {"id":"m-nested","title":"Nested","project":"/workspace/Crew/app","root":"/workspace/Crew/app","stage":"plan","state":"active","outcome":"","createdAt":0,"updatedAt":0}
            """.utf8))
        store.state.missions.append(mission)
        store.project = "/workspace/Crew"
        #expect(store.scopedEvents.map(\.id) == [1, 3])
        store.project = "/workspace/Crew/app"
        #expect(store.scopedEvents.map(\.id) == [5])
    }
    @Test func approvalsLeftToTheLeadDoNotWaitOnTheUser() throws {
        let store = try store()
        var job = try #require(store.state.waitingJobs.first)
        job.waiting?.lead = true; job.seq += 1
        store.applyJob(job)
        #expect(!job.waitsOnUser)
        #expect(job.status == "Lead is deciding")
        #expect(store.state.waitingJobs.isEmpty)
        #expect(store.pendingCount == 0)
        // An older daemon sends no `lead`, and its requests stay the user's.
        let decoded = try JSONDecoder().decode(Waiting.self, from: Data(#"{"type":"approval","reason":"r","id":"a","since":1}"#.utf8))
        #expect(decoded.lead == nil)
    }
    @Test func pendingCountFollowsEveryChangeToTheState() throws {
        let store = try store()
        #expect(store.pendingCount == 1)
        // An answer's HTTP reply reaches the store before the stream's own event for the job.
        var answered = try #require(store.state.waitingJobs.first)
        answered.state = "running"; answered.waiting = nil; answered.seq += 1
        store.applyJob(answered)
        #expect(store.pendingCount == 0)
        var session = try #require(store.state.claude.first)
        session.state = "waiting"
        struct SessionUpdate: Encodable { var session: ClaudeSession; var removed: Bool }
        try store.receive(event("claude", SessionUpdate(session: session, removed: false)))
        #expect(store.pendingCount == 1)
        try store.receive(event("claude", SessionUpdate(session: session, removed: true)))
        #expect(store.pendingCount == 0)
        try store.receive(event("state", fixture()))
        #expect(store.pendingCount == store.state.pendingCount)
        #expect(store.pendingCount == 1)
    }
    @Test func aTurningPictureTurnsAboutItsInk() throws {
        // Ink in the top-left quarter only: left of the middle, and above it in the layer's bottom-up unit space.
        let side = 8
        let context = try #require(CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                                             space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1))
        // Core Graphics counts rows from the bottom, so the top rows are the high ones.
        context.fill(CGRect(x: 0, y: side / 2, width: side / 2, height: side / 2))
        let center = TurningLayer.inkCenter(of: try #require(context.makeImage()))
        #expect(abs(center.x - 0.25) < 0.001)
        #expect(abs(center.y - 0.75) < 0.001)
        let empty = try #require(CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                                           space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        #expect(TurningLayer.inkCenter(of: try #require(empty.makeImage())) == CGPoint(x: 0.5, y: 0.5))
    }
    @Test func openingInspectorPreservesListContext() throws {
        let store = try store()
        store.selection = "history"; store.search = "query"
        store.openJob("cx-question")
        #expect(store.selection == "history")
        #expect(store.search == "query")
        #expect(store.selectedJob == "cx-question")
        store.selection = "needs"
        #expect(store.selectedJob == nil)
        store.openJob("cx-question", navigate: true)
        #expect(store.selectedJob == "cx-question")
    }
    @Test func projectsSharingAFolderNameAreToldApartByTheirParents() {
        let paths = ["/work/crew-claude/backlog", "/work/crew-codex/backlog", "/work/tool", "/a/x/site", "/b/x/site", "/b/x/Site2"]
        #expect(paths.map { projectName($0, among: paths) } == ["crew-claude/backlog", "crew-codex/backlog", "tool", "a/x/site", "b/x/site", "Site2"])
        // Names that differ only in case are told apart too, and a path listed nowhere keeps its folder name.
        #expect(projectName("/a/App", among: ["/a/App", "/b/app"]) == "a/App")
        #expect(projectName("/elsewhere/tool", among: paths) == "elsewhere/tool")
        #expect(projectName("/solo/thing", among: []) == "thing")
        // One path that is the end of another has no parent left to add, so it keeps its whole path.
        #expect(projectName("/a/b", among: ["/a/b", "/x/a/b"]) == "/a/b")
        #expect(projectName("/x/a/b", among: ["/a/b", "/x/a/b"]) == "x/a/b")
    }
    @Test func onlyNewsThatChangesWhatIsShownWhereRearrangesTheBoard() throws {
        let state = try fixture()
        // A running turn's status line, clock and counters change in place.
        var running = state
        running.jobs[0].phase = "Reading the next file"; running.jobs[0].activeAt += 1000; running.jobs[0].seq += 1
        running.jobs[0].tokens = (running.jobs[0].tokens ?? 0) + 500
        running.claude[0].phase = "Editing"; running.claude[0].inTool.toggle(); running.claude[0].activeAt += 1000
        #expect(!running.rearranges(state))
        // A state, a request, a job or session coming or going, and anything outside the two lists move something.
        var ended = state; ended.jobs[0].state = "done"
        var asked = state; asked.claude[0].state = "waiting"
        var fewer = state; fewer.jobs.removeLast()
        var noted = state; noted.missions[0].outcome = "Done"
        // A line that shows only once it has words is new when its first words come.
        var started = state; started.jobs[0].phase = ""
        for changed in [ended, asked, fewer, noted, started] { #expect(changed.rearranges(state)) }
    }
    @Test func completionLeasePreservesOwnershipAcrossTransientFailure() async throws {
        let calls = Mutex(0)
        let api = api { request in
            #expect(request.timeoutInterval == 4)
            let count = calls.withLock { $0 += 1; return $0 }
            if count == 1 { return (200, Data("{\"completionNotifications\":true,\"from\":1000,\"until\":16000}".utf8), 0) }
            if count == 2 { throw URLError(.timedOut) }
            return (200, Data("{}".utf8), 0)
        }
        let store = try store(api: api)
        await store.sendHeartbeat()
        #expect(store.ownsCompletion(at: 5000))
        await store.sendHeartbeat()
        #expect(store.ownsCompletion(at: 5000))
        await store.sendHeartbeat()
        #expect(!store.ownsCompletion(at: 16000))
    }
    @Test func createResponsePreservesSameSequenceStreamProgress() throws {
        let store = try store()
        var created = store.state.jobs[0]
        created.id = "newly-created"
        var streamed = created
        streamed.phase = "Working"; streamed.sessionId = "new-session"
        try store.receive(event("job", streamed))
        store.applyJob(created, since: 0)
        #expect(store.state.jobs.first { $0.id == created.id }?.sessionId == "new-session")
        created.id = "created-before-stream"
        store.applyJob(created, since: 0)
        #expect(store.state.jobs.contains { $0.id == created.id })
    }
    @Test func usageAndPresetEventsReplaceReadingsAndReconnectClearsThem() throws {
        let store = try store()
        let current = try fixture("state-extended")
        try store.receive(event("usage", try #require(current.usage)))
        try store.receive(event("preset", PresetState(preset: current.preset, presets: try #require(current.presets))))
        #expect(store.usage == current.usage)
        #expect(store.state.preset == .balanced)
        #expect(store.state.presets == current.presets)
        try store.receive(event("job", current.jobs[0]))
        try store.receive(event("mission", current.missions[0]))
        #expect(store.state.jobs[0].rounds?.count == 2)
        #expect(store.state.missions[0].notes?.count == 1)
        try store.receive(event("preset", PresetState(preset: nil, presets: [:])))
        #expect(store.state.preset == nil)
        try store.receive(event("state", current))
        #expect(store.usage == current.usage)
        try store.receive(event("state", fixture()))
        #expect(store.usage == nil && store.state.presets == nil)
    }
    @Test func presetSendsNameOrNullAndPreservesEditsWhileSaving() async throws {
        let definitions = try #require(fixture("state-extended").presets)
        let calls = Mutex(0)
        let api = api { request in
            #expect(request.url?.path == "/api/preset")
            let body = try requestBody(request)
            let count = calls.withLock { $0 += 1; return $0 }
            if count == 1 { #expect(body["preset"] as? String == "economy") }
            else { #expect(body["preset"] is NSNull) }
            let result = PresetState(preset: count == 1 ? .economy : nil, presets: definitions)
            return (200, try JSONEncoder().encode(result), 0.05)
        }
        let settings = SettingsModel(api: api, roles: [:], preset: .balanced, presets: definitions)
        settings.preset = .economy
        #expect(settings.dirty)
        let save = Task { await settings.savePreset() }
        try await Task.sleep(for: .milliseconds(10))
        #expect(settings.busy)
        await settings.savePreset()
        settings.preset = .best
        await save.value
        #expect(settings.preset == .best && settings.savedPreset == .economy)
        #expect(settings.dirty && !settings.busy)
        settings.preset = nil
        await settings.savePreset()
        #expect(calls.withLock { $0 } == 2)
        #expect(!settings.dirty && settings.presetStatus == "Saved")
    }
    @Test func failedPresetSaveRetainsDraftAndCanRetry() async throws {
        let definitions = try #require(fixture("state-extended").presets)
        let calls = Mutex(0)
        let api = api { _ in
            if calls.withLock({ $0 += 1; return $0 }) == 1 {
                return (400, Data(#"{"error":"Cannot save preset"}"#.utf8), 0)
            }
            return (200, try JSONEncoder().encode(PresetState(preset: .best, presets: definitions)), 0)
        }
        let settings = SettingsModel(api: api, roles: [:], presets: definitions)
        settings.preset = .best
        await settings.savePreset()
        #expect(settings.preset == .best && settings.savedPreset == nil)
        #expect(settings.dirty && !settings.busy)
        #expect(settings.presetStatus == "Cannot save preset")
        await settings.savePreset()
        #expect(!settings.dirty && !settings.busy)
        #expect(settings.savedPreset == .best && settings.presetStatus == "Saved")
    }
    @Test func typedTextStaysOutOfAStoreUnderWayUntilItIsCommitted() async throws {
        let state = try fixture("state-extended")
        let models = Mutex<[String?]>([])
        let api = api { request in
            let roles = try #require(try requestBody(request)["roles"] as? [String: [String: Any]])
            let model = (roles["delegate"]?["codex"] as? [String: String])?["model"]
            let count = models.withLock { $0.append(model); return $0.count }
            if count == 2 { return (400, Data(#"{"error":"Cannot save roles"}"#.utf8), 0) }
            var stored = state
            stored.roleSettings?["delegate"]?.codex?.model = model
            return (200, try JSONEncoder().encode(stored), 0.05)
        }
        let settings = SettingsModel(api: api, roles: state.roles, roleSettings: state.roleSettings, roleInfo: state.roleInfo)
        let field = SettingsModel.TypedField(role: "delegate", agent: "codex", model: true)
        settings.setRole("delegate", agent: "codex", \.effort, to: "low")
        let apply = Task { await settings.applyRoles() }
        try await Task.sleep(for: .milliseconds(10))
        settings.type(field, "new-mo")
        await apply.value
        // The store under way went out without the half-typed name, and its answer left the typing alone.
        #expect(models.withLock { $0 } == ["build-model"])
        #expect(settings.typed(field) == "new-mo" && settings.roleSettings["delegate"]?.codex?.model == "build-model")
        #expect(settings.dirty && !settings.rolesDirty)
        // A failed store of the committed name undoes it, and the field shows what is stored.
        settings.type(field, "new-model")
        settings.commit(field)
        await settings.applyRoles()
        #expect(models.withLock { $0 } == ["build-model", "new-model"])
        #expect(settings.typed(field) == "build-model" && !settings.dirty && settings.roleError == "Cannot save roles")
        // Closing with Save commits a draft and stores it.
        settings.type(field, "closing-model")
        #expect(await settings.saveAll())
        #expect(models.withLock { $0.last } == "closing-model" && settings.drafts.isEmpty)
    }
    @Test func appliedPresetStoresAPickMadeWhileSavingAndUndoesOneThatFails() async throws {
        let definitions = try #require(fixture("state-extended").presets)
        let calls = Mutex(0)
        let api = api { request in
            let body = try requestBody(request)
            switch calls.withLock({ $0 += 1; return $0 }) {
            case 1:
                #expect(body["preset"] as? String == "economy")
                return (200, try JSONEncoder().encode(PresetState(preset: .economy, presets: definitions)), 0.05)
            case 2:
                #expect(body["preset"] as? String == "best")
                return (400, Data(#"{"error":"Cannot save preset"}"#.utf8), 0)
            default:
                #expect(body["preset"] is NSNull)
                return (200, try JSONEncoder().encode(PresetState(preset: nil, presets: definitions)), 0)
            }
        }
        let settings = SettingsModel(api: api, roles: [:], preset: .balanced, presets: definitions)
        settings.preset = .economy
        let apply = Task { await settings.applyPreset() }
        try await Task.sleep(for: .milliseconds(10))
        #expect(settings.busy)
        settings.preset = .best
        await settings.applyPreset()
        await apply.value
        #expect(calls.withLock { $0 } == 2)
        #expect(settings.preset == .economy && settings.savedPreset == .economy)
        #expect(!settings.dirty && !settings.busy && settings.presetError == "Cannot save preset")
        settings.preset = nil
        await settings.applyPreset()
        #expect(calls.withLock { $0 } == 3)
        #expect(settings.savedPreset == nil && !settings.dirty && settings.presetError.isEmpty)
    }
    @Test func roundRequestsLockAndSendUndoOrKeep() async throws {
        var job = try fixture("state-extended").jobs[0]
        job.state = "done"; job.endedAt = 1
        let originalJob = job
        let id = job.id
        let calls = Mutex(0)
        let api = api { request in
            #expect(request.url?.path == "/api/jobs/\(id)/rounds/1")
            let body = try requestBody(request)
            let count = calls.withLock { $0 += 1; return $0 }
            #expect(body.count == 1)
            #expect(body[count == 1 ? "undo" : "keep"] as? Bool == true)
            var updated = originalJob
            updated.rounds?[0].state = count == 1 ? "undone" : "kept"
            return (200, try JSONEncoder().encode(updated), 0.05)
        }
        let store = try store(api: api)
        let original = job
        let first = Task { await store.setRound(original, turn: 1, undo: true) }
        try await Task.sleep(for: .milliseconds(10))
        await store.setRound(original, turn: 1, undo: true)
        await first.value
        #expect(store.state.jobs.first { $0.id == id }?.rounds?.first?.state == "undone")
        await store.setRound(original, turn: 1, undo: false)
        #expect(store.state.jobs.first { $0.id == id }?.rounds?.first?.state == "kept")
        #expect(calls.withLock { $0 } == 2)
        #expect(store.actions[job.roundActionKey(1)]?.locked == false)
        for state in ["running", "waiting"] {
            job.state = state
            #expect(job.roundUnavailableReason != nil)
            await store.setRound(job, turn: 1, undo: true)
        }
        job.state = "done"; job.worktree = nil
        #expect(job.roundUnavailableReason != nil)
        await store.setRound(job, turn: 1, undo: true)
        #expect(calls.withLock { $0 } == 2)
    }
    @Test func roundServerErrorsAreInlineAndRetryable() async throws {
        var job = try fixture("state-extended").jobs[0]
        job.state = "done"
        let api = api { _ in (400, Data(#"{"error":"Revert conflicts"}"#.utf8), 0) }
        let store = try store(api: api)
        await store.setRound(job, turn: 1, undo: true)
        #expect(store.actions[job.roundActionKey(1)]?.error == "Revert conflicts")
        #expect(store.actions[job.roundActionKey(1)]?.locked == false)
    }
    @Test func questionSendsReadOnlyIntentAndAppliesJob() async throws {
        var job = try fixture().jobs[0]
        job.id = "new-question"; job.ask = true
        let response = try JSONEncoder().encode(job)
        let api = api { request in
            #expect(request.url?.path == "/api/jobs")
            let body = try requestBody(request)
            #expect(body.count == 4)
            #expect(body["kind"] as? String == "delegate")
            #expect(body["ask"] as? Bool == true)
            #expect(body["task"] as? String == "Why?")
            #expect(body["cwd"] as? String == "/project")
            return (200, response, 0)
        }
        let store = try store(api: api)
        let created = try await store.submitQuestion("Why?", project: "/project")
        #expect(created.kindTitle == "Question")
        #expect(store.state.jobs.contains { $0.id == "new-question" && $0.ask == true })
    }
    @Test func instructionsAppendToAProjectOrToAll() async throws {
        let calls = Mutex(0)
        let api = api { request in
            let body = try requestBody(request)
            let count = calls.withLock { $0 += 1; return $0 }
            #expect(request.url?.path == "/api/instructions")
            #expect(body.count == 2 && body["append"] as? String == "Remember this")
            if count == 1 { #expect(body["project"] as? String == "/project") }
            else { #expect(body["project"] is NSNull) }
            return (200, Data(#"{"file":"instructions.md","text":"Remember this"}"#.utf8), 0)
        }
        let store = try store(api: api)
        try await store.addInstructions("Remember this", project: "/project")
        try await store.addInstructions("Remember this", project: nil)
        #expect(calls.withLock { $0 } == 2)
    }
    private func lead(_ state: String = "working") -> AppLead {
        AppLead(id: "ld-1", project: "/project", root: "/project", host: "codex", session: "s-1", title: "Fix it", state: state, phase: "Reading", latest: "", approvals: [], startedAt: 1, activeAt: 1, turns: 1)
    }
    @Test func aRetriedLeadKeepsItsRequestAndANewTaskGetsAnother() async throws {
        let response = try JSONEncoder().encode(lead())
        let ids = Mutex<[String]>([])
        let api = api { request in
            #expect(request.url?.path == "/api/leads")
            let body = try requestBody(request)
            let images = try #require(body["images"] as? [[String: Any]])
            #expect(images[0]["data"] as? String == "AQI=")
            let count = try ids.withLock { $0.append(try #require(body["requestId"] as? String)); return $0.count }
            return count == 1 ? (500, Data(#"{"error":"Lost"}"#.utf8), 0) : (200, response, 0)
        }
        let store = try store(api: api)
        let images = [LeadImage(name: "a.png", type: "image/png", data: Data([1, 2]))]
        let choice = LeadChoice(host: "codex")
        await #expect(throws: (any Error).self) { try await store.startLead("Fix it", project: "/project", choice: choice, images: images) }
        _ = try await store.startLead("Fix it", project: "/project", choice: choice, images: images)
        _ = try await store.startLead("Fix it", project: "/project", choice: choice, images: images)
        let sent = ids.withLock { $0 }
        #expect(sent[0] == sent[1] && sent[1] != sent[2])
        #expect(store.state.leads?.count == 1)
    }
    @Test func theSameWordsTypedAgainInAClearedFieldAreANewMessage() async throws {
        let ids = Mutex<[String]>([])
        let api = api { request in
            let id = try #require(try requestBody(request)["requestId"] as? String)
            ids.withLock { $0.append(id) }
            return (500, Data(#"{"error":"Lost"}"#.utf8), 0)
        }
        let store = try store(api: api)
        let lead = lead("idle"), field = store.draft(CrewStore.replyKey(lead))
        field.wrappedValue = "Yes"
        await store.reply(to: lead)
        await store.reply(to: lead)
        field.wrappedValue = ""
        field.wrappedValue = "Yes"
        await store.reply(to: lead)
        let sent = ids.withLock { $0 }
        #expect(sent.count == 3 && sent[0] == sent[1] && sent[1] != sent[2])
    }
    @Test func aReplyTheStreamHasOvertakenLeavesTheLeadAsItIs() throws {
        let store = try store()
        var newer = lead("idle"); newer.activeAt = 5
        try store.receive(event("lead", newer))
        store.applyLead(lead())
        #expect(store.state.leads?.first?.state == "idle")
        var latest = lead("failed"); latest.activeAt = 6
        store.applyLead(latest)
        #expect(store.state.leads?.first?.state == "failed")
    }
    @Test func theLastOfSeveralQuickPicksStandsAndAFailedOneGivesWay() async throws {
        let calls = Mutex(0)
        let api = api { request in
            let body = try requestBody(request)
            if body["host"] as? String == "broken" { return (500, Data(#"{"error":"Lost"}"#.utf8), 0) }
            calls.withLock { $0 += 1 }
            return (200, try JSONSerialization.data(withJSONObject: body), 0.02)
        }
        let store = try store(api: api)
        let a = LeadChoice(host: "codex"), b = LeadChoice(host: "claude")
        let saves = [a, b, a].map { choice in Task { try await store.saveLeadDefault(choice) } }
        for save in saves.dropLast() {
            try await save.value
            #expect(store.pickedLead == a)
        }
        try await saves[2].value
        #expect(store.pickedLead == nil && store.state.leadDefault == a && calls.withLock { $0 } == 3)
        await #expect(throws: (any Error).self) { try await store.saveLeadDefault(LeadChoice(host: "broken")) }
        #expect(store.pickedLead == nil && store.state.leadDefault == a)
    }
    @Test func startingWorkOnAnIssueKeepsWhatIsTyped() throws {
        let store = try store()
        let key = CrewStore.composeKey(store.project)
        store.drafts[key] = "Half a thought"
        store.compose("Work on issue #1"); store.compose("Work on issue #1")
        #expect(store.drafts[key] == "Half a thought\n\nWork on issue #1")
    }
    @Test func theFirstSyllableBeingComposedReachesTheDraft() throws {
        func field(in view: NSView) -> NSTextView? { view as? NSTextView ?? view.subviews.lazy.compactMap(field).first }
        final class Box { var text = "" }
        let box = Box()
        let host = NSHostingView(rootView: MessageField(label: "Reply", prompt: "Reply", text: Binding(get: { box.text }, set: { box.text = $0 }), maxHeight: 100, send: {}).frame(width: 200))
        host.frame = NSRect(x: 0, y: 0, width: 200, height: 40)
        host.layoutSubtreeIfNeeded()
        let text = try #require(field(in: host))
        text.setMarkedText("한", selectedRange: NSRange(location: 1, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        #expect(box.text == "한")
    }
    @Test func undoDoesNotReachBackIntoATextReplacedFromOutside() throws {
        func field(in view: NSView) -> NSTextView? { view as? NSTextView ?? view.subviews.lazy.compactMap(field).first }
        let store = try store()
        struct Field: View {
            var store: CrewStore
            var body: some View { MessageField(label: "Reply", prompt: "Reply", text: store.draft("a"), maxHeight: 100, send: {}).frame(width: 200) }
        }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 40), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let host = NSHostingView(rootView: Field(store: store))
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        let text = try #require(field(in: host))
        let undo = try #require(text.undoManager)
        text.insertText("abc", replacementRange: NSRange(location: NSNotFound, length: 0))
        #expect(store.drafts["a"] == "abc" && undo.canUndo)
        // Longer than what was typed, so an undo left behind would cut it rather than throw.
        store.drafts["a"] = "another draft"
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        host.layoutSubtreeIfNeeded()
        #expect(text.string == "another draft")
        #expect(!undo.canUndo)
        undo.undo()
        #expect(text.string == "another draft")
        text.insertText("!", replacementRange: NSRange(location: NSNotFound, length: 0))
        #expect(undo.canUndo)
        undo.undo()
        #expect(text.string == "another draft")
    }
    @Test func anAppLeadStandsForItsSessionAndItsApprovalsWaitOnTheUser() async throws {
        let store = try store()
        var session = store.state.claude[0]
        session.state = "waiting"
        try store.receive(event("claude", ["session": session]))
        let before = store.pendingCount
        var lead = lead("waiting")
        lead.session = session.id; lead.root = "/elsewhere"
        lead.approvals = [LeadApproval(id: "a", tool: "Command", detail: "npm publish\nsecond", reason: nil, at: 5, canAllowForLead: true)]
        try store.receive(event("lead", lead))
        #expect(store.pendingCount == before)
        #expect(store.state.waitingSessions.allSatisfy { $0.id != session.id })
        #expect(store.state.waitingProjectPaths.contains("/elsewhere"))
        #expect(lead.line.contains("npm publish") && !lead.line.contains("second"))
        lead.state = "stopped"; lead.approvals = []
        try store.receive(event("lead", lead))
        #expect(store.state.waitingSessions.contains { $0.id == session.id })
    }
    @Test func leadEntriesMergeByPlaceAndOnlyStatusTextLeavesTheLayoutAlone() throws {
        let store = try store()
        struct Change: Encodable { var id = "ld-1"; var entry: LeadEntry }
        try store.receive(event("leadEntry", Change(entry: LeadEntry(seq: 2, at: 1, kind: "user", text: "Hi", queued: true))))
        try store.receive(event("leadEntry", Change(entry: LeadEntry(seq: 2, at: 1, kind: "user", text: "Hi"))))
        let merged = mergeEntries([LeadEntry(seq: 1, at: 1, kind: "lead", text: "A"), LeadEntry(seq: 2, at: 1, kind: "user", text: "Hi", queued: true)], store.leadLog["ld-1"] ?? [])
        #expect(merged.map(\.seq) == [1, 2] && merged[1].queued == nil)
        var old = store.state, new = store.state
        old.leads = [lead()]; new.leads = [lead()]
        new.leads?[0].phase = "Writing"; new.leads?[0].activeAt = 9
        #expect(!new.rearranges(old))
        new.leads?[0].state = "idle"
        #expect(new.rearranges(old))
    }
    @Test func aLongConversationKeepsItsNewestEntriesAndWhatIsStillPending() throws {
        let store = try store()
        struct Change: Encodable { var id = "ld-1"; var entry: LeadEntry }
        func send(_ entry: LeadEntry) throws { try store.receive(event("leadEntry", Change(entry: entry))) }
        func reply(_ seq: Int) -> LeadEntry { LeadEntry(seq: seq, at: 1, kind: "lead", text: "\(seq)") }
        let queued = LeadEntry(seq: 1, at: 1, kind: "user", text: "Hi", queued: true)
        let undecided = LeadEntry(seq: 2, at: 1, kind: "approval", approvalId: "a")
        let fetched = [queued, undecided] + (3...200).map(reply)
        for seq in 201...600 { try send(reply(seq)) }
        let merged = mergeEntries(fetched, store.leadLog["ld-1"] ?? [])
        #expect(merged.map(\.seq) == [1, 2] + Array(403...600))
        // Sent again as it changed, an old entry is neither trimmed at once nor opens a hole among the newest.
        var decided = undecided; decided.decision = "approved"
        var sent = queued; sent.queued = nil
        try send(decided); try send(sent)
        #expect(store.leadLog["ld-1"]?.suffix(2) == [decided, sent])
        #expect(mergeEntries(fetched, store.leadLog["ld-1"] ?? []).map(\.seq) == Array(401...600))
        #expect(mergeEntries([queued, undecided], [decided, sent]) == [sent, decided])
    }
    @Test func looseLeadsLeaveOutReleasedOldAndMissionLeads() throws {
        var state = try fixture()
        let day = 24 * 3_600_000.0
        var idle = lead("idle"); idle.id = "old"; idle.session = "s-old"
        var released = lead("stopped"); released.id = "released"; released.session = "s-r"
        var leading = lead(); leading.id = "leading"; leading.session = "s-m"
        state.missions[0].state = "active"; state.missions[0].owner = "s-m"
        var failed = lead("failed"); failed.id = "failed"; failed.session = "s-f"
        state.leads = [lead(), idle, released, leading, failed]
        #expect(state.looseLeads(now: day + 2).map(\.id) == ["ld-1"])
        #expect(state.looseLeads(now: day).map(\.id).sorted() == ["failed", "ld-1", "old"])
        #expect(state.looseLeads(now: nil).map(\.id).sorted() == ["failed", "ld-1", "old"])
    }
    @Test func leadChoicesNameModelsAndKeepOnlyEffortsTheyTake() {
        #expect(modelName("claude-opus-5-5", among: []) == "Opus 5.5")
        #expect(modelName("claude-haiku-4-5-20251001", among: []) == "Haiku 4.5")
        #expect(modelName("gpt-x", among: [ModelChoice(id: "gpt-x", name: "GPT X")]) == "GPT X")
        let models = [ModelChoice(id: "a", name: "A", efforts: ["low", "high"]), ModelChoice(id: "b", name: "B", efforts: ["low"])]
        #expect(LeadPicker.efforts(nil, among: models) == ["low"] && LeadPicker.efforts("a", among: models) == ["low", "high"])
        // A model that takes no effort leaves the default model's bar alone.
        #expect(LeadPicker.efforts(nil, among: models.prefix(1) + [ModelChoice(id: "c", name: "C", efforts: [])]) == ["low", "high"])
        let high = LeadChoice(host: "codex", model: "a", effort: "high")
        #expect(LeadPicker.choice(high, model: "b", among: models) == LeadChoice(host: "codex", model: "b"))
        // The default model may be any of them.
        #expect(LeadPicker.choice(high, model: nil, among: models).effort == nil)
        #expect(LeadPicker.efforts(nil, among: models, defaultModel: "a") == ["low", "high"])
        #expect(LeadPicker.efforts("b", among: models, defaultModel: "a") == ["low"])
        #expect(LeadPicker.choice(high, model: "a", among: models, defaultModel: "a") == LeadChoice(host: "codex", effort: "high"))
        #expect(LeadPicker.choice(high, model: "b", among: models, defaultModel: "b") == LeadChoice(host: "codex"))
    }
    @Test func theEffortBarPicksTheNearestStop() {
        // Stops at 13, 63, 113, 163 and 213 along a bar 226 wide.
        let stops = [-20, 13, 37, 39, 120, 213, 400].map { EffortBar.stop(at: CGFloat($0), width: 226, count: 5) }
        #expect(stops == [0, 0, 0, 1, 2, 4, 4])
        #expect(EffortBar.stop(at: 100, width: 226, count: 1) == 0)
    }
    @Test func anEffortLeftToTheHostIsTheModelsOwnDefault() {
        var hosts = ["codex": LeadHost(available: true, models: [ModelChoice(id: "a", name: "A", defaultEffort: "low"), ModelChoice(id: "b", name: "B")], defaultEffort: "high")]
        func effort(_ model: String?) -> String? { LeadPicker.defaultEffort(LeadChoice(host: "codex", model: model), hosts: hosts) }
        #expect(effort(nil) == "high" && effort("a") == "low" && effort("b") == nil)
        hosts["codex"]?.defaultModel = "a"
        #expect(effort(nil) == "low")
        hosts["codex"]?.defaultModel = "b"
        #expect(effort(nil) == "high")
    }
    @Test func theLeadChoiceNamesTheHostDefaultWhenKnown() throws {
        var state = BoardState()
        let json = #"{"available":true,"models":[{"id":"a","name":"A"},{"id":"b","name":"B"}]}"#
        let host = try JSONDecoder().decode(LeadHost.self, from: Data(json.utf8))
        state.leadHosts = ["codex": host]
        #expect(host.defaultModel == nil)
        #expect(state.detail(of: LeadChoice(host: "codex")) == String(localized: "Default model"))
        state.leadHosts?["codex"]?.defaultModel = "a"
        #expect(state.detail(of: LeadChoice(host: "codex")) == "A")
        #expect(state.detail(of: LeadChoice(host: "codex", model: "b")) == "B")
    }
    @Test func aPressOnTheComposersFootKeepsTheFocusInItsField() async throws {
        func field(in view: NSView) -> NSTextView? { view as? NSTextView ?? view.subviews.lazy.compactMap(field).first }
        let defaults = try #require(UserDefaults(suiteName: "crew-tests-\(UUID().uuidString)"))
        let store = CrewStore(api: CrewAPI(port: 0), defaults: defaults)
        let size = NSSize(width: 700, height: 300)
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let host = NSHostingView(rootView: ComposerView(store: store).frame(width: size.width, height: size.height, alignment: .bottom))
        window.contentView = host
        window.orderBack(nil)
        host.layoutSubtreeIfNeeded()
        let text = try #require(field(in: host))
        window.makeFirstResponder(text)
        // The composer opens up.
        try await Task.sleep(for: .milliseconds(700))
        func press(_ y: CGFloat) throws {
            endEditing(at: try #require(NSEvent.mouseEvent(with: .leftMouseDown, location: NSPoint(x: 350, y: y), modifierFlags: [], timestamp: 0,
                                                           windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)))
        }
        // Between the chips, then on the page above.
        try press(22)
        #expect(window.firstResponder === text)
        try press(280)
        #expect(window.firstResponder !== text)
    }
    @Test func theMessageFieldHasAScrollerOnlyPastItsLimit() throws {
        func scroll(in view: NSView) -> NSScrollView? { view as? NSScrollView ?? view.subviews.lazy.compactMap(scroll).first }
        for (text, scrolls) in [("", false), ("a\nb\nc", false), (String(repeating: "line\n", count: 40), true)] {
            let host = NSHostingView(rootView: MessageField(label: "Reply", prompt: "Reply", text: .constant(text), maxHeight: 100, send: {}).frame(width: 200))
            // Shorter than three lines, as the field is for a moment while it opens.
            host.frame = NSRect(x: 0, y: 0, width: 200, height: 20)
            host.layoutSubtreeIfNeeded()
            let found = try #require(scroll(in: host))
            (found.documentView as? NSTextView)?.sizeToFit()
            #expect(found.hasVerticalScroller == scrolls)
        }
    }
    @Test func theMessageFieldGrowsWithItsTextUpToItsLimit() {
        func height(_ text: String) -> CGFloat {
            NSHostingView(rootView: MessageField(label: "Reply", prompt: "Reply", text: .constant(text), maxHeight: 100, send: {}).frame(width: 200)).fittingSize.height
        }
        let one = height("")
        #expect(one > 10 && one < 24)
        #expect(height("a\nb") > one * 1.8 && height("a\n") > one * 1.8)
        #expect(height(String(repeating: "line\n", count: 40)) == 100)
    }
    @Test func markDonePostsUserOutcomeAndAppliesTheClosedMission() async throws {
        var mission = try fixture().missions[0]
        mission.state = "done"; mission.outcome = "Marked done in Crew."
        let response = try JSONEncoder().encode(mission)
        let calls = Mutex(0)
        let api = api { request in
            calls.withLock { $0 += 1 }
            #expect(request.url?.path == "/api/missions/mission-1")
            let body = try requestBody(request)
            #expect(body.count == 2)
            #expect(body["done"] as? Bool == true)
            #expect(body["outcome"] as? String == "Marked done in Crew.")
            return (200, response, 0)
        }
        let store = try store(api: api)
        let active = store.state.missions[0]
        await store.markDone(active)
        await store.dismiss(active)
        #expect(calls.withLock { $0 } == 1)
        #expect(store.state.missions[0].state == "done")
        #expect(store.state.missions[0].outcome == "Marked done in Crew.")
    }
    @Test func lateSettingsLoadCannotReplaceNewScope() async throws {
        let api = api { request in
            let slow = request.url?.query == nil
            return (200, Data("{\"file\":\"\(slow ? "global" : "project")\",\"text\":\"\(slow ? "old" : "new")\"}".utf8), slow ? 0.1 : 0)
        }
        let settings = SettingsModel(api: api, roles: [:])
        let first = Task { await settings.load(scope: "") }
        try await Task.sleep(for: .milliseconds(10))
        await settings.load(scope: "/project")
        await first.value
        #expect(settings.scope == "/project")
        #expect(settings.text == "new")
    }
    @Test func aProjectPathKeepsItsPlusSignsOnTheWayToTheDaemon() async throws {
        let project = "/Users/me/dev/c++ lib & notes=#1"
        let api = api { request in
            // Read as the daemon reads it (URLSearchParams): split, "+" is a space, then the escapes are undone.
            let url = try #require(request.url)
            let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: true)?.percentEncodedQuery)
            let pairs = query.split(separator: "&").map { pair in
                pair.split(separator: "=", maxSplits: 1).map { $0.replacingOccurrences(of: "+", with: " ").removingPercentEncoding }
            }
            #expect(pairs == [["project", project]])
            return (200, Data(#"{"file":"project","text":"notes"}"#.utf8), 0)
        }
        let settings = SettingsModel(api: api, roles: [:])
        await settings.load(scope: project)
        #expect(settings.loaded && settings.text == "notes")
    }
    @Test func editsDuringSaveArePreserved() async throws {
        let api = api { request in
            if request.httpMethod == "POST" { return (200, Data("{\"file\":\"global\",\"text\":\"submitted\\n\"}".utf8), 0.1) }
            return (200, Data("{\"file\":\"global\",\"text\":\"\"}".utf8), 0)
        }
        let settings = SettingsModel(api: api, roles: [:])
        await settings.load(scope: "")
        settings.text = "submitted"
        let save = Task { await settings.saveInstructions() }
        try await Task.sleep(for: .milliseconds(10))
        settings.text = "newer edit"
        await save.value
        #expect(settings.text == "newer edit")
        #expect(settings.savedText == "submitted\n")
        #expect(settings.dirty)
    }
    @Test func failedLoadDisablesSave() async {
        let calls = Mutex(0)
        let api = api { _ in calls.withLock { $0 += 1 }; return (500, Data("{\"error\":\"Cannot read\"}".utf8), 0) }
        let settings = SettingsModel(api: api, roles: [:])
        await settings.load(scope: "")
        await settings.saveInstructions()
        #expect(!settings.loaded)
        #expect(calls.withLock { $0 } == 1)
        #expect(settings.textStatus == "Cannot read")
    }
}

private func requestBody(_ request: URLRequest) throws -> [String: Any] {
    var data = request.httpBody ?? Data()
    if let stream = request.httpBodyStream {
        stream.open()
        defer { stream.close() }
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count < 0 { throw stream.streamError ?? CrewFailure("Cannot read request body") }
            if count == 0 { break }
            data.append(contentsOf: buffer.prefix(count))
        }
    }
    return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
}

@Suite struct WelcomeTests {
    @MainActor @Test func greetsOnlyAFirstInstallOnce() throws {
        let installed = UserDefaults(suiteName: "crew-tests-\(UUID())")!
        installed.set(true, forKey: CrewStore.welcomePending)
        let store = CrewStore(api: CrewAPI(port: 0), defaults: installed)
        try store.receive(event("state", BoardState()))
        #expect(store.showingWelcome)
        // Closing the guide, by any button or Escape, keeps it from coming back.
        store.showingWelcome = false
        store.markWelcomed()
        try store.receive(event("state", BoardState()))
        #expect(!store.showingWelcome)
        // An update owes no guide, even to someone with no work in the daemon.
        let updated = CrewStore(api: CrewAPI(port: 0), defaults: UserDefaults(suiteName: "crew-tests-\(UUID())")!)
        try updated.receive(event("state", BoardState()))
        #expect(!updated.showingWelcome)
    }
}
