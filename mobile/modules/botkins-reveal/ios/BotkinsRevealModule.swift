import ExpoModulesCore
import UIKit

public final class BotkinsRevealModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BotkinsReveal")

    View(RevealView.self) {
      Prop("on") { (view: RevealView, on: Bool) in view.on = on }
      Prop("release") { (view: RevealView, release: [Double]) in view.release = release }
      OnViewDidUpdateProps { (view: RevealView) in view.changed() }
    }
  }
}

/// Fades in the new letters of the React Native text inside it. See README.md.
final class RevealView: ExpoView {
  /// How long one letter takes. REPLY_FADE.LETTER_MS in replyPace.ts.
  private static let letter: Double = 0.35

  /// Letters `from` to `to` (UTF-16): one starts every `pace` seconds, from `start` on the media clock.
  private struct Run {
    var from: Int
    var to: Int
    var start: Double
    var pace: Double
    var end: Double { start + Double(to - from) * pace + RevealView.letter }
  }

  var on = false
  /// When the first new letter starts (ms since 1970), ms between letters, and letters already seen when this view is new.
  var release: [Double] = []

  private var text: NSString?
  private var runs: [Run] = []
  private weak var masked: UIView?
  private var finish: DispatchWorkItem?

  /// The text inside may change after this view's props in the same update. Layout runs after both, before the frame is drawn.
  func changed() {
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    settle()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { rest() }
  }

  /// React Native's paragraph view: its text, the view that draws it and where in that view. Read by name, because its header is C++.
  private func paragraph() -> (text: NSAttributedString, view: UIView, frame: CGRect)? {
    guard let view = subviews.first, view.responds(to: NSSelectorFromString("attributedText")), view.responds(to: NSSelectorFromString("contentView")),
      let text = view.value(forKey: "attributedText") as? NSAttributedString, let content = view.value(forKey: "contentView") as? UIView
    else { return nil }
    guard content.responds(to: NSSelectorFromString("drawingFrame")), let frame = content.value(forKey: "drawingFrame") as? CGRect else {
      return (text, content, content.bounds)
    }
    return (text, content, frame)
  }

  private func settle() {
    // This view is laid out before the text inside it. The mask needs the text's new size.
    subviews.first?.layoutIfNeeded()
    guard let (string, view, frame) = paragraph() else { return rest() }
    let next = string.string as NSString
    let now = CACurrentMediaTime()
    guard on, window != nil else {
      text = next
      return rest()
    }
    if text.map({ !$0.isEqual(to: next as String) }) ?? true { grow(to: next, now: now) }
    runs.removeAll { $0.end <= now }
    guard !runs.isEmpty else { return rest() }
    mask(string, in: view, frame: frame)
  }

  private func grow(to next: NSString, now: Double) {
    var same = 0
    if let text {
      let most = min(text.length, next.length)
      while same < most, text.character(at: same) == next.character(at: same) { same += 1 }
    } else {
      same = release.count == 3 ? min(next.length, max(0, Int(release[2]))) : next.length
    }
    if same > 0, same < next.length { same = next.rangeOfComposedCharacterSequence(at: same).location }
    text = next
    runs = runs.compactMap { run in
      guard run.from < same else { return nil }
      var kept = run
      kept.to = min(run.to, same)
      return kept
    }
    guard same < next.length, release.count == 3 else { return }
    // A changed clock must not hold letters back.
    let start = now + min(0.6, max(-2, release[0] / 1000 - Date().timeIntervalSince1970))
    let after = runs.last.map { $0.start + Double($0.to - $0.from) * $0.pace } ?? 0
    runs.append(Run(from: same, to: next.length, start: max(start, min(after, now + 0.45)), pace: max(0, release[1] / 1000)))
  }

  private func rest() {
    runs = []
    finish?.cancel()
    finish = nil
    masked?.layer.mask = nil
    masked = nil
  }

  // MARK: - The mask

  /// The same layout React Native draws with (RCTTextLayoutManager).
  private func mask(_ string: NSAttributedString, in view: UIView, frame: CGRect) {
    let storage = NSTextStorage(attributedString: string)
    let layout = NSLayoutManager()
    layout.usesFontLeading = false
    let container = NSTextContainer(size: CGSize(width: frame.width, height: .greatestFiniteMagnitude))
    container.lineFragmentPadding = 0
    container.lineBreakMode = .byClipping
    layout.addTextContainer(container)
    storage.addLayoutManager(layout)
    layout.ensureLayout(for: container)

    let fresh = runs[0].from
    let glyphs = layout.glyphRange(forCharacterRange: NSRange(location: fresh, length: storage.length - fresh), actualCharacterRange: nil)
    let mask = CALayer()
    mask.frame = view.bounds
    /// Room for what draws past the text: accents and descenders.
    let spill: CGFloat = 40
    var top: CGFloat?
    let last = storage.length
    let nsText = storage.string as NSString

    layout.enumerateLineFragments(forGlyphRange: glyphs) { rect, used, _, lineGlyphs, _ in
      let line = layout.characterRange(forGlyphRange: lineGlyphs, actualGlyphRange: nil)
      let band = CGRect(x: frame.minX, y: frame.minY + rect.minY, width: frame.width, height: rect.height + (NSMaxRange(line) >= last ? spill : 0))
      if top == nil {
        top = band.minY
        mask.addSublayer(Self.opaque(CGRect(x: -spill, y: -spill, width: view.bounds.width + 2 * spill, height: band.minY + spill)))
      }
      /// The part of this line that `range` takes, for each stretch written in one direction.
      func pieces(_ range: NSRange, _ body: (NSRange, CGRect, Bool) -> Void) {
        for (piece, rtl) in Self.directions(nsText, range) {
          let box = layout.boundingRect(forGlyphRange: layout.glyphRange(forCharacterRange: piece, actualCharacterRange: nil), in: container)
          guard box.width > 0 else { continue }
          // The ends of the line reach a little past the text, for italics.
          let left = box.minX - (box.minX <= used.minX + 0.5 ? 8 : 0)
          let right = min(box.maxX, used.maxX) + (box.maxX >= used.maxX - 0.5 ? 8 : 0)
          guard right > left else { continue }
          body(piece, CGRect(x: frame.minX + left, y: band.minY, width: right - left, height: band.height), rtl)
        }
      }
      if line.location < fresh {
        pieces(NSRange(location: line.location, length: fresh - line.location)) { _, box, _ in mask.addSublayer(Self.opaque(box)) }
      }
      for run in self.runs {
        let part = NSIntersectionRange(line, NSRange(location: run.from, length: run.to - run.from))
        guard part.length > 0 else { continue }
        pieces(part) { piece, box, rtl in
          let start = run.start + Double(piece.location - run.from) * run.pace
          mask.addSublayer(Self.edge(box, rtl: rtl, start: start, spread: max(0.001, Double(piece.length) * run.pace)))
        }
      }
    }

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    if masked !== view { masked?.layer.mask = nil }
    masked = view
    view.layer.mask = mask
    CATransaction.commit()

    finish?.cancel()
    let done = DispatchWorkItem { [weak self] in self?.rest() }
    finish = done
    let end = runs.map(\.end).max() ?? 0
    DispatchQueue.main.asyncAfter(deadline: .now() + max(0, end - CACurrentMediaTime()) + 0.05, execute: done)
  }

  private static func opaque(_ frame: CGRect) -> CALayer {
    let layer = CALayer()
    layer.frame = frame
    layer.backgroundColor = UIColor.black.cgColor
    return layer
  }

  /// Letters start one after the other over `spread` seconds and each fades for `letter`. Across the line that is a
  /// gradient moving at one speed. Its resting values are fully shown, so an animation the system drops shows the text.
  private static func edge(_ frame: CGRect, rtl: Bool, start: Double, spread: Double) -> CALayer {
    let layer = CAGradientLayer()
    layer.frame = frame
    layer.colors = [UIColor.black.cgColor, UIColor.clear.cgColor]
    let soft = letter / spread
    func point(_ along: Double) -> CGPoint { CGPoint(x: rtl ? 1 - along : along, y: 0.5) }
    layer.startPoint = point(1)
    layer.endPoint = point(1 + soft)
    for (key, from, to) in [("startPoint", -soft, 1), ("endPoint", 0, 1 + soft)] {
      let move = CABasicAnimation(keyPath: key)
      move.fromValue = NSValue(cgPoint: point(from))
      move.toValue = NSValue(cgPoint: point(to))
      move.beginTime = start
      move.duration = spread + letter
      move.fillMode = .backwards
      layer.add(move, forKey: key)
    }
    return layer
  }

  /// Cuts a range where the writing direction changes. Spaces and marks go with the letters before them.
  private static func directions(_ text: NSString, _ range: NSRange) -> [(NSRange, Bool)] {
    var out: [(NSRange, Bool)] = []
    var from = range.location
    var rtl: Bool?
    for at in range.location..<NSMaxRange(range) {
      let unit = text.character(at: at)
      let right = (0x0590...0x08FF).contains(unit) || (0xFB1D...0xFDFF).contains(unit) || (0xFE70...0xFEFC).contains(unit)
      guard right || UnicodeScalar(unit).map({ $0.properties.isAlphabetic }) ?? false else { continue }
      if let was = rtl, was != right {
        out.append((NSRange(location: from, length: at - from), was))
        from = at
      }
      rtl = right
    }
    out.append((NSRange(location: from, length: NSMaxRange(range) - from), rtl ?? false))
    return out
  }
}
