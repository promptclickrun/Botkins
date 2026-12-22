import ImageIO
import SwiftUI

/// Static by default so lists and complications don't own animation clocks.
struct BotkinFace: View {
  let look: WatchLook
  var size: CGFloat = 64
  var gaze: CGPoint = .zero
  var openness: CGFloat = 1
  var monochrome = false

  var body: some View {
    // A saved face or an older computer may still name a retired character.
    let kept = watchKept(look.head, look.palette)
    let downloaded = FaceLibrary.shared.art(for: kept.head)
    let key = watchHeads[kept.head] != nil ? kept.head : "brim"
    let head = downloaded?.geometry ?? watchHeads[key]!
    let custom = kept.palette == "custom" && look.colors?.count == 4 ? look.colors : nil
    let palette = watchPaletteColors[kept.palette]
    let ink = Color(hex: custom?[3] ?? palette?[3] ?? head.ink)
    ZStack {
      if let colors = custom ?? (downloaded == nil ? nil : palette) {
        layer("shell", key, downloaded, tint: colors[0])
        layer("accent", key, downloaded, tint: colors[1])
        layer("paper", key, downloaded, tint: colors[2])
        layer("shade", key, downloaded)
        layer("rest", key, downloaded)
      } else if let original = downloaded?.images["original"] {
        Image(decorative: original, scale: 1).resizable().scaledToFit()
      } else {
        Image("\(key)-\(palette == nil ? "original" : kept.palette)")
          .resizable().interpolation(.high).scaledToFit()
      }
      FaceEyes(head: head, style: look.eyes ?? "oval", ink: ink, gaze: gaze, openness: openness)
        // In accented watch faces both the face and the eyes can become solid white.
        .blendMode(monochrome ? .destinationOut : .normal)
    }
    .compositingGroup()
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }

  @ViewBuilder
  private func layer(_ role: String, _ key: String, _ art: DownloadedArt?, tint: String? = nil) -> some View {
    let image = art == nil
      ? UIImage(named: "\(key)-layer-\(role)").map { Image(uiImage: $0) }
      : art?.images[role].map { Image(decorative: $0, scale: 1) }
    if let image {
      image.resizable()
        .renderingMode(tint == nil ? .original : .template)
        .foregroundStyle(Color(hex: tint ?? "#ffffff"))
        .scaledToFit()
    }
  }
}

private struct FaceEyes: View {
  let head: WatchHeadGeometry
  let style: String
  let ink: Color
  let gaze: CGPoint
  let openness: CGFloat

  var body: some View {
    Canvas { context, canvas in
      let unit = canvas.width / 256
      let scale = CGFloat(head.scale) * unit
      let y = CGFloat(head.y) + gaze.y
      func place(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
        CGPoint(x: CGFloat(head.tx) * unit + scale * x, y: CGFloat(head.ty) * unit + scale * y)
      }
      for (index, anchor) in [head.left, head.right].enumerated() {
        let x = CGFloat(anchor) + gaze.x
        if style == "smile" || style == "sleepy" || (style == "wink" && index == 1) {
          var path = Path()
          path.move(to: place(x - 9, y + 3))
          path.addQuadCurve(to: place(x + 9, y + 3), control: place(x, y + 3 + (style == "sleepy" ? 7 : -11) * openness))
          context.stroke(path, with: .color(ink), style: StrokeStyle(lineWidth: max(1, 5.5 * scale), lineCap: .round))
        } else {
          let radius: CGFloat = style == "button" ? 8.5 : (style == "curious" && index == 1 ? 12 : 17)
          let ry = max(2.6, radius * openness)
          let center = place(x, style == "curious" && index == 0 ? y - 3 : y)
          let rect = CGRect(x: center.x - 8.5 * scale, y: center.y - ry * scale, width: 17 * scale, height: 2 * ry * scale)
          context.fill(Path(ellipseIn: rect), with: .color(ink))
        }
      }
    }
  }
}

private extension Color {
  init(hex: String) {
    let value = UInt64(hex.drop(while: { $0 == "#" }), radix: 16) ?? 0
    self.init(red: Double((value >> 16) & 255) / 255, green: Double((value >> 8) & 255) / 255, blue: Double(value & 255) / 255)
  }
}

final class DownloadedArt {
  struct Manifest: Decodable {
    struct Geometry: Decodable {
      let tx, ty, scale, left, right, y: Double
    }
    struct Colors: Decodable { let ink: String }
    let geometry: Geometry
    let colors: Colors
  }

  let geometry: WatchHeadGeometry
  let images: [String: CGImage]

  init?(_ files: [String: Data]) {
    guard let json = files["manifest.json"], let manifest = try? JSONDecoder().decode(Manifest.self, from: json) else { return nil }
    let g = manifest.geometry
    geometry = WatchHeadGeometry(tx: g.tx, ty: g.ty, scale: g.scale, left: g.left, right: g.right, y: g.y, ink: manifest.colors.ink)
    var result = [String: CGImage]()
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 320]
    for role in ["original", "shell", "accent", "paper", "shade", "rest"] {
      guard let data = files[role + ".webp"], let source = CGImageSourceCreateWithData(data as CFData, nil) else { continue }
      result[role] = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
    guard result["original"] != nil, result["shell"] != nil else { return nil }
    images = result
  }
}

/// Compressed artwork is shared locally with WidgetKit. Keep only a few decoded sets in memory.
@MainActor @Observable
final class FaceLibrary {
  static let shared = FaceLibrary()
  private let cache = NSCache<NSString, DownloadedArt>()
  private var generation = 0

  private init() { cache.countLimit = 3 }

  func art(for id: String) -> DownloadedArt? {
    guard id.hasPrefix("face-") else { return nil }
    _ = generation
    if let cached = cache.object(forKey: id as NSString) { return cached }
    guard let files = WatchIdentity.defaults?.dictionary(forKey: id) as? [String: Data],
          let art = DownloadedArt(files) else { return nil }
    cache.setObject(art, forKey: id as NSString)
    return art
  }

  func install(_ files: [String: Data], for id: String) -> Bool {
    guard let art = DownloadedArt(files) else { return false }
    WatchIdentity.defaults?.set(files, forKey: id)
    cache.setObject(art, forKey: id as NSString)
    generation += 1
    return true
  }
}
