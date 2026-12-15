import ExpoModulesCore
import PencilKit
import UIKit

final class SketchView: ExpoView, PKCanvasViewDelegate {
  let onDrawingChange = EventDispatcher()
  private let canvas = PKCanvasView()
  private let tools = PKToolPicker()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    overrideUserInterfaceStyle = .light
    canvas.backgroundColor = .white
    canvas.drawingPolicy = .anyInput
    canvas.isScrollEnabled = false
    canvas.delegate = self
    addSubview(canvas)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    canvas.frame = bounds
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil else {
      tools.setVisible(false, forFirstResponder: canvas)
      tools.removeObserver(canvas)
      canvas.resignFirstResponder()
      return
    }
    tools.addObserver(canvas)
    DispatchQueue.main.async { [weak self] in
      guard let self, self.window != nil else { return }
      self.tools.setVisible(true, forFirstResponder: self.canvas)
      self.canvas.becomeFirstResponder()
    }
  }

  func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
    onDrawingChange(["hasInk": !canvasView.drawing.strokes.isEmpty])
  }

  func clear() {
    canvas.drawing = PKDrawing()
    canvas.undoManager?.removeAllActions()
    canvasViewDrawingDidChange(canvas)
  }

  func save() throws -> String {
    let drawing = canvas.drawing
    let crop = drawing.bounds.insetBy(dx: -12, dy: -12).integral
    guard !drawing.strokes.isEmpty, !crop.isNull, !crop.isEmpty else {
      throw Exception(name: "EmptySketch", description: "Draw something first.")
    }
    let format = UIGraphicsImageRendererFormat()
    format.opaque = true
    format.scale = min(2, 2048 / max(crop.width, crop.height))
    let data = UIGraphicsImageRenderer(size: crop.size, format: format).pngData { context in
      UIColor.white.setFill()
      context.fill(CGRect(origin: .zero, size: crop.size))
      canvas.traitCollection.performAsCurrent {
        drawing.image(from: crop, scale: format.scale).draw(at: .zero)
      }
    }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("sketch-\(UUID().uuidString).png")
    try data.write(to: url, options: .atomic)
    return url.absoluteString
  }
}

public final class BotkinsSketchModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BotkinsSketch")
    View(SketchView.self) {
      Events("onDrawingChange")
      AsyncFunction("clear") { (view: SketchView) in view.clear() }
      AsyncFunction("save") { (view: SketchView) throws -> String in try view.save() }
    }
  }
}
