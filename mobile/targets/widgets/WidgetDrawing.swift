// A saved widget's drawing (render_widget `layout`, compiled by desktop/desktop/widget-tree.mjs).
// The host has already laid it out: every family is a list of absolute layers in that family's
// design box (desktop/desktop/widget-geometry.mjs). This file only reads and checks it, with
// Foundation alone; WidgetDrawingView.swift paints it. Anything this build does not understand,
// including a newer version, makes the drawing nil and the widget keeps its legacy list.
import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

struct WidgetDrawing {
  static let version = 1
  static let maxLayers = 160
  static let maxImageBytes = 12_288
  /// The families the host draws, and the larger ones that borrow the large face, centered.
  static let required = ["small", "medium", "large"]
  static let optional = ["extraLarge", "tall"]

  enum Appearance { case light, dark, tinted }

  struct RGB: Equatable {
    let red: Double, green: Double, blue: Double

    /// Strictly #rrggbb, as the host writes it.
    init?(hex: String) {
      let digits = Array(hex.utf8)
      guard digits.count == 7, digits[0] == UInt8(ascii: "#"),
            digits.dropFirst().allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 70) || ($0 >= 97 && $0 <= 102) }),
            let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
      red = Double((value >> 16) & 0xff) / 255
      green = Double((value >> 8) & 0xff) / 255
      blue = Double(value & 0xff) / 255
    }
  }

  /// One color, or a color for each appearance. Tinted values are chosen by the host, not derived.
  enum Tone: Equatable {
    case solid(RGB)
    case adaptive(light: RGB, dark: RGB, tinted: RGB)

    func resolve(_ appearance: Appearance) -> RGB {
      switch self {
      case .solid(let rgb): return rgb
      case .adaptive(let light, let dark, let tinted):
        switch appearance {
        case .light: return light
        case .dark: return dark
        case .tinted: return tinted
        }
      }
    }
  }

  enum Paint: Equatable {
    case tone(Tone)
    /// 2 to 4 stops. 0 degrees runs left to right, 90 top to bottom.
    case gradient([Tone], angle: Double)
  }

  enum Design: String { case `default`, rounded, serif, monospaced }
  enum Align: String { case leading, center, trailing }
  enum Target: String { case chat, usage }

  enum Segment: Equatable {
    case move(CGPoint)
    case line(CGPoint)
    case quad(CGPoint, control: CGPoint)
    case cubic(CGPoint, control1: CGPoint, control2: CGPoint)
    case close
  }

  struct TextRun: Equatable {
    let text: String
    let fontSize: Double
    let weight: Int
    let design: Design
    let monospacedDigits: Bool
    let align: Align
    let fill: Tone
  }

  enum Kind: Equatable {
    case rect(radius: Double)
    case circle
    /// Coordinates are local to the layer, in [0, w] × [0, h]. `symbol` is an SF Symbol to prefer.
    case path([Segment], stroke: Tone?, strokeWidth: Double, symbol: String?)
    case text(TextRun)
    case image(png: Data, label: String)
    /// A tap target over what was painted before it.
    case action(Target, label: String)
  }

  struct Layer: Equatable {
    let kind: Kind
    let frame: CGRect
    let rotation: Double
    let opacity: Double
    let accent: Bool
    let fill: Paint?
  }

  struct Face: Equatable {
    let size: CGSize
    let background: Paint
    let layers: [Layer]
  }

  let faces: [String: Face]

  /// The face for a family, by its wire name. A tablet size the host did not draw borrows the
  /// large face; it is fitted, centered, like any other.
  func face(named name: String) -> Face? {
    if let face = faces[name] { return face }
    return Self.optional.contains(name) ? faces["large"] : nil
  }

  /// Uniform scale and offset that fit the design box in the widget, centered, without cropping.
  static func fit(_ design: CGSize, in size: CGSize) -> (scale: CGFloat, x: CGFloat, y: CGFloat) {
    guard design.width > 0, design.height > 0 else { return (0, 0, 0) }
    let scale = min(size.width / design.width, size.height / design.height)
    return (scale, (size.width - design.width * scale) / 2, (size.height - design.height * scale) / 2)
  }

  /// Unit start and end points of a gradient, in its own box.
  static func gradientPoints(_ angle: Double) -> (start: CGPoint, end: CGPoint) {
    let r = angle * .pi / 180, c = cos(r) / 2, s = sin(r) / 2
    return (CGPoint(x: 0.5 - c, y: 0.5 - s), CGPoint(x: 0.5 + c, y: 0.5 + s))
  }
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────────

/// Any JSON value, so the drawing can be checked field by field instead of coerced.
enum DrawingJSON: Decodable {
  case null, bool(Bool), number(Double), string(String), array([DrawingJSON]), object([String: DrawingJSON])

  init(from decoder: Decoder) throws {
    let box = try decoder.singleValueContainer()
    if box.decodeNil() { self = .null }
    else if let v = try? box.decode(Bool.self) { self = .bool(v) }
    else if let v = try? box.decode(Double.self) { self = .number(v) }
    else if let v = try? box.decode(String.self) { self = .string(v) }
    else if let v = try? box.decode([DrawingJSON].self) { self = .array(v) }
    else { self = .object(try box.decode([String: DrawingJSON].self)) }
  }

  var number: Double? { if case .number(let n) = self, n.isFinite { return n }; return nil }
  var string: String? { if case .string(let s) = self { return s }; return nil }
  var bool: Bool? { if case .bool(let b) = self { return b }; return nil }
  var array: [DrawingJSON]? { if case .array(let a) = self { return a }; return nil }
  var object: [String: DrawingJSON]? { if case .object(let o) = self { return o }; return nil }
}

extension WidgetDrawing: Decodable {
  struct Unreadable: Error {}

  init(from decoder: Decoder) throws {
    guard let drawing = Self.read(try DrawingJSON(from: decoder)) else { throw Unreadable() }
    self = drawing
  }

  static func read(_ json: DrawingJSON) -> WidgetDrawing? {
    guard let root = json.object, root["version"]?.number == Double(version),
          let raw = root["faces"]?.object else { return nil }
    var faces: [String: Face] = [:]
    for name in required {
      guard let value = raw[name], let face = readFace(value) else { return nil }
      faces[name] = face
    }
    for name in optional {
      guard let value = raw[name] else { continue }
      guard let face = readFace(value) else { return nil }
      faces[name] = face
    }
    return WidgetDrawing(faces: faces)
  }

  static func readTone(_ json: DrawingJSON?) -> Tone? {
    guard let json else { return nil }
    if let hex = json.string { return RGB(hex: hex).map(Tone.solid) }
    guard let o = json.object, let light = o["light"]?.string.flatMap(RGB.init(hex:)),
          let dark = o["dark"]?.string.flatMap(RGB.init(hex:)),
          let tinted = o["tinted"]?.string.flatMap(RGB.init(hex:)) else { return nil }
    return .adaptive(light: light, dark: dark, tinted: tinted)
  }

  static func readPaint(_ json: DrawingJSON?) -> Paint? {
    guard let json else { return nil }
    if let o = json.object, let stops = o["colors"] {
      guard let list = stops.array, (2...4).contains(list.count) else { return nil }
      let tones = list.compactMap { readTone($0) }
      guard tones.count == list.count, let angle = o["angle"]?.number ?? (o["angle"] == nil ? 90 : nil) else { return nil }
      return .gradient(tones, angle: angle)
    }
    return readTone(json).map(Paint.tone)
  }

  static func readFace(_ json: DrawingJSON) -> Face? {
    guard let o = json.object, let w = o["width"]?.number, let h = o["height"]?.number,
          w > 0, h > 0, w <= 2000, h <= 2000,
          let background = readPaint(o["background"]), let list = o["layers"]?.array,
          list.count <= maxLayers else { return nil }
    var layers: [Layer] = []
    layers.reserveCapacity(list.count)
    for item in list {
      guard let layer = readLayer(item) else { return nil }
      layers.append(layer)
    }
    return Face(size: CGSize(width: w, height: h), background: background, layers: layers)
  }

  static func readLayer(_ json: DrawingJSON) -> Layer? {
    guard let o = json.object, let type = o["type"]?.string,
          let x = o["x"]?.number, let y = o["y"]?.number, let w = o["w"]?.number, let h = o["h"]?.number,
          w >= 0, h >= 0, [x, y, w, h].allSatisfy({ abs($0) <= 4000 }) else { return nil }
    func optionalNumber(_ key: String, _ range: ClosedRange<Double>, default value: Double) -> Double? {
      guard let raw = o[key] else { return value }
      guard let n = raw.number, range.contains(n) else { return nil }
      return n
    }
    guard let rotation = optionalNumber("rotation", -360...360, default: 0),
          let opacity = optionalNumber("opacity", 0...1, default: 1) else { return nil }
    var accent = false
    if let raw = o["accent"] {
      guard let flag = raw.bool else { return nil }
      accent = flag
    }
    var fill: Paint?
    if let raw = o["fill"], type != "text" {
      guard let paint = readPaint(raw) else { return nil }
      fill = paint
    }
    let kind: Kind
    switch type {
    case "rect":
      guard let radius = optionalNumber("radius", 0...4000, default: 0) else { return nil }
      kind = .rect(radius: radius)
    case "circle":
      kind = .circle
    case "path":
      guard let d = o["d"]?.string, let segments = parsePath(d) else { return nil }
      var stroke: Tone?
      if let raw = o["stroke"] {
        guard let tone = readTone(raw) else { return nil }
        stroke = tone
      }
      guard let width = optionalNumber("strokeWidth", 0.01...200, default: 2) else { return nil }
      var symbol: String?
      if let raw = o["symbol"] {
        guard let name = raw.string, isSymbolName(name) else { return nil }
        symbol = name
      }
      kind = .path(segments, stroke: stroke, strokeWidth: width, symbol: symbol)
    case "text":
      guard let text = o["text"]?.string, !text.isEmpty, text.count <= 320,
            let size = o["fontSize"]?.number, size > 0, size <= 400,
            let weight = o["weight"]?.number, [400, 500, 600, 700, 800, 900].contains(weight),
            let design = o["design"]?.string.flatMap(Design.init(rawValue:)),
            let align = o["align"]?.string.flatMap(Align.init(rawValue:)),
            let tone = readTone(o["fill"]) else { return nil }
      var digits = false
      if let raw = o["monospacedDigits"] {
        guard let flag = raw.bool else { return nil }
        digits = flag
      }
      kind = .text(TextRun(text: text, fontSize: size, weight: Int(weight), design: design,
                           monospacedDigits: digits, align: align, fill: tone))
    case "image":
      guard let src = o["src"]?.string, let label = o["label"]?.string, !label.isEmpty,
            let png = readPNG(src) else { return nil }
      kind = .image(png: png, label: label)
    case "action":
      guard let target = o["target"]?.string.flatMap(Target.init(rawValue:)),
            let label = o["label"]?.string, !label.isEmpty else { return nil }
      kind = .action(target, label: label)
    default:
      return nil
    }
    return Layer(kind: kind, frame: CGRect(x: x, y: y, width: w, height: h), rotation: rotation,
                 opacity: opacity, accent: accent, fill: fill)
  }

  static func isSymbolName(_ name: String) -> Bool {
    !name.isEmpty && name.utf8.count <= 80 &&
      name.utf8.allSatisfy { ($0 >= 97 && $0 <= 122) || ($0 >= 48 && $0 <= 57) || $0 == UInt8(ascii: ".") }
  }

  /// A small static PNG. Bytes are checked before any image codec sees them.
  static func readPNG(_ src: String) -> Data? {
    let prefix = "data:image/png;base64,"
    guard src.hasPrefix(prefix), src.utf8.count <= prefix.utf8.count + (maxImageBytes + 2) / 3 * 4,
          let bytes = Data(base64Encoded: String(src.dropFirst(prefix.count))),
          bytes.count >= 45, bytes.count <= maxImageBytes else { return nil }
    let b = [UInt8](bytes)
    guard b[0..<8] == [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
          b[12..<16] == [0x49, 0x48, 0x44, 0x52] else { return nil }
    func u32(_ i: Int) -> UInt32 { b[i..<i + 4].reduce(0) { $0 << 8 | UInt32($1) } }
    let width = u32(16), height = u32(20)
    guard (1...256).contains(width), (1...256).contains(height) else { return nil }
    return bytes
  }

  /// The host's normalized path data (normalizePath in desktop/desktop/widget-art.mjs): absolute
  /// M, L, Q, C and Z with numbers, separated by single spaces. Anything else is unreadable.
  static func parsePath(_ d: String) -> [Segment]? {
    guard !d.isEmpty, d.utf8.count <= 65_536 else { return nil }
    let parts = d.split(separator: " ", omittingEmptySubsequences: true)
    var out: [Segment] = []
    var i = 0
    func point() -> CGPoint? {
      guard i + 1 < parts.count, let x = Double(parts[i]), let y = Double(parts[i + 1]),
            x.isFinite, y.isFinite, abs(x) <= 4000, abs(y) <= 4000 else { return nil }
      i += 2
      return CGPoint(x: x, y: y)
    }
    while i < parts.count {
      let command = parts[i]
      i += 1
      if out.isEmpty && command != "M" { return nil }
      switch command {
      case "M": guard let p = point() else { return nil }; out.append(.move(p))
      case "L": guard let p = point() else { return nil }; out.append(.line(p))
      case "Q":
        guard let c = point(), let p = point() else { return nil }
        out.append(.quad(p, control: c))
      case "C":
        guard let c1 = point(), let c2 = point(), let p = point() else { return nil }
        out.append(.cubic(p, control1: c1, control2: c2))
      case "Z": out.append(.close)
      default: return nil
      }
      if out.count > 4000 { return nil }
    }
    return out.isEmpty ? nil : out
  }
}
