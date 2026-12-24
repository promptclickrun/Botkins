// The bench's two apps on a Mac: a form with a sheet and a canvas, and a notes app. The same controls and the same state files as
// bench_gtk.py.
//
//     BenchForm form|notes <state folder>
import AppKit

let kind = CommandLine.arguments[1]
let folder = CommandLine.arguments[2]
var state: [String: Any] = [:]

func save() {
    let data = try! JSONSerialization.data(withJSONObject: state)
    try! data.write(to: URL(fileURLWithPath: folder).appendingPathComponent(kind + ".json"), options: .atomic)
}

final class Flipped: NSView {
    override var isFlipped: Bool { true }
}

final class Canvas: NSView {
    var stroke: [[Int]] = []
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .image }
    override func accessibilityLabel() -> String? { "Canvas" }
    func point(_ event: NSEvent) -> [Int] {
        let at = convert(event.locationInWindow, from: nil)
        return [Int(at.x.rounded()), Int(at.y.rounded())]
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { stroke = [point(event)] }
    override func mouseDragged(with event: NSEvent) { if !stroke.isEmpty { stroke.append(point(event)); needsDisplay = true } }
    override func mouseUp(with event: NSEvent) {
        if stroke.isEmpty { return }
        stroke.append(point(event))
        state["strokes"] = (state["strokes"] as! [[[Int]]]) + [stroke]
        stroke = []
        save()
        needsDisplay = true
    }
    override func draw(_ rect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        NSColor.black.setStroke()
        for line in (state["strokes"] as? [[[Int]]] ?? []) + (stroke.isEmpty ? [] : [stroke]) {
            let path = NSBezierPath()
            path.lineWidth = 3
            path.move(to: NSPoint(x: line[0][0], y: line[0][1]))
            for p in line.dropFirst() { path.line(to: NSPoint(x: p[0], y: p[1])) }
            path.stroke()
        }
    }
}

final class Bench: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    var window: NSWindow!
    var content = Flipped()
    var status: NSTextField!
    var sheet: NSWindow?
    var fields: [ObjectIdentifier: String] = [:]
    var y: CGFloat = 12

    func place(_ view: NSView, height: CGFloat = 24, width: CGFloat = 390) {
        view.frame = NSRect(x: 12, y: y, width: width, height: height)
        content.addSubview(view)
        y += height + 8
    }

    func field(_ key: String, _ title: String, secure: Bool = false, into parent: NSView? = nil, at: CGFloat? = nil) -> NSTextField {
        let made: NSTextField = secure ? NSSecureTextField() : NSTextField()
        made.setAccessibilityLabel(title)
        made.placeholderString = title
        made.delegate = self
        fields[ObjectIdentifier(made)] = key
        if let parent = parent {
            made.frame = NSRect(x: 12, y: at!, width: 290, height: 24)
            parent.addSubview(made)
        } else {
            place(made)
        }
        return made
    }

    func button(_ title: String, _ action: Selector) -> NSButton {
        let made = NSButton(title: title, target: self, action: action)
        made.setAccessibilityLabel(title)
        return made
    }

    func controlTextDidChange(_ note: Notification) {
        guard let made = note.object as? NSTextField, let key = fields[ObjectIdentifier(made)] else { return }
        state[key] = made.stringValue
        save()
    }

    // A value set through accessibility may not send the notification above: read the fields before what is saved is looked at.
    func readFields(_ views: [NSView]) {
        for view in views {
            if let made = view as? NSTextField, let key = fields[ObjectIdentifier(made)] { state[key] = made.stringValue }
        }
    }

    @objc func saved() {
        readFields(content.subviews)
        state["saved"] = true
        status.stringValue = "Saved"
        save()
    }

    @objc func news(_ sender: NSButton) {
        state["newsletter"] = sender.state == .on
        save()
    }

    @objc func review() {
        let made = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 320, height: 110), styleMask: [.titled], backing: .buffered, defer: false)
        made.title = "Review order"
        let inner = Flipped(frame: NSRect(x: 0, y: 0, width: 320, height: 110))
        made.contentView = inner
        _ = field("reference", "Reference", into: inner, at: 16)
        let ok = button("Confirm order", #selector(confirm))
        ok.frame = NSRect(x: 12, y: 56, width: 140, height: 32)
        inner.addSubview(ok)
        sheet = made
        window.beginSheet(made)
    }

    @objc func confirm() {
        readFields(sheet!.contentView!.subviews)
        state["confirmed"] = true
        status.stringValue = "Confirmed"
        save()
        window.endSheet(sheet!)
        sheet = nil
    }

    var note: NSTextField!
    var listed: NSTextField!

    @objc func add() {
        let text = note.stringValue
        if text.isEmpty { return }
        state["notes"] = (state["notes"] as! [String]) + [text]
        note.stringValue = ""
        listed.stringValue = (state["notes"] as! [String]).joined(separator: ", ")
        save()
    }

    @objc func entered(_ sender: NSButton) {
        state["done"] = sender.state == .on
        save()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let form = kind == "form"
        let size = NSSize(width: 420, height: form ? 520 : 260)
        window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = form ? "Bench Form" : "Bench Notes"
        content = Flipped(frame: NSRect(origin: .zero, size: size))
        window.contentView = content
        if form {
            state = ["name": "", "email": "", "newsletter": false, "saved": false, "confirmed": false, "reference": "", "password": "", "strokes": [[[Int]]]()]
            _ = field("name", "Name")
            _ = field("email", "Email")
            _ = field("password", "Password", secure: true)
            let box = NSButton(checkboxWithTitle: "Newsletter", target: self, action: #selector(news(_:)))
            box.setAccessibilityLabel("Newsletter")
            place(box)
            place(button("Save", #selector(saved)), height: 32, width: 120)
            place(button("Review", #selector(review)), height: 32, width: 120)
            status = NSTextField(labelWithString: "Not saved")
            place(status)
            place(Canvas(), height: 220, width: 360)
        } else {
            state = ["order": "4417", "notes": [String](), "done": false]
            place(NSTextField(labelWithString: "Order number: 4417"))
            note = NSTextField()
            note.setAccessibilityLabel("Note")
            note.placeholderString = "Note"
            place(note)
            place(button("Add note", #selector(add)), height: 32, width: 120)
            listed = NSTextField(labelWithString: "No notes")
            place(listed)
            let done = NSButton(checkboxWithTitle: "Order entered", target: self, action: #selector(entered(_:)))
            done.setAccessibilityLabel("Order entered")
            place(done)
        }
        window.setFrameTopLeftPoint(NSPoint(x: form ? 20 : 470, y: 700))
        window.makeKeyAndOrderFront(nil)
        save()
        // A value set through accessibility is in the file soon, also when nothing is pressed after it.
        Timer.scheduledTimer(withTimeInterval: 0.3, repeats: true) { [self] _ in
            let before = NSDictionary(dictionary: state)
            readFields(content.subviews)
            if !before.isEqual(to: state) { save() }
        }
        print("ready")
        fflush(stdout)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let bench = Bench()
app.delegate = bench
app.run()
