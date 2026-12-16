// Paints a saved widget's compiled drawing (WidgetDrawing.swift) at the installed family's real
// size. The design box is fitted uniformly and centered; the background covers the whole surface.
// Every layer is its own view, so `accent` layers join the accented group in a tinted Home Screen.
import SwiftUI
import UIKit
import WidgetKit

extension WidgetFamily {
  /// The drawing's face for this family, by its wire name. Accessory families have none.
  var drawingName: String? {
    switch self {
    case .systemSmall: return "small"
    case .systemMedium: return "medium"
    case .systemLarge: return "large"
    case .systemExtraLarge: return "extraLarge"
    default: return isTallCustomWidget ? "tall" : nil
    }
  }
}

extension WidgetDrawing.RGB {
  var color: Color { Color(.sRGB, red: red, green: green, blue: blue) }
}

extension WidgetDrawing.Paint {
  func style(_ appearance: WidgetDrawing.Appearance) -> AnyShapeStyle {
    switch self {
    case .tone(let tone): return AnyShapeStyle(tone.resolve(appearance).color)
    case .gradient(let tones, let angle):
      let (start, end) = WidgetDrawing.gradientPoints(angle)
      return AnyShapeStyle(LinearGradient(colors: tones.map { $0.resolve(appearance).color },
                                          startPoint: UnitPoint(x: start.x, y: start.y), endPoint: UnitPoint(x: end.x, y: end.y)))
    }
  }
}

/// The face's background over the entire widget surface, not only the fitted design box.
struct WidgetDrawingBackground: View {
  let paint: WidgetDrawing.Paint
  let appearance: WidgetDrawing.Appearance

  var body: some View {
    Rectangle().fill(paint.style(appearance)).accessibilityHidden(true)
  }
}

@available(iOS 17.0, *)
struct WidgetDrawingView: View {
  let face: WidgetDrawing.Face
  let appearance: WidgetDrawing.Appearance
  /// Where an action layer opens, or nil where taps are not live (a preview, or a small widget,
  /// which opens its single destination as a whole).
  let link: ((WidgetDrawing.Target) -> URL)?

  var body: some View {
    GeometryReader { box in
      let fit = WidgetDrawing.fit(face.size, in: box.size)
      ZStack(alignment: .topLeading) {
        ForEach(Array(face.layers.enumerated()), id: \.offset) { _, layer in
          DrawnLayer(layer: layer, scale: fit.scale, appearance: appearance, link: link)
            .position(x: fit.x + layer.frame.midX * fit.scale, y: fit.y + layer.frame.midY * fit.scale)
        }
      }
      .frame(width: box.size.width, height: box.size.height, alignment: .topLeading)
    }
  }
}

@available(iOS 17.0, *)
private struct DrawnLayer: View {
  let layer: WidgetDrawing.Layer
  let scale: CGFloat
  let appearance: WidgetDrawing.Appearance
  let link: ((WidgetDrawing.Target) -> URL)?

  var body: some View {
    content
      .frame(width: layer.frame.width * scale, height: layer.frame.height * scale)
      .rotationEffect(.degrees(layer.rotation))
      .opacity(layer.opacity)
      .widgetAccentable(layer.accent)
  }

  private var fill: AnyShapeStyle? { layer.fill?.style(appearance) }

  @ViewBuilder private var content: some View {
    switch layer.kind {
    case .rect(let radius):
      if let fill {
        RoundedRectangle(cornerRadius: radius * scale, style: .circular).fill(fill).accessibilityHidden(true)
      }
    case .circle:
      if let fill { Circle().fill(fill).accessibilityHidden(true) }
    case .path(let segments, let stroke, let width, let symbol):
      if let symbol, UIImage(systemName: symbol) != nil {
        Image(systemName: symbol).resizable().scaledToFit()
          .foregroundStyle(fill ?? AnyShapeStyle(stroke?.resolve(appearance).color ?? .primary))
          .accessibilityHidden(true)
      } else {
        let shape = DrawnPath(segments: segments, scale: scale)
        ZStack {
          if let fill { shape.fill(fill) }
          if let stroke {
            shape.stroke(stroke.resolve(appearance).color,
                         style: StrokeStyle(lineWidth: width * scale, lineCap: .round, lineJoin: .round))
          }
        }
        .accessibilityHidden(true)
      }
    case .text(let run):
      // Prewrapped single lines. Allow a little shrink for system-font differences, never wrapping.
      let font = Font.system(size: run.fontSize * scale, weight: Self.weight(run.weight), design: Self.design(run.design))
      Text(verbatim: run.text)
        .font(run.monospacedDigits ? font.monospacedDigit() : font)
        .foregroundStyle(run.fill.resolve(appearance).color)
        .lineLimit(1).minimumScaleFactor(0.8).allowsTightening(true)
        .frame(width: layer.frame.width * scale, height: layer.frame.height * scale,
               alignment: Alignment(horizontal: Self.align(run.align), vertical: .center))
    case .image(let png, let label):
      if let picture = UIImage(data: png) {
        Image(uiImage: picture).resizable().interpolation(.medium).scaledToFit().accessibilityLabel(Text(verbatim: label))
      }
    case .action(let target, let label):
      if let link {
        Link(destination: link(target)) { Color.clear.contentShape(Rectangle()) }
          .accessibilityLabel(Text(verbatim: label))
      }
    }
  }

  static func weight(_ value: Int) -> Font.Weight {
    switch value {
    case 500: return .medium
    case 600: return .semibold
    case 700: return .bold
    case 800: return .heavy
    case 900: return .black
    default: return .regular
    }
  }

  static func design(_ value: WidgetDrawing.Design) -> Font.Design {
    switch value {
    case .default: return .default
    case .rounded: return .rounded
    case .serif: return .serif
    case .monospaced: return .monospaced
    }
  }

  static func align(_ value: WidgetDrawing.Align) -> HorizontalAlignment {
    switch value {
    case .leading: return .leading
    case .center: return .center
    case .trailing: return .trailing
    }
  }
}

/// Path data in the layer's own coordinates, scaled with the face.
struct DrawnPath: Shape {
  let segments: [WidgetDrawing.Segment]
  let scale: CGFloat

  func path(in rect: CGRect) -> Path {
    func at(_ p: CGPoint) -> CGPoint { CGPoint(x: rect.minX + p.x * scale, y: rect.minY + p.y * scale) }
    var path = Path()
    for segment in segments {
      switch segment {
      case .move(let p): path.move(to: at(p))
      case .line(let p): path.addLine(to: at(p))
      case .quad(let p, let c): path.addQuadCurve(to: at(p), control: at(c))
      case .cubic(let p, let c1, let c2): path.addCurve(to: at(p), control1: at(c1), control2: at(c2))
      case .close: path.closeSubpath()
      }
    }
    return path
  }
}
