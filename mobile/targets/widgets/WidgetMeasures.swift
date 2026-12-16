import SwiftUI
import WidgetKit

// Neither area nor color carries a number on its own. The corresponding text stays visible
// without a background, in the accent group and when VoiceOver skips the drawing.
struct WidgetGoal {
  let goal: Double
  let value: Double
  let shape: String

  init?(_ widget: Snapshot.HomeWidget) {
    guard widget.kind == "progress", let goal = widget.goal, goal.isFinite, goal > 0,
          let value = widget.items?.first?.value, value.isFinite, value >= 0 else { return nil }
    self.goal = goal
    self.value = value
    shape = widget.shape ?? "ring"
  }

  var share: Double { min(1, value / goal) }
  var reached: Bool { value >= goal }
  var percent: String { "\(reached ? 100 : min(99, Int((share * 100).rounded())))%" }
  var count: Int { Int(min(40, ceil(goal))) }
  var done: Int { reached ? count : min(count - 1, Int(value * Double(count) / goal)) }
}

struct WidgetGauge: View {
  let progress: WidgetGoal
  let accent: Color

  var body: some View {
    GeometryReader { proxy in
      let size = proxy.size
      let thickness = max(1, min(size.width, size.height) * 0.095)
      let share = CGFloat(progress.share)
      let track = accent.opacity(0.17)
      ZStack {
        switch progress.shape {
        case "bar":
          ZStack(alignment: .leading) {
            Capsule().fill(track)
            Capsule().fill(accent).frame(width: size.width * share)
          }
          .frame(height: min(size.height, max(6, size.height * 0.25)))
        case "marks":
          Canvas { context, box in
            let count = progress.count
            let columns = box.height <= 14 ? count : min(count, max(1, Int(ceil(sqrt(CGFloat(count) * box.width / max(1, box.height))))))
            let rows = (count + columns - 1) / columns
            let w = box.width / CGFloat(columns), h = box.height / CGFloat(rows)
            for i in 0..<count {
              let rect = CGRect(x: CGFloat(i % columns) * w, y: CGFloat(i / columns) * h, width: w, height: h)
                .insetBy(dx: w * 0.12, dy: h * 0.12)
              context.fill(Path(roundedRect: rect, cornerRadius: min(w, h) * 0.17), with: .color(i < progress.done ? accent : track))
            }
          }
        default:
          Circle().stroke(track, lineWidth: thickness).padding(thickness / 2)
          if share > 0 {
            Circle().trim(from: 0, to: share).stroke(accent, style: StrokeStyle(lineWidth: thickness, lineCap: .round))
              .rotationEffect(.degrees(-90)).padding(thickness / 2)
          }
          Text(progress.percent).font(.system(size: thickness * 2.1, weight: .bold, design: .rounded)).monospacedDigit()
        }
      }
      .frame(width: size.width, height: size.height)
    }
    .widgetAccentable()
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(progress.percent) complete")
  }
}

struct WidgetTrend: View {
  let samples: [Snapshot.HomeWidget.Item]
  let accent: Color

  static func points(_ values: [Double], in size: CGSize) -> [CGPoint] {
    guard let low = values.min(), let high = values.max() else { return [] }
    let dx = min(5, size.width / 2), dy = min(5, size.height / 2)
    return values.enumerated().map { index, value in
      let x = values.count == 1 ? size.width / 2 : dx + (size.width - 2 * dx) * CGFloat(index) / CGFloat(values.count - 1)
      let y = low == high ? size.height / 2 : dy + (size.height - 2 * dy) * CGFloat((high - value) / (high - low))
      return CGPoint(x: x, y: y)
    }
  }

  var body: some View {
    let values = samples.compactMap(\.value)
    VStack(spacing: 6) {
      Canvas { context, size in
        let points = Self.points(values, in: size)
        guard let end = points.last else { return }
        if let low = values.min(), let high = values.max(), low < 0, high > 0 {
          let mid = Self.points([low, 0, high], in: size)[1].y
          var zero = Path()
          zero.move(to: CGPoint(x: 0, y: mid))
          zero.addLine(to: CGPoint(x: size.width, y: mid))
          context.stroke(zero, with: .color(accent.opacity(0.5)), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
        }
        var line = Path()
        line.addLines(points)
        context.stroke(line, with: .color(accent), style: StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
        context.fill(Path(ellipseIn: CGRect(x: end.x - 4, y: end.y - 4, width: 8, height: 8)), with: .color(accent))
      }
      .widgetAccentable()
      .accessibilityHidden(true)
      HStack {
        if let first = samples.first, let value = first.value { Text("\(first.label) · \(value.formatted())") }
        Spacer(minLength: 2)
        if samples.count > 1, let last = samples.last, let value = last.value { Text("\(last.label) · \(value.formatted())") }
      }
      .font(.caption2.weight(.medium)).monospacedDigit()
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(samples.compactMap { item in item.value.map { "\(item.label) \($0.formatted())" } }.joined(separator: ", "))
  }
}
