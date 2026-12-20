import ExpoModulesCore
import UIKit

// The RN multiline field still owns autocorrection, selection, paste, return,
// dictation and accessibility. Only change attributes, never assign its text.
struct MarkdownRun: Record {
  @Field var kind = ""
  @Field var start = 0
  @Field var end = 0
}

struct Decoration: Record {
  @Field var source = ""
  @Field var runs: [MarkdownRun] = []
  @Field var ink: UIColor = .label
}

private func editor(in root: UIView) -> UITextView? {
  if let field = root as? UITextView { return field }
  for child in root.subviews {
    if let field = editor(in: child) { return field }
  }
  return nil
}

final class MarkdownSurface: ExpoView {
  let onFormat = EventDispatcher()
  private var pending: Decoration?
  private var decorated = false
  private var baseFont: UIFont?
  private weak var input: UITextView?
  private let keys = ["b": "bold", "i": "italic", "k": "link", "`": "code", "z": "undo"]

  override var keyCommands: [UIKeyCommand]? {
    guard input?.isFirstResponder == true else { return nil }
    var items = keys.keys.map { UIKeyCommand(input: $0, modifierFlags: .command, action: #selector(shortcut)) }
    items += ["s","m","z"].map { UIKeyCommand(input: $0, modifierFlags: [.command,.shift], action: #selector(shortcut)) }
    for item in items { item.wantsPriorityOverSystemBehavior = true }
    return items
  }

  @objc private func shortcut(_ command: UIKeyCommand) {
    guard let key = command.input else { return }
    let actions = command.modifierFlags.contains(.shift) ? ["s":"strike","m":"source","z":"redo"] : keys
    if let name = actions[key.lowercased()] { performFormat(name) }
  }

  private func performFormat(_ name: String) {
    guard let field = input, field.markedTextRange == nil else { return }
    onFormat(["action":name, "start":field.selectedRange.location, "end":NSMaxRange(field.selectedRange)])
  }

  // UIKit routes the input assistant items to the keyboard's available bar.
  // Leave the system's own suggestions and shortcut groups in place.
  private func connect(_ field: UITextView) {
    input = field
    baseFont = field.font
    let buttons = [("Bold","bold"), ("Italic","italic"), ("Link","link"), ("Markdown source","source")]
    let items = buttons.map { label, name in
      let image = UIImage(systemName: name == "source" ? "chevron.left.forwardslash.chevron.right" : name)
      return UIBarButtonItem(primaryAction: UIAction(title: label, image: image) { [weak self] _ in
        self?.performFormat(name)
      })
    }
    field.inputAssistantItem.trailingBarButtonGroups.append(UIBarButtonItemGroup(barButtonItems: items, representativeItem: nil))
    NotificationCenter.default.addObserver(self, selector: #selector(refresh), name: UITextView.textDidChangeNotification, object: field)
    NotificationCenter.default.addObserver(self, selector: #selector(refresh), name: UITextView.textDidEndEditingNotification, object: field)
  }

  func update(_ decoration: Decoration) {
    pending = decoration
    refresh()
  }

  @objc private func refresh() {
    guard pending != nil else { return }
    DispatchQueue.main.async { [weak self] in self?.apply() }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil { refresh() }
  }

  private func apply() {
    guard window != nil, let plan = pending, let field = input ?? editor(in: self) else { return }
    if input !== field { connect(field) }
    guard field.markedTextRange == nil, field.text.utf16.elementsEqual(plan.source.utf16) else { return }
    pending = nil
    guard decorated || !plan.runs.isEmpty else {
      baseFont = field.font
      return
    }
    let storage = field.textStorage
    let all = NSRange(location: 0, length: storage.length)
    let font = baseFont ?? UIFont.preferredFont(forTextStyle: .body)
    storage.beginEditing()
    if decorated {
      storage.addAttributes([.font:font, .foregroundColor:plan.ink], range: all)
      for key in [NSAttributedString.Key.strikethroughStyle, .underlineStyle, .backgroundColor] {
        storage.removeAttribute(key, range: all)
      }
    }
    decorated = !plan.runs.isEmpty
    for run in plan.runs where run.start >= 0 && run.end <= storage.length && run.end > run.start {
      let range = NSRange(location:run.start, length:run.end-run.start)
      var attrs: [NSAttributedString.Key:Any] = [:]
      switch run.kind {
      case "hide":
        attrs = [.font:font.withSize(0.01), .foregroundColor:UIColor.clear]
      case "bold","heading","italic","quote","mention","bar","dot","number":
        let current = storage.attribute(.font, at:run.start, effectiveRange:nil) as? UIFont ?? font
        let trait: UIFontDescriptor.SymbolicTraits = ["italic","quote"].contains(run.kind) ? .traitItalic : .traitBold
        let descriptor = current.fontDescriptor
        if let styled = descriptor.withSymbolicTraits(descriptor.symbolicTraits.union(trait)) {
          attrs[.font] = UIFont(descriptor:styled, size:font.pointSize)
        }
        if run.kind == "mention" { attrs[.backgroundColor] = plan.ink.withAlphaComponent(0.10) }
      case "strike": attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
      case "link": attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
      case "code","fence":
        attrs = [.font:UIFont.monospacedSystemFont(ofSize:font.pointSize * 0.92, weight:.regular), .backgroundColor:plan.ink.withAlphaComponent(0.08)]
      default: continue
      }
      storage.addAttributes(attrs, range:range)
    }
    storage.endEditing()
    var typing = field.typingAttributes
    typing[.font] = font
    typing[.foregroundColor] = plan.ink
    typing.removeValue(forKey: .backgroundColor)
    typing.removeValue(forKey: .strikethroughStyle)
    typing.removeValue(forKey: .underlineStyle)
    field.typingAttributes = typing
  }
}

public final class BotkinsMarkdownModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BotkinsMarkdown")
    View(MarkdownSurface.self) {
      Events("onFormat")
      Prop("decoration") { (view: MarkdownSurface, value: Decoration) in view.update(value) }
    }
  }
}
