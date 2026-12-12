import SwiftUI
import UniformTypeIdentifiers

/// The one place a task starts from: a line at the foot of Overview that opens up on focus. Sending starts a lead,
/// which opens in its panel (docs/app-leads.md).
struct ComposerView: View {
    var store: CrewStore
    /// What the text becomes: a lead's task, a question for a read-only worker, or a line of the instructions.
    private enum Mode { case lead, question, instructions }
    @State private var mode = Mode.lead
    /// The project picked here under All Projects.
    @State private var chosen = ""
    @State private var focused = false
    @State private var choosingLead = false
    @State private var choosingProject = false
    @State private var sending = false
    @State private var error = ""
    @State private var saved = false
    @State private var fieldFocus = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast

    private var key: String { CrewStore.composeKey(store.project) }
    private var text: String { store.drafts[key] ?? "" }
    private var task: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var images: [LeadImage] { store.images[key] ?? [] }
    private var target: String { store.project.isEmpty ? chosen : store.project }
    /// The lead a task goes to: the saved choice, while its host is there.
    private var choice: LeadChoice? { store.state.leadDefault.flatMap { store.state.leadHosts?[$0.host]?.available == true ? $0 : nil } }
    private var canSend: Bool { store.connected && !sending && !task.isEmpty }
    private var expanded: Bool { focused || choosingLead || choosingProject || mode != .lead || !task.isEmpty || !images.isEmpty || !error.isEmpty }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: WorkspaceStyle.composerRadius)
        VStack(spacing: Space.m) {
            if saved {
                Label("Added to the instructions", systemImage: "checkmark").font(Typeface.callout)
                    .padding(Pill.insets).background(WorkspaceStyle.surface, in: Capsule())
                    .shadow(color: Palette.panelShadow, radius: WorkspaceStyle.composerShadowRadius, y: WorkspaceStyle.composerShadowOffset)
                    .transition(.card)
            }
            VStack(alignment: .leading, spacing: 0) {
                if !images.isEmpty { attachments.padding([.top, .horizontal], Space.xl) }
                // The field keeps its place in the view tree, and so the focus, as the line opens: only its padding
                // changes, to the room between the line's buttons or above the open composer's bar.
                MessageField(label: String(localized: "Task for the crew"), prompt: prompt, text: store.draft(key),
                             maxHeight: WorkspaceStyle.composerTextHeight, focusRequest: fieldFocus, onFocus: { focused = $0 },
                             onImages: { mode == .lead && add($0) }, send: { Task { await send() } })
                    .padding(.horizontal, expanded ? Space.xl : WorkspaceStyle.composerInset + IconButton.diameter + Space.m)
                    .padding(.top, expanded ? Space.xl : Self.idlePadding)
                    .padding(.bottom, expanded ? WorkspaceStyle.composerInset * 2 + IconButton.diameter : Self.idlePadding)
                    .overlay(alignment: .bottom) { bar.padding(WorkspaceStyle.composerInset) }
                if !error.isEmpty {
                    ErrorLabel(message: error).font(Typeface.callout).fixedSize(horizontal: false, vertical: true)
                        .padding([.horizontal, .bottom], Space.xl)
                }
            }
            .background(WorkspaceStyle.surface, in: shape)
            .overlay { shape.strokeBorder(contrast == .increased ? Palette.contrastStroke : WorkspaceStyle.hairline) }
            .contentShape(shape)
            .onTapGesture { fieldFocus += 1 }
            .background { EndsTyping(active: focused) }
            .shadow(color: Palette.panelShadow, radius: WorkspaceStyle.composerShadowRadius, y: WorkspaceStyle.composerShadowOffset)
            .dropDestination(for: URL.self) { urls, _ in if mode == .lead { _ = add(urls) } }
            .disabled(sending)
        }
        .frame(maxWidth: expanded ? WorkspaceStyle.composerWidth : WorkspaceStyle.composerIdleWidth)
        .animation(Motion.reduced(Motion.content, reduceMotion), value: expanded)
        .animation(Motion.reduced(Motion.content, reduceMotion), value: saved)
        .onChange(of: store.composeRequest, initial: true) { if store.composeRequest != store.answeredComposeRequest { store.answeredComposeRequest = store.composeRequest; fieldFocus += 1 } }
        .onChange(of: store.project) { mode = .lead; error = ""; chosen = "" }
        .task(id: saved) {
            guard saved else { return }
            try? await Task.sleep(for: .seconds(3))
            saved = false
        }
        .accessibilityElement(children: .contain).accessibilityLabel("New task")
    }
    /// Centers one line of text on the buttons beside it.
    private static let idlePadding = WorkspaceStyle.composerInset + (IconButton.diameter - ceil(NSFont.systemFont(ofSize: Typeface.bodySize).boundingRectForFont.height)) / 2
    private var prompt: String {
        switch mode {
        case .lead: String(localized: "Give the crew a task")
        case .question: String(localized: "What would you like to know?")
        case .instructions: String(localized: "What should be remembered?")
        }
    }

    private var bar: some View {
        HStack(spacing: Space.s) {
            Menu {
                Button("Add Images…", systemImage: "photo.badge.plus") { chooseImages() }
                    .disabled(mode != .lead || images.count >= Self.maxImages)
                Divider()
                // Neither carries images, so with some attached the text is a task.
                Button("Quick Question", systemImage: "questionmark.circle") { pick(.question) }.disabled(!images.isEmpty)
                Button("Add to Instructions", systemImage: "text.badge.plus") { pick(.instructions) }.disabled(!images.isEmpty)
            } label: { Label("Add", systemImage: "plus") }
                .menuStyle(.button).menuIndicator(.hidden).iconButton().fixedSize().help("Add")
            if expanded {
                projectChip.transition(.opacity)
                Spacer(minLength: 0)
                Group { if mode == .lead { leadChip } else { modeChip } }.transition(.opacity)
            } else { Spacer(minLength: 0).allowsHitTesting(false) }
            Button { Task { await send() } } label: {
                if sending { ProgressView().controlSize(.small) } else { Label("Send", systemImage: "arrow.up") }
            }
            .iconButton(prominent: true).disabled(!canSend).help("Send")
        }
    }
    private func chip(_ symbol: String?, _ title: String, _ detail: String? = nil, agent: String? = nil, trailing: String? = nil) -> some View {
        HStack(spacing: Space.s) {
            if let agent { AgentMark(agent: agent, size: MarkSize.inline) }
            if let symbol { Image(systemName: symbol).accessibilityHidden(true) }
            Text(title).font(Typeface.chip).foregroundStyle(.primary).lineLimit(1)
            if let detail { Text(detail).font(Typeface.caption).lineLimit(1) }
            if let trailing { Image(systemName: trailing).font(Symbol.badge).accessibilityHidden(true) }
        }
        .font(Typeface.chip).foregroundStyle(.secondary)
        .padding(.horizontal, Space.m).frame(height: IconButton.diameter).contentShape(Capsule())
    }
    @ViewBuilder private var projectChip: some View {
        let names = store.projects
        if !store.project.isEmpty {
            chip("folder", projectName(store.project, among: names)).help(store.project)
        } else {
            Button { choosingProject.toggle() } label: {
                chip("folder", target.isEmpty ? mode == .instructions ? String(localized: "Every Project") : String(localized: "Choose Project") : projectName(target, among: names), trailing: "chevron.down")
            }
            .buttonStyle(.plain).accessibilityLabel("Project").help(target.isEmpty ? String(localized: "Project") : target)
            .popover(isPresented: $choosingProject, arrowEdge: .top) {
                ProjectPicker(projects: names, chosen: target, everyProject: mode == .instructions,
                              choose: { chosen = $0; choosingProject = false; fieldFocus += 1 },
                              openFolder: { choosingProject = false; openFolder() })
            }
        }
    }
    private var leadChip: some View {
        Button { choosingLead.toggle() } label: {
            if let choice { chip(nil, agentName(choice.host), store.state.detail(of: choice), agent: choice.host, trailing: "chevron.down") }
            else { chip(nil, String(localized: "Choose Lead"), trailing: "chevron.down") }
        }
        .buttonStyle(.plain).accessibilityLabel("Lead").help("Lead")
        .popover(isPresented: $choosingLead, arrowEdge: .top) {
            LeadPicker(hosts: store.state.leadHosts ?? [:], choice: choice) { next in
                Task {
                    do { try await store.saveLeadDefault(next); error = "" } catch { self.error = error.localizedDescription }
                }
            }
        }
    }
    private var modeChip: some View {
        let name = mode == .question ? String(localized: "Quick Question") : String(localized: "Add to Instructions")
        return Button { pick(.lead) } label: { chip(mode == .question ? "questionmark.circle" : "text.badge.plus", name, trailing: "xmark") }
            .buttonStyle(.plain).accessibilityLabel(String(localized: "Remove \(name)")).help("Remove")
    }
    private var attachments: some View {
        HStack(spacing: Space.m) {
            ForEach(Array(images.enumerated()), id: \.offset) { index, image in
                if let picture = NSImage(data: image.data) {
                    Image(nsImage: picture).resizable().scaledToFill()
                        .frame(width: WorkspaceStyle.attachmentSize, height: WorkspaceStyle.attachmentSize)
                        .clipShape(RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius))
                        .overlay(alignment: .topTrailing) {
                            Button { store.images[key]?.remove(at: index) } label: {
                                Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.6))
                            }
                            .buttonStyle(.plain).padding(Space.xs)
                            .accessibilityLabel(String(localized: "Remove \(image.name)")).help("Remove")
                        }
                        .accessibilityLabel(image.name).help(image.name)
                }
            }
        }
    }

    private func pick(_ next: Mode) { mode = next; fieldFocus += 1 }
    private func send() async {
        guard canSend else { return }
        let key = key, target = target, task = task
        // What is still missing opens instead: instructions may be for every project, anything else needs one.
        if target.isEmpty && mode != .instructions { choosingProject = true; return }
        if mode == .lead && choice == nil { choosingLead = true; return }
        sending = true; error = ""
        defer { sending = false }
        do {
            switch mode {
            case .instructions:
                try await store.addInstructions(task, project: target.isEmpty ? nil : target)
                saved = true
            case .question: store.openJob(try await store.submitQuestion(task, project: target).id, navigate: true)
            case .lead: store.openLead(try await store.startLead(task, project: target, choice: choice!, images: images).id, navigate: true)
            }
            store.drafts[key] = ""; store.images[key] = nil
            mode = .lead
            NSApp.keyWindow?.makeFirstResponder(nil)
        } catch { self.error = error.localizedDescription }
    }
    private func openFolder() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false; panel.canChooseDirectories = true
        panel.prompt = String(localized: "Choose Project")
        guard panel.runModal() == .OK, let url = panel.url else { return }
        Task {
            do { chosen = try await store.openProject(url.path) } catch { self.error = error.localizedDescription }
            fieldFocus += 1
        }
    }

    // MARK: Images
    static let imageTypes: [UTType] = [.png, .jpeg, .gif, .webP]
    static let maxImages = 4
    /// The daemon takes a body of 20 MB, and base64 makes a file a third larger.
    static let maxImageBytes = 14_000_000
    private func chooseImages() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = Self.imageTypes; panel.allowsMultipleSelection = true
        if panel.runModal() == .OK { _ = add(panel.urls) }
        fieldFocus += 1
    }
    /// Takes the pasteboard's image files, or else a picture on it such as a screenshot. False leaves it as text.
    private func add(_ pasteboard: NSPasteboard) -> Bool {
        if let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty { return add(urls) }
        // Copied text can carry a picture of itself too.
        guard pasteboard.string(forType: .string) == nil, let data = pasteboard.data(forType: .png)
            ?? pasteboard.data(forType: .tiff).flatMap({ NSBitmapImageRep(data: $0)?.representation(using: .png, properties: [:]) }) else { return false }
        attach([LeadImage(name: "image.png", type: "image/png", data: data)])
        return true
    }
    private func add(_ urls: [URL]) -> Bool {
        let found = urls.compactMap { url in
            UTType(filenameExtension: url.pathExtension).flatMap { type in Self.imageTypes.first(where: type.conforms(to:)) }.flatMap { $0.preferredMIMEType }.map { (url, $0) }
        }
        guard !found.isEmpty else {
            error = String(localized: "Only PNG, JPEG, GIF, and WebP images can be added.")
            return true
        }
        do { attach(try found.map { LeadImage(name: $0.0.lastPathComponent, type: $0.1, data: try Data(contentsOf: $0.0)) }) }
        catch { self.error = error.localizedDescription }
        return true
    }
    private func attach(_ added: [LeadImage]) {
        let next = images + added
        if next.count > Self.maxImages { error = String(localized: "Up to \(Self.maxImages) images can be added."); return }
        if next.reduce(0, { $0 + $1.data.count }) > Self.maxImageBytes { error = String(localized: "These images are too large to send together."); return }
        error = ""
        store.images[key] = next
    }
}

/// A row that picks one thing in a popover: its name, with a checkmark on the current one.
private struct PickerRow: View {
    let title: String
    var symbol: String? = nil
    var selected = false
    let pick: () -> Void
    @State private var hovered = false
    var body: some View {
        Button(action: pick) {
            HStack(spacing: Space.m) {
                if let symbol { Image(systemName: symbol).foregroundStyle(.secondary).frame(width: WorkspaceStyle.iconColumn) }
                Text(title).lineLimit(1)
                Spacer(minLength: WorkspaceStyle.rowSpacer)
                if selected { Image(systemName: "checkmark").font(Symbol.control) }
            }
            .font(Typeface.callout).padding(.horizontal, Space.m).padding(.vertical, Space.s)
            .background(hovered ? Palette.selection : .clear, in: RoundedRectangle(cornerRadius: Space.s))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hovered = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct ProjectPicker: View {
    let projects: [String]
    let chosen: String
    let everyProject: Bool
    let choose: (String) -> Void
    let openFolder: () -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            ScrollView {
                VStack(spacing: 0) {
                    if everyProject { PickerRow(title: String(localized: "Every Project"), symbol: "square.stack", selected: chosen.isEmpty) { choose("") } }
                    ForEach(projects, id: \.self) { path in
                        PickerRow(title: projectName(path, among: projects), symbol: "folder", selected: path == chosen) { choose(path) }.help(path)
                    }
                }
            }
            .frame(maxHeight: WorkspaceStyle.leadPickerListHeight).fixedSize(horizontal: false, vertical: true)
            if everyProject || !projects.isEmpty { Divider() }
            PickerRow(title: String(localized: "Open Folder…"), symbol: "folder.badge.plus", pick: openFolder)
        }
        .padding(Space.m).frame(width: WorkspaceStyle.leadPickerWidth)
    }
}

/// Who leads, on which model, how hard it thinks. Nothing is picked for a new user, since the choice decides whose usage
/// a task spends.
struct LeadPicker: View {
    let hosts: [String: LeadHost]
    let choice: LeadChoice?
    let choose: (LeadChoice) -> Void
    private var models: [ModelChoice] { choice.flatMap { hosts[$0.host]?.models } ?? [] }
    /// The host's default model is not named, so it is offered only the efforts every model takes.
    static func efforts(_ model: String?, among models: [ModelChoice]) -> [String] {
        if let model { return models.first { $0.id == model }?.efforts ?? [] }
        return (models.first?.efforts ?? []).filter { effort in models.allSatisfy { $0.efforts?.contains(effort) == true } }
    }
    /// A new model drops an effort it does not take.
    static func choice(_ current: LeadChoice, model: String?, among models: [ModelChoice]) -> LeadChoice {
        let accepts = models.first { $0.id == model }?.efforts
        return LeadChoice(host: current.host, model: model, effort: current.effort.flatMap { accepts?.contains($0) == false ? nil : $0 })
    }
    var body: some View {
        VStack(alignment: .leading, spacing: Space.xl) {
            section(String(localized: "Lead")) {
                HStack(spacing: Space.m) {
                    ForEach(leadHostOrder, id: \.self) { host in
                        Button { if host != choice?.host { choose(LeadChoice(host: host)) } } label: {
                            HStack(spacing: Space.s) { AgentMark(agent: host, size: MarkSize.inline); Text(agentName(host)) }.frame(maxWidth: .infinity)
                        }
                        .pillButton(selected: host == choice?.host).disabled(hosts[host]?.available != true)
                        .accessibilityAddTraits(host == choice?.host ? .isSelected : [])
                    }
                }
            }
            if let choice {
                section(String(localized: "Model")) {
                    ScrollView {
                        VStack(spacing: 0) {
                            PickerRow(title: String(localized: "Default model"), selected: choice.model == nil) { choose(Self.choice(choice, model: nil, among: models)) }
                            ForEach(models) { model in
                                PickerRow(title: model.name, selected: model.id == choice.model) { choose(Self.choice(choice, model: model.id, among: models)) }
                            }
                        }
                    }
                    .frame(maxHeight: WorkspaceStyle.leadPickerListHeight).fixedSize(horizontal: false, vertical: true)
                }
                let efforts = Self.efforts(choice.model, among: models)
                if !efforts.isEmpty {
                    section(String(localized: "Effort")) {
                        Picker("Effort", selection: Binding(get: { choice.effort ?? "" }, set: { choose(LeadChoice(host: choice.host, model: choice.model, effort: $0.isEmpty ? nil : $0)) })) {
                            Text("Default").tag("")
                            ForEach(efforts, id: \.self) { Text(localizedCrewLabel($0.capitalized)).tag($0) }
                        }.labelsHidden().pickerStyle(.menu)
                    }
                }
            }
        }
        .padding(Space.xl).frame(width: WorkspaceStyle.leadPickerWidth)
    }
    private func section(_ title: String, @ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: Space.s) {
            Text(title).font(Typeface.captionStrong).foregroundStyle(.secondary)
            content()
        }
    }
}
