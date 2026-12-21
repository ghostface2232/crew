# Design tokens (native macOS app)

Every size, gap, color and type style in the native app comes from `native/Sources/Crew/DesignTokens.swift`. Views name a token instead of writing a number, so a change made there reaches every screen. This page lists each token and where it is used. The web board has its own CSS and is not covered here.

When no token fits, add one here and in the file; do not write the number in the view.

Some numbers stay outside the token file.
- **Geometry a single view owns** is a named constant next to its code, listed under Composite views below. Examples are `MissionTrack.bar` and `EvidenceTile.minWidth`, the heading widths in `BoardView`, and the Settings sidebar width and app icon sizes.
- **Bare numbers** are left only where a name would add nothing:
  - motion (durations, delays, and the small offsets of a transition)
  - 1-point hairlines
  - opacity steps inside a view's own gradient or mask
  - two values tied to AppKit, each with a comment: an editor placeholder's 5-point inset (the text view's line fragment padding), which the answer row's text editor and its placeholder share

## Spacing — `Space`

One scale for gaps (`spacing:`) and padding. Values between two steps are rounded to the nearer step.

| Token | Points | Typical use |
| --- | --- | --- |
| `xxs` | 2 | A name over its role |
| `xs` | 4 | A title over its meta line; rows in a list (`rowGap`) |
| `s` | 6 | Items in a chip line or meta line; between a summary label's symbol and words; between a glass bar's segments (`barGap`) |
| `m` | 8 | Items in a row; gap between a row's mark and title; the window inset |
| `ml` | 10 | A mark or icon beside its text; vertical padding of the attention banner and a debate point |
| `l` | 12 | Controls in a group; a list row's top and bottom padding; gray inset padding |
| `xl` | 16 | Blocks inside a card; the gap between cards; banner padding |
| `xxl` | 20 | Sheet and header spacing |
| `x3l` | 24 | Detail panel and sheet padding |
| `x4l` | 28 | Sections of the detail panel |
| `x5l` | 32 | The page heading's columns |
| `x6l` | 40 | The page margin |

## Layout — `WorkspaceStyle`

These aliases name a role for a scale step. Use the alias when the role fits, so changing a role means changing one line.

| Token | Value | Role |
| --- | --- | --- |
| `pageMargin` | 40 | The page's side margin and the room below its last card |
| `pageTop` | 12 | Above the page heading |
| `cardPadding` | 16 | Inside every card |
| `cardGap` | 16 | Between cards, across and down |
| `blockGap` | 16 | Between blocks stacked inside a card or section |
| `sectionGap` | 28 | Between detail panel sections |
| `bannerPadding` | 16 | The connection banner. The attention banner is smaller, with `Space.ml` × `Space.l` padding and `rowRadius` corners |
| `panelPadding` | 24 | Detail panel |
| `panelWidth` | 420 | The detail panel's width until the user drags it; a drag keeps to `panelMinWidth` (360) to `panelMaxWidth` (760), and the page keeps `panelPageRoom` (240) visible beside it and its inset, so a narrow window lowers the limit. `panelWidth(_:page:)` applies all three |
| `panelHandleWidth` | 12 | The strip on the panel's leading edge that takes a resize drag |
| `rowInsets` | 12 top and bottom, 4 at the sides | Job rows, session rows and a question's choices. Because they have no fill, their contents start and end on the card's leading and trailing lines (`rowTitleInset`) |
| `rowGap` | 4 | Between rows in a list of one kind, such as a mission's jobs or the list cards (Recently finished, Other jobs, Lead sessions). The hairline between two rows runs through its middle |
| `rowMarkGap` | 8 | Between a row's mark and its title, so the title starts where a mission's title does after its lead mark |
| `rowBleed` | 8 | How far a selected or hovered row's fill extends past each side of the row, keeping its corners concentric with the card's |
| `rowFillReach` | 3 | How far a selected or hovered row's fill extends above and below the row, covering the hairlines in the gaps around it |
| `rowListTrim` | 5 | A list of rows ends this much short of its last row, applied with `rowListEnd()`. A filled last row then sits as far from the card's bottom edge (or from a block `Space.xl` below) as `rowBleed` leaves it from the card's sides |
| `insetPadding` | 12 | Padding inside the gray inset (`inset()`) that holds a detail section's contents |
| `iconColumn` | 20 | The column a row's icon or mark sits in, so titles line up |
| `titleInset` | 6 | Titles outside a card (page heading, Agents) sit this far in from the cards' edge, since a rounded corner pulls the card's edge in visually |
| `rowTitleInset` | 4 | The same correction inside a card, aligning its contents on one leading line: mission titles and meta lines, mission stop names, notes, outcomes and foot lines; list card titles, rows and the hairlines between them; agent and issue card headers; the setup card's items; and detail section titles |
| `factLabelWidth` | 72 | A fact's label column in the detail panel; `factColumnGap` (16) and `factRowGap` (8) space its grid |
| `eventTimeWidth` | 58 | The time column of a job's own events in the detail panel |
| `elapsedColumn` | 28 | The elapsed time at a row's end, so short and long times line up |
| `rowSpacer` | 8 | The least room between a row's text and what follows it |
| `summaryBarHeight` | 6 | Height of the summary bar and a mission track's segments |
| `barGap` | 6 | Between glass segments in the summary bar and a mission track. At 4 points, a segment's tint still showed on the tip of the next |
| `stepGap` | 4 | Between a folded mission's steps, which are flat rather than glass |
| `currentStep` | 16 | Length of a folded mission's current step; the others are as long as `summaryBarHeight` |
| `usageBarHeight` | 3 | An agent's usage bar |
| `editorHeight` | 80–180 | A message editor grows within this range; a question's answer row (`otherAnswerLines`) expands up to 4 lines |
| `liveDiffHeight` | 360 | A running turn's diff scrolls within this height in the job details |
| `panelShadowRadius` | 26 | The detail panel's shadow, offset by `panelShadowOffset` (−8, 8) |
| `composerShadowRadius` | 20 | The composer's shadow, `composerShadowOffset` (6) below it |
| `windowInset` | 8 | The toolbar items' distance from the window edge, kept by floating panels |

## Windows — `WorkspaceStyle`

| Token | Value | Use |
| --- | --- | --- |
| `pageMaxWidth` | 1280 | The page stops widening here and centers |
| `contentMinWidth` | 608 | The page column's minimum width: the minimum panel, its inset and the page room, so both limits hold at once |
| `windowMinHeight` | 560 | The main window's minimum height |
| `windowDefaultSize` | 1180 × 780 | The main window's first size |
| `sidebarWidth` | 180 / 210 / 300 | The project sidebar's minimum, ideal and maximum width |
| `sidebarFade` | 24 | How far the sidebar's project list fades out under the pinned All Projects row and above Settings |
| `composerWidth`, `composerIdleWidth` | 640, 440 | The composer open, and at rest as one line |
| `composerInset`, `composerRadius` | 8, 22 | From the composer's edge to its round buttons, and its corner, concentric with them |
| `composerBottom`, `composerRoom` | 20, 44 | Below the composer, and the height it covers, which the page adds below its last card |
| `composerTextHeight`, `replyTextHeight` | 220, 120 | How tall a message grows in the composer and in a lead's panel before it scrolls |
| `approvalTextHeight` | 240 | How tall the command or input a lead asks to run grows before it scrolls |
| `leadPickerWidth`, `leadPickerListHeight` | 320, 200 | The popovers that pick a lead or a project, and their lists |
| `effortBar`, `effortInset`, `effortStop` | 26, 2, 4 | The bar that sets a lead's effort, the gap around its knob, and the dot at each stop |
| `attachmentSize` | 56 | An image attached to a message |
| `Welcome.width` | 480 | The welcome sheet; the rest of `Welcome` sets its picture (232 high, inset by a 10-point `gutter`), agent columns (116), the prompt's send button (26), and dots to match the board's `Onboarding.module.css`. The picture's corner is the system sheet's (about 18 points, which an app cannot set) less the gutter, so the two stay concentric |
| `settingsSize` | 720 × 620 | The Settings window, which shrinks no smaller than `settingsMinSize` (640 × 570) |

## Radii

| Token | Points | Use |
| --- | --- | --- |
| `cardRadius` | 20 | Cards and the connection banner |
| `panelRadius` | 18 | The floating detail panel: concentric with the window corner across `windowInset`, and equal to the toolbar capsules |
| `fieldRadius` | 14 | Text fields and editors (`fieldSurface()`) |
| `focusOutline` | 2 | The accent outline a plain text field takes while focused, in place of the system's focus ring |
| `rowRadius` | 12 | A selected or hovered row's fill, gray insets, thumbnails and the attention banner |
| capsule | — | Chips, pill buttons, and segments of the summary bar and a mission track |
| circle | — | Icon buttons and a question choice's number |

## Color — `WorkspaceStyle` surfaces and `Palette`

Surfaces change between light and dark appearances. In light mode, the page is white with gray cards on it, like a System Settings pane's groups. In dark mode, cards are lighter than the page. Status colors are system colors, so they follow accessibility settings.

| Token | Use |
| --- | --- |
| `canvas` | The page background: white in light mode, `#0B0B0C` in dark |
| `card` | Cards: `#F6F6F7` in light mode, `#1C1C1E` in dark |
| `surface` | The detail panel and fields: white in light mode, `#1C1C1E` in dark |
| `rowFill` | Gray insets and evidence thumbnails on a surface. Its light-mode tint leans blue like `card`, so an inset on the white panel matches the card's gray |
| `hairline` | Field and thumbnail outlines, and the line between two rows on a card. Cards and the detail panel have none (`Palette.contrastStroke` outlines them under Increase Contrast) |
| `Palette.accent` | Running work and the current step |
| `Palette.success` | Done |
| `Palette.warning` | Waiting, stalled, unsaved, usage at 70% or more or a window reported tight |
| `Palette.danger` | Failed, errors, refusals, usage at 90% or more or at its limit |
| `Palette.claude` | Claude's terracotta (`#d97757`, `#e58a6c` in dark mode) on the lead picker's selection when Claude leads; Codex keeps the accent |
| `Palette.merged` | A merged PR, in GitHub's own purple (`#8250df`, `#a371f7` in dark mode) |
| `Palette.attention(color)` | A card or banner that needs attention (the connection banner), tinted 7% with its status color. A request in the detail panel stays untinted; rows waiting on the user also stay untinted and show their state through their status icon |
| `Palette.chip(color)` | A chip's background, 12% of its status color |
| `Palette.selection` | The row whose details are open: a neutral 6% primary fill over what the row sits on, in both appearances |
| `Palette.hover` | A row under the pointer that a click would open: a 3% primary fill over what the row sits on |
| `Palette.contrastStroke` | Outlines when Increase Contrast is on |
| `Palette.panelShadow` | The detail panel's shadow: black at 14% in light mode, 40% in dark, where a lighter shadow vanishes into the canvas |

Status text (chips, tinted pills, verdict words, red error text) goes through `Color.ink(_:)`: the status color mixed 22% toward black in light mode and 35% toward white in dark mode. It reaches about 3:1 contrast on its tint, and red captions reach about 5:1 on a card (4.5:1 on a selected row).

## Type — `Typeface`

Titles use SF Pro Rounded and headlines SF Pro Display. Body text uses SF Pro Text, and source text uses SF Mono.

| Token | Size / weight | Family | Use |
| --- | --- | --- | --- |
| `pageTitle` | 38 semibold | Rounded | The page heading |
| `number` | 40 regular | Rounded | Summary counts, in proportional digits: counts do not change often enough to need a fixed width |
| `section` | 21 semibold | Display | Page section titles, such as Agents |
| `title` | 19 semibold | Rounded | Card, mission and detail titles |
| `emptyTitle` | 18 regular | Rounded | Empty states |
| `cardTitle` | 17 semibold | Rounded | Agent names; a podium's score in Model Scores |
| `minorTitle` | 16 semibold | Rounded | Titles of suggestions that are not work under way: an issue card's title |
| `headline` | 16 medium | Display | The request in an approval or question; a debate round's title |
| `subheadline` | 14 semibold | Text | Detail section titles |
| `bodyStrong` | 14 medium | Text | Row titles, report headings, a detail item's title, a model's name in Model Scores |
| `body` | 14 regular | Text | What the user types: message editors, the composer; a question's answer row and its choices take `callout` |
| `calloutStrong` | 13 medium | Text | Pill buttons, agent names in events, and the attention banner |
| `callout` | 13 regular | Text | Text in the detail panel: facts, reports, debate messages and points, notes |
| `captionStrong` | 12 semibold | Text | The current mission step's name on the track; other step names use `caption` |
| `chip` | 12 medium | Text | Status chips, summary labels, a mission stop's name above its jobs, and the Wrap-up label |
| `caption` | 12 regular | Text | Meta lines, usage, times, and a model's counts and summary |
| `micro` | 11 semibold | Text | Chevrons that go somewhere: rows and the attention banner |
| `code` | 13 regular | Mono | Diff stats, file paths, code blocks |
| `codeSmall` | 12 regular | Mono | Ids |

`calloutSize` exposes the callout's point size for layout that counts its lines.

## Symbols — `Symbol`

A symbol inside a label takes the label's font. These tokens are for symbols that stand alone.

| Token | Size / weight | Use |
| --- | --- | --- |
| `badge` | 9 bold | A small chevron that folds or reveals what is under it |
| `control` | 11 semibold | The glyph of an icon button or the send button |
| `large` | 17 medium | Thumbnail placeholders |
| `empty` | 30 light | Empty state illustrations |
| `stance` | 14 medium | A debate point's stance mark |
| `dot` | 6 regular | A small dot before words, such as Unsaved changes |
| `indicator` | 8 pt | A dot drawn as a shape that marks a row on its own, such as the Settings sidebar's update-ready dot or a project waiting on the user (orange) or at work (accent) in the window's sidebar. It turns white on a selected row's accent |
| `controlFrame` | 16 pt | The frame a control glyph sits in |
| `chevronNudge` | 0.5 pt | A sideways chevron shifts this far toward its point, where its frame leaves it looking off center |

## Agent marks — `MarkSize`

| Token | Points | Use |
| --- | --- | --- |
| `inline` | 13 | Beside caption text |
| `row` | 16 | A job or session row's leading mark: the agent that ran it, so the row's detail line leaves the agent's name out |
| `list` | 20 | The compact agent list; a model's row in Model Scores |
| `card` | 22 | Agent cards, Settings role headers and the podium's second and third places |

## Composite views

These views keep their own geometry next to their code, built from the tokens above.

**Mission track (`MissionTrack`).** A mission's stops are drawn as a segmented bar, like the summary bar.
- Each stop is a Liquid Glass capsule `bar` (6 points) tall. Segments share the width equally, with `barGap` (6 points) between them, from the card's leading line to its trailing line (`rowTitleInset`).
- Each stop's name sits `Space.m` below its segment's leading edge on one line, truncated to the segment's width. Segments have no minimum width: in a long plan they shrink together to stay inside the card, and a name wider than its segment is cut at the segment's edge.
- On an active mission, the stop in progress is tinted with `Palette.accent`, or `Palette.warning` while the mission waits on the user, and its name is `captionStrong` in that color's ink. Other names are `caption` in secondary, except the stop where a mission ended without passing it, which keeps `captionStrong`.
- Passed stops, and the stop where a mission ended, take the passed color: 50% primary while active, 70% secondary once done, and 55% secondary once abandoned. At 40%, an abandoned mission's passed stops came out the same white as `upcoming` in dark mode.
- Stops not reached yet take `upcoming` (12% black in light mode, 22% white in dark).
- Each segment has its own glass effect. Inside a `GlassEffectContainer`, one segment's tint runs into the end of the next, even with the container's spacing set to zero.
- VoiceOver reads the track as one element: the step number, the step count, and the step's name, or that all steps passed.

**Mission card (`MissionPanel`).** Open or folded, the head is one line `IconButton.diameter` tall, so the lead's mark and the title stay put as the card folds. The mark sits `Space.m` plus `Space.xxs` before the title.
- Open, the head ends with a `StatusBadge` only when there is more to say than the track (waiting, stalled, failed, done, abandoned) and the options menu. A foot band below a `hairline` holds the pull requests on the left and the lead, elapsed time, and job count on the right, `Space.m` above and below; the facts take a pull request's height, so the band keeps one height with or without them.
- Folded, the head ends with the stops as steps (`MissionSteps`): flat capsules `summaryBarHeight` tall and as long, `stepGap` apart, the current one `currentStep` long. Then the current stop's name (or what the mission waits on, or how it ended) in `captionStrong`, the elapsed time, and a chevron.
- Folding, each segment of the track shrinks into its step and the current stop's name moves beside them (`matchedGeometryEffect`, animated with `Motion.expand`); opening reverses it. Under Reduce Motion the card changes at once.
- A pull request in the foot is its symbol and number with its most urgent status word in that status's ink, as tall as the facts; only hovering gives it a `rowFill` square.

**List rows (`ListRow`).** Job rows, session rows, and a question's choices are drawn like rows in a System Settings group.
- A row has no fill at rest. A `hairline` separates it from the row above, running from the card's leading line to its trailing line through the middle of `rowGap`. The lower row draws the hairline, so a row that comes or goes takes its line with it, and the first row of a list has none.
- A row's mark sits in `iconColumn` on the card's leading line, aligned under a mission's lead mark. Its title starts `rowMarkGap` after the mark, aligned under the mission's title.
- The selected row takes a `Palette.selection` fill with `rowRadius` corners. The fill extends `rowBleed` past each side and `rowFillReach` above and below, covering the hairlines there; its contents do not move. When a list ends a card or comes `Space.xl` before another block, it ends `rowListTrim` short, so a filled last row sits as far from what is below it as from the card's sides. Under Increase Contrast, the fill takes a `Palette.contrastStroke` outline.
- The fill is drawn over the color of what the row sits on: `card` on a card, and `surface` in the detail panel, which sets the `rowBackdrop` environment value. That base color is what hides the hairline the next row draws.
- A row that a click would open takes the same shape with a `Palette.hover` fill while the pointer is over it. The pointer counts as over a row to the middle of the gap above and below, so the fill passes from one row to the next without a blank band, and a selected row draws over a hovered neighbor. A question's choices take this fill only while they can be answered; a lead session's choices, which are answered in its own app, never do.
- A request's headline above its choices starts on the same leading line as their marks.
- Under a mission stop's name, the first row starts `Space.xs` lower than `rowGap` alone would put it, so a hovered or selected row's fill stays clear of the name.

**Summary bar (`WorkspaceSummary`).** The bar is `summaryBarHeight` (6 points) tall and made only of its colored segments, `barGap` (6 points) apart. Each segment is its own Liquid Glass capsule, tinted with its count's color, like a mission track's segments. The bare track—glass tinted with `MissionTrack.upcoming`—shows only when every count is zero. Above the bar, each label's symbol sits `Space.s` before its words, and In progress uses the same status symbol as running work elsewhere.

**Detail sections (`detailSection`, `DetailItem`).** A section is a `subheadline` title over a gray inset.
- The inset holds items `Space.l` apart.
- An item is a title row in `bodyStrong`, then its body starting `Space.xs` below it at the same leading edge, never beside the title. The title row may lead with a status symbol, and it ends with the item's status words, marks or own action.
- Text inside the panel is one size: prose and values alike in `callout`, code in `code`, and supporting lines in `caption`. It stays below the title row, as the overview facts do.
- Examples are a check and what it ran, Runs with, a relayed approval, a round of changes, and a debate's Lead and worker replies.
- The overview facts at the top of the panel are the one two-column name–value table.

**Debate (`DebateRound`).** A round's title is `headline`. The lead's message and the worker's reply each carry a 2-point edge on the left, accent for the lead and the neutral track color for the worker.
- The latest round starts open, and earlier rounds start folded to their title.
- A round's open or folded state is fixed when it first appears, so a round arriving later does not fold the one being read.
- When the first turns predate the recorded conversation, a caption says which turns are missing.

**Project icon picker (`ProjectIconPicker`).** Under the header sits a `surfaceTextField` search field, followed by the list at `listHeight` (360 points) tall including the top group's label, sized so a row is cut off to show that the list scrolls. That label serves as the scroll view's top bar (`safeAreaBar`) with a soft scroll-edge effect, so rows blur and fade beneath it rather than passing behind it, since the popover's glass has no solid color to hide them. The bottom edge has no bar for that effect, so while more lies below, a `bottomFade` (28-point) gradient mask fades the rows out there, as in AgentGauge's popover. The scroller runs in a `scrollerGutter` (`Space.l`) lane taken from the popover's trailing padding, beside the grid rather than over its last column. Groups sit `Space.xl` apart for easy scanning, each placing a `caption` label `Space.s` above rows of ten `cell` (40-point) buttons with an 18-point glyph and `cellRadius` (8-point) corners. The popover is as wide as the grid. Glyphs are drawn monochrome and unfilled; `desktopcomputer` uses `display`, whose screen is not solid. The header tile is `tile` (36 points) with a 20-point glyph.

**Project row menu (`RowMenu`).** While a project's right-click menu is open, its row shows a `Pill.fill` fill with `radius` (8-point) corners, `inset` (10 points) from the sidebar's edges, so it matches the selected row's shape. A selected row keeps its selection instead.

**Panel resize (`PanelResizeHandle`).**
- Dragging the detail panel's leading edge resizes it with no animation, so it follows the pointer. The width is kept across launches.
- Double-clicking the edge returns the panel to `panelWidth` with `Motion.panel`.
- The edge shows the frame-resize pointer, and a 5 × 44 pt grip fades in on hover. VoiceOver adjusts the width in 40-point steps.
- Content reflows with the width. A debate's round stepper drops its step names when they no longer fit.

**Detail panel header (`DetailHeader`).**
- The status and title are pinned above the details. The title runs to two lines at most, and what the work is doing now appears as a `callout` subtitle under it.
- Once details scroll under the header, a veil fades in over 0.25 seconds. The veil is the panel's surface at 100%, 90%, 60% and 0% opacity, laid over an `ultraThinMaterial` blur that thins out from halfway down.
- The veil extends `Space.x6l` (40 points) below the header. When the details are at the top, no veil shows.

## Motion — `Motion`

Shared transitions use `Motion.reduced` to respect Reduce Motion. `WorkflowStrip` applies its pulse directly and checks `reduceMotion` before animating.

**Where motion starts.** Incoming changes animate across the window under `reflow` from one place: `Motion.arrive`. `CrewStore.state` wraps daemon updates in it whenever `BoardState.rearranges` reports a layout or item change; updates confined to a running job's or session's status line, clock, or counters (`Job.placed`, `ClaudeSession.placed`) arrive many times a second and apply without animation. State outside `state`—usage, limits, connection status, issue suggestions, and the setup checklist—is also set inside `Motion.arrive` at its source. Views therefore keep no list of external values to animate. Blocks that come and go declare `.transition(.card)` (fade, 0.96 scale, and 4-point blur), and neighbors move into place around them. A view animates only changes of its own making, such as a search, a selection or Show More. The activity log is the exception: it is kept apart from `state` and applied without animation, and the Activity list animates on its newest event. Before this, each page animated only the values it listed by hand, so anything omitted, such as the connection banner or issue cards, shifted the page without motion.

Two layout rules keep a moving block from travelling further than the change itself:

- A card keeps one view identity wherever it sits. Because the page's cards are subviews of a single layout (`Columns` in `BoardView.swift`), a card that changes column or width moves there as itself and keeps its state. Inside separate per-column stacks, changing columns removed it from one stack and inserted a new view in the other, making it look like a card flying off while fading.
- On Needs You and on the pages of cards, the empty state sits over the cards' area rather than above it, so the last leaving card and first arriving card stay in place instead of shifting by the empty state's height.

A spinning status symbol (`StatusLabel(spins:)`, used for an active mission's chip and a working agent's) rotates through `Turning`, a layer animation on a picture of the symbol: clockwise, four seconds a turn, around the symbol's ink center, and stationary under Reduce Motion. A SwiftUI animation that never ends renders the window's whole view graph on every frame, which for one symbol took a quarter of a core. The symbol carries its own color into the picture: a picture does not follow a change to a foreground style it only inherits, so a chip that turned from Ready to Working would keep Ready's gray.

| Token | Animation | Use |
| --- | --- | --- |
| `content` | smooth, 0.3 s | A control or block changing its words or size: Copied, Saving…, Undo/Keep, a reveal opening |
| `expand` | smooth, 0.38 s | A card opening or closing, with the cards around it moving along |
| `reflow` | smooth, 0.42 s | Work arriving or leaving on its own: cards and rows come and go, and neighbors move into place |
| `panel` | smooth, 0.26 s, no bounce | The detail panel coming in or going out |
| `page` | ease out, 0.22 s | A page replacing another |
| `fade` | ease out, 0.25 s | The detail header's veil |
| `enter` / `leave` | ease out 0.28 s after 0.06 s / ease in 0.14 s | An opening card's contents arriving after it starts to open, and leaving before it closes |
| `swapIn` / `swapOut` | ease out 0.24 s after 0.08 s / ease in 0.12 s | A pill's new words arriving once the old have left, both within the `content` resize |

A pill or glass pill whose words follow state, such as Copied, Saving… or Keep after Undo, applies `.morphs(on:)` to that state. The style resizes the capsule with `content`; an animation set outside the button does not reach it. Meanwhile the old words leave with `swapOut` and the new arrive with `swapIn`, each faded, scaled to 0.9 and blurred 2 points at its far end. Both are clipped to the capsule, so words never spill out of it or squeeze while it resizes.

## Controls

| Kind | How | Use |
| --- | --- | --- |
| Primary | `.glassPillButton()`, or `.glassPillButton(prominent: false)` for clear glass: Liquid Glass at the pill's size and face. Glass pills side by side share a `GlassEffectContainer` | Send, Save (instructions), Install (setup), approval decisions, the ones beside the main choice in clear glass |
| Pill | `.pillButton()`; a destructive role tints it with the danger color, and `.pillButton(selected: true)` tints a toggle with the accent when it is on | Retry, Copy, Undo/Keep, Check Again, Cancel Job; Compare (evidence) |
| Icon | `.iconButton()`: `IconButtonStyle`, a `Pill.fill` circle of `IconButton.diameter` (28 points), a little larger than a chip, with its symbol in `Symbol.control`; `.iconButton(prominent: true)` fills it with the accent, and `glass: true` draws it in Liquid Glass instead | Close, Show Job, expand a mission; Add in the composer (glass); Send in the composer and Send Answer (both prominent, glass). |
| Chip | `.chip(color)`: `Typeface.chip` inked in its color, in a `Palette.chip` capsule with `Chip.insets` (5 × 8), outlined under Increase Contrast. `StatusLabel` draws status with it, passing `Chip.symbolInsets` (6 on the leading side) because the symbol's own side bearing already spaces it from the edge; `.chip(color, in:)` gives it another shape, such as a PR's rounded square | Status of missions and agents; a model's verdict word. Job and session rows and the History table show `StatusIcon`, the status symbol alone, with the word as its tooltip and accessible name |
| Field | `.fieldSurface()`: the `surface` fill in a `hairline` outline at `fieldRadius`. `MessageEditor` pads it by `Space.ml` and can show a tertiary `prompt` where typing starts; `.surfaceTextField()` gives a text field the same surface at a pill's height (`Space.ml` across, `Pill.insets` top and bottom) | Message editors. A question's answer row is the same surface and outline as a pill whose corner is `IconButton.diameter / 2 + Space.xs`, so it runs concentric with the send button inside it |
| Error | `ErrorLabel`: an `exclamationmark.circle` label in `Palette.danger` through `Color.ink(_:)`, selectable; the caller sets its type. `ActionMessage` shows a failed action with it | Failed actions, the composer, setup, update errors, out-of-scope files |
| Reveal | `RevealToggle`: `captionStrong` secondary words with a `Symbol.badge` chevron that turns over, no fill; the words and the room around them take the click. VoiceOver reads its `subject` and whether it is expanded | Show all / Show less, an earlier debate round, a full reply, the end of a check's output, the original task |
| Stance mark | `StanceMark`: a `Symbol.stance` symbol in its status color, not a chip, which would read as a button: a green check for agree, a red cross for disagree, an accent branch for an alternative. It sits beside the worker's name, one per stance the reply takes, counted when taken more than once; a folded round's title carries the same marks beside it, and a point's line starts with its own mark in both clients | Points of a debate reply |

Button and menu labels use title case, as macOS buttons do: Mark Done, Allow for This Job. A reveal's words (Show all, Show less) stay in sentence case, since they read as a link rather than a button.

Pill buttons use `PillButtonStyle`, not the system bordered style. The system's regular bordered button is 24 points tall with 5 points above and below its label, which looks pressed flat. A pill instead has `Pill.insets` (7 × 14), so it is about 30 points tall, with its label in `calloutStrong`.

| Kind | Label | Fill |
| --- | --- | --- |
| plain | primary | `Pill.fill` (8% primary) |
| selected | `Palette.accent` | `Palette.chip(accent)` |
| destructive role | `Palette.danger` | `Palette.chip(danger)` |

When a pill's label starts with a symbol, the symbol's side has `Pill.symbolTrim` (3 points) less inset. A symbol's round shape sits inside its frame, so an even inset would look wider on that side. Text-only pills stay symmetric. The symbol and the title are `Pill.symbolGap` (6 points) apart. Glass pills use the same insets and label style. A sheet's footer pills that each span half the row, as on the welcome sheet, take `Pill.largeInsets` (11 × 18), about as tall as the board's 38px large buttons. A tinted label goes through `Color.ink(_:)`, as on chips. Needs You's approval decisions are glass pills; a question's Yes and No are numbered rows drawn like a mission's session rows. A pressed pill dims, and a disabled one fades to 45%. Under Increase Contrast, a pill gets an outline. A copy button names only what it copies, such as Resume Command or Diff Command. The copy symbol says the rest, its help gives the whole action, and VoiceOver hears Copy resume command.

Placement follows two rules.
- **Actions sit at the trailing edge, with the completing action last** (such as Send, or Approve after Deny). An item's action sits on the item's header row, as Undo does on a round. A section's or card's action sits on its own last row, as Diff Command and the setup card's Check Again do. A mission card keeps every action in its header ellipsis menu, and its foot holds only its PRs. The panel's footer (`DetailFooter`) is one row of actions, with Cancel Job last; a finished job with no action left has none. Pills never shrink, so a row of them in a card goes in `ActionRow`: when they do not fit across, the overflow moves onto further lines, keeping the same trailing alignment and order. On the board, action rows wrap the same way with `flex-wrap`.
- **Reveals sit at the leading edge.** A reveal goes directly under what it reveals. Pills run actions and are never used to reveal content.

A mission's header ellipsis menu offers Mark Done, Stop Tracking and the preset for new jobs while it is active; a mission that looks finished says so in a caption rather than with buttons. An abandoned mission's menu offers Mark Done alone, which reopens it explicitly: the mission's controls lock per state through `Mission.actionKey`, so Stop Tracking never leaves Mark Done locked.

## History

- 2026-11-29: Light mode's surfaces were flipped. The page had been light gray (`#F4F4F6`) with white cards and gray rows (4% black), like an iOS grouped list. Next to System Settings, whose panes are white with gray groups, the window read like an iPad app. The page is now white and cards are `#F6F6F7`, requiring `card` as a separate token from `surface` (the detail panel and fields stay white). Rows on a card dropped their fill for hairlines: a darker fill (`#E4E4E4`, a System Settings button's gray) was too heavy across an entire list, and white rows were tried and passed over for hairlines. The selected row had used a 9% accent tint, which looked like a pale chip on a gray card; it now uses a neutral 6% fill. A row under the pointer takes half of that, since an unfilled row no longer looks clickable. Issue suggestions keep the row fill over the page, which in light mode is now the cards' own gray. The welcome sheet's pictures keep their white cards. Dark mode keeps its colors and uses the same lined rows.
- 2026-11-29: The mission track's numbered markers and connecting line were replaced with a bar of glass segments and stop names under them, matching the summary bar. The numbers and checkmarks were removed with them; a stop's place in the bar shows which step it is. The summary bar took the same glass, and the gap between segments in both bars grew from 4 to 6 points so one segment's tint no longer shows on the next.
