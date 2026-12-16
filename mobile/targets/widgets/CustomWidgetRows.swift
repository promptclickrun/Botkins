import SwiftUI
import WidgetKit

@available(iOS 17.0, *)
extension CustomWidgetFace {
  func time(_ start: Date) -> String {
    if Calendar.current.isDate(start, inSameDayAs: date) { return start.formatted(date: .omitted, time: .shortened) }
    return start.formatted(.dateTime.month(.abbreviated).day().hour().minute())
  }

  @ViewBuilder func agenda(width: CGFloat, height: CGFloat) -> some View {
    let events = widget.agenda(at: date)
    if let event = events.first, let start = event.start {
      let roomy = large && height >= 195
      let split = !small && !roomy && width > 230 && events.count > 1
      let join = !small && widget.showJoin == true ? event.meetingURL : nil
      if small {
        Label(time(start), systemImage: "calendar").font(.caption.bold()).foregroundStyle(colors.accent).widgetAccentable()
        Text(event.label).font(.headline).lineLimit(3).frame(maxHeight: .infinity, alignment: .leading)
      } else {
        HStack(alignment: .center, spacing: 10) {
          VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
              chip(time(start))
              if let end = event.expiry, end > start, !split || width > 310 {
                Text("\(Int(ceil(end.timeIntervalSince(start) / 60))) min").font(.caption.weight(.medium))
              }
            }
            Text(event.label).font(.system(size: split ? 18 : 23, weight: .bold)).lineLimit(join == nil ? 2 : 1)
            if widget.showNotes == true, let note = event.detail {
              Text(note).font(.caption).lineLimit(roomy && events.count == 1 ? 3 : 1)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          if split {
            Divider()
            following(Array(events.dropFirst().prefix(2)), stacked: true)
              .frame(width: width * 0.39)
          } else if let url = join { joinButton(url) }
        }
        .frame(height: roomy && events.count > 1 ? height * (tall ? 0.21 : 0.31) : nil)
        .frame(maxHeight: roomy && events.count > 1 ? nil : .infinity)
        if split, let url = join { joinButton(url) }
        if roomy && events.count > 1 {
          following(Array(events.dropFirst().prefix(tall ? min(10, Int(height / 55)) : 4)), stacked: false)
        } else if roomy, let end = event.expiry, end > start {
          Divider()
          Label("Ends \(time(end))", systemImage: "clock").font(.subheadline.weight(.medium)).padding(.vertical, 8)
        }
      }
    } else {
      empty(widget.isStale(at: date) ? "Open Botkins to refresh" : "No upcoming events", symbol: "calendar")
    }
  }

  func following(_ events: [Item], stacked: Bool) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array(events.enumerated()), id: \.offset) { index, event in
        if let start = event.start {
          if !stacked || index > 0 { Divider() }
          if stacked {
            VStack(alignment: .leading, spacing: 2) {
              Text(time(start)).font(.caption2.bold()).foregroundStyle(colors.accent).widgetAccentable()
              Text(event.label).font(.caption.weight(.semibold))
            }.frame(maxHeight: .infinity)
          } else {
            HStack(spacing: 10) {
              chip(time(start))
              Text(event.label).font(.subheadline.weight(.semibold)).lineLimit(2)
            }.frame(maxHeight: .infinity)
          }
        }
      }
    }
  }

  func joinButton(_ url: URL) -> some View {
    Link(destination: url) {
      Label("Join", systemImage: "video.fill").font(.subheadline.bold()).frame(width: 84, height: 44)
        .foregroundStyle(colors.accent).background(colors.accent.opacity(0.14), in: Capsule())
    }
    .widgetAccentable()
  }

  @ViewBuilder func checklist(width: CGFloat, height: CGFloat) -> some View {
    let groceries = widget.kind == "groceries"
    let ordered = groceries ? items.sorted { ($0.aisle ?? "").localizedStandardCompare($1.aisle ?? "") == .orderedAscending } : items
    let cap = min(tall ? 16 : large ? 9 : small ? 3 : 4, max(1, Int((height - 46) / 21)))
    if ordered.isEmpty {
      empty("No items", symbol: groceries ? "basket" : "list.bullet")
    } else {
      HStack {
        title
        Spacer(minLength: 0)
        chip(ordered.count.formatted())
      }
      VStack(spacing: 0) {
        ForEach(Array(ordered.prefix(cap).enumerated()), id: \.offset) { index, item in
          if large && index > 0 { Divider() }
          HStack(spacing: 6) {
            if groceries, let aisle = item.aisle, !aisle.isEmpty {
              if index == 0 || ordered[index - 1].aisle != aisle {
                Text(aisle).font(.caption.bold()).foregroundStyle(colors.accent).widgetAccentable()
              }
            } else if !small {
              Text((index + 1).formatted()).monospacedDigit().font(.caption.bold()).foregroundStyle(colors.accent).widgetAccentable()
            }
            Text(item.label + (item.value.map { " × " + $0.formatted() } ?? "")).font(.subheadline.weight(.medium))
            Spacer(minLength: 0)
            if !small, widget.showNotes == true, let detail = item.detail {
              Text(detail).font(.caption).frame(maxWidth: width * 0.42, alignment: .trailing)
            }
          }
          .frame(maxHeight: .infinity)
        }
      }
    }
  }

  @ViewBuilder func score(height: CGFloat) -> some View {
    title
    if let points, points.count == 2, items.count == 2 {
      let stacked = large && !wide && height > 220
      let layout = stacked ? AnyLayout(VStackLayout(spacing: 10)) : AnyLayout(HStackLayout(spacing: 6))
      layout {
        ForEach(0..<2, id: \.self) { side in
          let team = items[side].label
          let teamLayout = stacked && !tall ? AnyLayout(HStackLayout(spacing: 10)) : AnyLayout(VStackLayout(spacing: wide || tall ? 18 : 2))
          teamLayout {
            Text(team).font(wide || tall ? .title2.bold() : stacked ? .headline : .caption.bold())
            Text(points[side].formatted()).monospacedDigit()
              .font(.system(size: wide || tall ? 80 : stacked ? 58 : small ? 28 : 42, weight: .bold, design: .rounded))
              .frame(maxWidth: .infinity)
            Button(intent: AddWidgetPoint(widgetID: saved.id, side: side)) {
              Image(systemName: "plus").font(.headline).frame(maxWidth: stacked ? 64 : .infinity, minHeight: 44)
                .foregroundStyle(colors.accent).background(colors.accent.opacity(0.16), in: Capsule())
            }
            .buttonStyle(.plain).widgetAccentable().accessibilityLabel("Add a point for \(team)")
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
    } else { Text("Score unavailable") }
  }
}
