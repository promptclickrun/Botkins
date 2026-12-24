import UIKit

/// A bot's face as a picture: the layers and eyes BotAvatar.tsx draws, in the head's own 256-unit box.
struct CarLook: Decodable, Hashable {
  struct Layer: Decodable, Hashable {
    let uri: String
    let tint: String?
  }
  struct Eyes: Decodable, Hashable {
    let style: String
    let ink: String
    let left, right, y, tx, ty, scale: CGFloat
  }
  let layers: [Layer]
  let eyes: Eyes
  let day: String
  let night: String
}

enum CarFace {
  private static let box: CGFloat = 256

  /// `eyes` takes the place of the bot's own style. `dots`: how many of the three working dots are lit.
  static func draw(_ look: CarLook, points: CGFloat, scale: CGFloat, eyes: String? = nil, dots: Int? = nil) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    format.opaque = false
    return UIGraphicsImageRenderer(size: CGSize(width: points, height: points), format: format).image { context in
      let cg = context.cgContext
      cg.scaleBy(x: points / box, y: points / box)
      let whole = CGRect(x: 0, y: 0, width: box, height: box)
      for layer in look.layers {
        guard let picture = picture(layer.uri) else { continue }
        if let tint = layer.tint.flatMap(color) { picture.withTintColor(tint, renderingMode: .alwaysOriginal).draw(in: whole) } else { picture.draw(in: whole) }
      }
      cg.saveGState()
      cg.translateBy(x: look.eyes.tx, y: look.eyes.ty)
      cg.scaleBy(x: look.eyes.scale, y: look.eyes.scale)
      let ink = color(look.eyes.ink) ?? .black
      for (index, x) in [look.eyes.left, look.eyes.right].enumerated() { eye(eyes ?? look.eyes.style, second: index == 1, x: x, y: look.eyes.y, ink: ink) }
      cg.restoreGState()
      if let dots {
        for index in 0..<3 {
          let dot = UIBezierPath(ovalIn: CGRect(x: 98 + CGFloat(index) * 24, y: 236, width: 12, height: 12))
          UIColor.label.withAlphaComponent(index < dots ? 0.9 : 0.25).setFill()
          dot.fill()
        }
      }
    }
  }

  private static func eye(_ style: String, second: Bool, x: CGFloat, y: CGFloat, ink: UIColor) {
    if style == "smile" || style == "sleepy" || (style == "wink" && second) {
      let lid = UIBezierPath()
      lid.move(to: CGPoint(x: x - 9, y: y + 3))
      lid.addQuadCurve(to: CGPoint(x: x + 9, y: y + 3), controlPoint: CGPoint(x: x, y: y + 3 + (style == "sleepy" ? 7 : -11)))
      lid.lineWidth = 5.5
      lid.lineCapStyle = .round
      ink.setStroke()
      lid.stroke()
      return
    }
    let curious = style == "curious"
    let height: CGFloat = style == "button" ? 8.5 : curious && second ? 12 : 17
    let middle = curious && !second ? y - 3 : y
    ink.setFill()
    UIBezierPath(ovalIn: CGRect(x: x - 8.5, y: middle - height, width: 17, height: height * 2)).fill()
  }

  /// The bot's color over the whole screen, a little lighter behind its face.
  static func background(_ look: CarLook) -> UIImage? {
    guard let day = color(look.day), let night = color(look.night) else { return nil }
    func fill(_ color: UIColor, lift: CGFloat, reach: CGFloat) -> UIImage {
      let size = CGSize(width: 400, height: 240)
      return UIGraphicsImageRenderer(size: size).image { context in
        let light = color.mixed(with: .white, by: lift)
        color.setFill()
        context.fill(CGRect(origin: .zero, size: size))
        guard let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: [light.cgColor, color.cgColor] as CFArray, locations: [0, 1]) else { return }
        let middle = CGPoint(x: size.width * 0.55, y: size.height * 0.45)
        context.cgContext.drawRadialGradient(gradient, startCenter: middle, startRadius: 0, endCenter: middle, endRadius: size.width * reach, options: .drawsAfterEndLocation)
      }
    }
    let asset = UIImageAsset()
    asset.register(fill(day, lift: 0.26, reach: 0.62), with: UITraitCollection(userInterfaceStyle: .light))
    asset.register(fill(night, lift: 0.12, reach: 0.65), with: UITraitCollection(userInterfaceStyle: .dark))
    return asset.image(with: UITraitCollection(userInterfaceStyle: .light))
  }

  /// Bundled and downloaded faces are files. A development build serves its own over the network.
  private static func picture(_ uri: String) -> UIImage? {
    guard let url = URL(string: uri) ?? URL(string: "file://" + uri) else { return nil }
    if url.isFileURL { return UIImage(contentsOfFile: url.path) }
    if url.scheme == nil { return UIImage(named: uri) ?? UIImage(contentsOfFile: uri) }
    #if DEBUG
    return (try? Data(contentsOf: url)).flatMap(UIImage.init(data:))
    #else
    return nil
    #endif
  }

  private static func color(_ hex: String) -> UIColor? {
    guard hex.hasPrefix("#"), hex.count == 7, let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
    return UIColor(red: CGFloat(value >> 16 & 0xff) / 255, green: CGFloat(value >> 8 & 0xff) / 255, blue: CGFloat(value & 0xff) / 255, alpha: 1)
  }
}

private extension UIColor {
  func mixed(with other: UIColor, by amount: CGFloat) -> UIColor {
    var a: (CGFloat, CGFloat, CGFloat) = (0, 0, 0), b = a, alpha: CGFloat = 0
    getRed(&a.0, green: &a.1, blue: &a.2, alpha: &alpha)
    other.getRed(&b.0, green: &b.1, blue: &b.2, alpha: &alpha)
    return UIColor(red: a.0 + (b.0 - a.0) * amount, green: a.1 + (b.1 - a.1) * amount, blue: a.2 + (b.2 - a.2) * amount, alpha: 1)
  }
}
