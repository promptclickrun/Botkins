import SwiftUI
import WidgetKit

@available(iOS 17.0, *)
extension CustomWidgetFace {
  // A wide widget pairs the summary with a separate reading column. A tall widget keeps
  // chronological rows full-width below the summary and uses the extra height for history.
  @ViewBuilder func wideContent(width: CGFloat, height: CGFloat) -> some View {
    let leading = width * 0.35
    let trailing = width - leading - 41
    switch widget.kind {
    case "forecast":
      if let day = items.first, let current = day.value ?? day.high {
        HStack(spacing: 20) {
          VStack(alignment: .leading, spacing: 10) {
            weatherSymbol(day, size: min(76, height * 0.22))
            weatherHero(day, current, size: min(65, height * 0.20))
            highLow(day)
          }.frame(width: leading, alignment: .leading)
          Divider()
          dailyRanges(width: trailing, height: height - 22, limit: 8)
        }
      } else { empty("No data yet", symbol: "cloud") }
    case "agenda":
      let events = widget.agenda(at: date)
      if let event = events.first, let start = event.start, events.count > 1 {
        HStack(spacing: 20) {
          VStack(alignment: .leading, spacing: 12) {
            title
            chip(time(start))
            Text(event.label).font(.title2.bold()).lineLimit(3)
            if widget.showNotes == true, let note = event.detail { Text(note).font(.subheadline).lineLimit(2) }
            if widget.showJoin == true, let url = event.meetingURL { joinButton(url) }
          }.frame(width: leading, alignment: .leading)
          Divider()
          following(Array(events.dropFirst().prefix(min(7, Int((height - 22) / 36)))), stacked: false)
        }
      } else { agenda(width: width, height: height) }
    case "progress", "metric":
      let history = Array(items.dropFirst().suffix(39))
      let goal = WidgetGoal(widget)
      if let reading = items.first, let value = reading.value, goal != nil || !history.isEmpty {
        HStack(spacing: 20) {
          VStack(alignment: .leading, spacing: 10) {
            numericHero(reading, value, goal, size: min(62, height * 0.21))
            if let goal {
              if !history.isEmpty { WidgetGauge(progress: goal, accent: colors.accent).frame(height: height * 0.32) }
              goalStatus(goal)
            }
            if widget.showNotes == true, let note = reading.detail { Text(note).font(.caption).lineLimit(2) }
          }.frame(width: leading, alignment: .leading)
          Divider()
          if !history.isEmpty {
            WidgetTrend(samples: history, accent: colors.accent).padding(.vertical, 18)
          } else if let goal { WidgetGauge(progress: goal, accent: colors.accent).padding(16) }
        }
      } else { measurement(width: width, height: height) }
    case "list", "groceries":
      let ordered = widget.kind == "groceries" ? items.sorted { ($0.aisle ?? "").localizedStandardCompare($1.aisle ?? "") == .orderedAscending } : items
      let count = min(ordered.count, min(16, 2 * Int((height - 54) / 28)))
      let split = (count + 1) / 2
      HStack { title; Spacer(); chip(items.count.formatted()) }
      HStack(spacing: 16) {
        column(ordered, indices: 0..<split)
        if count > 1 { Divider(); column(ordered, indices: split..<count) }
      }
    case "score": score(height: height)
    default: Text("Open Botkins to view")
    }
  }

  private func column(_ rows: [Item], indices: Range<Int>) -> some View {
    VStack(spacing: 0) {
      ForEach(indices, id: \.self) { i in
        let row = rows[i]
        HStack(spacing: 7) {
          Text(row.aisle ?? "\(i + 1)").font(.caption.bold()).foregroundStyle(colors.accent).widgetAccentable()
          Text(row.label + (row.value.map { " × " + $0.formatted() } ?? "")).font(.subheadline.bold())
          Spacer(minLength: 0)
          if widget.showNotes == true, let note = row.detail { Text(note).font(.caption) }
        }.frame(maxHeight: .infinity)
        Divider()
      }
    }.frame(maxWidth: .infinity)
  }

  func recentSamples(_ history: [Item], height: CGFloat) -> some View {
    VStack(spacing: 0) {
      ForEach(Array(history.suffix(4).enumerated()), id: \.offset) { _, item in
        if let value = item.value {
          Divider()
          HStack {
            Text(item.label)
            Spacer()
            Text(value.formatted()).bold().monospacedDigit()
          }.frame(maxHeight: .infinity)
        }
      }
    }.font(.subheadline).frame(height: min(height * 0.30, CGFloat(history.count) * 45))
  }
}
