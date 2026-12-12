import SwiftUI

/// One command a lead asks to run, answered only here, in Needs You, or on a board: a lead never approves its own.
struct LeadAskView: View {
    var store: CrewStore
    let lead: AppLead
    let approval: LeadApproval
    private var state: ActionState? { store.actions[lead.approvalKey(approval)] }
    var body: some View {
        VStack(alignment: .leading, spacing: Space.xl) {
            Text(approval.reason ?? String(localized: "The lead wants to use \(approval.tool)")).font(Typeface.headline).lineSpacing(Space.xs)
                .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.leading, WorkspaceStyle.rowTitleInset)
            ScrollView {
                Text(approval.detail).font(Typeface.codeSmall).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: WorkspaceStyle.approvalTextHeight).fixedSize(horizontal: false, vertical: true).inset()
            GlassEffectContainer(spacing: Space.xs) {
                ActionRow {
                    decision(String(localized: "Deny"), "xmark", "deny", prominent: false)
                    if approval.canAllowForLead {
                        decision(String(localized: "Allow for This Conversation"), "checkmark.circle", "allow_for_lead", prominent: false)
                            .help("Allow this exact command for the rest of this conversation")
                    }
                    decision(String(localized: "Allow"), "checkmark", "approve", prominent: true)
                }.frame(maxWidth: .infinity, alignment: .trailing)
            }
            ActionMessage(state: state)
        }
    }
    private func decision(_ title: String, _ symbol: String, _ value: String, prominent: Bool) -> some View {
        Button(title, systemImage: symbol) { Task { await store.decide(lead, approval, value) } }
            .glassPillButton(prominent: prominent).disabled(state?.locked == true || !store.connected)
    }
}

/// An app lead's panel: the conversation with it, its missions, and the jobs it handed out.
struct LeadPanelView: View {
    @Bindable var store: CrewStore
    let id: String
    private enum Page { case conversation, plan, jobs }
    @State private var page = Page.conversation
    @State private var fetched: [LeadEntry] = []
    @State private var error = ""
    @State private var scrolled = false
    @State private var confirmingRelease = false
    private var lead: AppLead? { store.state.leads?.first { $0.id == id } }
    private var missions: [Mission] {
        guard let session = lead?.session else { return [] }
        return store.state.missions.filter { $0.owner == session }.sorted { $0.createdAt > $1.createdAt }
    }
    private var jobs: [Job] {
        guard let session = lead?.session else { return [] }
        let owned = Set(missions.map(\.id))
        return store.state.jobs.filter { $0.lead == session || $0.mission.map(owned.contains) == true }.sorted { $0.createdAt > $1.createdAt }
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkspaceStyle.sectionGap) {
                if let lead { contents(lead) }
                else { Text(store.connected ? String(localized: "This lead is no longer on record.") : String(localized: "Loading…")).foregroundStyle(.secondary) }
            }
            .padding(.horizontal, WorkspaceStyle.panelPadding).padding(.top, Space.m).padding(.bottom, WorkspaceStyle.panelPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(OverlayScrollers())
        }
        // A conversation opens at its newest entry and stays there as entries come, unless the reader has scrolled back.
        .defaultScrollAnchor(page == .conversation ? .bottom : .top, for: .initialOffset)
        .defaultScrollAnchor(page == .conversation ? .bottom : .top, for: .sizeChanges)
        .id(page)
        .safeAreaBar(edge: .top) {
            VStack(spacing: 0) {
                header
                if lead != nil {
                    let count = jobs.count
                    Picker("Lead details", selection: $page) {
                        Text("Conversation").tag(Page.conversation)
                        Text("Plan").tag(Page.plan)
                        Text(count == 0 ? String(localized: "Jobs") : String(localized: "Jobs \(count)")).tag(Page.jobs)
                    }
                    .pickerStyle(.segmented).labelsHidden()
                    .padding(.horizontal, WorkspaceStyle.panelPadding).padding(.bottom, Space.l)
                }
            }
        }
        .safeAreaBar(edge: .bottom) { if let lead { foot(lead) } }
        .scrollEdgeEffectStyle(.soft, for: .all)
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 1 } action: { _, now in scrolled = now }
        .onExitCommand { store.closeDetail() }
        .task(id: store.revision) {
            do { fetched = try await store.conversation(id); error = "" }
            catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
        // Taken over as they arrive, since the log drops old arrivals and what was fetched would then show through.
        .onChange(of: store.leadLog[id]) { _, log in if let log { fetched = mergeEntries(fetched, log) } }
        .alert("Continue in a terminal?", isPresented: $confirmingRelease) {
            Button("Cancel", role: .cancel) {}
            Button("Continue") { if let lead { Task { await store.releaseLead(lead) } } }
        } message: { Text("You can no longer reply to this lead from here.") }
    }
    private var header: some View {
        let subtitle = lead.map { lead in
            [agentName(lead.host), store.state.modelName(of: lead), (lead.resolvedEffort ?? lead.effort).map { localizedCrewLabel($0.capitalized) }]
                .compactMap { $0 }.joined(separator: " · ")
        }
        return DetailHeader(title: lead?.title, subtitle: subtitle, scrolled: scrolled, close: store.closeDetail) {
            if let lead { StatusLabel(state: lead.status, title: lead.statusTitle) }
        } actions: {
            if let lead {
                let locked = !store.connected || store.actions[CrewStore.leadActionKey(id)]?.pending == true
                if lead.isOpen {
                    Button("Stop", systemImage: "stop.fill") { Task { await store.stopLead(lead) } }.iconButton().help("Stop").disabled(locked)
                } else if lead.state != "stopped" && lead.session != nil {
                    Button("Continue in Terminal", systemImage: "terminal") { confirmingRelease = true }.iconButton().help("Continue in Terminal").disabled(locked)
                }
            }
        }
    }
    @ViewBuilder private func contents(_ lead: AppLead) -> some View {
        switch page {
        case .conversation:
            if !error.isEmpty { ErrorLabel(message: error).font(Typeface.callout) }
            conversation(lead)
        case .plan:
            ForEach(missions) { mission in
                VStack(alignment: .leading, spacing: Space.xl) {
                    Text(mission.title).font(Typeface.subheadline).padding(.leading, WorkspaceStyle.rowTitleInset)
                    MissionTrack(mission: mission)
                    let tasks = (mission.tasks ?? []).filter { $0.state != "dropped" }
                    if !tasks.isEmpty {
                        VStack(alignment: .leading, spacing: Space.l) {
                            ForEach(tasks, id: \.id) { task in
                                HStack(spacing: Space.m) {
                                    StatusIcon(state: task.state == "doing" ? "working" : task.state, title: taskState(task.state))
                                    Text(task.title).font(Typeface.callout).fixedSize(horizontal: false, vertical: true)
                                    Spacer(minLength: WorkspaceStyle.rowSpacer)
                                    Text(taskState(task.state)).font(Typeface.caption).foregroundStyle(.secondary)
                                }
                            }
                        }.inset()
                    }
                }
            }
            if missions.isEmpty { Text("No mission yet.").foregroundStyle(.secondary) }
        case .jobs:
            let jobs = jobs
            VStack(spacing: WorkspaceStyle.rowGap) {
                ForEach(jobs) { job in JobRow(job: job, first: job.id == jobs.first?.id, store: store) { store.openJob(job.id) }.transition(.card) }
            }
            if jobs.isEmpty { Text("No jobs yet.").foregroundStyle(.secondary) }
        }
    }
    private func taskState(_ state: String) -> String {
        state == "done" ? String(localized: "Done") : state == "doing" ? String(localized: "Working") : String(localized: "To do")
    }

    // MARK: Conversation
    @ViewBuilder private func conversation(_ lead: AppLead) -> some View {
        let entries = mergeEntries(fetched, store.leadLog[id] ?? [])
        let shown = Set(entries.compactMap(\.approvalId))
        VStack(alignment: .leading, spacing: WorkspaceStyle.blockGap) {
            ForEach(entries) { entry in row(entry, lead: lead) }
            // An approval can arrive before its entry does.
            ForEach(lead.approvals.filter { !shown.contains($0.id) }) { LeadAskView(store: store, lead: lead, approval: $0) }
            if lead.state == "failed", let error = lead.error, entries.last?.kind != "error" { ErrorLabel(message: error).font(Typeface.callout) }
            if lead.isBusy {
                HStack(spacing: Space.m) {
                    ProgressView().controlSize(.small)
                    Text(lead.phase.isEmpty ? String(localized: "Working") : lead.phase).lineLimit(1)
                }.font(Typeface.caption).foregroundStyle(.secondary)
            }
        }
    }
    @ViewBuilder private func row(_ entry: LeadEntry, lead: AppLead) -> some View {
        switch entry.kind {
        case "user":
            let notes = [entry.images.map { $0 == 1 ? String(localized: "1 image") : String(localized: "\($0) images") }, entry.queued == true ? String(localized: "Queued") : nil].compactMap { $0 }
            VStack(alignment: .trailing, spacing: Space.xs) {
                if let text = entry.text, !text.isEmpty {
                    Text(text).font(Typeface.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, Space.l).padding(.vertical, Space.m)
                        .background(Palette.chip(Palette.accent), in: RoundedRectangle(cornerRadius: WorkspaceStyle.fieldRadius))
                }
                if !notes.isEmpty { Text(notes.joined(separator: " · ")).font(Typeface.caption).foregroundStyle(.secondary) }
            }
            .padding(.leading, Space.x6l).frame(maxWidth: .infinity, alignment: .trailing)
        case "lead": ReportText(report: entry.text ?? "").frame(maxWidth: .infinity, alignment: .leading)
        case "error": ErrorLabel(message: entry.text ?? "").font(Typeface.callout)
        case "crew":
            // Its text is written for the lead, so the jobs it is about are named instead.
            let jobs = store.state.jobs.filter { entry.jobs?.contains($0.id) == true }
            VStack(alignment: .leading, spacing: Space.xs) {
                if jobs.isEmpty { Text("News from Crew") }
                ForEach(jobs) { job in
                    Button { store.openJob(job.id) } label: {
                        HStack(spacing: Space.s) { AgentMark(agent: job.agent, size: MarkSize.inline); Text(job.title).lineLimit(1); Image(systemName: "chevron.right").font(Symbol.badge) }
                            .contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }.font(Typeface.caption).foregroundStyle(.secondary)
        case "approval":
            if let approval = lead.approvals.first(where: { $0.id == entry.approvalId }) { LeadAskView(store: store, lead: lead, approval: approval) }
            else {
                HStack(spacing: Space.s) {
                    Text(decided(entry.decision)).fixedSize()
                    Text(entry.detail ?? "").font(Typeface.codeSmall).lineLimit(1).truncationMode(.tail).textSelection(.enabled).help(entry.detail ?? "")
                }.font(Typeface.caption).foregroundStyle(.secondary)
            }
        default: EmptyView()
        }
    }
    private func decided(_ decision: String?) -> String {
        switch decision {
        case "approved", "allowed": String(localized: "Allowed")
        case "denied": String(localized: "Denied")
        case "expired": String(localized: "No longer needed")
        default: String(localized: "Answered")
        }
    }

    // MARK: Reply
    private func foot(_ lead: AppLead) -> some View {
        VStack(alignment: .leading, spacing: Space.m) {
            if let error = store.actions[CrewStore.leadActionKey(id)]?.error { ErrorLabel(message: error).font(Typeface.callout) }
            if lead.state == "stopped" {
                if let command = lead.resumeCommand {
                    HStack(spacing: Space.m) {
                        Text("Continues in a terminal").font(Typeface.caption).foregroundStyle(.secondary)
                        Spacer(minLength: 0)
                        CopyButton(title: String(localized: "Resume Command"), text: command, help: String(localized: "Copy the command that resumes this session"))
                    }
                }
            } else {
                LeadReplyField(store: store, lead: lead)
                if let error = store.actions[CrewStore.replyKey(lead)]?.error { ErrorLabel(message: error).font(Typeface.callout) }
            }
        }
        .padding(.horizontal, WorkspaceStyle.panelPadding).padding(.top, Space.m).padding(.bottom, Space.xl)
    }
}

/// The reply at the foot of a lead's panel: a line that grows, with Send inside.
private struct LeadReplyField: View {
    var store: CrewStore
    let lead: AppLead
    @State private var focused = false
    @State private var focusRequest = 0
    var body: some View {
        let key = CrewStore.replyKey(lead)
        let shape = RoundedRectangle(cornerRadius: IconButton.diameter / 2 + Space.xs)
        let sending = store.actions[key]?.pending == true
        let empty = (store.drafts[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        HStack(alignment: .bottom, spacing: Space.s) {
            MessageField(label: String(localized: "Reply"), prompt: String(localized: "Reply to the lead"), text: store.draft(key),
                         maxHeight: WorkspaceStyle.replyTextHeight, focusRequest: focusRequest, onFocus: { focused = $0 }) { Task { await store.reply(to: lead) } }
                .padding(.vertical, Space.s)
            Button("Send", systemImage: "arrow.up") { Task { await store.reply(to: lead) } }
                .iconButton(prominent: true).disabled(empty || sending || !store.connected).help("Send")
        }
        .padding(.leading, Space.l).padding([.trailing, .vertical], Space.xs)
        .background(WorkspaceStyle.surface, in: shape)
        .overlay(shape.strokeBorder(focused ? Palette.accent : WorkspaceStyle.hairline, lineWidth: focused ? WorkspaceStyle.focusOutline : 1))
        .contentShape(shape).onTapGesture { focusRequest += 1 }
        .background { TypingArea(active: focused) }
        .disabled(sending || !store.connected)
    }
}
