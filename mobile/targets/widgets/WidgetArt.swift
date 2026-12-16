// Custom artwork a bot gave a saved widget (render_widget `art`, desktop/desktop/widget-art.mjs).
// The host has already checked it: colors are #rrggbb or #rrggbbaa, every path is absolute
// M, L, C, Q and Z, and there are at most 48 layers. This draws it with Canvas, as
// desktop/src/shared/widgetArt.ts draws the chat preview, with the same layout math.
import SwiftUI
import WidgetKit

extension WidgetFamily {
  var isTallCustomWidget: Bool {
    #if compiler(>=6.4)
    if #available(iOS 27.0, *) { return self == .systemExtraLargePortrait }
    #endif
    return false
  }
}

extension Snapshot.HomeWidget {
  final class Art: Decodable {
    struct Palette: Decodable { let bg: String; let fg: String; let accent: String }
    struct Reserve: Decodable { let side: String; let fraction: Double }

    enum Paint: Decodable {
      case solid(String)
      case gradient([String], Double)

      private struct Gradient: Decodable { let colors: [String]; let angle: Double? }
      init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        if let hex = try? box.decode(String.self) { self = .solid(hex); return }
        let g = try box.decode(Gradient.self)
        self = .gradient(g.colors, g.angle ?? 90)
      }
    }

    struct Layer: Decodable {
      let type: String
      let x: Double?, y: Double?, w: Double?, h: Double?, r: Double?
      let cx: Double?, cy: Double?
      let d: String?
      let text: String?, size: Double?, weight: String?
      let value: Double?, max: Double?, bind: String?, track: String?
      let fill: Paint?, stroke: Paint?
      let width: Double?, opacity: Double?, blur: Double?
    }

    let palette: Palette?
    let background: Paint?
    let box: [Double]
    let fit: String?
    let anchor: String?
    let reserve: Reserve?
    let layers: [Layer]
    let small: Art?, medium: Art?, large: Art?, extraLarge: Art?, tall: Art?

    func scene(for family: WidgetFamily) -> Art? {
      let variant: Art?
      switch family {
      case .systemSmall: variant = small
      case .systemMedium: variant = medium
      case .systemLarge: variant = large
      case .systemExtraLarge: variant = extraLarge
      default: variant = family.isTallCustomWidget ? tall : nil
      }
      if let variant { return variant }
      return palette == nil && background == nil && layers.isEmpty ? nil : self
    }
  }
}

/// A hex color with an optional alpha byte (#rrggbbaa).
func artColor(_ hex: String) -> Color {
  let digits = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
  var value: UInt64 = 0
  Scanner(string: digits).scanHexInt64(&value)
  if digits.count == 8 {
    return Color(.sRGB, red: Double((value >> 24) & 0xff) / 255, green: Double((value >> 16) & 0xff) / 255,
                 blue: Double((value >> 8) & 0xff) / 255, opacity: Double(value & 0xff) / 255)
  }
  return Color(.sRGB, red: Double((value >> 16) & 0xff) / 255, green: Double((value >> 8) & 0xff) / 255, blue: Double(value & 0xff) / 255)
}

extension Snapshot.HomeWidget.Art {
  /// Where the layer box lands: scale, then offset (artLayout in widgetArt.ts).
  func layout(_ size: CGSize) -> (scale: CGFloat, x: CGFloat, y: CGFloat) {
    let bw = CGFloat(box.first ?? 340), bh = CGFloat(box.count > 1 ? box[1] : 160)
    let sx = size.width / bw, sy = size.height / bh
    let side = reserve?.side
    let protect = side == "left" || side == "right" ? sy > sx : (side == "top" || side == "bottom") && sx > sy
    let scale = fit == "contain" || protect ? min(sx, sy) : max(sx, sy)
    let anchor = protect ? side : self.anchor
    let sw = bw * scale, sh = bh * scale
    let x = anchor == "left" ? 0 : anchor == "right" ? size.width - sw : (size.width - sw) / 2
    let y = anchor == "top" ? 0 : anchor == "bottom" ? size.height - sh : (size.height - sh) / 2
    return (scale, x, y)
  }

  /// Padding that keeps text off the reserved side.
  func insets(_ size: CGSize) -> EdgeInsets {
    guard let reserve else { return EdgeInsets() }
    let f = CGFloat(reserve.fraction)
    switch reserve.side {
    case "left": return EdgeInsets(top: 0, leading: size.width * f, bottom: 0, trailing: 0)
    case "right": return EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: size.width * f)
    case "top": return EdgeInsets(top: size.height * f, leading: 0, bottom: 0, trailing: 0)
    default: return EdgeInsets(top: 0, leading: 0, bottom: size.height * f, trailing: 0)
    }
  }
}

/// Reads the host's normalized path data: absolute M, L, C, Q and Z with numbers between them.
func artPath(_ d: String) -> Path {
  var path = Path()
  let parts = d.split(separator: " ")
  var i = 0
  func n() -> CGFloat? {
    guard i < parts.count, let v = Double(parts[i]) else { return nil }
    i += 1
    return CGFloat(v)
  }
  while i < parts.count {
    let cmd = parts[i]
    i += 1
    switch cmd {
    case "M": if let x = n(), let y = n() { path.move(to: CGPoint(x: x, y: y)) } else { return path }
    case "L": if let x = n(), let y = n() { path.addLine(to: CGPoint(x: x, y: y)) } else { return path }
    case "Q":
      if let a = n(), let b = n(), let x = n(), let y = n() { path.addQuadCurve(to: CGPoint(x: x, y: y), control: CGPoint(x: a, y: b)) } else { return path }
    case "C":
      if let a = n(), let b = n(), let c = n(), let e = n(), let x = n(), let y = n() {
        path.addCurve(to: CGPoint(x: x, y: y), control1: CGPoint(x: a, y: b), control2: CGPoint(x: c, y: e))
      } else { return path }
    case "Z": path.closeSubpath()
    default: return path
    }
  }
  return path
}

struct WidgetArtView: View {
  let art: Snapshot.HomeWidget.Art
  /// The widget's first item value, for a ring bound to it.
  let first: Double?

  var body: some View {
    Canvas { context, size in
      let fallback: Snapshot.HomeWidget.Art.Paint? = art.palette.map { .solid($0.bg) }
      if let background = art.background ?? fallback {
        let full = Path(CGRect(origin: .zero, size: size))
        context.fill(full, with: shading(background, in: full.boundingRect))
      }
      let (scale, x, y) = art.layout(size)
      context.translateBy(x: x, y: y)
      context.scaleBy(x: scale, y: scale)
      for layer in art.layers { draw(layer, in: context, scale: scale) }
    }
    .accessibilityHidden(true)
  }

  private func shading(_ paint: Snapshot.HomeWidget.Art.Paint, in rect: CGRect) -> GraphicsContext.Shading {
    switch paint {
    case .solid(let hex): return .color(artColor(hex))
    case .gradient(let colors, let angle):
      let r = angle * .pi / 180, c = cos(r) / 2, s = sin(r) / 2
      let start = CGPoint(x: rect.minX + rect.width * (0.5 - c), y: rect.minY + rect.height * (0.5 - s))
      let end = CGPoint(x: rect.minX + rect.width * (0.5 + c), y: rect.minY + rect.height * (0.5 + s))
      return .linearGradient(Gradient(colors: colors.map(artColor)), startPoint: start, endPoint: end)
    }
  }

  private func draw(_ layer: Snapshot.HomeWidget.Art.Layer, in parent: GraphicsContext, scale: CGFloat) {
    var context = parent
    if let opacity = layer.opacity { context.opacity = opacity }
    // The blur is in layer units and scales with them; never past 40 points on screen.
    if let blur = layer.blur, blur > 0 { context.addFilter(.blur(radius: min(CGFloat(blur), 40 / max(scale, 0.01)))) }
    let width = CGFloat(layer.width ?? 1)
    let style = StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
    func paint(_ path: Path) {
      let rect = path.boundingRect
      if let fill = layer.fill { context.fill(path, with: shading(fill, in: rect)) }
      if let stroke = layer.stroke { context.stroke(path, with: shading(stroke, in: rect), style: style) }
    }
    switch layer.type {
    case "rect":
      let rect = CGRect(x: layer.x ?? 0, y: layer.y ?? 0, width: layer.w ?? 0, height: layer.h ?? 0)
      paint(Path(roundedRect: rect, cornerRadius: CGFloat(layer.r ?? 0)))
    case "circle":
      let r = layer.r ?? 0
      paint(Path(ellipseIn: CGRect(x: (layer.cx ?? 0) - r, y: (layer.cy ?? 0) - r, width: 2 * r, height: 2 * r)))
    case "path":
      if let d = layer.d { paint(artPath(d)) }
    case "text":
      guard let text = layer.text else { return }
      let fill: Color
      if case .solid(let hex)? = layer.fill { fill = artColor(hex) } else { fill = artColor(art.palette?.fg ?? "#ffffff") }
      let label = Text(text).font(.system(size: CGFloat(layer.size ?? 16), weight: layer.weight == "bold" ? .bold : .regular)).foregroundColor(fill)
      context.draw(label, at: CGPoint(x: layer.x ?? 0, y: layer.y ?? 0), anchor: .center)
    case "ring":
      let cx = layer.cx ?? 0, cy = layer.cy ?? 0, r = layer.r ?? 0
      let center = CGPoint(x: cx, y: cy)
      if let track = layer.track {
        context.stroke(Path(ellipseIn: CGRect(x: cx - r, y: cy - r, width: 2 * r, height: 2 * r)), with: .color(artColor(track)), style: style)
      }
      let value = layer.bind == "first" ? first : layer.value
      let top = layer.max ?? 100
      guard let value, top > 0, value > 0, let ink = layer.stroke ?? layer.fill else { return }
      let share = min(1, value / top)
      var arc = Path()
      arc.addArc(center: center, radius: CGFloat(r), startAngle: .degrees(-90), endAngle: .degrees(-90 + 360 * share), clockwise: false)
      context.stroke(arc, with: shading(ink, in: arc.boundingRect), style: style)
    default: return
    }
  }
}
