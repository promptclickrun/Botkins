import SwiftUI
import WidgetKit

private struct WidgetColors {
  let paper: Color
  let ink: Color
  let accent: Color

  init(_ palette: Snapshot.HomeWidget.Art.Palette) {
    (paper, ink, accent) = (artColor(palette.bg), artColor(palette.fg), artColor(palette.accent))
  }

  init(_ style: String?) {
    switch style {
    case "coast": (paper, ink, accent) = (Color(hex: "#152A46"), .white, Color(hex: "#FFDA91"))
    case "ink": (paper, ink, accent) = (Color(hex: "#191919"), .white, Color(hex: "#D9D9D9"))
    case "meadow": (paper, ink, accent) = (Color(hex: "#E1F1CF"), Color(hex: "#193317"), Color(hex: "#325225"))
    case "lilac": (paper, ink, accent) = (Color(hex: "#EEE6FD"), Color(hex: "#2F2047"), Color(hex: "#604280"))
    default: (paper, ink, accent) = (Color(.systemBackground), .primary, .secondary)
    }
  }
}

private struct Coast: View {
  var body: some View {
    Canvas { context, size in
      let w = size.width, h = size.height
      let sun = CGPoint(x: w * 0.84, y: h * 0.42)
      for radius in [0.25, 0.38, 0.5] {
        let r = h * radius
        context.stroke(Path(ellipseIn: CGRect(x: sun.x - r, y: sun.y - r, width: 2 * r, height: 2 * r)), with: .color(.white.opacity(0.15)), lineWidth: 1)
      }
      let r = min(h * 0.16, w * 0.09)
      let disc = CGRect(x: sun.x - r, y: sun.y - r, width: 2 * r, height: 2 * r)
      context.fill(Path(ellipseIn: disc), with: .linearGradient(Gradient(colors: [Color(hex: "#FFCA73"), Color(hex: "#EE9965")]), startPoint: sun, endPoint: CGPoint(x: sun.x, y: disc.maxY)))
      for (i, color) in ["#91BCCA", "#5083A4", "#325774", "#203753", "#12263E"].enumerated() {
        let y = h * (0.43 + CGFloat(i) * 0.08)
        var ridge = Path()
        ridge.move(to: CGPoint(x: w * 0.5, y: y + h * 0.34))
        ridge.addCurve(to: CGPoint(x: w, y: y), control1: CGPoint(x: w * 0.68, y: y + h * 0.06), control2: CGPoint(x: w * 0.87, y: y + h * 0.2))
        ridge.addLine(to: CGPoint(x: w, y: h))
        ridge.addLine(to: CGPoint(x: w * 0.5, y: h))
        context.fill(ridge, with: .color(Color(hex: color)))
      }
    }
    .mask(LinearGradient(colors: [.clear, .white], startPoint: UnitPoint(x: 0.5, y: 0), endPoint: UnitPoint(x: 0.78, y: 0)))
  }
}

@available(iOS 17.0, *)
struct CustomWidgetView: View {
  let entry: CustomEntry
  @Environment(\.widgetFamily) private var family
  @Environment(\.redactionReasons) private var redaction
  @Environment(\.showsWidgetContainerBackground) private var background
  private var small: Bool { family == .systemSmall }
  private var large: Bool { family == .systemLarge }
  private var style: String? { background ? entry.saved?.widget.style : nil }
  // Art shows only where the widget keeps its own background (not StandBy or tinted modes).
  private var art: Snapshot.HomeWidget.Art? { background && redaction.isEmpty ? entry.saved?.widget.art : nil }
  private var colors: WidgetColors { art?.palette.map(WidgetColors.init) ?? WidgetColors(style) }

  var body: some View {
    Group {
      if let saved = entry.saved, redaction.isEmpty {
        GeometryReader { box in
          content(saved).padding(art?.insets(box.size) ?? EdgeInsets())
        }
          .foregroundStyle(colors.ink)
          .lineLimit(1)
          .minimumScaleFactor(0.78)
          .privacySensitive()
          .widgetURL(Links.chat(saved.widget.chatId, host: saved.host))
      } else {
        VStack(spacing: 8) {
          Image(systemName: "square.grid.2x2").font(.title2)
          Text(entry.saved == nil ? "Choose a saved widget in Edit Widget" : "Unlock to view")
            .font(.subheadline).multilineTextAlignment(.center)
        }
        .foregroundStyle(colors.ink)
      }
    }
    .containerBackground(for: .widget) {
      if let art {
        colors.paper
        WidgetArtView(art: art, first: entry.saved?.widget.items?.first?.value)
      } else {
        colors.paper
        if style == "coast", !small, entry.saved?.widget.kind == "agenda" { Coast() }
      }
    }
  }

  @ViewBuilder private func content(_ saved: SavedWidget) -> some View {
    let widget = saved.widget
    let items = widget.items ?? []
    if widget.kind == "agenda" {
      agenda(widget)
    } else {
      VStack(alignment: .leading, spacing: 3) {
        Text(widget.title ?? "Custom").font(.subheadline.bold())
        Spacer(minLength: 0)
        switch widget.kind {
        case "score":
          if let points = entry.points, points.count == 2, items.count == 2 {
            score(saved.id, teams: items, points: points)
          } else { Text("Score unavailable") }
        case "metric":
          if let first = items.first { metric(first, widget: widget) } else { Text("No data yet") }
        case "list", "groceries":
          if items.isEmpty { Text("No items") } else { rows(items, widget: widget) }
        default: Text("Open Botkins to view")
        }
        Spacer(minLength: 0)
        if widget.kind != "score" { updated(widget) }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
  }

  private func updated(_ widget: Snapshot.HomeWidget) -> some View {
    let stamp = widget.updatedAt.flatMap { $0 > 0 ? updatedWords($0 / 1000, now: entry.date) : nil }
    let status = widget.isStale(at: entry.date) ? "Out of date" : nil
    return Text([status, stamp, small ? nil : widget.source].compactMap { $0 }.joined(separator: " · "))
      .font(.caption2.weight(.medium)).foregroundStyle(colors.ink.opacity(0.85))
  }

  private func when(_ date: Date, event: Snapshot.HomeWidget.Item) -> String {
    let start = date.formatted(.dateTime.month(.abbreviated).day().hour().minute())
    guard !small, let end = event.expiry, end > date else { return start }
    let sameDay = Calendar.current.isDate(date, inSameDayAs: end)
    return start + " – " + end.formatted(date: sameDay ? .omitted : .abbreviated, time: .shortened)
  }

  private func agenda(_ widget: Snapshot.HomeWidget) -> some View {
    let events = widget.agenda(at: entry.date)
    return VStack(alignment: .leading, spacing: 3) {
      if let event = events.first, let start = event.start {
        Label(when(start, event: event), systemImage: "calendar").font(small ? .caption.bold() : .subheadline.bold()).foregroundStyle(colors.accent)
        Spacer(minLength: 0)
        VStack(alignment: .leading, spacing: 2) {
          Text(event.label).font(small ? .headline : .title2.bold()).lineLimit(small ? 2 : 1)
          if !small, widget.showNotes == true, let note = event.detail {
            Text(note).font(.subheadline).lineLimit(large ? 3 : 1)
          }
        }
        .padding(.trailing, art == nil && style == "coast" && !small ? 94 : 0)
        Spacer(minLength: 0)
        HStack(spacing: 10) {
          if !small, widget.showJoin == true, let url = event.meetingURL {
            Link(destination: url) {
              Label("Join", systemImage: "video.fill").font(.subheadline.bold())
                .frame(width: 92, height: 44).foregroundStyle(colors.paper).background(colors.ink, in: Capsule())
            }
          }
          updated(widget)
        }
        if large {
          ForEach(Array(events.dropFirst().prefix(2).enumerated()), id: \.offset) { _, next in
            if let date = next.start {
              Divider()
              Text(when(date, event: next)).font(.caption.weight(.semibold)).foregroundStyle(colors.accent)
              Text(next.label).font(.subheadline.bold())
            }
          }
        }
      } else {
        Text(widget.title ?? "Agenda").font(.subheadline.bold()).foregroundStyle(colors.accent)
        Spacer(minLength: 0)
        Text(widget.isStale(at: entry.date) ? "Open Botkins to refresh" : "No upcoming events")
          .font(.headline).lineLimit(2).padding(.trailing, art == nil && style == "coast" && !small ? 94 : 0)
        Spacer(minLength: 0)
        updated(widget)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }

  private func score(_ id: String, teams: [Snapshot.HomeWidget.Item], points: [Int]) -> some View {
    HStack(spacing: 6) {
      ForEach(0..<2, id: \.self) { side in
        VStack(spacing: 0) {
          Text(teams[side].label).font(.caption.bold())
          Text(points[side].formatted()).font(.system(size: large ? 64 : 30, weight: .bold, design: .rounded)).monospacedDigit()
          Button(intent: AddWidgetPoint(widgetID: id, side: side)) {
            Image(systemName: "plus").font(.headline).frame(maxWidth: .infinity, minHeight: 44)
              .foregroundStyle(colors.paper).background(colors.ink, in: Capsule())
          }
          .buttonStyle(.plain).accessibilityLabel("Add a point for \(teams[side].label)")
        }
      }
    }
  }

  @ViewBuilder private func metric(_ first: Snapshot.HomeWidget.Item, widget: Snapshot.HomeWidget) -> some View {
    if first.label != widget.title { Text(first.label).font(.caption.weight(.medium)) }
    Text(first.value?.formatted() ?? "Not available").font(.system(size: large ? 56 : 32, weight: .bold)).minimumScaleFactor(0.5)
    if widget.showNotes == true, let detail = first.detail {
      Text(detail).font(.caption).foregroundStyle(colors.accent)
    }
    let bars = (widget.items ?? []).dropFirst().compactMap(\.value).suffix(small ? 7 : 14)
    if let peak = bars.map({ abs($0) }).max(), peak > 0 {
      GeometryReader { box in
        HStack(alignment: .bottom, spacing: 4) {
          ForEach(Array(bars.enumerated()), id: \.offset) { index, value in
            RoundedRectangle(cornerRadius: 3).fill(colors.ink.opacity(index == bars.count - 1 ? 1 : 0.5))
              .frame(height: box.size.height * CGFloat(abs(value) / peak))
          }
        }
        .frame(maxHeight: .infinity, alignment: .bottom)
      }
      .accessibilityHidden(true)
    }
  }

  private func rows(_ items: [Snapshot.HomeWidget.Item], widget: Snapshot.HomeWidget) -> some View {
    let groups = Dictionary(grouping: items) { widget.kind == "groceries" ? $0.aisle ?? "" : "" }
    let aisles = groups.keys.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    let ordered = aisles.flatMap { groups[$0] ?? [] }
    let limit = large ? 9 : small ? 3 : 4
    return VStack(alignment: .leading, spacing: large ? 7 : 3) {
      ForEach(Array(ordered.prefix(limit).enumerated()), id: \.offset) { index, item in
        HStack(spacing: 5) {
          if widget.kind == "groceries", let aisle = item.aisle, !aisle.isEmpty,
             index == 0 || ordered[index - 1].aisle != aisle {
            Text(aisle).font(.caption.bold()).foregroundStyle(colors.accent)
          }
          Text(item.label + (item.value.map { " × " + $0.formatted() } ?? "")).font(.subheadline.weight(.medium))
          if !small, widget.showNotes == true, let detail = item.detail {
            Spacer(minLength: 0)
            Text(detail).font(.caption).foregroundStyle(colors.accent)
          }
        }
      }
    }
  }
}
