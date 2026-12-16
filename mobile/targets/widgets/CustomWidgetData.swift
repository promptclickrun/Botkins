import SwiftUI
import WidgetKit

@available(iOS 17.0, *)
extension CustomWidgetFace {
  @ViewBuilder func measurement(width: CGFloat, height: CGFloat) -> some View {
    if let item = items.first, let value = item.value {
      let goal = WidgetGoal(widget)
      let history = Array(items.dropFirst().suffix(large ? 39 : 14))
      let compact = small || width < 158 || height < 96
      if compact {
        numericHero(item, value, goal, size: min(44, height * 0.34))
          .frame(maxHeight: .infinity, alignment: .leading)
        if let goal, height > 105, goal.shape != "ring" {
          WidgetGauge(progress: goal, accent: colors.accent).frame(height: 12)
        }
      } else if large, height >= 190 {
        HStack(spacing: 10) {
          numericHero(item, value, goal, size: min(48, height * 0.15))
          if let goal, !history.isEmpty {
            WidgetGauge(progress: goal, accent: colors.accent).frame(width: width * 0.31)
          }
        }
        .frame(height: history.isEmpty && goal == nil ? height * 0.7 : height * (tall ? 0.23 : 0.32))
        if !history.isEmpty {
          WidgetTrend(samples: history, accent: colors.accent).padding(.vertical, 10)
          if tall && height >= 460 { recentSamples(history, height: height) }
        } else if let goal {
          WidgetGauge(progress: goal, accent: colors.accent).padding(.vertical, 8)
        }
        if let goal { goalStatus(goal) }
        if widget.showNotes == true, let note = item.detail { Text(note).font(.subheadline).lineLimit(2) }
      } else {
        HStack(spacing: 12) {
          numericHero(item, value, goal, size: min(45, height * 0.34))
          if let goal {
            VStack(spacing: 5) {
              WidgetGauge(progress: goal, accent: colors.accent)
              if goal.shape != "ring" { goalStatus(goal) }
            }
            .frame(width: width * 0.4)
          } else if !history.isEmpty {
            WidgetTrend(samples: history, accent: colors.accent).frame(width: width * 0.48)
          }
        }
        .frame(maxHeight: .infinity)
        if widget.showNotes == true, let note = item.detail { Text(note).font(.caption) }
      }
    } else { empty("No data yet", symbol: "chart.xyaxis.line") }
  }

  func numericHero(_ item: Item, _ value: Double, _ goal: WidgetGoal?, size: CGFloat) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      title
      number(value, height: size)
      if let goal {
        Text(goal.reached ? "Goal reached · \(goal.goal.formatted())" : "Goal: \(goal.goal.formatted())")
          .font(.caption.bold()).foregroundStyle(colors.accent).widgetAccentable()
      } else if item.label != widget.title {
        Text(item.label).font(.caption.weight(.medium))
      }
      if small, goal == nil, widget.showNotes == true, let note = item.detail {
        Text(note).font(.caption)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  func goalStatus(_ goal: WidgetGoal) -> some View {
    HStack(spacing: 5) {
      if goal.reached {
        Label("Complete", systemImage: "checkmark.circle.fill")
      } else {
        Text(goal.percent).bold().monospacedDigit()
        Text("· \((goal.goal - goal.value).formatted()) left")
      }
    }
    .font(.caption).foregroundStyle(colors.accent).widgetAccentable()
  }

  @ViewBuilder func forecast(width: CGFloat, height: CGFloat) -> some View {
    if let day = items.first, let current = day.value ?? day.high {
      if large && height >= 190 {
        HStack {
          weatherHero(day, current, size: min(tall ? 62 : 49, height * 0.16))
          Spacer(minLength: 4)
          weatherSymbol(day, size: min(width * 0.21, height * 0.22))
        }
        .frame(height: height * (tall ? 0.22 : 0.30))
        dailyRanges(width: width, height: height * (tall ? 0.78 : 0.70) - 24, limit: tall ? 10 : 6)
      } else if small || width < 212 {
        HStack(spacing: 3) {
          title
          Spacer(minLength: 0)
          weatherSymbol(day, size: 19)
        }
        number(current, height: min(46, height * 0.34)).frame(maxHeight: .infinity, alignment: .leading)
        Text(weatherLabel(day)).font(.caption.bold())
        highLow(day)
      } else {
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 3) {
            weatherHero(day, current, size: min(44, height * 0.32))
            highLow(day)
          }.frame(maxWidth: .infinity, alignment: .leading)
          if items.count == 1 {
            weatherSymbol(day, size: min(width * 0.24, height * 0.5))
          } else {
            Divider()
            ForEach(Array(items.dropFirst().prefix(3).enumerated()), id: \.offset) { _, next in
              VStack(spacing: 4) {
                Text(next.label).font(.caption.weight(.medium))
                weatherSymbol(next, size: 21)
                if let high = next.high { Text("\(high.formatted())°").bold() }
                if let low = next.low { Text("\(low.formatted())°").font(.caption) }
              }
              .frame(width: width * 0.15).monospacedDigit().accessibilityElement(children: .combine)
            }
          }
        }
        .frame(maxHeight: .infinity)
      }
    } else { empty("No data yet", symbol: "cloud") }
  }

  private func weatherLabel(_ day: Item) -> String {
    (day.value == nil ? "High · " : "") + weather(day).name
  }

  func weatherHero(_ day: Item, _ value: Double, size: CGFloat) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      title
      number(value, height: size)
      Text(weatherLabel(day)).font(.subheadline.weight(.medium))
    }
  }

  @ViewBuilder func highLow(_ day: Item) -> some View {
    if let high = day.high, let low = day.low {
      Text("H \(high.formatted())°   L \(low.formatted())°").font(.caption.weight(.medium)).monospacedDigit()
    }
  }

  private func weather(_ day: Item) -> (name: String, icon: String) {
    switch day.condition {
    case "sun": return ("Sunny", "sun.max.fill")
    case "partly-cloudy": return ("Partly cloudy", "cloud.sun.fill")
    case "cloud": return ("Cloudy", "cloud.fill")
    case "rain": return ("Rain", "cloud.rain.fill")
    case "storm": return ("Storm", "cloud.bolt.fill")
    case "snow": return ("Snow", "snowflake")
    case "fog": return ("Fog", "cloud.fog.fill")
    case "wind": return ("Windy", "wind")
    default: return ("Forecast", "thermometer.medium")
    }
  }

  func weatherSymbol(_ day: Item, size: CGFloat) -> some View {
    let symbol = weather(day)
    return Image(systemName: symbol.icon).resizable().scaledToFit().frame(width: size, height: size)
      .foregroundStyle(colors.accent).widgetAccentable().accessibilityLabel(symbol.name)
  }

  func dailyRanges(width: CGFloat, height: CGFloat, limit: Int) -> some View {
    let days = Array(items.prefix(min(limit, max(1, Int(height / 28)))))
    let low = days.compactMap(\.low).min() ?? 0
    let high = days.compactMap(\.high).max() ?? 0
    return VStack(spacing: 0) {
      ForEach(Array(days.enumerated()), id: \.offset) { _, row in
        if let minTemp = row.low, let maxTemp = row.high {
          Divider()
          HStack(spacing: width > 210 ? 8 : 4) {
            Text(row.label).frame(width: width * 0.18, alignment: .leading)
            weatherSymbol(row, size: tall ? 22 : 17)
            Text("\(minTemp.formatted())°").frame(width: 35, alignment: .trailing)
            if width > 175 { temperatureSpan(minTemp, maxTemp, from: low, to: high) }
            Text("\(maxTemp.formatted())°").bold().frame(width: 35, alignment: .trailing)
          }
          .font(tall ? .body : .subheadline).monospacedDigit().frame(maxHeight: .infinity)
          .accessibilityElement(children: .combine)
        }
      }
    }
  }

  private func temperatureSpan(_ a: Double, _ b: Double, from low: Double, to high: Double) -> some View {
    GeometryReader { box in
      let width = max(0, box.size.width - 6)
      let start = high > low ? width * CGFloat((a - low) / (high - low)) : width / 2
      let span = high > low ? width * CGFloat((b - a) / (high - low)) : 0
      ZStack(alignment: .leading) {
        Capsule().fill(colors.ink.opacity(0.1))
        Capsule().fill(colors.accent).frame(width: span + 6).offset(x: start).widgetAccentable()
      }
    }
    .frame(height: 6).accessibilityHidden(true)
  }
}
