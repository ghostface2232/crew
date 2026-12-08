import AppKit
import SwiftUI

/// The icons a project can wear in the sidebar, by group, in the order the picker shows them. A key is the SF Symbol's
/// name, stored as `projects[path].icon`; the board maps the same keys to its own icons, so the two lists change together.
enum ProjectIcons {
    struct Icon: Sendable, Identifiable {
        let key: String
        let name: LocalizedStringResource
        var id: String { key }
    }
    struct Group: Sendable, Identifiable {
        let title: LocalizedStringResource
        let icons: [Icon]
        var id: String { title.key }
    }
    static let folder = "folder"
    /// A few broad groups rather than many narrow ones, so the list scans without a category bar.
    static let groups: [Group] = [
        Group(title: "General", icons: [
            Icon(key: "folder", name: "Folder"), Icon(key: "star", name: "Star"), Icon(key: "heart", name: "Heart"),
            Icon(key: "bookmark", name: "Bookmark"), Icon(key: "flag", name: "Flag"),
            Icon(key: "flag.checkered", name: "Finish"), Icon(key: "tag", name: "Tag"), Icon(key: "pin", name: "Pin"),
            Icon(key: "archivebox", name: "Archive"), Icon(key: "tray", name: "Inbox"), Icon(key: "trash", name: "Trash"),
            Icon(key: "briefcase", name: "Briefcase"), Icon(key: "house", name: "Home"), Icon(key: "lock", name: "Lock"),
            Icon(key: "key", name: "Key"), Icon(key: "bell", name: "Bell"), Icon(key: "gift", name: "Gift"),
            Icon(key: "trophy", name: "Trophy"), Icon(key: "crown", name: "Crown"),
            Icon(key: "checkmark.seal", name: "Verified"), Icon(key: "info.circle", name: "Info"),
            Icon(key: "clock", name: "Clock"), Icon(key: "timer", name: "Timer"), Icon(key: "hourglass", name: "Hourglass"),
            Icon(key: "calendar", name: "Calendar"), Icon(key: "target", name: "Target"),
            Icon(key: "checklist", name: "Checklist"), Icon(key: "link", name: "Link"),
        ]),
        Group(title: "Development", icons: [
            Icon(key: "apple.terminal", name: "Terminal"),
            Icon(key: "chevron.left.forwardslash.chevron.right", name: "Code"),
            Icon(key: "curlybraces", name: "Braces"), Icon(key: "hammer", name: "Tools"),
            Icon(key: "gearshape", name: "Settings"), Icon(key: "slider.horizontal.3", name: "Controls"),
            Icon(key: "cpu", name: "Chip"), Icon(key: "server.rack", name: "Server"),
            Icon(key: "externaldrive", name: "Drive"), Icon(key: "ant", name: "Bug"),
            Icon(key: "puzzlepiece", name: "Extension"), Icon(key: "arrow.triangle.branch", name: "Branch"),
            Icon(key: "flowchart", name: "Workflow"), Icon(key: "shield", name: "Security"),
            Icon(key: "keyboard", name: "Keyboard"), Icon(key: "accessibility", name: "Accessibility"),
            Icon(key: "gauge.with.needle", name: "Gauge"), Icon(key: "waveform", name: "Activity"),
            Icon(key: "wand.and.stars", name: "Magic"), Icon(key: "square.stack.3d.up", name: "Layers"),
            Icon(key: "globe", name: "Web"), Icon(key: "app", name: "App"), Icon(key: "iphone", name: "Phone"),
            Icon(key: "laptopcomputer", name: "Laptop"), Icon(key: "desktopcomputer", name: "Desktop"),
            Icon(key: "tv", name: "TV"), Icon(key: "gamecontroller", name: "Game"), Icon(key: "cloud", name: "Cloud"),
            Icon(key: "shippingbox", name: "Package"), Icon(key: "cube", name: "3D"), Icon(key: "wifi", name: "Network"),
            Icon(key: "brain", name: "AI"), Icon(key: "sparkles", name: "Sparkles"),
            Icon(key: "chart.bar", name: "Chart"), Icon(key: "chart.pie", name: "Pie Chart"),
            Icon(key: "chart.line.uptrend.xyaxis", name: "Trending"),
            Icon(key: "cylinder.split.1x2", name: "Database"), Icon(key: "tablecells", name: "Table"),
            Icon(key: "function", name: "Math"), Icon(key: "magnifyingglass", name: "Search"),
            Icon(key: "lightbulb", name: "Idea"), Icon(key: "flask", name: "Lab"), Icon(key: "atom", name: "Science"),
        ]),
        Group(title: "Creative", icons: [
            Icon(key: "doc.text", name: "Document"), Icon(key: "book", name: "Book"),
            Icon(key: "newspaper", name: "News"), Icon(key: "pencil", name: "Writing"),
            Icon(key: "square.and.pencil", name: "Edit"), Icon(key: "note.text", name: "Notes"),
            Icon(key: "textformat", name: "Text"), Icon(key: "translate", name: "Language"),
            Icon(key: "signature", name: "Signature"),
            Icon(key: "quote.opening", name: "Quote"), Icon(key: "ruler", name: "Ruler"),
            Icon(key: "paintbrush", name: "Design"), Icon(key: "paintpalette", name: "Palette"),
            Icon(key: "square.on.circle", name: "Shapes"),
            Icon(key: "photo", name: "Photo"), Icon(key: "camera", name: "Camera"),
            Icon(key: "play.circle", name: "Play"), Icon(key: "play.rectangle", name: "Player"),
            Icon(key: "video", name: "Video"), Icon(key: "film", name: "Film"), Icon(key: "ticket", name: "Ticket"),
            Icon(key: "music.note", name: "Music"), Icon(key: "mic", name: "Audio"),
            Icon(key: "headphones", name: "Headphones"), Icon(key: "speaker.wave.2", name: "Speaker"),
        ]),
        Group(title: "People & Communication", icons: [
            Icon(key: "person", name: "Person"), Icon(key: "person.2", name: "Team"),
            Icon(key: "person.3", name: "Group"), Icon(key: "person.crop.circle", name: "Profile"),
            Icon(key: "figure.2.and.child.holdinghands", name: "Family"), Icon(key: "face.smiling", name: "Smile"),
            Icon(key: "eye", name: "Eye"), Icon(key: "eyeglasses", name: "Glasses"),
            Icon(key: "hand.point.up.left", name: "Finger"), Icon(key: "hand.raised", name: "Hand"),
            Icon(key: "hand.wave", name: "Wave"), Icon(key: "hand.thumbsup", name: "Like"),
            Icon(key: "tshirt", name: "Clothes"),
            Icon(key: "envelope", name: "Mail"), Icon(key: "paperplane", name: "Send"),
            Icon(key: "bubble.left.and.bubble.right", name: "Chat"), Icon(key: "bubble.left", name: "Comment"),
            Icon(key: "text.bubble", name: "Message"), Icon(key: "quote.bubble", name: "Quote Bubble"),
            Icon(key: "questionmark.bubble", name: "Question"), Icon(key: "megaphone", name: "Announcement"),
        ]),
        Group(title: "Life & Places", icons: [
            Icon(key: "fork.knife", name: "Food"), Icon(key: "cup.and.saucer", name: "Coffee"),
            Icon(key: "wineglass", name: "Drinks"), Icon(key: "birthday.cake", name: "Cake"),
            Icon(key: "carrot", name: "Vegetables"), Icon(key: "pills", name: "Medicine"),
            Icon(key: "stethoscope", name: "Health"), Icon(key: "soccerball", name: "Soccer"),
            Icon(key: "basketball", name: "Basketball"), Icon(key: "figure.run", name: "Jogging"),
            Icon(key: "dumbbell", name: "Workout"), Icon(key: "bicycle", name: "Cycling"),
            Icon(key: "medal", name: "Medal"),
            Icon(key: "cart", name: "Shop"), Icon(key: "creditcard", name: "Payments"),
            Icon(key: "banknote", name: "Money"), Icon(key: "receipt", name: "Receipt"),
            Icon(key: "building.2", name: "Company"),
            Icon(key: "building.columns", name: "Bank"), Icon(key: "graduationcap", name: "Learning"),
            Icon(key: "globe.asia.australia", name: "Earth"), Icon(key: "leaf", name: "Leaf"),
            Icon(key: "tree", name: "Tree"), Icon(key: "mountain.2", name: "Mountain"),
            Icon(key: "tent", name: "Camping"),
            Icon(key: "pawprint", name: "Pets"), Icon(key: "cat", name: "Cat"), Icon(key: "dog", name: "Dog"),
            Icon(key: "sun.max", name: "Sun"), Icon(key: "moon", name: "Moon"), Icon(key: "cloud.sun", name: "Weather"),
            Icon(key: "cloud.rain", name: "Rain"), Icon(key: "snowflake", name: "Snow"),
            Icon(key: "bolt", name: "Lightning"), Icon(key: "drop", name: "Water"), Icon(key: "flame", name: "Fire"),
            Icon(key: "airplane", name: "Travel"), Icon(key: "car", name: "Car"), Icon(key: "bus", name: "Bus"),
            Icon(key: "tram", name: "Train"), Icon(key: "sailboat", name: "Boat"),
            Icon(key: "location", name: "Location"), Icon(key: "mappin", name: "Map Pin"),
            Icon(key: "map", name: "Map"),
        ]),
    ]
    /// The groups with only the icons whose name in the app's language, or whose key, contains `query`, as the board
    /// matches; a group left empty drops out.
    static func matching(_ query: String) -> [Group] {
        let query = query.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else { return groups }
        return groups.compactMap { group in
            let icons = group.icons.filter {
                String(localized: $0.name).localizedStandardContains(query) || $0.key.localizedStandardContains(query)
            }
            return icons.isEmpty ? nil : Group(title: group.title, icons: icons)
        }
    }
    /// The keys this Mac can draw; another app's key, or one an older macOS lacks, falls back to the folder.
    private static let shown: Set<String> = Set(groups.flatMap(\.icons).map(\.key).filter {
        NSImage(systemSymbolName: $0, accessibilityDescription: nil) != nil
    })
    /// The table's key for a stored one.
    static func key(_ stored: String?) -> String { stored.flatMap { shown.contains($0) ? $0 : nil } ?? folder }
    /// The symbol to draw for a stored key.
    static func symbol(_ stored: String?) -> String {
        let key = key(stored)
        // The desktop's screen is solid even in monochrome; the bare display matches the other outlines.
        return key == "desktopcomputer" ? "display" : key
    }
    /// The filled cut for a white glyph on a colored tile, as in the Settings sidebar, where the symbol has one.
    static func filledSymbol(_ stored: String?) -> String {
        let key = key(stored), filled = key + ".fill"
        return NSImage(systemSymbolName: filled, accessibilityDescription: nil) != nil ? filled : key
    }
}

/// Chooses a project's icon, opened from its sidebar row. Each click is saved at once and the sidebar follows the
/// daemon's broadcast, so the picker stays open for another try, as Finder's does.
struct ProjectIconPicker: View {
    var store: CrewStore
    let path: String
    let name: String
    /// A grid of these, each group wrapping into rows of `columns`.
    static let cell: CGFloat = 40
    static let columns = 10
    static let cellRadius: CGFloat = 8
    static let glyph = Font.system(size: 18)
    /// The current icon in the header.
    static let tile: CGFloat = 36
    static let tileGlyph = Font.system(size: 20)
    /// The list under the search field, its pinned label included, sized so a row is cut at the bottom to show it scrolls.
    static let listHeight: CGFloat = 360
    /// How far up from the list's bottom rows fade while more lies below. The system's soft edge needs a bar and hides
    /// what is under it, so this edge, which has none, is a mask, as AgentGauge's popover fades its glass-backed list.
    static let bottomFade: CGFloat = 28
    /// The scroller's lane, taken from the popover's trailing padding so it runs beside the grid rather than over its
    /// last column.
    static let scrollerGutter = Space.l
    @State private var query = ""
    @State private var scroll = ScrollPosition()
    @State private var offset: CGFloat = 0
    @State private var moreBelow = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// A group label's height with its gap below, measured; where each group sits in the list is worked out from it.
    @State private var labelHeight: CGFloat = 0
    var body: some View {
        let current = ProjectIcons.key(store.state.projects?[path]?.icon)
        let key = CrewStore.projectIconKey(path)
        let groups = ProjectIcons.matching(query)
        let anchors = anchors(groups)
        let top = groups.indices.last { anchors[$0] <= offset + 1 }
        VStack(alignment: .leading, spacing: Space.xl) {
            HStack(spacing: Space.ml) {
                Image(systemName: ProjectIcons.symbol(current)).font(Self.tileGlyph).symbolVariant(.none).symbolRenderingMode(.monochrome)
                    .foregroundStyle(.secondary)
                    .frame(width: Self.tile, height: Self.tile)
                    .background(WorkspaceStyle.rowFill, in: RoundedRectangle(cornerRadius: WorkspaceStyle.rowRadius, style: .continuous))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: Space.xxs) {
                    Text(name).font(Typeface.bodyStrong).lineLimit(1)
                    Text((path as NSString).abbreviatingWithTildeInPath).font(Typeface.caption).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.middle)
                }
            }
            // Typing starts the list over from its first match.
            TextField("Search Icons", text: Binding(get: { query }, set: { query = $0; scroll.scrollTo(edge: .top) }))
                .surfaceTextField()
            ScrollView {
                // Not lazy: the list is short, and opening scrolls to an offset worked out from every group's height.
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
                        VStack(alignment: .leading, spacing: 0) {
                            if index > 0 { label(group.title) }
                            ForEach(Array(stride(from: 0, to: group.icons.count, by: Self.columns)), id: \.self) { row in
                                HStack(spacing: 0) {
                                    ForEach(group.icons[row..<min(row + Self.columns, group.icons.count)]) { icon in
                                        IconCell(icon: icon, selected: icon.key == current) {
                                            Task { await store.setProjectIcon(path, icon.key == ProjectIcons.folder ? nil : icon.key) }
                                        }
                                    }
                                }
                            }
                        }
                        .padding(.bottom, index == groups.count - 1 ? 0 : Space.xl)
                        .accessibilityElement(children: .contain).accessibilityLabel(Text(group.title))
                    }
                }
            }
            // The top group's label stays while its rows scroll past, and each later group's label scrolls up under it.
            // As the list's bar, rows blur and fade beneath it with the system's soft edge, as in the detail panel; the
            // popover's glass has no solid color to hide them behind.
            .safeAreaBar(edge: .top, spacing: 0) {
                label(top.map { groups[$0].title } ?? "No Matching Icons")
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: {
                        let first = labelHeight == 0
                        labelHeight = $0
                        // Opens with the current icon's row in the middle, as the board does, once the label is measured.
                        if first { reveal(current) }
                    }
                    .accessibilityHidden(!groups.isEmpty)
            }
            .scrollEdgeEffectStyle(.soft, for: .top)
            .mask {
                VStack(spacing: 0) {
                    Color.black
                    LinearGradient(stops: [.init(color: .black, location: 0),
                                           .init(color: .black.opacity(moreBelow ? 0.4 : 1), location: 0.55),
                                           .init(color: moreBelow ? .clear : .black, location: 1)],
                                   startPoint: .top, endPoint: .bottom)
                        .frame(height: Self.bottomFade)
                }
                .animation(Motion.reduced(Motion.fade, reduceMotion), value: moreBelow)
            }
            .onScrollGeometryChange(for: Bool.self) { $0.visibleRect.maxY < $0.contentSize.height - 1 } action: { _, now in moreBelow = now }
            .scrollPosition($scroll)
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top } action: { _, now in offset = now }
            .disabled(!store.connected)
            .contentMargins(.trailing, Self.scrollerGutter, for: .scrollContent)
            .padding(.trailing, -Self.scrollerGutter)
            .frame(height: Self.listHeight)
            HStack(spacing: Space.l) {
                if let error = store.actions[key]?.error {
                    ErrorLabel(message: error).font(Typeface.caption).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                Button("Reset to Folder") { Task { await store.setProjectIcon(path, nil) } }
                    .pillButton().disabled(!store.connected || current == ProjectIcons.folder)
            }
        }
        // As wide as the grid, so a long path truncates and an error wraps rather than widen the popover.
        .frame(width: Self.cell * CGFloat(Self.columns), alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(WorkspaceStyle.cardPadding)
    }
    private func label(_ title: LocalizedStringResource) -> some View {
        Text(title).font(Typeface.caption).foregroundStyle(.secondary)
            .padding(.leading, WorkspaceStyle.rowTitleInset).padding(.bottom, Space.s)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
    private func rowsHeight(_ group: ProjectIcons.Group) -> CGFloat {
        CGFloat((group.icons.count + Self.columns - 1) / Self.columns) * Self.cell
    }
    /// Where each group's first row sits in the list. The first group's label is the list's top bar, so only later
    /// groups have a label in it.
    private func anchors(_ groups: [ProjectIcons.Group]) -> [CGFloat] {
        var y: CGFloat = 0
        return groups.indices.map { index in
            if index > 0 { y += labelHeight }
            defer { y += rowsHeight(groups[index]) + Space.xl }
            return y
        }
    }
    /// The height rows show in, under the label.
    private var visibleHeight: CGFloat { Self.listHeight - labelHeight }
    /// The furthest the full list scrolls.
    private func end(_ anchors: [CGFloat]) -> CGFloat {
        guard let last = ProjectIcons.groups.last, let lastAnchor = anchors.last else { return 0 }
        return max(0, lastAnchor + rowsHeight(last) - visibleHeight)
    }
    /// Scrolls the full list so the row holding `key` sits in the middle.
    private func reveal(_ key: String) {
        let groups = ProjectIcons.groups, anchors = anchors(groups)
        guard let index = groups.firstIndex(where: { $0.icons.contains { $0.key == key } }),
              let position = groups[index].icons.firstIndex(where: { $0.key == key }) else { return }
        let row = anchors[index] + CGFloat(position / Self.columns) * Self.cell
        let y = min(max(0, row - (visibleHeight - Self.cell) / 2), end(anchors))
        if y > 0 { scroll.scrollTo(y: y) }
    }
}

private struct IconCell: View {
    let icon: ProjectIcons.Icon
    let selected: Bool
    let action: () -> Void
    @State private var hovering = false
    var body: some View {
        Button(action: action) {
            Image(systemName: ProjectIcons.symbol(icon.key)).font(ProjectIconPicker.glyph)
                // Outlined and in one color, as in the sidebar, so devices' screens do not read as solid.
                .symbolVariant(.none).symbolRenderingMode(.monochrome)
                .foregroundStyle(selected ? AnyShapeStyle(.white) : AnyShapeStyle(.primary))
                .frame(width: ProjectIconPicker.cell, height: ProjectIconPicker.cell)
                .background {
                    let shape = RoundedRectangle(cornerRadius: ProjectIconPicker.cellRadius, style: .continuous)
                    if selected { shape.fill(Palette.accent) } else if hovering { shape.fill(Pill.fill) }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(Text(icon.name))
        .accessibilityLabel(Text(icon.name))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
