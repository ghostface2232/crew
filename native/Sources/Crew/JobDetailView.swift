import SwiftUI

struct JobDetailView: View {
    @Environment(\.colorScheme) private var scheme
    @Bindable var store: CrewStore
    let id: String
    @State private var detail: Job?
    @State private var events: [CrewEvent] = []
    @State private var detailError = ""
    @State private var eventsError = ""
    @State private var retry = 0
    /// Active detail-read task and pending-change flag for coalescing rapid updates.
    @State private var reader: Task<Void, Never>?
    @State private var changed = false
    /// When the last detail read started; kept across readers, so one that ends before the next update still spaces them.
    @State private var readAt: ContinuousClock.Instant?
    @State private var scrolled = false
    /// Files of the evidence the sheet shows, starting with the one pressed; empty while it is closed.
    @State private var viewed: [String] = []
    private var error: String { detailError.isEmpty ? eventsError : detailError }
    /// Live list summary; the header reads it so title and status update immediately.
    private var current: Job? { store.state.jobs.first { $0.id == id } }
    /// Full job from `/api/jobs/:id`, overlaid with live summary fields from `current` unless `detail` has a newer `seq`.
    /// Keeps status, open requests, and worktree removal up to date while detail reloads are throttled.
    private var job: Job? {
        guard var job = detail else { return nil }
        guard let current, current.seq >= job.seq else { return job }
        if current.worktree == nil { job.worktree = nil }
        if current.result == nil { job.result = nil }
        // What the detail says of its own turn's end no longer holds, as on the board (`drawerJob`).
        if current.turns != job.turns || current.state != job.state { job.outcome = nil; job.outcomeContradiction = nil; job.liveDiff = nil }
        job.state = current.state; job.phase = current.phase; job.waiting = current.waiting; job.stalled = current.stalled
        job.turns = current.turns; job.endedAt = current.endedAt; job.activeAt = current.activeAt; job.error = current.error
        job.tokens = current.tokens; job.seq = current.seq; job.delivered = current.delivered
        return job
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkspaceStyle.sectionGap) {
                if !error.isEmpty {
                    Text(error).foregroundStyle(Palette.danger.ink(scheme)).textSelection(.enabled)
                    Button("Retry") { retry += 1 }.pillButton()
                }
                if job == nil && error.isEmpty { ProgressView(String(localized: "Loading details…")) }
                if let job { contents(job) }
            }.padding(.horizontal, WorkspaceStyle.panelPadding).padding(.top, Space.m).padding(.bottom, WorkspaceStyle.panelPadding).frame(maxWidth: .infinity, alignment: .leading)
                .background(OverlayScrollers())
        }
        // The header stays while the details scroll under it. As a scroll view's bar, it gets the system's
        // soft edge effect: the content fades and blurs progressively beneath it instead of being cut off.
        .safeAreaBar(edge: .top) {
            let header = current ?? job
            DetailHeader(title: header?.title, subtitle: header?.isActive == true ? header?.phase : nil, scrolled: scrolled, close: store.closeDetail) {
                if let header { StatusLabel(state: header.stalled ? "stalled" : header.state, title: header.status) }
            }
        }
        .scrollEdgeEffectStyle(.soft, for: .top)
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 1 } action: { _, now in scrolled = now }
        .onExitCommand { store.closeDetail() }
        .task(id: "\(id):\(store.revision):\(retry)") {
            refresh()
            await loadEvents()
        }
        // Re-read on any version bump: detail-only fields can change even when seq stays the same.
        .onChange(of: store.jobVersion(id)) { refresh() }
        .onDisappear { reader?.cancel() }
    }
    /// Projection clearing values a running turn rewrites in place, like `Job.placed` for lists, so only layout changes animate.
    private static func laidOut(_ job: Job) -> Job {
        var job = job
        job.phase = ""; job.activeAt = 0; job.seq = 0; job.delivered = 0
        job.tokens = job.tokens.map { _ in 0 }
        job.tokenUse = job.tokenUse.map { _ in TokenUse(input: 0, cachedInput: 0, output: 0, turn: 0) }
        job.context = job.context.map { _ in ContextUse(used: 0, size: 0) }
        job.liveDiff = job.liveDiff.map { LiveDiff(turn: $0.turn, at: 0, chars: 0) }
        return job
    }
    /// Minimum interval between starting detail reads while a job only progresses; running turns emit
    /// rapid updates, and detail-only fields (token breakdown, context) can lag.
    private static let readGap: Duration = .seconds(2)
    /// Whether the list summary's state, turn, or open request moved past the last detail read,
    /// bypassing `readGap` so reports, answer controls, and outcomes appear at once.
    private var transitioned: Bool {
        guard let current, let detail else { return false }
        return current.state != detail.state || current.turns != detail.turns || current.waiting?.id != detail.waiting?.id
    }
    /// Schedules a detail read, coalescing updates during an active read or `readGap` into one trailing read.
    private func refresh() {
        changed = true
        guard reader == nil else { return }
        reader = Task {
            while changed && !Task.isCancelled {
                if let readAt {
                    while !transitioned && ContinuousClock.now < readAt + Self.readGap && !Task.isCancelled {
                        try? await Task.sleep(for: .milliseconds(100))
                    }
                }
                if Task.isCancelled { break }
                changed = false
                readAt = .now
                do {
                    let fetched: Job = try await store.api.request("/api/jobs/\(id)")
                    // Match the store's arrival motion (native/AGENTS.md): skip animation for in-place
                    // running-turn updates so only layout or error-state changes animate.
                    if detailError.isEmpty, let previous = detail, Self.laidOut(previous) == Self.laidOut(fetched) {
                        detail = fetched
                    } else {
                        Motion.arrive {
                            detail = fetched
                            detailError = ""
                        }
                    }
                } catch {
                    if !Task.isCancelled { detailError = error.localizedDescription }
                }
            }
            reader = nil
        }
    }
    private func loadEvents() async {
        eventsError = ""
        do {
            let history: [CrewEvent] = try await store.api.request("/api/jobs/\(id)/events")
            try Task.checkCancellation()
            events = history
        } catch {
            if !Task.isCancelled { eventsError = error.localizedDescription }
        }
    }
    @ViewBuilder private func contents(_ job: Job) -> some View {
        if let failure = job.error { Text(failure.message).font(Typeface.callout).foregroundStyle(Palette.danger.ink(scheme)).textSelection(.enabled) }
        if job.state == "waiting" {
            // The request sits on the panel itself, untinted, as on its Needs You card.
            AnswerView(store: store, job: job)
        }
        Grid(alignment: .leading, horizontalSpacing: WorkspaceStyle.factColumnGap, verticalSpacing: WorkspaceStyle.factRowGap) {
            // The model the session reported, else the configured one.
            fact(String(localized: "Agent"), [agentName(job.agent), job.resolvedModel ?? job.model, (job.resolvedEffort ?? job.effort).map { String(localized: "\(localizedCrewLabel($0)) effort") }].compactMap { $0 }.joined(separator: " · "))
            fact(String(localized: "Role"), job.ask == true && job.debate == nil ? String(localized: "Question") : store.state.roleLabel(job.assignedRole))
            // What the worker declared, set against what the bridge observed.
            if job.state == "done", let outcome = job.outcome {
                fact(String(localized: "Outcome"), job.outcomeContradiction.map { String(localized: "Done as declared, but \($0)") } ?? localizedCrewLabel(outcome.capitalized))
            }
            if let preset = job.preset { fact(String(localized: "Preset"), localizedCrewLabel(preset.capitalized)) }
            fact(String(localized: "Project"), job.projectPath)
            fact(String(localized: "Duration"), elapsed((job.endedAt ?? store.now) - job.createdAt))
            if let branch = job.worktree?.branch { fact(String(localized: "Branch"), branch) }
            if let tokens = job.tokens { fact(String(localized: "Tokens"), tokens.formatted()) }
            if let use = job.tokenUse {
                fact(String(localized: "Of which"), String(localized: "\(use.cachedInput.formatted()) cached input · \((use.input - use.cachedInput).formatted()) uncached input · \(use.output.formatted()) output") + (job.turns > 1 ? String(localized: " · \(use.turn.formatted()) in the latest turn") : ""))
            }
            if let context = job.context { fact(String(localized: "Context"), context.label) }
            fact(String(localized: "Turns"), String(job.turns))
            if let shared = job.shared, !shared.isEmpty {
                // Whose instructions, as the bridge recorded them; jobs from before that list their files.
                fact(String(localized: "Instructions"), job.sharedScopes.map { $0.map { $0 == "project" ? String(localized: "This project") : String(localized: "Every project") }.joined(separator: " · ") } ?? shared.joined(separator: "\n"))
            }
        }.font(Typeface.callout).textSelection(.enabled).inset()
        if let live = job.liveDiff, job.endedAt == nil { LiveDiffSection(store: store, id: job.id, at: live.at) }
        if let result = job.result {
            detailSection(String(localized: "Changes"), symbol: "arrow.triangle.branch") {
                Text(result.stat.isEmpty ? String(localized: "No files changed") : result.stat).font(Typeface.code).textSelection(.enabled)
                if let commit = result.commit { Text("Commit \(commit)").font(Typeface.caption).textSelection(.enabled) }
                let files = result.files ?? [], outOfScope = result.outOfScope ?? []
                ForEach(Array(Set(files + outOfScope)).sorted(), id: \.self) { file in
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Text(file).font(Typeface.code).textSelection(.enabled)
                        if outOfScope.contains(file) {
                            ErrorLabel(message: files.contains(file) ? String(localized: "Outside the allowed targets") : String(localized: "Outside the workspace")).font(Typeface.caption)
                        }
                    }
                }
                // A section's own action ends it at the trailing edge; an item's sits on the item's header row.
                if let base = job.worktree?.base, let branch = job.worktree?.branch, !files.isEmpty {
                    HStack { Spacer(minLength: 0); CopyButton(title: String(localized: "Diff Command"), text: "git diff \(base.prefix(8))..\(branch)", help: String(localized: "Copy the command that shows this job's changes")) }
                }
            }
        }
        if job.hasVerification {
            detailSection(String(localized: "Verification"), symbol: "checkmark.shield") { VerificationView(job: job) }
        }
        if let evidence = job.evidence, !evidence.isEmpty {
            detailSection(String(localized: "Evidence"), symbol: "photo.on.rectangle") {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: EvidenceTile.minWidth), spacing: Space.l, alignment: .top)], alignment: .leading, spacing: Space.l) {
                    // Newest turn first, as on the web board.
                    ForEach(evidence.sorted { $0.turn > $1.turn }, id: \.file) { item in
                        EvidenceTile(item: item, turns: job.turns) { viewed = [item.file] }
                    }
                }
            }
            .sheet(isPresented: Binding(get: { !viewed.isEmpty }, set: { if !$0 { viewed = [] } })) {
                EvidenceViewer(items: evidence, turns: job.turns, shown: $viewed)
            }
        }
        if let rounds = job.rounds, !rounds.isEmpty {
            detailSection(String(localized: "Rounds"), symbol: "arrow.counterclockwise") {
                ForEach(rounds.sorted { $0.turn < $1.turn }, id: \.turn) { round in
                    let key = job.roundActionKey(round.turn)
                    DetailItem(title: String(localized: "Turn \(round.turn)")) {
                        Label(round.state == "undone" ? String(localized: "Undone") : String(localized: "Kept"), systemImage: round.state == "undone" ? "arrow.uturn.backward" : "checkmark")
                            .font(Typeface.caption).foregroundStyle(.secondary)
                        Button(round.state == "undone" ? String(localized: "Keep") : String(localized: "Undo")) {
                            Task { await store.setRound(job, turn: round.turn, undo: round.state != "undone") }
                        }
                        .pillButton().morphs(on: round.state)
                        .disabled(!store.connected || job.roundUnavailableReason != nil || store.actions[key]?.locked == true)
                        .help(job.roundUnavailableReason ?? (!store.connected ? String(localized: "Connect to Crew to change rounds.") : String(localized: "Change this round on the job branch.")))
                    } content: {
                        Text(round.stat.isEmpty ? String(localized: "No files changed") : round.stat).font(Typeface.code).textSelection(.enabled)
                        ActionMessage(state: store.actions[key])
                    }
                }
            }
        }
        let refusals = (job.refusals ?? []).filter { $0.turn == job.turns }
        if !refusals.isEmpty {
            detailSection(String(localized: "Automatic review"), symbol: "exclamationmark.shield") {
                ForEach(Array(refusals.enumerated()), id: \.offset) { _, refusal in
                    Text("\(refusal.action) — \(refusal.reason)").font(Typeface.callout).foregroundStyle(Palette.danger.ink(scheme)).textSelection(.enabled)
                }
                if job.retrying != nil { Text("Sent back once with your approval.").font(Typeface.callout).foregroundStyle(.secondary) }
            }
        }
        if let notes = job.notes, !notes.isEmpty {
            detailSection(String(localized: "Notes"), symbol: "note.text") {
                ForEach(Array(notes.enumerated()), id: \.offset) { _, note in Text(noteText(note)).font(Typeface.callout).textSelection(.enabled) }
            }
        }
        let conversation = job.hasConversation ? job.exchange : nil
        if let exchange = conversation {
            // A concluded debate's note belongs to the debate, so it sits closer to it than the next section does.
            VStack(alignment: .leading, spacing: Space.l) {
                detailSection(job.debate != nil ? String(localized: "Debate") : String(localized: "Conversation"), symbol: "bubble.left.and.bubble.right") {
                    DebateView(job: job, rounds: job.debate?.rounds, entries: exchange)
                } accessory: {
                    if let rounds = job.debate?.rounds {
                        DebateStepper(rounds: rounds, entries: exchange, current: min(job.turns, rounds), working: job.isActive, concluded: job.debateConcluded)
                    }
                }
                if job.debateConcluded { DebateConcludedNote() }
            }
        } else if let report = job.report, !report.isEmpty {
            detailSection(String(localized: "Report"), symbol: "doc.text") {
                ReportText(report: report)
            }
        }
        if job.debateConcluded {
            if conversation == nil { DebateConcludedNote() }
        } else if job.sessionId != nil && job.state != "waiting" {
            detailSection(job.isActive ? String(localized: "Steer") : job.debate != nil ? String(localized: "Reply") : String(localized: "Follow up"), symbol: "bubble.left") {
                let key = "followup:\(job.id)"
                MessageEditor(title: String(localized: "Message to \(agentName(job.agent))"), text: Binding(get: { store.drafts[key] ?? "" }, set: { store.drafts[key] = $0 }), prompt: String(localized: "Write a message…"))
                HStack {
                    Spacer(minLength: 0)
                    // A job stopped by a usage limit, a budget or a restart only needs telling to go on, as in the board.
                    if job.state == "failed" {
                        Button("Resume", systemImage: "play") { Task { await store.resume(job) } }
                            .pillButton()
                            .help(String(localized: "Sends “\(CrewStore.resumeMessage)”"))
                            .disabled(!store.connected || store.actions[key]?.locked == true)
                    }
                    Button("Send", systemImage: "arrow.up") { Task { await store.followUp(job) } }
                        .glassPillButton()
                        .disabled(!store.connected || store.actions[key]?.locked == true || (store.drafts[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                ActionMessage(state: store.actions[key])
            }
        }
        if let prompt = job.prompt, !prompt.isEmpty {
            OriginalTask(prompt: prompt)
        }
        let combined = mergeEvents(events, store.events.filter { $0.job_id == id }, limit: 80)
        if !combined.isEmpty {
            detailSection(String(localized: "Activity"), symbol: "bolt") { EventList(events: combined) }
        }
        let resume = job.capabilities?.confined == true ? nil
            // The daemon lists only workers it runs for every lead; a Claude worker resumes as a Claude session does.
            : job.sessionId.flatMap { session in (job.agent == "claude" ? "claude --resume" : store.state.agents[job.agent]?.resume).map { "\($0) \(session)" } }
        // A finished job may have nothing left to do, and then has no footer.
        if resume != nil || job.isActive {
            DetailFooter {
                if let resume {
                    CopyButton(title: String(localized: "Resume Command"), text: resume, help: String(localized: "Copy the command that resumes this job's session"))
                }
                if job.isActive {
                    Button("Cancel Job", systemImage: "stop.circle", role: .destructive) { Task { await store.cancel(job) } }.pillButton()
                        .disabled(!store.connected || store.actions["cancel:\(id):\(job.turns)"]?.locked == true)
                }
            }
        }
        ActionMessage(state: store.actions["cancel:\(id):\(job.turns)"])
    }
}

/// What a running Codex turn has changed so far. The daemon keeps it only while the turn runs.
private struct LiveDiffSection: View {
    let store: CrewStore
    let id: String
    let at: Double
    @State private var diff = ""
    var body: some View {
        Group {
            if !diff.isEmpty {
                detailSection(String(localized: "Changes so far"), symbol: "arrow.triangle.branch") {
                    ScrollView {
                        // Cut like a note: SwiftUI draws nothing for text that tall. The worktree has the whole change.
                        Text(noteText(diff, limit: 8_000)).font(Typeface.code).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                    }.frame(maxHeight: WorkspaceStyle.liveDiffHeight)
                }
            }
        }
        // The previous diff stays up until the newer one arrives.
        .task(id: at) {
            guard let result: LiveDiffText = try? await store.api.request("/api/jobs/\(id)/diff"), !Task.isCancelled else { return }
            diff = result.diff
        }
    }
}

/// The start of a note and how much was left out. A job's notes once held whole command output, and SwiftUI
/// draws nothing for text that tall, leaving an empty box.
private func noteText(_ text: String, limit: Int = 2_000) -> String {
    guard text.count > limit else { return text }
    let rest = text.dropFirst(limit).split(separator: "\n", omittingEmptySubsequences: false).count
    return text.prefix(limit) + String(localized: "… and \(rest) more line(s)")
}

@MainActor private func fact(_ title: String, _ value: String) -> some View {
    GridRow(alignment: .top) {
        Text(title).foregroundStyle(.secondary).frame(minWidth: WorkspaceStyle.factLabelWidth, alignment: .leading)
        Text(value).frame(maxWidth: .infinity, alignment: .leading)
    }
}
/// A titled section whose contents sit in a gray inset, so sections read apart.
@MainActor func detailSection<Content: View>(_ title: String, symbol: String, @ViewBuilder content: () -> Content) -> some View {
    detailSection(title, symbol: symbol, content: content) { EmptyView() }
}

/// A section whose heading carries a trailing accessory, such as a debate's progress.
@MainActor func detailSection<Content: View, Accessory: View>(_ title: String, symbol: String, @ViewBuilder content: () -> Content,
                                                                     @ViewBuilder accessory: () -> Accessory) -> some View {
    VStack(alignment: .leading, spacing: Space.ml) {
        HStack(spacing: Space.l) {
            Label(title, systemImage: symbol).font(Typeface.subheadline)
            Spacer(minLength: 0)
            accessory()
        }
        // The accessory steps in from the card's edge as the title does, so the heading sits inside the card's corners.
        .padding(.horizontal, WorkspaceStyle.rowTitleInset)
        VStack(alignment: .leading, spacing: Space.l) { content() }.inset()
    }.frame(maxWidth: .infinity, alignment: .leading)
}

/// The panel's pinned top: status and close button, then the title.
struct DetailHeader<Status: View, Actions: View>: View {
    let title: String?
    /// What the work is doing now, read with the title rather than as the first section.
    var subtitle: String? = nil
    /// Whether details have scrolled under the header; at the top there is nothing for its veil to cover.
    var scrolled = false
    let close: () -> Void
    @ViewBuilder var status: Status
    /// Icon buttons beside the close button.
    @ViewBuilder var actions: Actions
    /// VoiceOver moves to the title when the panel opens; keyboard focus stays where it was.
    @AccessibilityFocusState private var titleFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// How far below the header its background fades out.
    private static var fade: CGFloat { Space.x6l }
    var body: some View {
        VStack(alignment: .leading, spacing: Space.xl) {
            HStack {
                status
                Spacer()
                actions
                Button("Close Details", systemImage: "xmark", action: close)
                    .iconButton().help("Close details (Esc)").keyboardShortcut(.cancelAction)
            }
            // Two lines at most, so a long title cannot take over the panel. Selectable text drops its
            // truncation once selected, so the full title is copied from a menu instead.
            if let title {
                Text(title).font(Typeface.title).lineSpacing(Space.xxs).lineLimit(2).help(title)
                    .accessibilityAddTraits(.isHeader).accessibilityFocused($titleFocused)
                    .contextMenu {
                        Button("Copy Title", systemImage: "doc.on.doc") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(title, forType: .string)
                        }
                    }
                    // Tighter than the status row above, so the two read as one heading.
                    .padding(.bottom, subtitle?.isEmpty == false ? -Space.m : 0)
            }
            if let subtitle, !subtitle.isEmpty {
                Text(subtitle).font(Typeface.callout).foregroundStyle(.secondary).lineLimit(2).help(subtitle)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, WorkspaceStyle.panelPadding).padding(.top, WorkspaceStyle.panelPadding).padding(.bottom, Space.l)
        // Scrolled details show through gradually: solid at the panel's top edge, then a veil of the panel color
        // over a blur that both thin out past the header, so the heading stays legible without a hard band.
        .background(alignment: .top) {
            ZStack {
                Rectangle().fill(.ultraThinMaterial)
                    .mask(LinearGradient(stops: [.init(color: .black, location: 0), .init(color: .black, location: 0.55),
                                                 .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom))
                LinearGradient(stops: [.init(color: WorkspaceStyle.surface, location: 0),
                                       .init(color: WorkspaceStyle.surface.opacity(0.9), location: 0.35),
                                       .init(color: WorkspaceStyle.surface.opacity(0.6), location: 0.65),
                                       .init(color: WorkspaceStyle.surface.opacity(0), location: 1)],
                               startPoint: .top, endPoint: .bottom)
            }
            .padding(.bottom, -Self.fade)
            .opacity(scrolled ? 1 : 0)
            .animation(Motion.reduced(Motion.fade, reduceMotion), value: scrolled)
            .allowsHitTesting(false)
        }
        .onAppear { titleFocused = true }
    }
}

extension DetailHeader where Actions == EmptyView {
    init(title: String?, subtitle: String? = nil, scrolled: Bool = false, close: @escaping () -> Void, @ViewBuilder status: () -> Status) {
        self.init(title: title, subtitle: subtitle, scrolled: scrolled, close: close, status: status) { EmptyView() }
    }
}

/// A Claude session in the detail panel. Crew sees only what Claude's hooks report, so this shows its state,
/// what it waits for, where it runs and the missions it leads; the conversation itself stays in Claude.
struct SessionDetailView: View {
    @Bindable var store: CrewStore
    let id: String
    @State private var scrolled = false
    private var session: ClaudeSession? { store.state.claude.first { $0.id == id } }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkspaceStyle.sectionGap) {
                if let session { contents(session) } else { Text("This session has ended.").foregroundStyle(.secondary) }
            }.padding(.horizontal, WorkspaceStyle.panelPadding).padding(.top, Space.m).padding(.bottom, WorkspaceStyle.panelPadding).frame(maxWidth: .infinity, alignment: .leading)
                .background(OverlayScrollers())
        }
        .safeAreaBar(edge: .top) {
            DetailHeader(title: session?.title, subtitle: session.flatMap { $0.state == "working" ? $0.phase : nil }, scrolled: scrolled, close: store.closeDetail) {
                if let session {
                    StatusLabel(state: session.stalled ? "stalled" : session.state, title: session.stalled ? String(localized: "May be stuck") : localizedCrewLabel(session.state.capitalized))
                }
            }
        }
        .scrollEdgeEffectStyle(.soft, for: .top)
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 1 } action: { _, now in scrolled = now }
        .onExitCommand { store.closeDetail() }
    }
    @ViewBuilder private func contents(_ session: ClaudeSession) -> some View {
        if session.state == "waiting" {
            VStack(alignment: .leading, spacing: Space.xl) {
                Text(session.waitingFor.map(withCode) ?? AttributedString(String(localized: "\(agentName(session.agent)) needs your input."))).font(Typeface.headline).lineSpacing(Space.xs).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true).padding(.leading, WorkspaceStyle.rowTitleInset)
                ClaudeAskView(session: session)
                if OpenInAgentButton.availableURL(for: session) == nil {
                    Label("Answer in \(agentName(session.agent)).", systemImage: "bubble.left.and.bubble.right").font(Typeface.callout).foregroundStyle(.secondary)
                }
            }
            // The session is answered in its own app, not from this panel.
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        Grid(alignment: .leading, horizontalSpacing: WorkspaceStyle.factColumnGap, verticalSpacing: WorkspaceStyle.factRowGap) {
            fact(String(localized: "Agent"), String(localized: "\(agentName(session.agent)) · Lead"))
            fact(String(localized: "Project"), session.projectPath)
            if session.cwd != session.projectPath { fact(String(localized: "Directory"), session.cwd) }
            fact(String(localized: "Started"), String(localized: "\(elapsed(store.now - session.startedAt)) ago"))
            fact(String(localized: "Last active"), String(localized: "\(elapsed(store.now - session.activeAt)) ago"))
            if session.inTool { fact(String(localized: "Now"), String(localized: "Running a tool")) }
        }.font(Typeface.callout).textSelection(.enabled).inset()
        let agents = session.agents ?? []
        let plain = agents.filter { $0.workflow == nil }
        if !plain.isEmpty {
            detailSection(String(localized: "Sub-agents"), symbol: "person.2") {
                ForEach(plain) { SubAgentRow(agent: $0, store: store) }
            }
        }
        ForEach(session.workflows ?? []) { run in
            WorkflowRunSection(run: run, agents: agents.filter { $0.workflow == run.id }, store: store)
        }
        let missions = store.state.missions.filter { $0.owner == session.id }.sorted { $0.createdAt > $1.createdAt }
        if !missions.isEmpty {
            detailSection(String(localized: "Missions"), symbol: "flag") {
                ForEach(missions) { mission in
                    HStack(spacing: Space.ml) {
                        Text(mission.title).font(Typeface.callout).lineLimit(2)
                        Spacer(minLength: WorkspaceStyle.rowSpacer)
                        StatusLabel(state: mission.state == "active" ? "running" : mission.state, title: localizedCrewLabel(mission.state.capitalized))
                    }
                }
            }
        }
        DetailFooter {
            OpenInAgentButton(session: session)
            CopyButton(title: String(localized: "Resume Command"), text: session.resumeCommand, help: String(localized: "Copy the command that resumes this session"))
        }
    }
}

/// A sub-agent as one line of what it is and one of what it is doing.
private struct SubAgentRow: View {
    let agent: SubAgent
    let store: CrewStore
    var body: some View {
        HStack(spacing: Space.ml) {
            VStack(alignment: .leading, spacing: Space.xxs) {
                Text(agent.title).font(Typeface.callout).lineLimit(1)
                Text(agent.phase).font(Typeface.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: WorkspaceStyle.rowSpacer)
            ElapsedText(store: store, start: agent.startedAt, end: nil)
                .monospacedDigit().font(Typeface.caption).foregroundStyle(.secondary)
        }.accessibilityElement(children: .combine)
    }
}

/// A workflow run, which can hold dozens of agents: the first few by stage, and the rest on request.
private struct WorkflowRunSection: View {
    let run: WorkflowRun
    let agents: [SubAgent]
    let store: CrewStore
    @State private var shown = false
    private static let folded = 5
    private struct Stage: Identifiable { var id: String?; var agents: [SubAgent] }
    /// Stages in the order their first agent started.
    private func stages(_ agents: [SubAgent]) -> [Stage] {
        var out: [Stage] = []
        for agent in agents {
            if let index = out.firstIndex(where: { $0.id == agent.stage }) { out[index].agents.append(agent) } else { out.append(Stage(id: agent.stage, agents: [agent])) }
        }
        return out
    }
    var body: some View {
        detailSection(run.name, symbol: "point.3.connected.trianglepath.dotted", content: {
            HStack(spacing: Space.ml) {
                WorkflowStrip(done: run.done, running: agents.count)
                Text("\(agents.count) running · \(run.done) done").font(Typeface.caption).monospacedDigit().foregroundStyle(.secondary).fixedSize()
            }
            if agents.isEmpty {
                Text("No agent running: between phases, or finished.").font(Typeface.callout).foregroundStyle(.secondary)
            } else {
                // Grouped after the cut, so the folded view keeps start order across stages.
                let groups = stages(shown ? agents : Array(agents.prefix(Self.folded)))
                // A run in one stage needs no stage headings.
                let staged = Set(agents.map(\.stage)).count > 1
                ForEach(groups) { stage in
                    if staged, let name = stage.id {
                        Text(name).font(Typeface.captionStrong).foregroundStyle(.secondary)
                    }
                    ForEach(stage.agents) { SubAgentRow(agent: $0, store: store) }
                }
                if agents.count > Self.folded { RevealToggle(show: String(localized: "Show all \(agents.count)"), subject: run.name, shown: $shown) }
            }
        }) {
            ElapsedText(store: store, start: run.startedAt, end: agents.isEmpty ? run.activeAt : nil)
                .monospacedDigit().font(Typeface.caption).foregroundStyle(.secondary)
        }
    }
}

/// One square per agent of a run, finished ones first and running ones pulsing after them. The total is not known ahead,
/// so there are no empty squares for agents to come; past `limit` squares, the oldest finished ones give way to a count.
private struct WorkflowStrip: View {
    let done: Int
    let running: Int
    private static let limit = 30
    private static let side: CGFloat = 7
    @State private var dim = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        let shownRunning = min(running, Self.limit)
        let shownDone = min(done, Self.limit - shownRunning)
        let hidden = done + running - shownDone - shownRunning
        HStack(spacing: Space.xxs) {
            if hidden > 0 { Text("+\(hidden)").font(Typeface.micro).monospacedDigit().foregroundStyle(.secondary).padding(.trailing, Space.xxs) }
            ForEach(0..<shownDone, id: \.self) { _ in square(.secondary.opacity(0.35)) }
            HStack(spacing: Space.xxs) {
                ForEach(0..<shownRunning, id: \.self) { _ in square(Palette.accent) }
            }.opacity(dim ? 0.45 : 1)
        }
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { dim = true }
        }
        .accessibilityHidden(true)
    }
    private func square(_ fill: some ShapeStyle) -> some View {
        RoundedRectangle(cornerRadius: 2, style: .continuous).fill(fill).frame(width: Self.side, height: Self.side)
    }
}

/// The task as the worker received it: three lines at first, the last fading out, and the whole of it from a click
/// anywhere on its title row.
private struct OriginalTask: View {
    let prompt: String
    @State private var shown = false
    @State private var height: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// One line of `Typeface.callout`.
    private static let line: CGFloat = {
        let font = NSFont.systemFont(ofSize: Typeface.calloutSize)
        return ceil(font.ascender - font.descender + font.leading)
    }()
    private var preview: CGFloat { Self.line * 3 }
    private var long: Bool { height > preview + 1 }
    var body: some View {
        VStack(alignment: .leading, spacing: Space.ml) {
            Label("Original task", systemImage: "text.alignleft").font(Typeface.subheadline).padding(.leading, WorkspaceStyle.rowTitleInset)
            VStack(alignment: .leading, spacing: Space.xs) {
                // Cut by height rather than a line limit, so the last line fades instead of ending in an ellipsis.
                // Folded, a click anywhere on it opens it; open, the text is selectable instead.
                Group {
                    if shown || !long { Text(prompt).textSelection(.enabled) } else { Text(prompt) }
                }
                    .font(Typeface.callout).fixedSize(horizontal: false, vertical: true)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
                    .frame(maxWidth: .infinity, maxHeight: shown || !long ? nil : preview, alignment: .topLeading)
                    .clipped()
                    .mask {
                        if long && !shown {
                            LinearGradient(stops: [.init(color: .black, location: 0), .init(color: .black, location: 2 / 3),
                                                   .init(color: .black.opacity(0.1), location: 1)],
                                           startPoint: .top, endPoint: .bottom)
                        } else {
                            Color.black
                        }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { if long && !shown { toggle() } }
                if long { RevealToggle(subject: String(localized: "the original task"), shown: $shown) }
            }
            .inset()
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
    private func toggle() { withAnimation(Motion.reduced(Motion.content, reduceMotion)) { shown.toggle() } }
}

/// A worker's report, with its Markdown headings shown as headings, code blocks in the code face and inline styles
/// applied. One text, so the whole report still selects and copies at once.
struct ReportText: View {
    let report: String
    var body: some View {
        Text(Self.render(report)).font(Typeface.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }
    nonisolated static func render(_ report: String) -> AttributedString {
        enum Kind { case heading, code, prose }
        var blocks: [(kind: Kind, text: String)] = []
        var lines: [Substring] = []
        var fenced = false
        func flush(_ kind: Kind) {
            let text = lines.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !text.isEmpty { blocks.append((kind, text)) }
            lines = []
        }
        // `\.isNewline` also takes "\r\n", which is a single Character.
        for line in report.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            let trimmed = line.drop { $0 == " " }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                // The fence lines themselves are left out; the block's face shows what it is.
                flush(fenced ? .code : .prose)
                fenced.toggle()
            } else if !fenced, let match = line.firstMatch(of: /^#{1,6}\s+(.*?)[\s#]*$/), !match.1.isEmpty {
                flush(.prose)
                blocks.append((.heading, String(match.1)))
            } else {
                lines.append(line)
            }
        }
        flush(fenced ? .code : .prose)
        var result = AttributedString()
        for (index, block) in blocks.enumerated() {
            if index > 0 { result += AttributedString("\n\n") }
            switch block.kind {
            case .heading:
                var heading = AttributedString(block.text)
                heading.font = Typeface.bodyStrong
                result += heading
            case .code:
                var code = AttributedString(block.text)
                code.font = Typeface.code
                result += code
            case .prose:
                result += (try? AttributedString(markdown: block.text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(block.text)
            }
        }
        return result
    }
}

/// Opens in the default viewer on click; a recording shows its name, since a still frame would need decoding it.
/// What verified the result: the latest check the bridge itself ran (or what a review read), what the worker's
/// runtime could do, and approvals the lead relayed. Decision support, so the status reads first and detail folds.
private struct VerificationView: View {
    let job: Job
    @State private var outputShown = false

    var body: some View {
        if let receipt = job.latestReceipt {
            if let check = receipt.check {
                DetailItem(title: checkTitle(check), symbol: checkSymbol(check), tint: receipt.stale != nil ? .secondary : checkColor(check)) {
                    if let skipped = check.skipped { Text(skipped.prefix(1).uppercased() + skipped.dropFirst() + ".").font(Typeface.caption).foregroundStyle(.secondary) }
                    if let command = check.command { Text(command).font(Typeface.code).textSelection(.enabled) }
                    Text(caption(receipt, extra: check.skipped == nil ? check.ms.map(duration).map { $0 + (check.sandboxed == false ? String(localized: " · not sandboxed") : "") } : nil)).font(Typeface.caption).foregroundStyle(.secondary)
                    if check.skipped == nil && check.exit != 0, let output = check.output, !output.isEmpty {
                        if outputShown {
                            Text(output.split(separator: "\n", omittingEmptySubsequences: false).suffix(15).joined(separator: "\n"))
                                .font(Typeface.codeSmall).textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        RevealToggle(show: String(localized: "Show the end of the output"), hide: String(localized: "Hide the output"), shown: $outputShown)
                    }
                    stale(receipt)
                }
            } else if let reviewed = receipt.reviewed {
                DetailItem(title: String(localized: "Reviewed"), symbol: "eye", tint: receipt.stale == nil ? nil : .secondary) {
                    Text(reviewed.target).font(Typeface.callout).textSelection(.enabled)
                    Text(caption(receipt, extra: nil)).font(Typeface.caption).foregroundStyle(.secondary)
                    stale(receipt)
                }
            }
        }
        if let capabilities = job.capabilities {
            DetailItem(title: String(localized: "Runs with")) { Text(runsWith(capabilities)).font(Typeface.callout).textSelection(.enabled) }
        }
        ForEach(Array((job.approvals ?? []).enumerated()), id: \.offset) { _, approval in
            DetailItem(title: String(localized: "Approval relayed for turn \(approval.turn)"), symbol: approval.recorded > 0 ? "person.crop.circle.badge.checkmark" : "person.crop.circle.badge.questionmark") {
                Text(approvalBasis(approval)).font(Typeface.caption).foregroundStyle(.secondary)
                Text("\u{201C}\(approval.quote)\u{201D}").font(Typeface.callout).textSelection(.enabled)
            }
        }
    }

    @ViewBuilder private func stale(_ receipt: TurnReceipt) -> some View {
        if let stale = receipt.stale {
            Label("No longer current: \(stale)", systemImage: "clock.arrow.circlepath").font(Typeface.caption).foregroundStyle(Palette.warning)
        }
    }

    // A stale result keeps its words but loses its color: it describes a tree that is gone.
    private func checkTitle(_ check: CheckResult) -> String {
        check.skipped != nil ? String(localized: "Check not run")
            : check.timedOut == true ? String(localized: "Check timed out after \(duration(check.ms ?? 0))")
            : check.exit == 0 ? String(localized: "Check passed")
            : check.exit == nil ? String(localized: "Check stopped before it finished")
            : String(localized: "Check failed with exit code \(check.exit!)")
    }
    private func checkSymbol(_ check: CheckResult) -> String {
        check.skipped != nil ? "minus.circle" : check.timedOut == true ? "clock.badge.exclamationmark" : check.exit == 0 ? "checkmark.circle.fill" : "xmark.octagon.fill"
    }
    private func checkColor(_ check: CheckResult) -> Color {
        check.skipped != nil ? .secondary : check.timedOut == true ? Palette.warning : check.exit == 0 ? Palette.success : Palette.danger
    }

    private func caption(_ receipt: TurnReceipt, extra: String?) -> String {
        [receipt.turn.map { String(localized: "Turn \($0)") }, extra].compactMap { $0 }.joined(separator: " · ")
    }

    private func duration(_ ms: Double) -> String {
        ms < 60_000 ? String(localized: "\(max(1, Int((ms / 1000).rounded())))s") : String(localized: "\(Int(ms / 60_000))m \(Int(ms.truncatingRemainder(dividingBy: 60_000) / 1000))s")
    }

    private func runsWith(_ c: Capabilities) -> String {
        let network = ["on": String(localized: "network on"), "off": String(localized: "no network"), "agent-managed": String(localized: "network as the agent allows")][c.network] ?? String(localized: "network \(c.network)")
        return ([c.filesystem, network] + (c.plugins.isEmpty ? [] : [String(localized: "plugins \(c.plugins.joined(separator: ", ")) (act outside the sandbox)")])).joined(separator: " · ")
    }

    private func approvalBasis(_ approval: RelayedApproval) -> String {
        guard approval.recorded > 0 else { return String(localized: "No messages of the user were recorded, so only the lead\u{2019}s quote went with it.") }
        return approval.matched ? String(localized: "The user’s own words went with it, and the quote matches them.") : String(localized: "The user’s own words went with it; the quote is a translation or paraphrase.")
    }
}

private struct DebateConcludedNote: View {
    var body: some View {
        Label("This debate has used all its rounds. Decide from it, or start a new debate.", systemImage: "checkmark.bubble")
            .font(Typeface.callout).foregroundStyle(.secondary).inset()
    }
}

/// A conversation by turn: each pairs the lead's message with the reply, whose numbered points read as
/// stance-marked headlines with the full text one disclosure away.
/// Turns recorded before conversations were kept are left out rather than shown empty.
private struct DebateView: View {
    let job: Job
    /// The debate's round limit; nil for a job the lead followed up.
    let rounds: Int?
    let entries: [ExchangeEntry]

    var body: some View {
        let turns = Array(Set(entries.map(\.turn))).sorted()
        // A job that began before the bridge kept its conversation has its first turns missing; say so rather than
        // start the story partway through.
        if let first = turns.first, first > 1 {
            let label = rounds == nil ? String(localized: "Turn") : String(localized: "Round")
            Text(first == 2 ? String(localized: "\(label) 1 was not recorded.") : String(localized: "\(label)s 1–\(first - 1) were not recorded."))
                .font(Typeface.caption).foregroundStyle(.secondary)
        }
        ForEach(turns, id: \.self) { turn in
            let lead = entries.last { $0.turn == turn && $0.from == "lead" }
            let reply = entries.last { $0.turn == turn && $0.from == "worker" }
            DebateRound(turn: turn, label: rounds == nil ? String(localized: "Turn") : String(localized: "Round"), final: turn == rounds, last: turn == turns.last,
                        lead: lead, reply: reply, worker: agentName(job.agent), working: job.isActive && turn == job.turns)
        }
    }
}

/// A debate's progress over its rounds, beside the section heading. It stays gray so it does not read as the
/// rounds' stance counts below.
private struct DebateStepper: View {
    let rounds: Int
    let entries: [ExchangeEntry]
    let current: Int
    let working: Bool
    let concluded: Bool

    private var replied: Int { entries.filter { $0.from == "worker" }.map(\.turn).max() ?? 0 }

    var body: some View {
        // A narrow panel drops the step names before anything overflows; the symbols keep the progress.
        ViewThatFits(in: .horizontal) {
            steps(named: true)
            steps(named: false)
        }
        .font(Typeface.caption)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(concluded ? (rounds == 1 ? String(localized: "Debate concluded after 1 round") : String(localized: "Debate concluded after \(rounds) rounds")) : String(localized: "Debate, round \(current) of \(rounds)"))
    }

    private func steps(named: Bool) -> some View {
        HStack(spacing: Space.s) {
            ForEach(1...rounds, id: \.self) { round in
                step(round <= replied ? "checkmark.circle.fill" : round == current && working ? "circle.dotted.circle" : "circle",
                     String(localized: "Round \(round)"), named: named)
                Rectangle().fill(WorkspaceStyle.hairline).frame(height: 1).frame(maxWidth: Space.x4l)
            }
            step(concluded ? "flag.checkered.circle.fill" : "flag.circle", String(localized: "Conclusion"), named: named)
        }
    }

    @ViewBuilder private func step(_ symbol: String, _ title: String, named: Bool) -> some View {
        let label = Label(title, systemImage: symbol)
        Group {
            if named { label.labelStyle(.titleAndIcon) } else { label.labelStyle(.iconOnly) }
        }
        .lineLimit(1).fixedSize()
        .foregroundStyle(.secondary)
        .help(title)
    }
}

private struct DebateRound: View {
    let turn: Int
    let label: String
    let final: Bool
    let last: Bool
    let lead: ExchangeEntry?
    let reply: ExchangeEntry?
    let worker: String
    let working: Bool
    @State private var leadShown = false
    @State private var replyShown = false
    /// Earlier rounds start folded to their heading and stances; the latest starts open.
    @State private var open: Bool?

    var body: some View {
        let points = reply.map { debatePoints($0.text) } ?? []
        let opened = Binding(get: { open ?? last }, set: { open = $0 })
        // The toggle pads its own hit area, so the divider below it sits closer than the rounds' spacing.
        VStack(alignment: .leading, spacing: Space.s) {
            VStack(alignment: .leading, spacing: Space.ml) {
                HStack(spacing: Space.l) {
                    Text(final ? String(localized: "\(label) \(turn) · final") : String(localized: "\(label) \(turn)")).font(Typeface.headline)
                    // Folded, the title carries the reply's stances beside it, as the worker's name does when open.
                    if !opened.wrappedValue { HStack(spacing: Space.m) { stances(points) } }
                    Spacer(minLength: 0)
                }
                if opened.wrappedValue { exchange(points) }
                RevealToggle(show: String(localized: "Show this \(label.lowercased())"), hide: String(localized: "Hide this \(label.lowercased())"), shown: opened)
            }
            // Fixed when the round first appears, so a new round arriving does not fold the one being read.
            .onAppear { if open == nil { open = last } }
            if !last { Divider() }
        }
    }

    /// One mark per stance the reply takes, with its count.
    @ViewBuilder private func stances(_ points: [DebatePoint]) -> some View {
        ForEach([DebatePoint.Stance.agree, .disagree, .alternative], id: \.self) { stance in
            let count = points.filter { $0.stance == stance }.count
            if count > 0 { StanceMark(stance: stance, count: count) }
        }
    }

    @ViewBuilder private func exchange(_ points: [DebatePoint]) -> some View {
        if let lead {
            VStack(alignment: .leading, spacing: Space.xs) {
                Text("Lead").font(Typeface.bodyStrong).foregroundStyle(Palette.accent)
                ReportText(report: lead.text).lineLimit(leadShown ? nil : 4)
                if lead.text.split(separator: "\n").count > 4 || lead.text.count > 400 {
                    RevealToggle(subject: String(localized: "the lead's message"), shown: $leadShown)
                }
            }
            .padding(.leading, Space.l)
            // A 2-point edge, the width of a focus ring's stroke, marks the lead's voice without a second fill.
            .overlay(alignment: .leading) { Rectangle().fill(Palette.accent).frame(width: Space.xxs) }
        }
        if let reply {
            VStack(alignment: .leading, spacing: Space.xs) {
                HStack(spacing: Space.s) {
                    Text(worker).font(Typeface.bodyStrong)
                    stances(points)
                }
                if points.isEmpty {
                    ReportText(report: reply.text).lineLimit(replyShown ? nil : 8)
                    RevealToggle(subject: String(localized: "the reply"), shown: $replyShown)
                } else {
                    // The points sit on a card as a list: each row leads with its stance, so wrapped lines hang under
                    // the text. How each is known stays in the full reply.
                    // A reply may repeat a numbered list, so numbers are not unique.
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(points.enumerated()), id: \.offset) { index, point in
                            if index > 0 { Rectangle().fill(WorkspaceStyle.hairline).frame(height: 1).padding(.horizontal, Space.l) }
                            HStack(alignment: .firstTextBaseline, spacing: Space.ml) {
                                StanceMark(stance: point.stance, count: nil)
                                Text(point.title).font(Typeface.callout).textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            // A point is a line in a list, not a row that opens something: it keeps the tighter inset.
                            .padding(.vertical, Space.ml).padding(.horizontal, Space.l)
                        }
                    }
                    .background(WorkspaceStyle.surface, in: RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius, style: .continuous))
                    .padding(.vertical, Space.xs)
                    if replyShown { ReportText(report: reply.text) }
                    RevealToggle(show: String(localized: "Show the full reply"), hide: String(localized: "Hide the full reply"), shown: $replyShown)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, Space.l)
            // The worker's voice takes the same edge as the lead's, in a neutral color.
            .overlay(alignment: .leading) { Rectangle().fill(MissionTrack.upcoming).frame(width: Space.xxs) }
        } else if working {
            Label("\(worker) is answering…", systemImage: "ellipsis.bubble").font(Typeface.caption).foregroundStyle(.secondary)
        }
    }
}

/// A point's stance as a colored symbol: green agree, red disagree, accent alternative. Not a chip, which would read
/// as a button. It leads a point's line, and in a round's heading it is followed by its count.
private struct StanceMark: View {
    let stance: DebatePoint.Stance
    let count: Int?

    var body: some View {
        let (title, symbol, color): (String, String, Color) = switch stance {
        case .agree: (String(localized: "Agree"), "checkmark.circle.fill", Palette.success)
        case .disagree: (String(localized: "Disagree"), "xmark.circle.fill", Palette.danger)
        case .alternative: (String(localized: "Alternative"), "arrow.triangle.branch", Palette.accent)
        }
        HStack(spacing: Space.xs) {
            Image(systemName: symbol).font(Symbol.stance).foregroundStyle(color)
            if let count { Text(count.formatted()).font(Typeface.captionStrong).monospacedDigit().foregroundStyle(.secondary) }
        }
        .help(title)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(count.map { String(localized: "\($0) \(title.lowercased())") } ?? title)
    }
}

private struct EvidenceTile: View {
    /// Narrow enough for three across the detail panel.
    static let minWidth: CGFloat = 132
    let item: Evidence
    /// How many turns the job has had.
    let turns: Int
    /// Shows an image inside the app.
    let open: () -> Void
    @State private var thumbnail: NSImage?
    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            // A recording plays in the system's player: the app decodes images only, and WebM not at all.
            Button { if item.isVideo { NSWorkspace.shared.open(item.url) } else { open() } } label: {
                ZStack {
                    RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius, style: .continuous).fill(WorkspaceStyle.rowFill)
                    if let thumbnail {
                        Image(nsImage: thumbnail).resizable().scaledToFit()
                    } else {
                        Image(systemName: item.isVideo ? "play.rectangle" : "photo").font(Symbol.large).foregroundStyle(.secondary)
                    }
                }
                .aspectRatio(4 / 3, contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius, style: .continuous))
            }
            .buttonStyle(.plain)
            .help(item.isVideo ? item.path : item.file)
            .evidenceFileMenu(item)
            Text("\(item.turnLabel(of: turns)) · \(item.file)")
                .font(Typeface.caption).foregroundStyle(.secondary).textSelection(.enabled)
        }
        // Decoded once per version, off the main thread and at tile size, not on every refresh of a live job.
        .task(id: "\(item.path)|\(item.modified)") {
            guard !item.isVideo else { return }
            let path = item.path
            thumbnail = await Task.detached { evidenceImage(path, maxPixel: 600) }.value
        }
    }
}

/// An image decoded no larger than it is shown, so a screenshot of any size costs a tile's or a pane's memory.
private nonisolated func evidenceImage(_ path: String, maxPixel: Int) -> NSImage? {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
              kCGImageSourceCreateThumbnailFromImageAlways: true,
              kCGImageSourceThumbnailMaxPixelSize: maxPixel,
              kCGImageSourceCreateThumbnailWithTransform: true,
          ] as CFDictionary)
    else { return nil }
    return NSImage(cgImage: image, size: .zero)
}

private extension Evidence {
    var url: URL { URL(fileURLWithPath: path) }
}

private extension View {
    /// The ways out of the app for a file it shows itself.
    func evidenceFileMenu(_ item: Evidence) -> some View {
        contextMenu {
            Button("Open in Default App", systemImage: "arrow.up.forward.app") { NSWorkspace.shared.open(item.url) }
            Button("Show in Finder", systemImage: "folder") { NSWorkspace.shared.activateFileViewerSelecting([item.url]) }
        }
    }
}

/// One capture at a time, with the others in a strip below to switch to. Compare puts several side by side: a result
/// alone says little, and is judged against what was there before or what it was meant to match. Each says which turn
/// it is from, since one from an earlier turn may not show the final state.
private struct EvidenceViewer: View {
    /// Wide enough for three panes, and no wider than the screen it opens on.
    private static var size: CGSize {
        let screen = NSScreen.main?.visibleFrame.size ?? CGSize(width: 1280, height: 800)
        return CGSize(width: min(1120, screen.width - Space.x6l * 2), height: min(760, screen.height - Space.x6l * 2))
    }
    let items: [Evidence]
    let turns: Int
    /// In the order captures were added, so the last is the one most recently looked at.
    @Binding var shown: [String]
    @State private var compare = false
    @FocusState private var focused: Bool
    /// With one capture left there is nothing to compare.
    private var comparing: Bool { compare && items.count > 1 }
    private var strip: [Evidence] { Evidence.ordered(items) }
    /// `shown` without captures the worker has since deleted.
    private var open: [String] { shown.filter { file in items.contains { $0.file == file } } }
    private var current: String? { open.last }
    private var panes: [Evidence] {
        comparing ? Evidence.ordered(items.filter { open.contains($0.file) }) : items.filter { $0.file == current }
    }
    /// Up to three in a row; four in a grid of two by two.
    private var rows: [[Evidence]] { panes.count == 4 ? [Array(panes[..<2]), Array(panes[2...])] : [panes] }
    var body: some View {
        VStack(alignment: .leading, spacing: Space.xl) {
            HStack(spacing: Space.m) {
                Label("Evidence", systemImage: "photo.on.rectangle").font(Typeface.title)
                    .labelStyle(.titleAndIcon).symbolRenderingMode(.hierarchical)
                Spacer()
                if items.count > 1 {
                    Button {
                        // Leaving keeps only the one most recently added.
                        if comparing { shown = current.map { [$0] } ?? [] }
                        compare = !comparing
                    } label: {
                        Label("Compare", systemImage: "rectangle.split.2x1")
                    }
                    .pillButton(selected: comparing)
                    .accessibilityAddTraits(comparing ? .isSelected : [])
                }
                Button("Close", systemImage: "xmark") { shown = [] }
                    .iconButton().help("Close (Esc)").keyboardShortcut(.cancelAction)
            }
            VStack(spacing: Space.l) {
                ForEach(rows, id: \.first?.file) { row in
                    HStack(alignment: .top, spacing: Space.l) {
                        ForEach(row, id: \.file) { item in EvidencePane(item: item, turns: turns) }
                    }
                }
            }
            if items.count > 1 { picker }
        }
        .padding(WorkspaceStyle.panelPadding)
        .frame(width: Self.size.width, height: Self.size.height)
        .focusable().focusEffectDisabled().focused($focused)
        .onAppear { focused = true }
        .onKeyPress(.leftArrow) { step(-1) }
        .onKeyPress(.rightArrow) { step(1) }
        // A capture the worker has since deleted leaves the viewer for good, so one coming back under its name does
        // not rejoin a comparison; the last one closes it.
        .onChange(of: open) { _, files in if files != shown { shown = files } }
        // Compare does not come back on its own when a capture arrives after it ended for want of a second.
        .onChange(of: items.count) { _, count in if count < 2 { compare = false } }
    }
    /// Moves to the capture beside the one shown; while comparing, the arrows do nothing. Either way the key is taken,
    /// so an arrow past the ends does not sound the alert.
    private func step(_ by: Int) -> KeyPress.Result {
        guard !comparing else { return .handled }
        if let index = strip.firstIndex(where: { $0.file == current }), strip.indices.contains(index + by) {
            shown = [strip[index + by].file]
        }
        return .handled
    }
    private var picker: some View {
        let open = open
        return ScrollViewReader { reader in
            ScrollView(.horizontal) {
                HStack(alignment: .top, spacing: Space.m) {
                    ForEach(strip, id: \.file) { item in
                        let on = comparing ? open.contains(item.file) : item.file == current
                        Button {
                            if !comparing { shown = [item.file] } else { shown = on ? open.filter { $0 != item.file } : open + [item.file] }
                        } label: {
                            EvidenceChoice(item: item, turns: turns, on: on)
                        }
                        .buttonStyle(.plain)
                        // While comparing, the last one stays, and a fifth has no room.
                        .disabled(comparing && (on ? open.count == 1 : open.count >= Evidence.maxCompared))
                        .help(item.file)
                        .accessibilityLabel("\(item.turnLabel(of: turns)), \(item.file)")
                        .accessibilityAddTraits(on ? .isSelected : [])
                    }
                }.padding(1)
            }
            .scrollIndicators(.never)
            // The strip shows the capture on screen when it has more than fit: on opening, after the arrows, and on
            // leaving Compare.
            .onAppear { if let current { reader.scrollTo(current) } }
            .onChange(of: current) { _, file in if let file, !comparing { reader.scrollTo(file) } }
            .onChange(of: comparing) { _, on in if !on, let current { reader.scrollTo(current) } }
        }
        .accessibilityLabel(comparing ? Text("Captures to compare, up to \(Evidence.maxCompared)") : Text("Captures"))
    }
}

private struct EvidencePane: View {
    let item: Evidence
    let turns: Int
    @State private var image: NSImage?
    @State private var loaded = false
    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            ZStack {
                RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius, style: .continuous).fill(WorkspaceStyle.rowFill)
                if item.isVideo {
                    Button("Play in Default App", systemImage: "play.rectangle") { NSWorkspace.shared.open(item.url) }.pillButton()
                } else if let image {
                    Image(nsImage: image).resizable().scaledToFit().accessibilityLabel(item.file)
                } else if loaded {
                    Image(systemName: "photo").font(Symbol.large).foregroundStyle(.secondary).accessibilityLabel("\(item.file) could not be shown")
                } else {
                    ProgressView().controlSize(.small)
                }
            }
            // One height for every pane, so the same view lines up across them.
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius, style: .continuous))
            .evidenceFileMenu(item)
            HStack(alignment: .firstTextBaseline, spacing: Space.m) {
                Text(item.turnLabel(of: turns)).font(Typeface.captionStrong).fixedSize()
                Text(item.file).font(Typeface.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            }
        }
        .task(id: "\(item.path)|\(item.modified)") {
            guard !item.isVideo else { return }
            let path = item.path
            image = await Task.detached { evidenceImage(path, maxPixel: 2400) }.value
            loaded = true
        }
    }
}

/// One capture in the strip that picks what is shown.
private struct EvidenceChoice: View {
    private static let width: CGFloat = 112
    let item: Evidence
    let turns: Int
    let on: Bool
    @State private var thumbnail: NSImage?
    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            ZStack {
                RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius - Space.s, style: .continuous).fill(WorkspaceStyle.rowFill)
                if let thumbnail {
                    Image(nsImage: thumbnail).resizable().scaledToFit()
                } else {
                    Image(systemName: item.isVideo ? "play.rectangle" : "photo").foregroundStyle(.secondary)
                }
            }
            .aspectRatio(4 / 3, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius - Space.s, style: .continuous))
            Text(item.turnLabel(of: turns)).font(Typeface.caption).lineLimit(1)
            Text(item.file).font(Typeface.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
        }
        .padding(Space.s)
        .frame(width: Self.width, alignment: .leading)
        .background(on ? WorkspaceStyle.rowFill : .clear, in: RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius, style: .continuous))
        .overlay { if on { RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius, style: .continuous).strokeBorder(Palette.accent, lineWidth: 1.5) } }
        .contentShape(RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius, style: .continuous))
        .task(id: "\(item.path)|\(item.modified)") {
            guard !item.isVideo else { return }
            let path = item.path
            thumbnail = await Task.detached { evidenceImage(path, maxPixel: 300) }.value
        }
    }
}
