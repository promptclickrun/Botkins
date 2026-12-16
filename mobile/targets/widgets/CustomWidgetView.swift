import SwiftUI
import WidgetKit

@available(iOS 17.0, *)
struct CustomWidgetView: View {
  let entry: CustomEntry
  @Environment(\.widgetFamily) private var family
  @Environment(\.redactionReasons) private var redaction
  @Environment(\.showsWidgetContainerBackground) private var background
  @Environment(\.widgetRenderingMode) private var mode
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    if let saved = entry.saved, redaction.isEmpty {
      let face = CustomWidgetFace(saved: saved, date: entry.date, points: entry.points, family: family,
                                  mode: mode, background: background, scheme: scheme)
      face.privacySensitive()
        .widgetURL(face.defaultURL)
        .containerBackground(for: .widget) { face.backdrop }
    } else {
      VStack(spacing: 8) {
        Image(systemName: "square.grid.2x2").font(.title2)
        Text(entry.saved == nil ? "Choose a saved widget in Edit Widget" : "Unlock to view")
          .font(.subheadline).multilineTextAlignment(.center)
      }
      .padding().containerBackground(for: .widget) { Color(.systemBackground) }
    }
  }
}

struct WidgetColors {
  let paper: Color
  let ink: Color
  let accent: Color

  init(_ bg: String, _ fg: String, _ mark: String) {
    (paper, ink, accent) = (artColor(bg), artColor(fg), artColor(mark))
  }

  init() { (paper, ink, accent) = (.clear, .primary, .accentColor) }
}

/// The entry contains no layout decisions. The same saved data can appear at several sizes at once.
@available(iOS 17.0, *)
struct CustomWidgetFace: View {
  typealias Item = Snapshot.HomeWidget.Item
  let saved: SavedWidget
  let date: Date
  let points: [Int]?
  let family: WidgetFamily
  let mode: WidgetRenderingMode
  let background: Bool
  let scheme: ColorScheme

  var widget: Snapshot.HomeWidget { saved.widget }
  var items: [Item] { widget.items ?? [] }
  var small: Bool { family == .systemSmall }
  var wide: Bool { family == .systemExtraLarge }
  var tall: Bool { family.isTallCustomWidget }
  var large: Bool { family == .systemLarge || wide || tall }
  var fullColor: Bool { background && mode == .fullColor }
  var art: Snapshot.HomeWidget.Art? { fullColor && drawn == nil ? widget.art?.scene(for: family) : nil }
  /// The compiled layout for the installed family (WidgetDrawingView.swift). A stale widget, a
  /// family the host did not draw, or a drawing this build can't read uses the legacy layout below,
  /// which says it is out of date.
  var drawn: WidgetDrawing.Face? {
    guard !widget.isStale(at: date), let name = family.drawingName else { return nil }
    return widget.drawing?.face(named: name)
  }
  /// Tinted and clear Home Screens get the host's own tinted colors; full color follows the device.
  var appearance: WidgetDrawing.Appearance { mode != .fullColor ? .tinted : scheme == .dark ? .dark : .light }
  var coast: Bool { fullColor && art == nil && !small && widget.style == "coast" && widget.kind == "agenda" }
  var colors: WidgetColors {
    guard fullColor else { return WidgetColors() }
    if let p = art?.palette { return WidgetColors(p.bg, p.fg, p.accent) }
    switch widget.style {
    case "coast": return WidgetColors("#152a46", "#ffffff", "#ffda91")
    case "ink" where widget.adaptive != true: return WidgetColors("#191919", "#ffffff", "#d9d9d9")
    case "meadow": return WidgetColors("#e1f1cf", "#193317", "#325225")
    case "lilac": return WidgetColors("#eee6fd", "#2f2047", "#604280")
    default: return scheme == .dark ? WidgetColors("#16181c", "#f5f7fa", "#65dbca") : WidgetColors("#ffffff", "#17191d", "#006c67")
    }
  }

  @ViewBuilder var backdrop: some View {
    if let drawn {
      WidgetDrawingBackground(paint: drawn.background, appearance: appearance)
    } else {
      legacyBackdrop
    }
  }

  @ViewBuilder private var legacyBackdrop: some View {
    colors.paper
    if let art {
      WidgetArtView(art: art, first: items.first?.value)
    } else if coast {
      // Keep the opt-in landscape for existing Coast agendas, out of the default layout.
      Canvas { context, size in
        let w = size.width, h = size.height, r = min(h * 0.16, w * 0.09)
        let disc = CGRect(x: w * 0.84 - r, y: h * 0.42 - r, width: 2 * r, height: 2 * r)
        context.fill(Path(ellipseIn: disc), with: .color(artColor("#ffca73")))
        for (i, color) in ["#91bcca", "#5083a4", "#325774", "#203753", "#12263e"].enumerated() {
          let y = h * (0.43 + CGFloat(i) * 0.08)
          var ridge = Path()
          ridge.move(to: CGPoint(x: w * 0.60, y: y + h * 0.34))
          ridge.addQuadCurve(to: CGPoint(x: w, y: y), control: CGPoint(x: w * 0.78, y: y + h * 0.06))
          ridge.addLine(to: CGPoint(x: w, y: h)); ridge.addLine(to: CGPoint(x: w * 0.60, y: h))
          context.fill(ridge, with: .color(artColor(color)))
        }
      }
      .mask(LinearGradient(colors: [.clear, .white], startPoint: UnitPoint(x: 0.60, y: 0), endPoint: UnitPoint(x: 0.78, y: 0)))
    }
  }

  var body: some View {
    if let drawn {
      // Small widgets have one whole-face destination. Larger ones also support links.
      WidgetDrawingView(face: drawn, appearance: appearance, link: small ? nil : actionLink)
    } else {
      legacyBody
    }
  }

  /// Only the host's own places, through the app's existing links. Never a URL from the drawing.
  var defaultURL: URL {
    if small, let drawn {
      for layer in drawn.layers {
        if case let .action(target, _) = layer.kind { return actionLink(target) }
      }
    }
    return actionLink(.chat)
  }

  func actionLink(_ target: WidgetDrawing.Target) -> URL {
    switch target {
    case .chat: return Links.chat(widget.chatId, host: saved.host)
    case .usage: return Links.usage(host: saved.host)
    }
  }

  private var legacyBody: some View {
    GeometryReader { box in
      let reserve = art?.insets(box.size) ?? EdgeInsets()
      let margin: CGFloat = small ? 14 : wide || tall ? 22 : 16
      let right = coast ? box.size.width * 0.30 : reserve.trailing
      let pad = EdgeInsets(top: margin + reserve.top, leading: margin + reserve.leading,
                           bottom: margin + reserve.bottom, trailing: margin + right)
      let width = max(0, box.size.width - pad.leading - pad.trailing)
      let height = max(0, box.size.height - pad.top - pad.bottom)
      VStack(alignment: .leading, spacing: 4) {
        switch widget.kind {
        case _ where wide && width >= 450 && height >= 190 && !items.isEmpty:
          wideContent(width: width, height: height)
        case "forecast": forecast(width: width, height: height)
        case "agenda": agenda(width: width, height: height)
        case "metric", "progress": measurement(width: width, height: height)
        case "groceries", "list": checklist(width: width, height: height)
        case "score": score(height: height)
        default: Text("Open Botkins to view")
        }
        if widget.kind != "score" { updated }
      }
      .frame(width: width, height: height, alignment: .leading)
      .padding(pad)
    }
    .foregroundStyle(colors.ink)
    .lineLimit(1).minimumScaleFactor(0.75)
  }

  var title: some View {
    Text(widget.title ?? "Custom").font(.subheadline.bold()).layoutPriority(1)
  }

  private var updated: some View {
    let stamp = widget.updatedAt.flatMap { $0 > 0 ? updatedWords($0 / 1000, now: date) : nil }
    let status = widget.isStale(at: date) ? "Out of date" : nil
    return Text([status, stamp, small ? nil : widget.source].compactMap { $0 }.joined(separator: " · "))
      .font(.caption2.weight(.medium)).foregroundStyle(colors.ink.opacity(0.82))
      .layoutPriority(status == nil ? 0 : 2)
  }

  func chip(_ text: String) -> some View {
    Text(text).font(.caption.bold()).monospacedDigit().padding(.horizontal, 8).padding(.vertical, 4)
      .foregroundStyle(colors.accent).background(colors.accent.opacity(0.12), in: Capsule()).widgetAccentable()
  }

  func empty(_ message: String, symbol: String) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      title
      Label(message, systemImage: symbol).font(.headline).lineLimit(2).frame(maxHeight: .infinity)
    }
  }

  func number(_ value: Double, height: CGFloat) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 3) {
      Text(value.formatted()).font(.system(size: height, weight: .bold, design: .rounded))
        .monospacedDigit().minimumScaleFactor(0.38)
      if let unit = widget.unit {
        Text(unit).font(.system(size: min(21, height * 0.43), weight: .semibold)).layoutPriority(1)
      }
    }
    .accessibilityElement(children: .combine)
  }
}
