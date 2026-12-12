import SwiftUI

/// A message field that Return sends and Shift-Return breaks a line in, growing with its text up to `maxHeight`. It is
/// AppKit's text view because SwiftUI's editor hands over Return before an input method has finished the syllable
/// being composed, which would send Korean text without its last one.
struct MessageField: View {
    let label: String
    let prompt: String
    @Binding var text: String
    let maxHeight: CGFloat
    /// A change takes the focus.
    var focusRequest = 0
    var onFocus: (Bool) -> Void = { _ in }
    /// Takes image files and pictures pasted or dropped; nil leaves them to the text view.
    var onImages: ((NSPasteboard) -> Bool)? = nil
    let send: () -> Void
    @Environment(\.isEnabled) private var enabled
    var body: some View {
        MessageTextView(label: label, text: $text, maxHeight: maxHeight, enabled: enabled, focusRequest: focusRequest,
                        onFocus: onFocus, onImages: onImages, send: send)
            .overlay(alignment: .topLeading) {
                if text.isEmpty {
                    Text(prompt).font(Typeface.body).foregroundStyle(.tertiary).lineLimit(1)
                        .allowsHitTesting(false).accessibilityHidden(true)
                }
            }
    }
}

private struct MessageTextView: NSViewRepresentable {
    let label: String
    @Binding var text: String
    let maxHeight: CGFloat
    let enabled: Bool
    let focusRequest: Int
    let onFocus: (Bool) -> Void
    let onImages: ((NSPasteboard) -> Bool)?
    let send: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeNSView(context: Context) -> NSScrollView {
        let view = Editor(usingTextLayoutManager: false)
        view.delegate = context.coordinator
        view.isRichText = false; view.importsGraphics = false; view.allowsUndo = true
        view.drawsBackground = false
        view.font = .systemFont(ofSize: Typeface.bodySize)
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding = 0
        view.textContainer?.widthTracksTextView = true
        view.isVerticallyResizable = true; view.isHorizontallyResizable = false
        view.autoresizingMask = .width
        view.setAccessibilityLabel(label)
        let scroll = NSScrollView()
        scroll.documentView = view
        scroll.drawsBackground = false; scroll.borderType = .noBorder
        scroll.hasVerticalScroller = false; scroll.autohidesScrollers = true; scroll.scrollerStyle = .overlay
        scroll.verticalScrollElasticity = .none
        context.coordinator.focusRequest = focusRequest
        return scroll
    }
    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let view = scroll.documentView as? Editor else { return }
        context.coordinator.parent = self
        view.onFocus = onFocus; view.onImages = onImages; view.maxHeight = maxHeight
        // Not over a syllable still being composed, which setting the string would end.
        if view.string != text && !view.hasMarkedText() { view.string = text }
        view.isEditable = enabled
        view.setAccessibilityLabel(label)
        if context.coordinator.focusRequest != focusRequest {
            context.coordinator.focusRequest = focusRequest
            // The window takes it after this update, which may be what puts the view in one.
            DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        }
    }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView scroll: NSScrollView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        let font = NSFont.systemFont(ofSize: Typeface.bodySize)
        let measured = NSAttributedString(string: text.isEmpty || text.hasSuffix("\n") ? text + " " : text, attributes: [.font: font])
            .boundingRect(with: CGSize(width: width, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading])
        return CGSize(width: width, height: min(maxHeight, ceil(measured.height)))
    }

    @MainActor final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: MessageTextView
        var focusRequest = 0
        init(_ parent: MessageTextView) { self.parent = parent }
        func textDidChange(_ notification: Notification) {
            guard let view = notification.object as? NSTextView else { return }
            parent.text = view.string
        }
        func textView(_ view: NSTextView, doCommandBy selector: Selector) -> Bool {
            guard selector == #selector(NSResponder.insertNewline(_:)) else { return false }
            if NSApp.currentEvent?.modifierFlags.contains(.shift) == true { view.insertNewlineIgnoringFieldEditor(nil) }
            else { parent.text = view.string; parent.send() }
            return true
        }
    }

    final class Editor: NSTextView {
        var onFocus: (Bool) -> Void = { _ in }
        var onImages: ((NSPasteboard) -> Bool)?
        var maxHeight = CGFloat.infinity
        /// A scroller only for text that scrolls at rest. While the field's height animates, the text is briefly taller
        /// than the field, and a scroller there to show it would flash.
        override func setFrameSize(_ size: NSSize) {
            super.setFrameSize(size)
            let scrolls = size.height > maxHeight
            if let scroll = enclosingScrollView, scroll.hasVerticalScroller != scrolls {
                scroll.hasVerticalScroller = scrolls
                scroll.verticalScrollElasticity = scrolls ? .automatic : .none
            }
        }
        override func becomeFirstResponder() -> Bool {
            let accepted = super.becomeFirstResponder()
            if accepted { report(true) }
            return accepted
        }
        override func resignFirstResponder() -> Bool {
            let accepted = super.resignFirstResponder()
            if accepted { report(false) }
            return accepted
        }
        /// After the current event, since focus can change while SwiftUI is updating.
        private func report(_ focused: Bool) {
            DispatchQueue.main.async { [weak self] in self?.onFocus(focused) }
        }
        override func paste(_ sender: Any?) {
            if onImages?(.general) != true { super.paste(sender) }
        }
        override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
            onImages?(sender.draggingPasteboard) == true || super.performDragOperation(sender)
        }
    }
}

/// Ends typing in the view it lies behind on a click outside it or Escape, as a web page's field does; AppKit keeps the
/// focus where it was through a click on anything that takes no keys.
struct EndsTyping: NSViewRepresentable {
    var active: Bool
    func makeNSView(context: Context) -> Probe { Probe() }
    func updateNSView(_ view: Probe, context: Context) { view.active = active }
    static func dismantleNSView(_ view: Probe, coordinator: ()) { view.active = false }
    final class Probe: NSView {
        private var monitor: Any?
        var active = false {
            didSet {
                guard active != oldValue else { return }
                if let monitor { NSEvent.removeMonitor(monitor) }
                monitor = active ? NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .keyDown]) { [weak self] event in
                    let handled = MainActor.assumeIsolated { self?.handle(event) ?? false }
                    return handled ? nil : event
                } : nil
            }
        }
        /// Whether the event is used up.
        private func handle(_ event: NSEvent) -> Bool {
            guard let window, event.window === window, let typing = window.firstResponder as? NSTextView else { return false }
            if event.type == .keyDown {
                // Before the detail panel's close button, whose shortcut is Escape too. An input method takes its own.
                guard event.keyCode == 53, !typing.hasMarkedText() else { return false }
                window.makeFirstResponder(nil)
                return true
            }
            if !bounds.contains(convert(event.locationInWindow, from: nil)) { window.makeFirstResponder(nil) }
            return false
        }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}
