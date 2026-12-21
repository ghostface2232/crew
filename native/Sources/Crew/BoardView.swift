import SwiftUI

struct BoardView: View {
    @Bindable var store: CrewStore
    var openSettings: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    @FocusState private var searchFocused: Bool
    @State private var wide = false
    /// The page column's width, the panel floating over its trailing part; it bounds how wide the panel may be dragged.
    @State private var pageWidth: CGFloat = 0
    @State private var scroll = ScrollPosition(edge: .top)
    /// How many finished missions History shows; Show More adds `historyPage`. A search still reads all of them.
    @State private var historyShown = BoardView.historyPage
    private static let historyPage = 24
    private var pageKey: String { "\(store.project)|\(store.selection ?? "overview")" }
    private var overview: Bool { (store.selection ?? "overview") == "overview" }
    /// A daemon that predates leads has none to start.
    private var composes: Bool { overview && store.state.leadHosts != nil }
    var body: some View {
        NavigationSplitView {
            ProjectSidebar(store: store, openSettings: openSettings)
        } detail: {
            page
                // Narrow enough for the sidebar to be optional; the window adds the sidebar's own minimum when shown.
                .frame(minWidth: WorkspaceStyle.contentMinWidth)
                .toolbar { WorkspaceToolbar(store: store) }
                // The window keeps its standard title bar: a hidden one is transparent, and AppKit then
                // draws no scroll edge effect under the toolbar at all.
                .scrollEdgeEffectStyle(.soft, for: .top)
                // The system search item folds into a button when the toolbar runs out of room.
                .searchable(text: $store.search, placement: .toolbar, prompt: "Search work")
                .searchFocused($searchFocused)
                .onChange(of: store.searchRequest) { searchFocused = true }
                .navigationTitle(title)
                .toolbar(removing: .title)
                .background(WorkspaceStyle.canvas.ignoresSafeArea())
                .overlay(alignment: .top) {
                    if store.fullScreenToolbarHeight > 0 { FullScreenToolbarFade(toolbarHeight: store.fullScreenToolbarHeight) }
                }
        }
        .frame(minHeight: WorkspaceStyle.windowMinHeight)
        .onChange(of: pageKey) {
            store.persistSelection()
            historyShown = Self.historyPage
            scroll.scrollTo(edge: .top)
        }
        .onExitCommand { store.closeDetail() }
        .sheet(isPresented: $store.showingWelcome, onDismiss: store.markWelcomed) { WelcomeView(store: store) }
    }
    private var page: some View {
        let pending = store.scopedPendingCount
        let issuesProject = store.connected && overview ? store.project : ""
        let setupShown = store.connected && store.project.isEmpty && overview
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: WorkspaceStyle.cardGap) {
                if !store.connected { connectionBanner.transition(.card) }
                heading(pending: pending)
                if setupShown { SetupCard(store: store) }
                // Overview puts the banner in its heading instead.
                if pending > 0 && store.selection != "needs" && !overview { attentionBanner(pending: pending).transition(.card) }
                if store.selection == "needs" { NeedsYouView(store: store, wide: wide) }
                else if store.selection == "activity" { activity }
                else { workspace }
            }
            .onGeometryChange(for: Bool.self) { $0.size.width >= Self.twoColumnWidth } action: { wide = $0 }
            // A project's issue suggestions, read again on reconnect. The daemon keeps each answer ten minutes, so
            // asking more often only reads its cache.
            .task(id: issuesProject) {
                guard !issuesProject.isEmpty else { return }
                while !Task.isCancelled {
                    await store.loadIssues(issuesProject)
                    try? await Task.sleep(for: .seconds(600))
                }
            }
            // The setup checklist, read again each minute and on reconnect so an item fixed outside the app clears.
            .task(id: setupShown) {
                guard setupShown else { return }
                while !Task.isCancelled {
                    await store.loadSetup()
                    try? await Task.sleep(for: .seconds(60))
                }
            }
            // News moves the page by itself (`Motion.arrive`). A search is the page's own change, and so is a
            // selection, which folds a finished stage it was holding open as it moves on.
            .animation(Motion.reduced(Motion.reflow, reduceMotion), value: store.search)
            .animation(Motion.reduced(Motion.reflow, reduceMotion), value: store.selectedJob)
            .background(OverlayScrollers())
            .padding(.horizontal, WorkspaceStyle.pageMargin).padding(.top, WorkspaceStyle.pageTop)
            .padding(.bottom, WorkspaceStyle.pageMargin + (composes ? WorkspaceStyle.composerRoom : 0))
            .frame(maxWidth: WorkspaceStyle.pageMaxWidth).frame(maxWidth: .infinity)
            // Only the contents change during navigation. Replacing the scroll view itself left the toolbar's scroll edge
            // effect with nothing under it for a few frames, which showed as a light flash at the top.
            .id(pageKey)
            // A crossfade layers two full pages at once; only the incoming page animates.
            .transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: 6)), removal: .identity))
            // Tied to the page itself, so tabs, the sidebar and keyboard shortcuts all get the same entrance;
            // a withAnimation in the AppKit tab control's action did not reach this view.
            .animation(Motion.reduced(Motion.page, reduceMotion), value: pageKey)
        }
        .scrollPosition($scroll)
        // The page keeps scrolling and working beside the open panel. A click on it that no control takes
        // closes the panel; one on another job opens that job instead. The sidebar is another column.
        .contentShape(Rectangle())
        .gesture(TapGesture().onEnded { store.closeDetail() }, including: store.detailOpen ? .all : .subviews)
        .overlay(alignment: .bottom) {
            if composes {
                ComposerView(store: store)
                    .padding(.horizontal, WorkspaceStyle.windowInset).padding(.bottom, WorkspaceStyle.composerBottom)
                    // Centered in what the panel leaves of the page.
                    .padding(.trailing, store.detailOpen ? WorkspaceStyle.panelWidth(store.panelWidth, page: pageWidth) + WorkspaceStyle.windowInset : 0)
            }
        }
        .overlay(alignment: .trailing) {
            if store.detailOpen {
                let shape = RoundedRectangle(cornerRadius: WorkspaceStyle.panelRadius)
                Group {
                    if let id = store.selectedJob { JobDetailView(store: store, id: id).id(id) }
                    else if let id = store.selectedLead { LeadPanelView(store: store, id: id).id("lead:\(id)") }
                    else if let id = store.selectedSession { SessionDetailView(store: store, id: id).id("session:\(id)") }
                }
                    .frame(width: WorkspaceStyle.panelWidth(store.panelWidth, page: pageWidth)).background(WorkspaceStyle.surface, in: shape)
                    .environment(\.rowBackdrop, WorkspaceStyle.surface)
                    .clipShape(shape)
                    .overlay { if contrast == .increased { shape.strokeBorder(Palette.contrastStroke) } }
                    .overlay(alignment: .leading) { PanelResizeHandle(store: store, page: pageWidth) }
                    .shadow(color: Palette.panelShadow, radius: WorkspaceStyle.panelShadowRadius, x: WorkspaceStyle.panelShadowOffset.width, y: WorkspaceStyle.panelShadowOffset.height)
                    .padding(.trailing, WorkspaceStyle.windowInset).padding(.bottom, WorkspaceStyle.windowInset)
                    .transition(reduceMotion ? .opacity : .move(edge: .trailing).combined(with: .opacity))
                    .zIndex(1)
            }
        }
        .animation(Motion.reduced(Motion.panel, reduceMotion), value: store.detailOpen)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { pageWidth = $0 }
    }
    /// The content width from which cards pair up, so each column still fits a mission's header.
    private nonisolated static let twoColumnWidth: CGFloat = 1000
    /// The heading's copy and summary side by side: below these the summary moves under the title.
    private static let headingCopyWidth: CGFloat = 340
    private static let summaryWidth: ClosedRange<CGFloat> = 430...500
    /// Arranges cards in two independent columns on a wide page, so a card that grows only shifts cards below
    /// it in that column. Cards alternate left and right in order rather than filling the shorter column, which
    /// would move cards across whenever one opens or closes. `left` and `right` end their respective columns
    /// regardless of the count above, and come last, in that order, in a single column. When all cards belong
    /// to one column, they take the full width.
    ///
    /// Each card stays a single view inside `Columns`, so changing column or width moves it as itself and keeps
    /// its state. `Columns` builds every card at once, which is why History pages its missions.
    private func masonry<Card: View>(_ tiles: [Tile], left: Tile?, right: Tile?, @ViewBuilder card: @escaping (Tile) -> Card) -> some View {
        let all = tiles + [left, right].compactMap { $0 }
        let second = Set(stride(from: 1, to: tiles.count, by: 2).map { tiles[$0].id } + [right].compactMap { $0?.id })
        // A lone column keeps the full width.
        let paired = wide && !second.isEmpty && second.count < all.count
        return Columns(count: paired ? 2 : 1, spacing: WorkspaceStyle.cardGap) {
            ForEach(all) { tile in
                card(tile).layoutValue(key: Columns.Column.self, value: second.contains(tile.id) ? 1 : 0).transition(.card)
            }
        }
    }
    private var title: String {
        if !store.project.isEmpty { return projectName(store.project, among: store.projects) }
        return ["needs": String(localized: "Needs You"), "activity": String(localized: "Activity"), "history": String(localized: "History")][store.selection ?? ""] ?? String(localized: "Overview")
    }
    private func matches(_ text: String) -> Bool { store.search.isEmpty || text.localizedCaseInsensitiveContains(store.search) }
    private var connectionBanner: some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.l) {
            Label(store.connectionMessage, systemImage: "wifi.exclamationmark").font(Typeface.callout).textSelection(.enabled)
            Spacer()
            Button("Retry") { store.start() }.pillButton()
        }.padding(WorkspaceStyle.bannerPadding).background(Palette.attention(Palette.warning), in: RoundedRectangle(cornerRadius: WorkspaceStyle.cardRadius))
    }
    /// Requests waiting on the user, opening Needs You: a compact banner, whether it runs across the page or sits in
    /// Overview's heading.
    private func attentionBanner(pending: Int) -> some View {
        Button { store.selection = "needs"; store.search = "" } label: {
            HStack {
                Image(systemName: "bell.badge.fill").foregroundStyle(Palette.warning)
                Text(pending == 1 ? String(localized: "1 request needs your attention") : String(localized: "\(pending) requests need your attention"))
                    .font(Typeface.calloutStrong)
                Spacer()
                // Its own key: "Review" alone is a mission stop's name, 리뷰 in Korean, and here it means going to look.
                Text(String(localized: "Review requests", defaultValue: "Review")).font(Typeface.caption)
                Image(systemName: "chevron.right").font(Typeface.micro)
            }
            .padding(.vertical, Space.ml).padding(.horizontal, Space.l).contentShape(Rectangle())
        }.buttonStyle(.plain).glassEffect(.regular, in: .rect(cornerRadius: WorkspaceStyle.rowRadius))
    }
    private func heading(pending: Int) -> some View {
        // Only Overview, of all projects or of one: on the other pages the banner runs across the page under the heading.
        let review = overview ? pending : 0
        return ViewThatFits(in: .horizontal) {
            if overview {
                HStack(alignment: .top, spacing: Space.x5l) {
                    // A fixed ideal width keeps a long project path from forcing the stacked layout;
                    // the path truncates instead. The column is as tall as the summary card, so the banner
                    // at its foot ends where the card does.
                    headingCopy(review: review, fills: false)
                        .frame(minWidth: Self.headingCopyWidth, idealWidth: Self.headingCopyWidth, maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        // Align the title's cap height, not its line box, with the top of the summary card.
                        .alignmentGuide(.top) { $0[.firstTextBaseline] - Typeface.pageTitleCapHeight }
                    WorkspaceSummary(store: store).frame(minWidth: max(Self.summaryWidth.lowerBound, WorkspaceSummary.minimumWidth), maxWidth: max(Self.summaryWidth.upperBound, WorkspaceSummary.minimumWidth))
                }
                // The row is as tall as its taller side, and the other side is given that height.
                .fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: Space.x3l) {
                headingCopy(review: review, fills: true)
                if overview { WorkspaceSummary(store: store) }
            }
        }.padding(.top, Space.s).padding(.bottom, Space.s)
    }
    /// The title and, with requests waiting, the banner. Beside the summary card the banner is at most
    /// `headingCopyWidth` wide and sits at the column's foot, level with the card's; once the two stack (`fills`) it
    /// follows the title across the page.
    private func headingCopy(review: Int, fills: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            WorkspaceHeading(title: title, subtitle: store.project.isEmpty ? nil : store.project)
            if review > 0 {
                if fills { Spacer().frame(height: Space.xxl) } else { Spacer(minLength: Space.xxl) }
                attentionBanner(pending: review).frame(maxWidth: fills ? .infinity : Self.headingCopyWidth).transition(.card)
            }
        }
    }
    @ViewBuilder private var workspace: some View {
        if overview && store.search.isEmpty {
            // The page already puts cardGap between its items; the rest makes up a section's gap.
            AgentOverview(store: store).padding(.bottom, WorkspaceStyle.sectionGap - WorkspaceStyle.cardGap)
            if store.connected && !store.project.isEmpty {
                IssueSuggestions(store: store, project: store.project).padding(.bottom, WorkspaceStyle.sectionGap - WorkspaceStyle.cardGap)
            }
        }
        // Lists are derived once per body: these filters ran per mission before and dominated redraw cost.
        let history = store.selection == "history"
        let inScope = store.state.jobs.filter { store.project.isEmpty || $0.projectPath == store.project }
        let jobs = store.search.isEmpty ? inScope : inScope.filter { matches("\($0.title) \($0.phase) \($0.projectPath) \($0.agent)") }
        let matchedByMission = Dictionary(grouping: jobs.filter { $0.mission != nil }) { $0.mission! }
        let allByMission = store.search.isEmpty ? matchedByMission : Dictionary(grouping: inScope.filter { $0.mission != nil }) { $0.mission! }
        let scopedMissions = store.state.missions.filter { mission in
            (store.project.isEmpty || mission.root == store.project) && (matches(mission.title) || matchedByMission[mission.id] != nil)
        }.sorted { $0.createdAt > $1.createdAt }
        // A mission found by its title shows all of its jobs; one found through its jobs shows only the matches.
        let missionJobs: (Mission) -> [Job] = { mission in
            (store.search.isEmpty || !matches(mission.title) ? matchedByMission[mission.id] : allByMission[mission.id]) ?? []
        }
        let finished = scopedMissions.filter { $0.state != "active" }
        let shownMissions = history ? Array(finished.prefix(historyShown)) : scopedMissions.filter { $0.state == "active" }
        let recent = history ? [] : Array(finished.prefix(2))
        // Jobs of a recent mission already appear inside its panel, and those of a History mission not shown yet
        // wait with it.
        let panelIDs = Set(((history ? finished : shownMissions) + recent).map(\.id))
        let loose = jobs.filter { !panelIDs.contains($0.mission ?? "") && (history ? !$0.isActive : $0.isActive) }.sorted { $0.createdAt > $1.createdAt }
        let recentJobs = history ? [] : Array(jobs.filter { !$0.isActive && $0.mission == nil }.sorted { ($0.endedAt ?? 0) > ($1.endedAt ?? 0) }.prefix(4))
        let leads = history ? [] : store.state.looseLeads(now: store.search.isEmpty ? store.now : nil).filter { (store.project.isEmpty || $0.projectPath == store.project) && matches($0.title) }
        let sessions = history ? [] : store.state.ownSessions.filter { (store.project.isEmpty || $0.projectPath == store.project) && matches($0.title) }
        let tiles: [Tile] = leads.map(Tile.lead) + shownMissions.map(Tile.mission) + (loose.isEmpty ? [] : [.loose]) + recent.map(Tile.mission)
        let emptyHistory = history && shownMissions.isEmpty && loose.isEmpty
        let emptyWorkspace = !history && jobs.isEmpty && scopedMissions.isEmpty && leads.isEmpty && sessions.isEmpty
        // The empty state lies over the cards' place, as on Needs You, so the last card leaves where it is.
        ZStack(alignment: .top) {
            masonry(tiles, left: recentJobs.isEmpty ? nil : .finished, right: sessions.isEmpty ? nil : .sessions) { tile in
                switch tile {
                case .lead(let lead): LeadCard(store: store, lead: lead)
                case .mission(let mission):
                    MissionPanel(store: store, mission: mission, jobs: missionJobs(mission))
                case .loose:
                    ContentPanel(title: history ? String(localized: "Jobs") : String(localized: "Other jobs"), symbol: "rectangle.stack") {
                        VStack(spacing: WorkspaceStyle.rowGap) { ForEach(loose) { job in JobRow(job: job, selected: store.selectedJob == job.id, first: job.id == loose.first?.id, store: store) { store.toggleJob(job.id) }.transition(.card) } }.rowListEnd()
                    }
                case .finished:
                    ContentPanel(title: String(localized: "Recently finished"), symbol: "checkmark.circle") {
                        VStack(spacing: WorkspaceStyle.rowGap) { ForEach(recentJobs) { job in JobRow(job: job, selected: store.selectedJob == job.id, first: job.id == recentJobs.first?.id, store: store) { store.toggleJob(job.id) }.transition(.card) } }.rowListEnd()
                    }
                case .sessions:
                    ContentPanel(title: String(localized: "Lead sessions"), symbol: "bubble.left.and.bubble.right") {
                        VStack(spacing: WorkspaceStyle.rowGap) { ForEach(sessions) { session in SessionRow(session: session, selected: store.selectedSession == session.id, first: session.id == sessions.first?.id, store: store) { store.toggleSession(session.id) }.transition(.card) } }.rowListEnd()
                    }
                }
            }
            if emptyHistory || emptyWorkspace {
                EmptyState(title: store.search.isEmpty ? (emptyHistory ? String(localized: "No completed work yet") : String(localized: "Ready when you are")) : String(localized: "No matching work"),
                           symbol: store.search.isEmpty ? "square.stack.3d.up" : "magnifyingglass",
                           detail: store.search.isEmpty && composes ? String(localized: "Give the crew a task below, or run /crew:run in Claude Code or $crew:run in Codex.") : nil).transition(.card)
            }
        }
        if history && finished.count > historyShown {
            Button("Show More", systemImage: "chevron.down") {
                withAnimation(Motion.reduced(Motion.reflow, reduceMotion)) { historyShown += Self.historyPage }
            }.pillButton().frame(maxWidth: .infinity).transition(.card)
        }
    }
    private var activity: some View {
        let events = store.scopedEvents.filter { matches("\($0.detail) \($0.agent)") }
        // The page heading already names this list.
        return ContentPanel(title: nil) {
            if events.isEmpty { Text(store.search.isEmpty ? String(localized: "No activity yet.") : String(localized: "No matching activity.")).foregroundStyle(.secondary) }
            EventList(events: events) { store.openJob($0) }
        }
        // On the panel rather than the list, so the panel grows with the rows instead of snapping to its new height.
        .animation(Motion.reduced(Motion.reflow, reduceMotion), value: events.last?.id)
    }
}

struct AgentOverview: View {
    var store: CrewStore
    var compact = false
    private var agents: [String] { ["claude"] + ["codex", "antigravity"].filter { store.state.agents[$0] != nil } }
    var body: some View {
        VStack(alignment: .leading, spacing: Space.l) {
            Text("Agents").font(Typeface.section).padding(.leading, WorkspaceStyle.titleInset)
            if compact { compactAgents }
            else {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: WorkspaceStyle.cardGap) {
                        ForEach(agents, id: \.self) { agent in AgentCard(store: store, agent: agent).transition(.card) }
                    }.fixedSize(horizontal: false, vertical: true)
                    compactAgents
                }
            }
        }
    }
    private var compactAgents: some View {
        VStack(spacing: 0) {
            ForEach(agents, id: \.self) { agent in
                // Usage sits further from the agent's row than its own label from its bar, as on the cards.
                VStack(alignment: .leading, spacing: Space.l) {
                    HStack(spacing: Space.ml) {
                        AgentMark(agent: agent, size: MarkSize.list)
                        Text(agentName(agent)).font(Typeface.cardTitle).fixedSize()
                        Spacer(minLength: WorkspaceStyle.rowSpacer)
                        let activity = AgentActivity(store: store, agent: agent)
                        let count = activity.open + activity.jobs
                        // Beside jobs, idle must say sessions, as on the card.
                        let idle = activity.jobs == 0 ? String(localized: "\(activity.idle) idle")
                            : activity.idle == 1 ? String(localized: "1 idle session") : String(localized: "\(activity.idle) idle sessions")
                        let summary = [count > 0 ? String(localized: "\(count) active") : nil, activity.idle > 0 ? idle : nil].compactMap { $0 }
                        if !summary.isEmpty { Text(summary.joined(separator: " · ")).font(Typeface.caption).foregroundStyle(.secondary) }
                        StatusBadge(state: activity.mark, title: activity.title)
                    }
                    if let usage = store.usage, usage.source != "none" { AgentUsageView(store: store, agent: agent) }
                }.padding(.horizontal, WorkspaceStyle.cardPadding + WorkspaceStyle.rowTitleInset).padding(.vertical, Space.l)
                if agent != agents.last {
                    Divider().padding(.leading, WorkspaceStyle.cardPadding + WorkspaceStyle.rowTitleInset + MarkSize.list + Space.ml)
                        .padding(.trailing, WorkspaceStyle.cardPadding + WorkspaceStyle.rowTitleInset)
                }
            }
        }
        // With the rows' own padding, `cardPadding` above the first row and below the last.
        .padding(.vertical, WorkspaceStyle.cardPadding - Space.l)
        .card(padding: 0)
    }
}

/// What an agent has open in this scope: its lead sessions, working or between turns, and its jobs (as the board's agentActivity).
@MainActor private struct AgentActivity {
    var open = 0, idle = 0, jobs = 0
    var mark = "idle"
    var title = ""
    init(store: CrewStore, agent: String) {
        let scoped = { (path: String) in store.project.isEmpty || path == store.project }
        let sessions = store.state.ownSessions.filter { $0.agent == agent && scoped($0.projectPath) }
        // An idle app lead is left out, since it stays on record long after its work.
        let leads = (store.state.leads ?? []).filter { $0.host == agent && $0.isOpen && scoped($0.projectPath) }
        let active = sessions.filter { $0.state != "idle" }
        let jobs = store.state.jobs.filter { $0.agent == agent && $0.isActive && scoped($0.projectPath) }
        open = active.count + leads.count; idle = sessions.count - active.count; self.jobs = jobs.count
        mark = active.contains { $0.state == "waiting" } || leads.contains { $0.state == "waiting" } || jobs.contains(where: \.waitsOnUser) ? "waiting"
            : active.contains { $0.stalled } || jobs.contains { $0.stalled } ? "stalled"
            : open + self.jobs > 0 ? "working" : "idle"
        title = mark == "waiting" ? String(localized: "Needs you") : mark == "stalled" ? String(localized: "May be stuck") : mark == "working" ? String(localized: "Working")
            : store.state.agents[agent]?.enabled == false ? String(localized: "Disabled") : String(localized: "Ready")
    }
    /// Sessions and jobs apart, then idle sessions; nil with nothing open.
    var line: String? {
        let parts = [
            open > 0 ? (open == 1 ? String(localized: "1 active session") : String(localized: "\(open) active sessions")) : nil,
            jobs > 0 ? (jobs == 1 ? String(localized: "1 active job") : String(localized: "\(jobs) active jobs")) : nil,
            // Beside active sessions alone "idle" is clear; beside jobs it must say sessions.
            idle > 0 ? (open > 0 && jobs == 0 ? String(localized: "\(idle) idle") : idle == 1 ? String(localized: "1 idle session") : String(localized: "\(idle) idle sessions")) : nil,
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

private struct AgentCard: View {
    var store: CrewStore
    var agent: String
    var body: some View {
        let activity = AgentActivity(store: store, agent: agent)
        VStack(alignment: .leading, spacing: Space.xl) {
            // The status keeps to the card's top padding; the mark sits on the middle of the name and its work together.
            HStack(alignment: .top, spacing: Space.ml) {
                HStack(alignment: .center, spacing: Space.ml) {
                    AgentMark(agent: agent, size: MarkSize.card)
                    VStack(alignment: .leading, spacing: Space.xxs) {
                        Text(agentName(agent)).font(Typeface.cardTitle).fixedSize()
                        // What the agent has open, left out with nothing open rather than saying so. It truncates and
                        // claims no width of its own, so the name and status set the card's minimum and the cards
                        // give way to the list only when those no longer fit.
                        if let line = activity.line {
                            Text(line).font(Typeface.caption).monospacedDigit().foregroundStyle(.secondary).fadeTruncated()
                        }
                    }
                }
                Spacer(minLength: Space.m)
                StatusBadge(state: activity.mark, title: activity.title)
            }
            if store.usage == nil || store.usage?.source == "none" { AgentUsageView(store: store, agent: agent) }
            // Cards in a row share a height; usage sits at the bottom, so one bar lines up with the last of two.
            if let usage = store.usage, usage.source != "none" {
                // Set apart from the activity line above, which is about the work, not the account.
                AgentUsageView(store: store, agent: agent).padding(.top, Space.m).frame(maxHeight: .infinity, alignment: .bottom)
            }
        }.padding(.leading, WorkspaceStyle.rowTitleInset).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).card()
    }
}

struct MissionPanel: View {
    @Bindable var store: CrewStore
    let mission: Mission
    let jobs: [Job]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    /// Ties the track's segments to the folded card's steps, so folding shrinks one into the other.
    @Namespace private var steps
    private var expanded: Bool { store.isExpanded(mission) }
    /// Missions from before the daemon recorded their lead fall back to their session while it is still known.
    private var leadAgent: String? { mission.lead ?? store.state.claude.first { $0.id == mission.owner }?.agent }
    /// The lead when Crew runs it: its row opens its conversation.
    private var appLead: AppLead? { store.state.lead(ofSession: mission.owner) }
    /// What the card says beyond its stops, or nil while the mission simply runs: the track already shows that.
    private var attention: (state: String, title: String)? {
        switch mission.state {
        case "active":
            if let appLead, appLead.status == "waiting" || appLead.status == "failed" { return (appLead.status, appLead.statusTitle) }
            if jobs.contains(where: \.waitsOnUser) || store.state.leadRow(for: mission)?.waitingFor != nil { return ("waiting", String(localized: "Needs you")) }
            if jobs.contains(where: { $0.isActive && $0.stalled }) { return ("stalled", String(localized: "May be stuck")) }
            return nil
        default: return (mission.state, localizedCrewLabel(mission.state.capitalized))
        }
    }
    var body: some View {
        let appLead = appLead
        let attention = attention
        let waiting = mission.state == "active" && attention?.state == "waiting"
        let pulls = (store.state.pulls ?? []).filter { $0.mission == mission.id }
        VStack(alignment: .leading, spacing: Space.xl) {
            header(attention: attention, waiting: waiting)
                // The head opens and closes the card; its menu keeps its own click.
                .contentShape(Rectangle())
                .onTapGesture { toggle() }
            if expanded {
                MissionTrack(mission: mission, waiting: waiting, namespace: steps, stopTravels: attention == nil).padding(.top, Space.xs)
                VStack(alignment: .leading, spacing: Space.xl) {
                    ForEach(Array((mission.notes ?? []).enumerated()), id: \.offset) { _, note in
                        Text(note.text).font(Typeface.callout).textSelection(.enabled).padding(.leading, WorkspaceStyle.rowTitleInset)
                    }
                    rows(appLead: appLead)
                    if finished { Text("Looks finished").font(Typeface.caption).foregroundStyle(.secondary).padding(.leading, WorkspaceStyle.rowTitleInset) }
                    outcome
                }
                .transition(reduceMotion ? .opacity : .asymmetric(
                    // In after the card has started to open; out quickly, before the card closes over it.
                    insertion: .modifier(active: Reveal(shown: false), identity: Reveal(shown: true)).animation(Motion.enter),
                    removal: .modifier(active: Reveal(shown: false), identity: Reveal(shown: true)).animation(Motion.leave)))
            }
            ActionMessage(state: store.actions[mission.actionKey]).padding(.leading, WorkspaceStyle.rowTitleInset)
            if expanded {
                // A band across the card's foot, below a hairline that runs to the card's edges: pull requests on the
                // left, the mission's facts on the right. The negative padding runs the hairline out over the card's
                // side padding; the card's own bottom padding keeps the band as far from its bottom as from its sides.
                HStack(alignment: .center, spacing: Space.m) {
                    if !pulls.isEmpty {
                        ActionRow(spacing: Space.s, leading: true) {
                            ForEach(pulls) { MissionPullChip(pull: $0, now: store.now) }
                        }
                    }
                    Spacer(minLength: WorkspaceStyle.rowSpacer)
                    facts
                }
                .padding(.horizontal, WorkspaceStyle.cardPadding).padding(.vertical, Space.m)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay(alignment: .top) { Rectangle().fill(WorkspaceStyle.hairline).frame(height: 1) }
                .padding(.horizontal, -WorkspaceStyle.cardPadding)
                // A slim foot: its own padding replaces the card's bottom padding, so it sits centered in the band.
                .padding(.bottom, -WorkspaceStyle.cardPadding)
                .transition(.opacity)
            }
        }
        .card()
        // Closing, the contents fade while the card shrinks; they must not spill over the card below.
        .clipShape(RoundedRectangle(cornerRadius: WorkspaceStyle.cardRadius))
        // Closed, the whole card opens it. Open, only the head closes it, so text inside stays selectable
        // and the rows keep their clicks.
        .contentShape(RoundedRectangle(cornerRadius: WorkspaceStyle.cardRadius))
        .gesture(TapGesture().onEnded { toggle() }, including: expanded ? .subviews : .all)
        .contextMenu { menuItems }
    }
    /// Open: the lead's mark, the title, a status badge only when there is more to say than the track does, and
    /// the menu. Folded: one line, the track shrunk to steps beside the title.
    private func header(attention: (state: String, title: String)?, waiting: Bool) -> some View {
        HStack(alignment: .center, spacing: Space.m) {
            // The header starts as far in as the rows below, which take the same inset beside their marks.
            // A little further from the title than the header's other parts are from each other.
            if let leadAgent { AgentMark(agent: leadAgent, size: MarkSize.list).padding(.leading, WorkspaceStyle.rowTitleInset).padding(.trailing, Space.xxs) }
            // A button, so the keyboard and VoiceOver can open and close the card as a click does.
            Button { toggle() } label: {
                // One line, so cards side by side keep the same height whatever their titles.
                Text(mission.title).font(Typeface.title).foregroundStyle(.primary).fadeTruncated()
            }
            .buttonStyle(.plain).help(mission.title)
            .accessibilityValue(expanded ? String(localized: "Expanded") : String(localized: "Collapsed"))
            .padding(.leading, leadAgent == nil ? WorkspaceStyle.rowTitleInset : 0)
            Spacer(minLength: WorkspaceStyle.rowSpacer)
            if expanded {
                if let attention { StatusBadge(state: attention.state, title: attention.title).transition(.opacity) }
                if hasMenu { missionMenu.transition(.opacity) }
            } else {
                MissionSteps(mission: mission, waiting: waiting, namespace: steps)
                let label = Text(attention?.title ?? mission.stops[mission.step])
                    .font(Typeface.captionStrong).lineLimit(1).fixedSize()
                    .foregroundStyle(foldedColor(attention))
                if attention == nil {
                    // The current stop's name travels from under its segment to here.
                    label.matchedGeometryEffect(id: "stop", in: steps, properties: .position)
                } else {
                    label.transition(.opacity)
                }
                ElapsedText(store: store, start: mission.createdAt, end: mission.endedAt)
                    .font(Typeface.caption).monospacedDigit().foregroundStyle(.secondary)
                    .frame(minWidth: WorkspaceStyle.elapsedColumn, alignment: .trailing).transition(.opacity)
                Image(systemName: "chevron.right").font(Typeface.micro).foregroundStyle(.tertiary)
                    .accessibilityHidden(true).transition(.opacity)
            }
        }
        // As tall open, with its menu button, as folded, so the mark and title stay put as the card folds.
        .frame(minHeight: IconButton.diameter)
    }
    /// The lead, how long the mission has run, and its jobs, on the foot's right. As tall as a pull request's chip,
    /// so the band keeps one height with or without them.
    private var facts: some View {
        HStack(spacing: 0) {
            if let leadAgent { Text(agentName(leadAgent) + " · ") }
            ElapsedText(store: store, start: mission.createdAt, end: mission.endedAt)
            if !jobs.isEmpty { Text(" · " + (jobs.count == 1 ? String(localized: "1 job") : String(localized: "\(jobs.count) jobs"))) }
        }
        .font(Typeface.caption).monospacedDigit().foregroundStyle(.secondary).lineLimit(1).fixedSize()
        .padding(.vertical, Chip.symbolInsets.top).help(mission.root)
    }
    private func foldedColor(_ attention: (state: String, title: String)?) -> Color {
        guard let attention else { return mission.state == "active" ? Palette.accent.ink(scheme) : .secondary }
        let color = StatusStyle(state: attention.state).color
        return color == .secondary ? .secondary : color.ink(scheme)
    }
    /// The lead first, then the jobs in the order of their stops, each saying which stop it ran in.
    @ViewBuilder private func rows(appLead: AppLead?) -> some View {
        let leadRow = store.state.leadRow(for: mission)
        let ordered = jobs.enumerated().sorted { (mission.jobStep($0.element), $0.offset) < (mission.jobStep($1.element), $1.offset) }.map(\.element)
        let lead = mission.state == "active" ? appLead : nil
        if lead != nil || leadRow != nil || !ordered.isEmpty {
            VStack(spacing: WorkspaceStyle.rowGap) {
                if let lead {
                    AppLeadRow(lead: lead, selected: store.selectedLead == lead.id, first: true, store: store).transition(.card)
                } else if let leadRow {
                    SessionRow(session: leadRow, selected: store.selectedSession == leadRow.id, first: true, store: store) { store.toggleSession(leadRow.id) }.transition(.card)
                }
                ForEach(ordered) { job in
                    JobRow(job: job, selected: store.selectedJob == job.id, first: lead == nil && leadRow == nil && job.id == ordered.first?.id,
                           showsKind: false, stage: mission.stops[mission.jobStep(job)], store: store) { store.toggleJob(job.id) }.transition(.card)
                }
            }
            .rowListEnd()
        }
    }
    private var finished: Bool {
        appLead?.isOpen != true && mission.looksFinished(jobs: store.state.jobs, now: store.now, lead: store.state.claude.first { $0.id == mission.owner })
    }
    private var locked: Bool { !store.connected || store.actions[mission.actionKey]?.locked == true }
    /// A finished mission with nothing to tell or do would open an empty menu.
    private var hasMenu: Bool {
        mission.state != "done" || appLead != nil || mission.preset != nil || !(mission.tasks ?? []).isEmpty
            || jobs.contains { ($0.tokens ?? 0) > 0 } || store.project.isEmpty
    }
    private var missionMenu: some View {
        Menu { menuItems } label: {
            Image(systemName: "ellipsis").font(Symbol.control)
                .frame(width: Symbol.controlFrame, height: Symbol.controlFrame)
        }
        .menuStyle(.button).menuIndicator(.hidden).iconButton().fixedSize()
        .accessibilityLabel("Mission options").help("Mission options")
    }
    /// What the folded meta line no longer carries, then every action on the mission. An abandoned one can only be
    /// marked done; an active one can also be dropped, and sets the preset its new jobs take, while jobs already
    /// running keep theirs.
    @ViewBuilder private var menuItems: some View {
        let tokens = jobs.reduce(0) { $0 + ($1.tokens ?? 0) }
        let tasks = (mission.tasks ?? []).filter { $0.state != "dropped" }
        let facts = [
            [appLead.flatMap(store.state.modelName(of:)), mission.preset.map { localizedCrewLabel($0.rawValue.capitalized) }],
            [tokens > 0 ? String(localized: "\(tokens.formatted()) tokens") : nil,
             tasks.isEmpty ? nil : String(localized: "\(tasks.filter { $0.state == "done" }.count)/\(tasks.count) tasks"),
             store.project.isEmpty ? projectName(mission.root, among: store.projects) : nil],
        ].map { $0.compactMap { $0 }.joined(separator: " · ") }.filter { !$0.isEmpty }
        if !facts.isEmpty {
            Section { ForEach(facts, id: \.self) { Text($0) } }
        }
        if let appLead {
            Button("Open Conversation", systemImage: "bubble.left") { store.openLead(appLead.id) }
        }
        if mission.state != "done" {
            Section {
                Button("Mark Done", systemImage: "checkmark.circle") { Task { await store.markDone(mission) } }.disabled(locked)
                if mission.state == "active" {
                    Button("Stop Tracking", systemImage: "xmark.circle") { Task { await store.dismiss(mission) } }
                        .help("Stops tracking without marking done. Its jobs keep running.").disabled(locked)
                }
            }
        }
        if mission.state == "active" {
            Picker(selection: Binding(get: { mission.preset }, set: { preset in
                Task { await store.setPreset(preset, for: mission) }
            })) {
                Text("Default").tag(nil as PresetName?)
                ForEach(PresetName.allCases, id: \.self) { preset in
                    Text(localizedCrewLabel(preset.rawValue.capitalized)).tag(Optional(preset))
                }
            } label: { Label("Model Preset", systemImage: "slider.horizontal.3") }
            .pickerStyle(.menu).disabled(locked)
        }
    }
    @ViewBuilder private var outcome: some View {
        if !mission.outcome.isEmpty {
            let outcome = switch mission.outcome {
            case "Dismissed in Crew.": String(localized: "Dismissed in Crew.")
            case "Marked done in Crew.": String(localized: "Marked done in Crew.")
            default: mission.outcome
            }
            Text(outcome).font(Typeface.callout).textSelection(.enabled).padding(.leading, WorkspaceStyle.rowTitleInset)
        }
        // The lead's wrap-up of finished work: what changed, what was verified, what is left for the user. Folded until
        // asked for: with several finished cards open, each wrap-up in full buries the cards themselves.
        if mission.state == "done", let summary = mission.summary, !summary.isEmpty {
            let shown = store.summaryExpanded[mission.id] ?? false
            VStack(alignment: .leading, spacing: Space.m) {
                foldLabel(String(localized: "Wrap-up"), open: shown) { store.summaryExpanded[mission.id] = !shown }
                if shown {
                    // A group, as in the board: a label on the text itself would be read in place of the summary.
                    ReportText(report: summary).padding(.leading, WorkspaceStyle.rowTitleInset)
                        .accessibilityElement(children: .contain).accessibilityLabel(String(localized: "Wrap-up"))
                }
            }
        }
    }
    /// Animated from here rather than inside the card, so the cards below move with it instead of jumping.
    private func toggle() {
        withAnimation(Motion.reduced(Motion.expand, reduceMotion)) { store.missionExpanded[mission.id] = !expanded }
    }
    /// A label that folds what is under it, a finished mission's wrap-up: its name and a chevron.
    private func foldLabel(_ title: String, open: Bool, toggle: @escaping () -> Void) -> some View {
        Button {
            withAnimation(Motion.reduced(Motion.expand, reduceMotion)) { toggle() }
        } label: {
            HStack(spacing: Space.s) {
                Text(title).font(Typeface.chip).foregroundStyle(.secondary)
                Image(systemName: "chevron.down").font(Symbol.badge).foregroundStyle(.secondary)
                    .rotationEffect(.degrees(open ? 0 : -90)).offset(x: open ? 0 : Symbol.chevronNudge)
                    .accessibilityHidden(true)
            }
            .padding(.leading, WorkspaceStyle.rowTitleInset).padding(.vertical, Space.xs).padding(.trailing, Space.l)
            .contentShape(Rectangle())
        }
        .buttonStyle(WorkspacePressStyle())
        // The padding widens the target only; the label stays where the outcome's text starts.
        .padding(.vertical, -Space.xs)
        .accessibilityValue(open ? String(localized: "Expanded") : String(localized: "Collapsed"))
        .accessibilityAddTraits(.isHeader)
    }
}

/// What an app lead last said or is doing, or first what it asks of the user.
private struct LeadLine: View {
    let lead: AppLead
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.s) {
            Text("Lead").foregroundStyle(.secondary)
            Text(lead.line).lineLimit(1)
        }
        .font(Typeface.callout).frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, WorkspaceStyle.rowTitleInset).contentShape(Rectangle())
    }
}

/// An app lead with no open mission, such as one that has just started or answers a question.
private struct LeadCard: View {
    var store: CrewStore
    let lead: AppLead
    var body: some View {
        Button { store.toggleLead(lead.id) } label: {
            VStack(alignment: .leading, spacing: Space.xl) {
                HStack(alignment: .center, spacing: Space.m) {
                    AgentMark(agent: lead.host, size: MarkSize.list).padding(.leading, WorkspaceStyle.rowTitleInset)
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Text(lead.title).font(Typeface.title).fadeTruncated().help(lead.title)
                        HStack(spacing: 0) {
                            Text([String(localized: "Led by \(agentName(lead.host))"), store.state.modelName(of: lead),
                                  store.project.isEmpty ? projectName(lead.projectPath, among: store.projects) : nil].compactMap { $0 }.joined(separator: " · ") + " · ")
                            ElapsedText(store: store, start: lead.startedAt, end: lead.state == "idle" ? lead.activeAt : nil)
                        }.font(Typeface.caption).monospacedDigit().foregroundStyle(.secondary).fadeTruncated().help(lead.root)
                    }
                    Spacer(minLength: WorkspaceStyle.rowSpacer)
                    StatusBadge(state: lead.status, title: lead.statusTitle)
                }
                if !lead.line.isEmpty { LeadLine(lead: lead) }
            }
            .card().contentShape(RoundedRectangle(cornerRadius: WorkspaceStyle.cardRadius))
        }
        .buttonStyle(WorkspacePressStyle())
        .accessibilityAddTraits(store.selectedLead == lead.id ? .isSelected : [])
    }
}

/// A pull request in a mission's foot: its number, and its most urgent status in that status's color, with a count of
/// the others the lead must act on. As tall as the foot's facts, and drawn as plainly; only hovering gives it a fill.
/// It opens the pull request.
private struct MissionPullChip: View {
    let pull: MissionPull
    let now: Double
    @State private var hovering = false
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let statuses = pull.statuses
        let stale = pull.isStale(now: now)
        // A failed read leaves the last statuses in doubt, so the chip names the failure in their place.
        let unread = stale && pull.error != nil
        let word = unread ? String(localized: "Could not be read") : statuses.first?.localizedWord
        let more = unread ? 0 : statuses.dropFirst().filter(\.needsLead).count
        let checked = elapsed(now - pull.checkedAt)
        let details = ([pull.title] + statuses.map(\.localizedWord) + (unread ? [String(localized: "Could not be read")] : []) + (stale ? [String(localized: "Checked \(checked) ago")] : []))
            .filter { !$0.isEmpty }.joined(separator: " · ")
        // Stale statuses keep their words but lose their color.
        let tone = StatusStyle(state: stale ? "" : statuses.first?.tone ?? "").color
        let ink = tone == .secondary ? Color.secondary : tone.ink(scheme)
        Link(destination: pull.url) {
            HStack(spacing: Space.xs) {
                Image(systemName: pull.state == "merged" ? "arrow.triangle.merge" : pull.state == "closed" ? "xmark.circle" : "arrow.triangle.pull")
                    .foregroundStyle(ink)
                Text("#\(pull.number)").foregroundStyle(.secondary)
                if let word { Text(word).font(Typeface.captionStrong).foregroundStyle(ink) }
                if more > 0 { Text("+\(more)").foregroundStyle(.secondary) }
                if stale {
                    Image(systemName: "clock")
                    Text(checked)
                }
            }
            .font(Typeface.caption).monospacedDigit().foregroundStyle(.secondary).lineLimit(1).fixedSize()
            // The foot's facts take the same height, so the band keeps it with or without pull requests.
            .padding(.vertical, Chip.symbolInsets.top).padding(.horizontal, Space.s)
            .background(hovering ? WorkspaceStyle.rowFill : .clear, in: RoundedRectangle(cornerRadius: Chip.squareRadius, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: Chip.squareRadius, style: .continuous))
        }
        .buttonStyle(.plain)
        // Its text starts on the card's line, as the rows' marks do; the fill reaches past it only on hover.
        .padding(.leading, WorkspaceStyle.rowTitleInset - Space.s)
        .onHover { hovering = $0 }
        .help(details)
        .accessibilityLabel("Pull request \(pull.repo) #\(pull.number)\(details.isEmpty ? "" : ": \(details)")")
    }
}

/// How a mission's contents enter and leave: a short drift down out of a soft blur, never a plain cut.
private struct Reveal: ViewModifier {
    var shown: Bool
    func body(content: Content) -> some View {
        content.opacity(shown ? 1 : 0).blur(radius: shown ? 0 : 6).offset(y: shown ? 0 : -10)
    }
}

struct NeedsYouView: View {
    @Bindable var store: CrewStore
    /// Whether the page is wide enough for two columns, as the overview's missions pair up.
    var wide: Bool
    private func matches(_ text: String) -> Bool { store.search.isEmpty || text.localizedCaseInsensitiveContains(store.search) }
    private var jobs: [Job] { store.scopedWaitingJobs.filter { matches("\($0.title) \($0.projectPath) \($0.agent) \($0.waiting?.reason ?? "")") } }
    private var sessions: [ClaudeSession] { store.scopedWaitingSessions.filter { matches("\($0.title) \($0.projectPath) \(agentName($0.agent)) \($0.waitingFor ?? "")") } }
    private var asks: [Request] {
        store.scopedWaitingLeads.filter { matches("\($0.title) \($0.projectPath) \(agentName($0.host)) \($0.approvals.map(\.detail).joined(separator: " "))") }
            .flatMap { lead in lead.approvals.map { .lead(lead, $0) } }
    }
    /// A job's, a session's or an app lead's request, so they sort together.
    private enum Request: Identifiable {
        case job(Job), session(ClaudeSession), lead(AppLead, LeadApproval)
        var id: String {
            switch self {
            case .job(let job): "job:\(job.id)"
            case .session(let session): "session:\(session.id)"
            case .lead(let lead, let approval): "\(lead.id):\(approval.id)"
            }
        }
        /// A session from a daemon that predates `waitingSince` sorts by its last activity.
        var since: Double {
            switch self {
            case .job(let job): job.waiting?.since ?? job.activeAt
            case .session(let session): session.waitingSince ?? session.activeAt
            case .lead(_, let approval): approval.at
            }
        }
    }
    var body: some View {
        // Jobs and sessions together, the most recent request first, as on the board.
        let requests = (jobs.map(Request.job) + sessions.map(Request.session) + asks).sorted { $0.since > $1.since }
        // Overlay the empty state on the grid instead of stacking it above, so the last leaving card and first
        // arriving card stay in place rather than shifting by the empty state's height.
        ZStack(alignment: .top) {
            // Laid out as the overview's missions: cards alternate between two columns and keep their own height.
            Columns(count: wide && requests.count > 1 ? 2 : 1, spacing: WorkspaceStyle.cardGap) {
                ForEach(Array(requests.enumerated()), id: \.element.id) { index, request in
                    Group {
                        switch request {
                        case .job(let job): jobTile(job)
                        case .session(let session): sessionTile(session)
                        case .lead(let lead, let approval): leadTile(lead, approval)
                        }
                    }
                    .layoutValue(key: Columns.Column.self, value: index % 2)
                    .transition(.card)
                }
            }
            if store.scopedPendingCount == 0 {
                EmptyState(title: String(localized: "All caught up"), symbol: "checkmark.circle").transition(.card)
            } else if requests.isEmpty {
                EmptyState(title: String(localized: "No matching requests"), symbol: "magnifyingglass").transition(.card)
            }
        }
    }
    private func jobTile(_ job: Job) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            // The head and the card's empty space open the details; the answer's controls keep their clicks.
            requestHeader(agent: job.agent, title: job.title, project: job.projectPath, since: job.waiting?.since, open: { store.toggleJob(job.id) }) { EmptyView() }
                .contentShape(.rect).onTapGesture { store.toggleJob(job.id) }
            requestBody { AnswerView(store: store, job: job) }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(WorkspaceStyle.cardPadding)
        .background { Color.clear.contentShape(.rect).onTapGesture { store.toggleJob(job.id) } }
        .card(padding: 0)
        .accessibilityAction(named: "Show Details") { store.openJob(job.id) }
    }
    private func leadTile(_ lead: AppLead, _ approval: LeadApproval) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            requestHeader(agent: lead.host, title: lead.title, project: lead.projectPath, since: approval.at, open: { store.toggleLead(lead.id) }) { EmptyView() }
                .contentShape(.rect).onTapGesture { store.toggleLead(lead.id) }
            requestBody { LeadAskView(store: store, lead: lead, approval: approval) }
        }
        .frame(maxWidth: .infinity, alignment: .leading).card()
        .accessibilityAction(named: "Show Details") { store.openLead(lead.id) }
    }
    /// As on the web board: a lead session is answered in its own app, so its tile says so instead of offering a composer.
    private func sessionTile(_ session: ClaudeSession) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            requestHeader(agent: session.agent, title: session.title, project: session.projectPath, since: session.waitingSince, open: { store.toggleSession(session.id) }) { OpenInAgentButton(session: session) }
            requestBody {
                Text(session.waitingFor.map(withCode) ?? AttributedString(String(localized: "\(agentName(session.agent)) needs your input."))).font(Typeface.headline).lineSpacing(Space.xs).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading).padding(.leading, WorkspaceStyle.rowTitleInset)
                ClaudeAskView(session: session)
                if OpenInAgentButton.availableURL(for: session) == nil {
                    AnswerElsewhere(agent: session.agent)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading).card()
        // The whole tile opens the details, as a row does.
        .contentShape(.rect).onTapGesture { store.toggleSession(session.id) }
        .accessibilityAction(named: "Show Details") { store.openSession(session.id) }
    }
    /// A request tile's head, laid out as a mission card's: the agent's mark before the title and a meta line of who
    /// asks, from which project when every project is in view, and how long it has waited.
    private func requestHeader(agent: String, title: String, project: String, since: Double? = nil, open: @escaping () -> Void, @ViewBuilder trailing: () -> some View) -> some View {
        HStack(alignment: .center, spacing: Space.m) {
            AgentMark(agent: agent, size: MarkSize.list).padding(.leading, WorkspaceStyle.rowTitleInset)
            VStack(alignment: .leading, spacing: Space.xs) {
                // A button, so the details open from the keyboard too, as the board's title does; it reads as the title.
                Button(action: open) { Text(title).font(Typeface.title).foregroundStyle(.primary).fadeTruncated() }
                    .buttonStyle(.plain).help(title).accessibilityHint("Show Details")
                HStack(spacing: 0) {
                    Text(agentName(agent))
                    if store.project.isEmpty { Text(" · " + projectName(project, among: store.projects)) }
                    if let since {
                        Text(" · ")
                        ElapsedText(store: store, start: since, end: nil)
                    }
                }.font(Typeface.caption).monospacedDigit().foregroundStyle(.secondary).fadeTruncated().help(project)
            }
            Spacer(minLength: WorkspaceStyle.rowSpacer)
            trailing()
        }
    }
    /// A request tile's question and answers, below a hairline that runs to the card's edges, as a mission's pull requests are.
    private func requestBody(@ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: Space.xl) { content() }
            .padding(.horizontal, WorkspaceStyle.cardPadding).padding(.top, Space.xl)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .top) { Rectangle().fill(WorkspaceStyle.hairline).frame(height: 1) }
            .padding(.horizontal, -WorkspaceStyle.cardPadding)
            .padding(.top, WorkspaceStyle.cardPadding)
    }
}

/// Stacks its subviews in `count` columns of equal width, each in the column it names (`Column`), in the order
/// given. With one column, every subview stacks in it.
private struct Columns: Layout {
    struct Column: LayoutValueKey { static let defaultValue = 0 }
    var count: Int
    var spacing: CGFloat
    private func columnWidth(_ width: CGFloat) -> CGFloat { (width - spacing * CGFloat(count - 1)) / CGFloat(count) }
    /// Each subview's column and height at `width`, and the height of the tallest column.
    private func arrange(_ subviews: Subviews, width: CGFloat) -> (cards: [(column: Int, height: CGFloat)], height: CGFloat) {
        let proposal = ProposedViewSize(width: columnWidth(width), height: nil)
        var heights = [CGFloat](repeating: 0, count: count)
        let cards = subviews.map { subview in
            let column = min(subview[Column.self], count - 1), height = subview.sizeThatFits(proposal).height
            heights[column] += height + spacing
            return (column, height)
        }
        return (cards, max(0, (heights.max() ?? 0) - spacing))
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions().width
        return CGSize(width: width, height: arrange(subviews, width: width).height)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let width = columnWidth(bounds.width)
        var tops = [CGFloat](repeating: bounds.minY, count: count)
        for (subview, card) in zip(subviews, arrange(subviews, width: bounds.width).cards) {
            subview.place(at: CGPoint(x: bounds.minX + CGFloat(card.column) * (width + spacing), y: tops[card.column]),
                          proposal: ProposedViewSize(width: width, height: card.height))
            tops[card.column] += card.height + spacing
        }
    }
}

/// A card on the overview or history page.
private enum Tile: Identifiable {
    case lead(AppLead), mission(Mission), loose, finished, sessions
    var id: String {
        switch self {
        case .lead(let lead): lead.id
        case .mission(let mission): mission.id
        case .loose: "loose"
        case .finished: "finished"
        case .sessions: "sessions"
        }
    }
}

/// Projects live in a sidebar so a long list stays scannable; choosing one scopes every page to it.
struct ProjectSidebar: View {
    @Bindable var store: CrewStore
    var openSettings: () -> Void
    @Environment(AppUpdater.self) private var updater
    /// The project whose icon picker is open.
    @State private var choosingIcon: String?
    /// The project whose right-click menu is open.
    @State private var menuTarget: String?
    /// The fixed list's own height, measured, since a List does not size to its rows. Its top inset is the title bar's
    /// safe area, which lies outside the frame: counting it left that much empty space under the rows.
    @State private var fixedHeight: CGFloat?
    /// Which ends of the project list have rows scrolled past them, and so fade.
    @State private var fadedEdges = ScrollEdges(top: false, bottom: false)
    struct ScrollEdges: Equatable { var top: Bool; var bottom: Bool }
    var body: some View {
        let projects = store.projects
        // A project's pages show only its own requests, so the sidebar says which other projects have one, as the board's does.
        let waiting = Set(store.state.waitingProjectPaths)
        let working = Set(store.state.jobs.filter { $0.state == "running" }.map(\.projectPath) + store.state.claude.filter { $0.state == "working" }.map(\.projectPath)
            + (store.state.leads ?? []).filter(\.isBusy).map(\.projectPath))
        let selection = Binding<String?>(
            get: { store.project },
            set: { path in store.project = path ?? "" }
        )
        let pinned = store.pinnedProjects
        // Pinned projects leave the scrolling list, so each project is in one place and one row is selected.
        let rest = projects.filter { !pinned.contains($0) }
        VStack(spacing: 0) {
            // All Projects and the pinned projects stay put while the rest scroll; a list of their own keeps the
            // system's selected-row look.
            List(selection: selection) {
                Label("All Projects", systemImage: "square.stack").tag("")
                if !pinned.isEmpty {
                    Section("Pinned") { ForEach(pinned, id: \.self) { row($0, among: projects, waiting: waiting, working: working, pinned: true) } }
                }
            }
            .listStyle(.sidebar)
            .scrollDisabled(true)
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height + $0.contentInsets.bottom } action: { _, height in
                fixedHeight = height
            }
            .frame(height: fixedHeight)
            List(selection: selection) {
                if !rest.isEmpty {
                    Section("Projects") { ForEach(rest, id: \.self) { row($0, among: projects, waiting: waiting, working: working, pinned: false) } }
                }
            }
            .listStyle(.sidebar)
            // Rows fade out under All Projects or above Settings only while more of the list lies that way, so the
            // first and last rows rest unfaded at the list's ends.
            .onScrollGeometryChange(for: ScrollEdges.self) { geometry in
                let top = geometry.contentOffset.y + geometry.contentInsets.top
                let end = geometry.contentSize.height + geometry.contentInsets.top + geometry.contentInsets.bottom - geometry.containerSize.height
                return ScrollEdges(top: top > 1, bottom: top < end - 1)
            } action: { _, edges in
                withAnimation(Motion.fade) { fadedEdges = edges }
            }
            .mask {
                VStack(spacing: 0) {
                    LinearGradient(colors: [fadedEdges.top ? .clear : .black, .black], startPoint: .top, endPoint: .bottom).frame(height: WorkspaceStyle.sidebarFade)
                    Rectangle()
                    LinearGradient(colors: [.black, fadedEdges.bottom ? .clear : .black], startPoint: .top, endPoint: .bottom).frame(height: WorkspaceStyle.sidebarFade)
                }
            }
            VStack(spacing: Space.xs) {
                // A pin that was not saved, until the next one is tried: the row itself has nowhere to say so.
                if let error = store.pinError {
                    ErrorLabel(message: error).font(Typeface.caption).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, Space.ml).padding(.bottom, Space.xs)
                }
                // A downloaded update, ready to install with one click.
                if updater.phase == .ready || updater.phase == .installing {
                    Button(action: updater.onInstall) {
                        HStack(spacing: Space.s) {
                            Label(updateTitle, systemImage: "arrow.down.circle.fill")
                            Spacer(minLength: 0)
                            Text(updater.latest ?? "").font(Typeface.caption).monospacedDigit().foregroundStyle(.tint.secondary)
                        }
                        .font(Typeface.bodyStrong)
                        .padding(.horizontal, Space.ml).padding(.vertical, Space.m)
                        .background(Palette.chip(Palette.accent), in: RoundedRectangle(cornerRadius: RowMenu.radius, style: .continuous))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).foregroundStyle(.tint)
                    .disabled(updater.phase == .installing)
                    .help("Restart Crew to install version \(updater.latest ?? "")")
                }
                Button(action: openSettings) {
                    Label("Settings", systemImage: "gearshape").font(Typeface.bodyStrong)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, Space.ml).padding(.vertical, Space.m).contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundStyle(.secondary)
                .disabled(store.state.roles.isEmpty).help("Settings (⌘,)")
            }
            .padding(.horizontal, Space.ml).padding(.bottom, Space.ml)
        }
        .background(OverlayScrollers())
        .navigationSplitViewColumnWidth(min: WorkspaceStyle.sidebarWidth.min, ideal: WorkspaceStyle.sidebarWidth.ideal, max: WorkspaceStyle.sidebarWidth.max)
    }
    @ViewBuilder private func row(_ path: String, among projects: [String], waiting: Set<String>, working: Set<String>, pinned: Bool) -> some View {
        let name = projectName(path, among: projects)
        let pin = pinned ? String(localized: "Unpin Project") : String(localized: "Pin Project")
        let menu = RowMenu(items: [
            // A daemon that sends no project settings cannot store a pin or an icon either.
            store.state.projects != nil ? .init(title: pin) { Task { await store.setProjectPinned(path, !pinned) } } : nil,
            store.state.projects != nil ? .init(title: String(localized: "Change Icon…")) { choosingIcon = path } : nil,
            store.state.projects != nil ? .separator : nil,
            .init(title: String(localized: "Show in Finder")) { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) },
        ].compactMap { $0 }, open: Binding(get: { menuTarget == path }, set: { menuTarget = $0 ? path : nil }))
        ProjectRow(name: name, icon: ProjectIcons.symbol(store.state.projects?[path]?.icon), waiting: waiting.contains(path), working: working.contains(path))
            .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            .overlay(menu)
            // The row's insets lie outside the content, so the background catches right-clicks there too.
            .listRowBackground(ZStack {
                if menuTarget == path && store.project != path {
                    RoundedRectangle(cornerRadius: RowMenu.radius, style: .continuous).fill(Pill.fill).padding(.horizontal, RowMenu.inset)
                }
                menu
            })
            // VoiceOver's Show Menu does not reach the AppKit menu, so its items are offered as actions too.
            .accessibilityActions {
                if store.state.projects != nil {
                    Button(pin) { Task { await store.setProjectPinned(path, !pinned) } }
                    Button("Change Icon…") { choosingIcon = path }
                }
                Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
            }
            .tag(path).help(path)
            .popover(isPresented: Binding(get: { choosingIcon == path }, set: { if !$0 { choosingIcon = nil } }),
                     arrowEdge: .trailing) {
                ProjectIconPicker(store: store, path: path, name: name)
            }
    }
    private var updateTitle: String {
        // Kept short enough to fit on one line at the narrowest sidebar width; the tooltip says what happens.
        if updater.phase == .ready { return String(localized: "Update Now") }
        guard let jobs = updater.waiting else { return String(localized: "Updating…") }
        return jobs == 1 ? String(localized: "1 job left…") : jobs > 1 ? String(localized: "\(jobs) jobs left…") : String(localized: "Waiting…")
    }
}

extension View {
    /// Places an empty state in the middle of the visible page rather than under the heading.
    func centeredInPage() -> some View {
        frame(maxWidth: .infinity).containerRelativeFrame(.vertical) { height, _ in height * 0.6 }
    }
}

/// A sidebar row's right-click menu, shown by AppKit. SwiftUI's `.contextMenu` in a sidebar List has the table ring
/// the row in accent; this view takes right-clicks (and Control-clicks) before the table does, so the row gets a quiet
/// fill instead, as Finder's and Claude's sidebars do. Other clicks pass through to the row.
private struct RowMenu: NSViewRepresentable {
    struct Item {
        var title: String
        var action: () -> Void
        static var separator: Item { Item(title: "") {} }
    }
    var items: [Item]
    @Binding var open: Bool
    /// The fill's corners and inset from the sidebar's edges, matching the selected row's.
    static let radius: CGFloat = 8
    static let inset: CGFloat = 10
    func makeNSView(context: Context) -> Catcher { Catcher() }
    func updateNSView(_ view: Catcher, context: Context) {
        view.items = items
        view.onOpen = { open = $0 }
    }
    final class Catcher: NSView, NSMenuDelegate {
        var items: [Item] = []
        var onOpen: (Bool) -> Void = { _ in }
        override func hitTest(_ point: NSPoint) -> NSView? {
            guard let event = NSApp.currentEvent else { return nil }
            let menuClick = event.type == .rightMouseDown || event.type == .rightMouseUp
                || (event.type == .leftMouseDown && event.modifierFlags.contains(.control))
            return menuClick ? super.hitTest(point) : nil
        }
        override func mouseDown(with event: NSEvent) {
            if let menu = menu(for: event) { NSMenu.popUpContextMenu(menu, with: event, for: self) }
        }
        override func menu(for event: NSEvent) -> NSMenu? {
            let menu = NSMenu()
            menu.delegate = self
            for item in items {
                if item.title.isEmpty { menu.addItem(.separator()); continue }
                let entry = NSMenuItem(title: item.title, action: #selector(choose(_:)), keyEquivalent: "")
                entry.target = self
                entry.representedObject = item.action
                menu.addItem(entry)
            }
            return menu
        }
        @objc private func choose(_ sender: NSMenuItem) { (sender.representedObject as? () -> Void)?() }
        func menuWillOpen(_ menu: NSMenu) { onOpen(true) }
        func menuDidClose(_ menu: NSMenu) { onOpen(false) }
    }
}

/// A project in the sidebar, with a dot while one of its agents waits on the user or, failing that, works, as on the board.
private struct ProjectRow: View {
    var name: String
    var icon: String
    var waiting: Bool
    var working: Bool
    @Environment(\.backgroundProminence) private var prominence
    var body: some View {
        HStack(spacing: Space.s) {
            // Outlined and in one color, as in the icon picker, whatever the list asks for. The color is set here rather
            // than left to the sidebar, whose blended icon color the list's fade mask erased.
            Label {
                Text(name)
            } icon: {
                Image(systemName: icon).symbolVariant(.none).symbolRenderingMode(.monochrome)
                    .foregroundStyle(prominence == .increased ? AnyShapeStyle(.white) : AnyShapeStyle(.tint))
            }
            if waiting || working {
                Spacer(minLength: 0)
                // White on the selected row's accent, as the Settings sidebar's update dot turns.
                Circle().fill(prominence == .increased ? AnyShapeStyle(.white) : AnyShapeStyle(waiting ? Palette.warning : Palette.accent))
                    .frame(width: Symbol.indicator, height: Symbol.indicator).accessibilityLabel(waiting ? Text("Needs you") : Text("Working"))
            }
        }
    }
}

/// In full screen the toolbar moves to its own window, where the scroll edge effect has no content to blur
/// and paints an opaque bar instead. With that bar hidden, this fade stands in for the soft edge.
private struct FullScreenToolbarFade: View {
    var toolbarHeight: CGFloat
    var body: some View {
        // Blur under the toolbar that fades out below it, close to the soft scroll edge effect.
        let height = toolbarHeight + 24
        ZStack {
            Rectangle().fill(.ultraThinMaterial)
            WorkspaceStyle.canvas.opacity(0.6)
        }
        .mask(LinearGradient(stops: [.init(color: .black, location: 0),
                                     .init(color: .black, location: toolbarHeight * 0.6 / height),
                                     .init(color: .clear, location: 1)],
                             startPoint: .top, endPoint: .bottom))
        .frame(height: height)
        .ignoresSafeArea(edges: .top)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// The detail panel's leading edge: dragged, it resizes the panel within its range; double-clicked, it returns the
/// panel to its default width. A faint grip shows on hover so the edge reads as something to take hold of.
private struct PanelResizeHandle: View {
    @Bindable var store: CrewStore
    let page: CGFloat
    /// The width a drag began from; a gesture state, so a drag the system cancels leaves nothing behind.
    @GestureState private var start: CGFloat?
    @State private var hovering = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private static let grip = CGSize(width: 5, height: 44)
    private static let step: CGFloat = 40
    var body: some View {
        let width = WorkspaceStyle.panelWidth(store.panelWidth, page: page)
        Rectangle().fill(.clear)
            .frame(width: WorkspaceStyle.panelHandleWidth)
            .overlay {
                Capsule().fill(.secondary.opacity(start != nil ? 0.5 : 0.3))
                    .frame(width: Self.grip.width, height: Self.grip.height)
                    .opacity(hovering || start != nil ? 1 : 0)
                    .animation(Motion.reduced(Motion.fade, reduceMotion), value: hovering || start != nil)
            }
            .contentShape(Rectangle())
            .pointerStyle(.frameResize(position: .leading))
            .onHover { hovering = $0 }
            .gesture(
                DragGesture(minimumDistance: 1, coordinateSpace: .global)
                    .updating($start) { _, start, _ in if start == nil { start = width } }
                    .onChanged { drag in
                        // Dragging left widens the panel, which grows from the window's trailing edge.
                        let from = start ?? width
                        var instant = Transaction(); instant.disablesAnimations = true
                        withTransaction(instant) { store.panelWidth = WorkspaceStyle.panelWidth(from - drag.translation.width, page: page) }
                    }
                    .onEnded { _ in store.persistPanelWidth() }
            )
            .onTapGesture(count: 2) {
                withAnimation(Motion.reduced(Motion.panel, reduceMotion)) { store.panelWidth = WorkspaceStyle.panelWidth }
                store.persistPanelWidth()
            }
            .accessibilityElement()
            .accessibilityLabel("Details width")
            .accessibilityValue("\(Int(width)) points")
            .accessibilityAdjustableAction { direction in
                let change: CGFloat = direction == .increment ? Self.step : direction == .decrement ? -Self.step : 0
                store.panelWidth = WorkspaceStyle.panelWidth(width + change, page: page)
                store.persistPanelWidth()
            }
    }
}
