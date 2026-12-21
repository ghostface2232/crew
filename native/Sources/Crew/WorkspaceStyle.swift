import SwiftUI

struct WorkspaceHeading: View {
    let title: String
    var subtitle: String? = nil
    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            Text(title).font(Typeface.pageTitle).fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
            if let subtitle {
                // Selectable text on macOS drops truncation once selected and never restores it,
                // so the path is copied from a menu instead and always shows its truncated form.
                Text(subtitle).font(Typeface.code).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    .help(subtitle)
                    .contextMenu {
                        Button("Copy Path", systemImage: "doc.on.doc") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(subtitle, forType: .string)
                        }
                    }
            }
        }.padding(.leading, WorkspaceStyle.titleInset).frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct WorkspaceSummary: View {
    /// The narrowest card that keeps every label on one line in four equal columns, with room for a label's symbol and gap.
    static let minimumWidth: CGFloat = {
        let font = NSFont.systemFont(ofSize: Typeface.chipSize, weight: .medium)
        let widest = [String(localized: "In progress"), String(localized: "Needs you"), String(localized: "Finished"), String(localized: "Failed")].map { ($0 as NSString).size(withAttributes: [.font: font]).width }.max() ?? 0
        return ceil(4 * (widest + Typeface.chipSize * 2) + 3 * Space.xl + 2 * WorkspaceStyle.cardPadding)
    }()
    var store: CrewStore
    private var jobs: [Job] { store.state.jobs.filter { store.project.isEmpty || $0.projectPath == store.project } }
    private var leads: [AppLead] { (store.state.leads ?? []).filter { store.project.isEmpty || $0.projectPath == store.project } }
    private var metrics: [(String, Int, String, Color)] {
        // Lead sessions count like jobs, as they already do under Needs you.
        [(String(localized: "In progress"), jobs.filter { $0.state == "running" }.count + store.state.ownSessions.filter { $0.state == "working" && (store.project.isEmpty || $0.projectPath == store.project) }.count + leads.filter(\.isBusy).count, StatusStyle(state: "running").symbol, Palette.accent),
         (String(localized: "Needs you"), store.scopedPendingCount, "bell.badge", Palette.warning),
         // Settled jobs stay in the list but leave the totals, which would otherwise only grow.
         (String(localized: "Finished"), jobs.filter { $0.state == "done" && $0.isUnsettled }.count, "checkmark.circle", .secondary),
         (String(localized: "Failed"), jobs.filter { $0.state == "failed" && $0.isUnsettled }.count, "exclamationmark.circle", Palette.danger)]
    }
    var body: some View {
        let metrics = self.metrics
        VStack(spacing: Space.xxl) {
            HStack(alignment: .top, spacing: Space.xl) {
                ForEach(metrics.indices, id: \.self) { index in
                    let metric = metrics[index]
                    // A count above zero colors its label too; an empty one fades back.
                    VStack(alignment: .leading, spacing: Space.m) {
                        // Closer than a label sets its symbol, which left the pair reading as two things.
                        HStack(spacing: Space.s) { Image(systemName: metric.2).accessibilityHidden(true); Text(metric.0) }.font(Typeface.chip).lineLimit(1)
                            .foregroundStyle(metric.1 == 0 ? AnyShapeStyle(.tertiary) : AnyShapeStyle(metric.3))
                        // Proportional digits: a count changes now and then, not fast enough to need a fixed width.
                        Text(metric.1.formatted()).font(Typeface.number)
                            .foregroundStyle(metric.1 == 0 ? Color.secondary.opacity(0.4) : metric.3)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityElement(children: .combine)
                }
            }
            GeometryReader { geometry in
                let total = max(1, metrics.reduce(0) { $0 + $1.1 })
                let gaps = CGFloat(max(0, metrics.filter { $0.1 > 0 }.count - 1)) * WorkspaceStyle.barGap
                // Made of its colored parts alone, each glass of its own as a mission track's segments are; only an
                // empty summary shows the bare track.
                if metrics.allSatisfy({ $0.1 == 0 }) {
                    Color.clear.glassEffect(.regular.tint(MissionTrack.upcoming), in: .capsule)
                } else {
                    HStack(spacing: WorkspaceStyle.barGap) {
                        ForEach(metrics.indices, id: \.self) { index in
                            if metrics[index].1 > 0 {
                                Color.clear.frame(width: max(0, (geometry.size.width - gaps) * Double(metrics[index].1) / Double(total)))
                                    .glassEffect(.regular.tint(metrics[index].3.opacity(index == 0 ? 1 : 0.65)), in: .capsule)
                            }
                        }
                    }
                }
            }
            .frame(height: WorkspaceStyle.summaryBarHeight)
            .accessibilityHidden(true)
        }.card()
    }
}

/// A mission's stops as a segmented bar, drawn like the summary bar: one glass segment a stop, its name under it.
struct MissionTrack: View {
    /// The summary bar's height, tall enough for the glass to show its edge.
    static let bar = WorkspaceStyle.summaryBarHeight
    /// Stops not reached yet. Stronger in dark mode, where 0.12 measured about 1.4:1 against the card.
    static let upcoming = WorkspaceStyle.dynamic(light: NSColor(calibratedWhite: 0, alpha: 0.12), dark: NSColor(calibratedWhite: 1, alpha: 0.22))
    let mission: Mission
    /// The current stop waits on the user, and takes the warning color in place of the accent.
    var waiting = false
    /// Shared with the folded card's `MissionSteps`, which each segment shrinks into.
    var namespace: Namespace.ID? = nil
    /// The current stop's name moves to the folded card's line, which names that stop too.
    var stopTravels = false
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        // Each segment is glass of its own. Inside one `GlassEffectContainer` a segment's tint ran into the end of
        // the next one, even with the container's spacing at zero.
        HStack(alignment: .top, spacing: WorkspaceStyle.barGap) {
            ForEach(Array(mission.stops.enumerated()), id: \.offset) { index, title in
                let current = index == mission.step && mission.state == "active"
                // The stop in progress, or the one an ended mission stopped on unpassed. A mission marked done
                // can keep its step on an earlier stop, and that stop is passed like the rest.
                let emphasized = index == mission.step && (mission.state == "active" || !mission.passed(index))
                VStack(alignment: .leading, spacing: Space.m) {
                    Color.clear.frame(height: Self.bar).glassEffect(.regular.tint(Self.tint(mission, index, waiting: waiting)), in: .capsule)
                        .matched(index, in: namespace)
                    Text(title).font(emphasized ? Typeface.captionStrong : Typeface.caption)
                        .foregroundStyle(current ? (waiting ? Palette.warning : Palette.accent).ink(scheme) : .secondary)
                        .lineLimit(1)
                        .matched(current && stopTravels ? "stop" : nil, in: namespace, properties: .position)
                        // A name the lead gave can be longer than its segment, and in a long plan a segment is
                        // narrower than any name: it is cut at the segment's edge rather than run over the next.
                        .frame(maxWidth: .infinity, alignment: .leading).clipped()
                        .help(title)
                }
                // No least width, so the segments of a long plan shrink together and stay inside the card.
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            }
        }
        // On the card's leading and trailing lines, as its titles and rows are.
        .padding(.horizontal, WorkspaceStyle.rowTitleInset)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Self.accessibilityLabel(mission))
    }
    static func accessibilityLabel(_ mission: Mission) -> String {
        mission.state == "done" ? String(localized: "Done, all \(mission.stops.count) steps passed") : String(localized: "Step \(mission.step + 1) of \(mission.stops.count), \(mission.stops[mission.step])")
    }
    /// Passed stops: strongest while the mission runs, quieter once it is done, and quieter still once abandoned.
    static func passedColor(_ mission: Mission) -> Color {
        switch mission.state {
        case "active": Color.primary.opacity(0.5)
        // Clear of `upcoming` in both appearances: 40% came out the same white as it in dark mode.
        case "abandoned": Color.secondary.opacity(0.55)
        default: Color.secondary.opacity(0.7)
        }
    }
    /// The stop in progress takes the accent, or the warning color while it waits on the user. A passed stop, and
    /// the one an ended mission stopped on, take the passed color; the rest wait in the track's own.
    static func tint(_ mission: Mission, _ index: Int, waiting: Bool) -> Color {
        if index == mission.step && mission.state == "active" { return waiting ? Palette.warning : Palette.accent }
        if mission.passed(index) || (index == mission.step && mission.state != "active") { return passedColor(mission) }
        return upcoming
    }
}

/// A folded mission's stops: the track's segments shrunk to steps, the current one drawn longer.
struct MissionSteps: View {
    let mission: Mission
    var waiting = false
    var namespace: Namespace.ID? = nil
    var body: some View {
        HStack(spacing: WorkspaceStyle.stepGap) {
            ForEach(mission.stops.indices, id: \.self) { index in
                let current = index == mission.step && mission.state == "active"
                Capsule().fill(MissionTrack.tint(mission, index, waiting: waiting))
                    .frame(width: current ? WorkspaceStyle.currentStep : MissionTrack.bar, height: MissionTrack.bar)
                    .matched(index, in: namespace)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(MissionTrack.accessibilityLabel(mission))
    }
}

private extension View {
    /// `matchedGeometryEffect` when there is a namespace and an id, and nothing otherwise.
    @ViewBuilder func matched<ID: Hashable>(_ id: ID?, in namespace: Namespace.ID?, properties: MatchedGeometryProperties = .frame) -> some View {
        if let id, let namespace { matchedGeometryEffect(id: id, in: namespace, properties: properties) } else { self }
    }
}

/// The shared card surface: one padding and radius for every card, outlined only under Increase Contrast.
struct CardSurface: ViewModifier {
    var padding = WorkspaceStyle.cardPadding
    var fill = WorkspaceStyle.card
    @Environment(\.colorSchemeContrast) private var contrast
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: WorkspaceStyle.cardRadius)
        content.padding(padding)
            .background(fill, in: shape)
            .overlay { if contrast == .increased { shape.strokeBorder(Palette.contrastStroke) } }
    }
}
extension View {
    func card(padding: CGFloat = WorkspaceStyle.cardPadding, fill: Color = WorkspaceStyle.card) -> some View {
        modifier(CardSurface(padding: padding, fill: fill))
    }
}
