// The Live Activities on the Lock Screen, in the Dynamic Island and as a compact CarPlay card. The card for all Botkins
// ("activity-all-v1") is drawn by FeedCard.swift, a Botkin's card ("activity-bots-v1") by BotCard.swift. A chat's card (an older computer's) is drawn here:
// the bot's Botkin, its name, what it is doing in a few words, and how long it has been at it.
// Tapping opens the chat.
//
// The Botkin is drawn the way the app draws it: bundled heads use pre-rendered kit palettes
// (assets/<head>-<palette>.png) or composite their 5 layers (assets/<head>-layer-<role>.png) for
// custom 4-color palettes, and Marketplace and generated faces load their manifest and layers from
// the shared App Group (`faces/<faceId>/`). Eyes are drawn on top in the shape that fits the moment.
import ActivityKit
import ImageIO
import SwiftUI
import UIKit
import WidgetKit

@main
struct BotkinsWidgets: WidgetBundle {
  var body: some Widget {
    BotkinLiveActivity()
    // The Home Screen and Lock Screen widgets (HomeWidgets.swift) take App Intents to set up.
    if #available(iOS 17.0, *) {
      BotkinWidget()
      CrewWidget()
      MissionWidget()
      UsageWidget()
      // A panel of a space (PanelWidget.swift).
      PanelWidget()
      CustomWidget()
    }
    // Control Center, the Lock Screen's buttons and the Action button (Controls.swift).
    if #available(iOS 18.0, *) {
      BotkinControl()
    }
  }
}

extension Color {
  /// "#rrggbb"
  init(hex: String) {
    var value: UInt64 = 0
    Scanner(string: hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))).scanHexInt64(&value)
    self.init(red: Double((value >> 16) & 0xff) / 255, green: Double((value >> 8) & 0xff) / 255, blue: Double(value & 0xff) / 255)
  }
}

extension UIColor {
  /// "#rrggbb"
  convenience init(hex: String) {
    var value: UInt64 = 0
    Scanner(string: hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))).scanHexInt64(&value)
    self.init(
      red: CGFloat((value >> 16) & 0xff) / 255,
      green: CGFloat((value >> 8) & 0xff) / 255,
      blue: CGFloat(value & 0xff) / 255,
      alpha: 1
    )
  }
}

private struct DownloadedFaceManifest: Decodable {
  struct Geometry: Decodable {
    let tx: Double, ty: Double, scale: Double, left: Double, right: Double, y: Double
  }
  struct Colors: Decodable {
    let shell: String, ink: String, own: [String]
  }
  let geometry: Geometry
  let colors: Colors
  let original: String
  let layers: [String: String]
}

private final class ManifestBox: NSObject {
  let value: DownloadedFaceManifest
  init(_ value: DownloadedFaceManifest) { self.value = value }
}

/// Resolves head artwork, eye geometry, and ink color for both bundled heads (including custom
/// 4-color palettes) and installed faces mirrored into the shared App Group.
private enum BotkinArt {
  private static let imageCache: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 48
    cache.totalCostLimit = 8 * 1024 * 1024
    return cache
  }()
  private static let manifestCache: NSCache<NSString, ManifestBox> = {
    let cache = NSCache<NSString, ManifestBox>()
    cache.countLimit = 64
    return cache
  }()

  static func isDownloadedFace(_ id: String) -> Bool {
    guard id.hasPrefix("face-"), id.count == 69 else { return false }
    return id.dropFirst(5).allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
  }

  private static func faceFolder(_ id: String) -> URL? {
    guard isDownloadedFace(id), let group = Snapshot.appGroupFolder() else { return nil }
    return group.appendingPathComponent("faces", isDirectory: true).appendingPathComponent(id, isDirectory: true)
  }

  private static func manifest(for id: String) -> DownloadedFaceManifest? {
    let key = id as NSString
    if let cached = manifestCache.object(forKey: key) { return cached.value }
    guard let folder = faceFolder(id),
          let data = try? Data(contentsOf: folder.appendingPathComponent("manifest.json")),
          let decoded = try? JSONDecoder().decode(DownloadedFaceManifest.self, from: data) else { return nil }
    manifestCache.setObject(ManifestBox(decoded), forKey: key)
    return decoded
  }

  static func head(_ id: String) -> BotkinHead? {
    if let bundled = botkinHeads[id] { return bundled }
    guard let doc = manifest(for: id) else { return nil }
    return BotkinHead(
      tx: doc.geometry.tx,
      ty: doc.geometry.ty,
      scale: doc.geometry.scale,
      left: doc.geometry.left,
      right: doc.geometry.right,
      y: doc.geometry.y,
      ink: doc.colors.ink
    )
  }

  static func ink(for look: Look, head: BotkinHead) -> Color {
    if look.palette == "custom", look.colors.count == 4 {
      return Color(hex: look.colors[3])
    }
    if let paletteInk = botkinPaletteInk[look.palette] {
      return Color(hex: paletteInk)
    }
    return Color(hex: head.ink)
  }

  static func image(for look: Look, pixels: CGFloat) -> UIImage? {
    if isDownloadedFace(look.head) {
      let cacheKey = "\(look.head)|\(look.palette)|\(look.colors.joined(separator: ","))|\(Int(pixels))" as NSString
      if let cached = imageCache.object(forKey: cacheKey) { return cached }
      guard let folder = faceFolder(look.head), let doc = manifest(for: look.head) else { return nil }
      let tintColors: [String]? =
        look.palette == "custom" && look.colors.count == 4
        ? look.colors
        : botkinPaletteColors[look.palette]
      let rendered: UIImage?
      if let tintColors, tintColors.count == 4 {
        rendered = composite(colors: tintColors, pixels: pixels) { role in
          guard let rel = doc.layers[role] else { return nil }
          let file = URL(fileURLWithPath: rel).lastPathComponent
          return loadImage(at: folder.appendingPathComponent(file), pixels: pixels)
        } ?? loadImage(at: folder.appendingPathComponent(URL(fileURLWithPath: doc.original).lastPathComponent), pixels: pixels)
      } else {
        rendered = loadImage(at: folder.appendingPathComponent(URL(fileURLWithPath: doc.original).lastPathComponent), pixels: pixels)
      }
      if let rendered { store(rendered, forKey: cacheKey) }
      return rendered
    }

    if look.palette == "custom", look.colors.count == 4 {
      let cacheKey = "\(look.head)|custom|\(look.colors.joined(separator: ","))|\(Int(pixels))" as NSString
      if let cached = imageCache.object(forKey: cacheKey) { return cached }
      if let rendered = composite(colors: look.colors, pixels: pixels, layer: { role in
        UIImage(named: "\(look.head)-layer-\(role).png")
      }) {
        store(rendered, forKey: cacheKey)
        return rendered
      }
      return UIImage(named: "\(look.head)-original.png")
    }

    return UIImage(named: "\(look.head)-\(look.palette).png") ?? UIImage(named: "\(look.head)-original.png")
  }

  private static func store(_ image: UIImage, forKey key: NSString) {
    let cost = max(1, Int(image.size.width * image.size.height * image.scale * image.scale * 4))
    imageCache.setObject(image, forKey: key, cost: cost)
  }

  private static func loadImage(at url: URL, pixels: CGFloat) -> UIImage? {
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions as CFDictionary) else {
      return UIImage(contentsOfFile: url.path)
    }
    let thumbOptions: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: Int(pixels),
    ]
    guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary) else {
      return UIImage(contentsOfFile: url.path)
    }
    return UIImage(cgImage: cg)
  }

  /// Composites the 5 Botkin layers (shell, accent, paper tinted with colors[0..2]; shade and rest untinted).
  private static func composite(colors: [String], pixels: CGFloat, layer: (String) -> UIImage?) -> UIImage? {
    guard colors.count == 4, let shell = layer("shell") else { return nil }
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = false
    format.preferredRange = .standard
    let canvas = CGRect(x: 0, y: 0, width: pixels, height: pixels)
    let renderer = UIGraphicsImageRenderer(size: canvas.size, format: format)
    return renderer.image { _ in
      drawContained(shell.withTintColor(UIColor(hex: colors[0]), renderingMode: .alwaysOriginal), in: canvas)
      if let accent = layer("accent") {
        drawContained(accent.withTintColor(UIColor(hex: colors[1]), renderingMode: .alwaysOriginal), in: canvas)
      }
      if let paper = layer("paper") {
        drawContained(paper.withTintColor(UIColor(hex: colors[2]), renderingMode: .alwaysOriginal), in: canvas)
      }
      if let shade = layer("shade") {
        drawContained(shade, in: canvas)
      }
      if let rest = layer("rest") {
        drawContained(rest, in: canvas)
      }
    }
  }

  private static func drawContained(_ image: UIImage, in bounds: CGRect) {
    let src = image.size
    guard src.width > 0, src.height > 0 else { return }
    let factor = min(bounds.width / src.width, bounds.height / src.height)
    let w = src.width * factor
    let h = src.height * factor
    let target = CGRect(x: bounds.midX - w / 2, y: bounds.midY - h / 2, width: w, height: h)
    image.draw(in: target)
  }
}

private typealias Phase = String

private func phaseSymbol(_ phase: Phase) -> String {
  switch phase {
  case "needs-you": return "questionmark.circle.fill"
  case "done": return "checkmark.circle.fill"
  case "failed": return "exclamationmark.triangle.fill"
  case "waiting": return "clock.fill"
  case "working": return "gearshape.fill"
  default: return "ellipsis"
  }
}

private func phaseColor(_ phase: Phase) -> Color {
  switch phase {
  case "needs-you": return Color(hex: "#e0a030")
  case "done": return Color(hex: "#6a9a5b")
  case "failed": return Color(hex: "#c8553d")
  default: return .secondary
  }
}

/// The eyes for a moment: a state's own expression, else the bot's own eyes.
private func eyes(for phase: Phase, own: String) -> String {
  switch phase {
  case "done": return "smile"
  case "needs-you", "thinking": return "curious"
  case "waiting": return "sleepy"
  default: return own.isEmpty ? "oval" : own
  }
}

/// A Botkin's look: its character, palette, eyes and (for a custom palette) its four colors.
struct Look {
  let head: String
  let palette: String
  let eyes: String
  let colors: [String]

  init(head: String, palette: String, eyes: String, colors: [String] = []) {
    let kept = botkinKept(head, palette)
    self.head = kept.head
    self.palette = kept.palette
    self.eyes = eyes
    self.colors = colors
  }

  init(_ about: BotkinActivityAttributes) {
    self.init(head: about.head, palette: about.palette, eyes: about.eyes, colors: about.colors)
  }
}

/// A Botkin: the head's picture with eyes drawn over it, in `expression` (a style of eyes).
struct BotkinFace: View {
  let look: Look
  let expression: String
  let size: CGFloat
  /// How finely an installed or recolored head is drawn. 192 is 64 points at 3x.
  private let pixels: CGFloat

  init(look: Look, expression: String, size: CGFloat, pixels: CGFloat = 192) {
    self.look = look
    self.expression = expression
    self.size = size
    self.pixels = pixels
  }

  /// A chat's card: the eyes for the turn's phase.
  init(about: BotkinActivityAttributes, phase: String, size: CGFloat) {
    self.init(look: Look(about), expression: eyes(for: phase, own: about.eyes), size: size)
  }

  var body: some View {
    let about = look
    let fallbackHex = about.palette == "custom" && about.colors.count == 4 ? about.colors[0] : "#d7984b"
    ZStack {
      if let picture = BotkinArt.image(for: about, pixels: pixels) {
        if #available(iOS 18.0, *) {
          // On a tinted or clear Home Screen a Botkin draws desaturated, so its face still reads.
          Image(uiImage: picture).resizable().interpolation(.high).widgetAccentedRenderingMode(.desaturated).scaledToFit()
        } else {
          Image(uiImage: picture).resizable().interpolation(.high).scaledToFit()
        }
      } else {
        // A character this build doesn't know or hasn't downloaded yet: a plain round face still reads as a bot.
        Circle().fill(Color(hex: fallbackHex))
      }
      if let head = BotkinArt.head(about.head) {
        Canvas { context, canvas in
          let unit = canvas.width / 256
          let ink = BotkinArt.ink(for: about, head: head)
          let style = expression
          func place(_ x: Double, _ y: Double) -> CGPoint {
            CGPoint(x: (head.tx + head.scale * x) * unit, y: (head.ty + head.scale * y) * unit)
          }
          let scale = head.scale * unit
          for (index, x) in [head.left, head.right].enumerated() {
            let arc = style == "smile" || style == "sleepy" || (style == "wink" && index == 1)
            if arc {
              var path = Path()
              path.move(to: place(x - 9, head.y + 3))
              path.addQuadCurve(to: place(x + 9, head.y + 3), control: place(x, head.y + 3 + (style == "sleepy" ? 7 : -11)))
              context.stroke(path, with: .color(ink), style: StrokeStyle(lineWidth: max(1, 5.5 * scale), lineCap: .round))
            } else {
              let ry = style == "button" ? 8.5 : (style == "curious" && index == 1 ? 12.0 : 17.0)
              let center = place(x, style == "curious" && index == 0 ? head.y - 3 : head.y)
              context.fill(Path(ellipseIn: CGRect(x: center.x - 8.5 * scale, y: center.y - ry * scale, width: 17 * scale, height: 2 * ry * scale)), with: .color(ink))
            }
          }
        }
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// How long the turn has run, counting by itself. It stops when the turn is over.
private struct Elapsed: View {
  let state: BotkinActivityAttributes.ContentState

  var body: some View {
    if state.phase == "done" || state.phase == "failed" {
      // Over: the mark, and how long it took when the computer says when it ended. Nothing counts on.
      HStack(spacing: 4) {
        if let took = took(state) {
          Text(took).monospacedDigit().foregroundStyle(.secondary)
        }
        Image(systemName: phaseSymbol(state.phase)).foregroundStyle(phaseColor(state.phase))
      }
    } else {
      Text(timerInterval: Date(timeIntervalSince1970: state.startedAt)...Date.distantFuture, countsDown: false)
        .monospacedDigit()
        .multilineTextAlignment(.trailing)
        .foregroundStyle(.secondary)
    }
  }
}

/// How long a finished turn took: "42s", "3m 12s", "1h 4m". Nil when the end isn't known.
private func took(_ state: BotkinActivityAttributes.ContentState) -> String? {
  guard let finishedAt = state.finishedAt, finishedAt >= state.startedAt else { return nil }
  let seconds = Int((finishedAt - state.startedAt).rounded())
  if seconds < 60 { return "\(max(1, seconds))s" }
  if seconds < 3600 { return "\(seconds / 60)m \(seconds % 60)s" }
  return "\(seconds / 3600)h \((seconds % 3600) / 60)m"
}

private func detail(_ state: BotkinActivityAttributes.ContentState) -> String {
  let steps = state.steps == 1 ? "1 step" : "\(state.steps) steps"
  return state.steps > 0 ? "\(state.label) · \(steps)" : state.label
}

struct BotkinLiveActivity: Widget {
  var body: some WidgetConfiguration {
    if #available(iOS 18.0, *) {
      return configuration().supplementalActivityFamilies([.small])
    }
    return configuration()
  }

  private func configuration() -> some WidgetConfiguration {
    ActivityConfiguration(for: BotkinActivityAttributes.self) { context in
      if context.attributes.card == "all" {
        // The card for all Botkins (FeedCard.swift).
        let model = CardModel(context)
        Group {
          if #available(iOS 18.0, *) {
            FeedAdaptive(model: model)
          } else {
            FeedLock(model: model)
          }
        }
          .activityBackgroundTint(Color(white: 0.09).opacity(0.82))
          .activitySystemActionForegroundColor(.white)
          .widgetURL(model.first.map { Links.chat($0.id, host: model.host) })
      } else if context.attributes.card == "bot" {
        // A Botkin's card (BotCard.swift).
        let model = CardModel(context)
        Group {
          if #available(iOS 18.0, *) {
            BotCardAdaptive(model: model)
          } else {
            BotCardLock(model: model)
          }
        }
          .activityBackgroundTint(Color(white: 0.09).opacity(0.82))
          .activitySystemActionForegroundColor(.white)
          .widgetURL(model.first.map { Links.chat($0.id, host: model.host) } ?? Links.bot(context.attributes.botId, host: model.host))
      } else {
        if #available(iOS 18.0, *) {
          ChatCardAdaptive(context: context)
        } else {
          ChatCardMedium(context: context)
        }
      }
    } dynamicIsland: { context in
      context.attributes.card == "all" ? feedIsland(context) : context.attributes.card == "bot" ? botIsland(context) : chatIsland(context)
    }
  }

  // ── A Botkin's card in the Dynamic Island ─────────────────────────────────────────────────

  private func botIsland(_ context: ActivityViewContext<BotkinActivityAttributes>) -> DynamicIsland {
    let model = CardModel(context)
    return DynamicIsland {
      DynamicIslandExpandedRegion(.leading) {
        IslandFace(model: model, size: 48).padding(.leading, 4)
      }
      DynamicIslandExpandedRegion(.center) {
        IslandCenter(model: model)
      }
      DynamicIslandExpandedRegion(.trailing) {
        IslandTime(model: model).padding(.trailing, 4)
      }
      DynamicIslandExpandedRegion(.bottom) {
        IslandBottom(model: model)
      }
    } compactLeading: {
      IslandFace(model: model, size: 24)
    } compactTrailing: {
      IslandTrailing(model: model)
    } minimal: {
      IslandFace(model: model, size: 22)
    }
    .widgetURL(model.first.map { Links.chat($0.id, host: model.host) } ?? Links.bot(context.attributes.botId, host: model.host))
    .keylineTint(model.first?.phase == "needs-you" ? Tone.amber : phaseColor(model.state.phase))
  }

  // ── A chat's card (an older computer's) ───────────────────────────────────────────────────

  @available(iOS 18.0, *)
  private struct ChatCardAdaptive: View {
    @Environment(\.activityFamily) private var family
    let context: ActivityViewContext<BotkinActivityAttributes>

    var body: some View {
      if family == .small {
        ChatCardSmall(context: context)
      } else {
        ChatCardMedium(context: context)
      }
    }
  }

  private struct ChatCardMedium: View {
    let context: ActivityViewContext<BotkinActivityAttributes>

    var body: some View {
      HStack(spacing: 12) {
        BotkinFace(about: context.attributes, phase: context.state.phase, size: 48)
        VStack(alignment: .leading, spacing: 2) {
          Text(context.attributes.botName).font(.headline).lineLimit(1)
          Text(detail(context.state)).font(.subheadline).foregroundStyle(context.state.phase == "needs-you" ? phaseColor("needs-you") : Color.secondary).lineLimit(1)
        }
        Spacer(minLength: 8)
        Elapsed(state: context.state).font(.subheadline).frame(maxWidth: 96, alignment: .trailing)
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 14)
      .activityBackgroundTint(Color(.systemBackground).opacity(0.85))
      .widgetURL(URL(string: "botkins://chat/\(context.attributes.chatId)"))
    }
  }

  private struct ChatCardSmall: View {
    let context: ActivityViewContext<BotkinActivityAttributes>

    var body: some View {
      HStack(spacing: 10) {
        BotkinFace(about: context.attributes, phase: context.state.phase, size: 38)
        VStack(alignment: .leading, spacing: 2) {
          Text(context.attributes.botName).font(.system(size: 15, weight: .semibold)).lineLimit(1)
          Text(context.isStale ? "Open Botkins for the latest" : detail(context.state))
            .font(.system(size: 12.5))
            .foregroundStyle(context.state.phase == "needs-you" ? phaseColor("needs-you") : .secondary)
            .lineLimit(1)
        }
        Spacer(minLength: 4)
        if context.state.phase == "needs-you" {
          Image(systemName: "questionmark.circle.fill").foregroundStyle(phaseColor("needs-you"))
        } else {
          Elapsed(state: context.state).font(.caption)
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 12)
      .widgetURL(URL(string: "botkins://chat/\(context.attributes.chatId)"))
    }
  }

  private func chatIsland(_ context: ActivityViewContext<BotkinActivityAttributes>) -> DynamicIsland {
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          BotkinFace(about: context.attributes, phase: context.state.phase, size: 44).padding(.leading, 4)
        }
        DynamicIslandExpandedRegion(.trailing) {
          Elapsed(state: context.state).font(.subheadline).frame(maxWidth: 60, alignment: .trailing).padding(.trailing, 4)
        }
        DynamicIslandExpandedRegion(.center) {
          Text(context.attributes.botName).font(.headline).lineLimit(1)
        }
        DynamicIslandExpandedRegion(.bottom) {
          HStack(spacing: 6) {
            Image(systemName: phaseSymbol(context.state.phase)).foregroundStyle(phaseColor(context.state.phase))
            Text(detail(context.state)).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
            Spacer(minLength: 0)
          }
          .padding(.horizontal, 8)
        }
      } compactLeading: {
        BotkinFace(about: context.attributes, phase: context.state.phase, size: 22)
      } compactTrailing: {
        if context.state.phase == "thinking" || context.state.phase == "working" {
          Elapsed(state: context.state).font(.caption2).frame(maxWidth: 40)
        } else {
          Image(systemName: phaseSymbol(context.state.phase)).foregroundStyle(phaseColor(context.state.phase))
        }
      } minimal: {
        BotkinFace(about: context.attributes, phase: context.state.phase, size: 20)
      }
      .widgetURL(URL(string: "botkins://chat/\(context.attributes.chatId)"))
      .keylineTint(phaseColor(context.state.phase))
  }
}
