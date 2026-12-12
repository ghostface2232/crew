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
        if view.string != text && !view.hasMarkedText() { view.replaceAll(with: text) }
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
        /// AppKit reports no change for a syllable still being composed, so the field would count as empty until the next.
        override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
            super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
            delegate?.textDidChange?(Notification(name: NSText.didChangeNotification, object: self))
        }
        /// Replaces the text from outside, with the undo steps of the typing it ends: they name ranges of the old text.
        func replaceAll(with text: String) {
            breakUndoCoalescing()
            string = text
            guard let undoManager else { return }
            // The window's other fields share the manager and keep their steps.
            undoManager.removeAllActions(withTarget: self)
            if let textStorage { undoManager.removeAllActions(withTarget: textStorage) }
        }
        /// A text view that takes only text dims Paste for a picture.
        override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
            if item.action == #selector(paste(_:)), isEditable, onImages != nil,
               NSPasteboard.general.availableType(from: [.png, .tiff]) != nil { return true }
            return super.validateUserInterfaceItem(item)
        }
        override func paste(_ sender: Any?) {
            if onImages?(.general) != true { super.paste(sender) }
        }
        override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
            onImages?(sender.draggingPasteboard) == true || super.performDragOperation(sender)
        }
    }
}

/// Lies behind a field and the controls around it. A press anywhere on it keeps the typing going, where the app's click
/// monitor (`endEditing`) would end it and the press's own tap take it up again, and Escape ends it.
struct TypingArea: NSViewRepresentable {
    var active: Bool
    func makeNSView(context: Context) -> Probe { Probe() }
    func updateNSView(_ view: Probe, context: Context) { view.active = active }
    static func dismantleNSView(_ view: Probe, coordinator: ()) { view.active = false }
    @MainActor static func holds(_ event: NSEvent) -> Bool {
        guard let area = Probe.typing, event.window === area.window else { return false }
        return area.bounds.contains(area.convert(event.locationInWindow, from: nil))
    }
    final class Probe: NSView {
        fileprivate static weak var typing: Probe?
        private var monitor: Any?
        var active = false {
            didSet {
                guard active != oldValue else { return }
                if active { Self.typing = self } else if Self.typing === self { Self.typing = nil }
                if let monitor { NSEvent.removeMonitor(monitor) }
                monitor = active ? NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                    let handled = MainActor.assumeIsolated { self?.escape(event) ?? false }
                    return handled ? nil : event
                } : nil
            }
        }
        /// Whether the event is used up.
        private func escape(_ event: NSEvent) -> Bool {
            // Before the detail panel's close button, whose shortcut is Escape too. An input method takes its own.
            guard event.keyCode == 53, let window, event.window === window,
                  let typing = window.firstResponder as? NSTextView, !typing.hasMarkedText() else { return false }
            window.makeFirstResponder(nil)
            return true
        }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}
