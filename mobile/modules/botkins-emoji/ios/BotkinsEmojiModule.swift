import ExpoModulesCore
import UIKit

private final class EmojiField: UITextField {
  override var textInputContextIdentifier: String? { "botkins.reaction" }
  override var textInputMode: UITextInputMode? {
    UITextInputMode.activeInputModes.first { $0.primaryLanguage == "emoji" } ?? super.textInputMode
  }
}

final class ReactionInput: ExpoView {
  let onPick = EventDispatcher()
  let onDone = EventDispatcher()
  private let field = EmojiField()
  private var picked = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    field.accessibilityLabel = "Reaction emoji"
    // Only the keyboard is seen: the field has no text, caret or background of its own.
    field.textColor = .clear
    field.tintColor = .clear
    field.autocorrectionType = .no
    field.spellCheckingType = .no
    // Genmoji, Memoji and stickers are pictures, not text emoji.
    if #available(iOS 18.0, *) { field.supportsAdaptiveImageGlyph = false }
    field.addTarget(self, action: #selector(changed), for: .editingChanged)
    field.addTarget(self, action: #selector(ended), for: .editingDidEnd)
    addSubview(field)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    field.frame = bounds
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, self.window != nil else { return }
      self.field.becomeFirstResponder()
    }
  }

  @objc private func changed() {
    guard !picked else { return }
    guard let emoji = firstEmoji(in: field.text ?? "") else {
      // Letters and stickers do nothing. A composing keyboard keeps its text until it commits.
      if field.markedTextRange == nil { field.text = "" }
      return
    }
    picked = true
    onPick(["emoji": emoji])
    field.resignFirstResponder()
  }

  @objc private func ended() {
    if !picked { onDone([:]) }
  }
}

public final class BotkinsEmojiModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BotkinsEmoji")
    View(ReactionInput.self) { Events("onPick", "onDone") }
  }
}
