import SwiftUI
import WidgetKit

struct MissionEntry: TimelineEntry {
  let date: Date
  let mission: Snapshot.Mission?
  var expires: Date? { mission.map { Date(timeIntervalSince1970: $0.at + 900) } }
  var fresh: Snapshot.Mission? {
    guard let mission, mission.state != "offline", let expires, expires > date, mission.at <= date.timeIntervalSince1970 else { return nil }
    return mission
  }

  static func gallery() -> MissionEntry {
    let now = Date.now
    let example = Snapshot.Mission.Signal(host: "", computer: "Studio", context: "Project files", label: "Reviewing a file", bot: "Scout", target: .init(kind: "chat", id: "", at: nil))
    return MissionEntry(date: now, mission: .init(at: now.timeIntervalSince1970, state: "working", waiting: 0, working: 1, partial: false, computer: "Studio", focus: example, outcome: nil))
  }
}

private struct MissionProvider: TimelineProvider {
  func placeholder(in context: Context) -> MissionEntry { .gallery() }
  func getSnapshot(in context: Context, completion: @escaping (MissionEntry) -> Void) {
    completion(context.isPreview ? .gallery() : MissionEntry(date: .now, mission: Snapshot.load()?.mission))
  }
  func getTimeline(in context: Context, completion: @escaping (Timeline<MissionEntry>) -> Void) {
    let entry = MissionEntry(date: .now, mission: Snapshot.load()?.mission)
    var entries = [entry]
    // A scheduled entry removes live claims even if WidgetKit defers the next reload.
    if let expiry = entry.expires, entry.fresh != nil {
      entries.append(MissionEntry(date: expiry, mission: entry.mission))
    }
    completion(Timeline(entries: entries, policy: .after(entry.date.addingTimeInterval(900))))
  }
}

@available(iOS 17.0, *)
struct MissionWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "BotkinsMission", provider: MissionProvider()) { entry in
      MissionFace(entry: entry)
        .containerBackground(for: .widget) { Color(hex: "#101123") }
    }
    .configurationDisplayName("Mission Control")
    .description("See who needs you, work in progress and the latest completed task.")
    .supportedFamilies([.systemMedium])
    .contentMarginsDisabled()
  }
}

enum MissionSky: String {
  case waiting = "needs-you", working, completed, idle, unavailable
  var colors: (light: String, middle: String, glow: String, hills: String) {
    switch self {
    case .waiting: return ("#FFD58C", "#893765", "#FF793D", "#AF5259")
    case .working: return ("#70F1CF", "#764286", "#FF956D", "#975373")
    case .completed: return ("#8BFACC", "#235777", "#60DBBF", "#3B8081")
    case .idle: return ("#B8C5FF", "#313B78", "#A199EB", "#525288")
    case .unavailable: return ("#C8CBE0", "#27304B", "#7886A1", "#414861")
    }
  }
  var symbol: String {
    switch self {
    case .waiting: return "exclamationmark.circle.fill"
    case .working: return "waveform.circle.fill"
    case .completed: return "checkmark.circle.fill"
    case .idle: return "moon.stars.fill"
    case .unavailable: return "arrow.clockwise.circle.fill"
    }
  }
}

@available(iOS 17.0, *)
struct MissionFace: View {
  let entry: MissionEntry
  @Environment(\.redactionReasons) private var redaction
  private var data: Snapshot.Mission? { redaction.contains(.privacy) ? nil : entry.fresh }
  private var history: Snapshot.Mission? {
    guard data == nil, !redaction.contains(.privacy), let m = entry.mission, m.at <= entry.date.timeIntervalSince1970 else { return nil }
    return m
  }
  private var last: Snapshot.Mission.Signal? {
    history?.state == "completed" ? history?.focus : history?.outcome
  }
  private var stamp: String? {
    history.map { "Last sync: " + Date(timeIntervalSince1970: $0.at).formatted(date: .abbreviated, time: .shortened) }
  }
  private var sky: MissionSky { MissionSky(rawValue: data?.state ?? "") ?? .unavailable }
  private var status: String {
    guard let m = data else { return history == nil ? "Open Botkins" : "Tap to refresh" }
    switch sky {
    case .waiting: return m.waiting == 1 ? "1 decision waiting" : "\(m.waiting) decisions waiting"
    case .working: return m.partial ? "\(m.working) in progress" : "No decisions waiting"
    case .completed: return m.partial ? "Some hosts offline" : "No decisions waiting"
    case .idle: return m.partial ? "Some hosts offline" : "No decisions waiting"
    case .unavailable: return "Open Botkins"
    }
  }
  private var title: String {
    if let m = data { return m.focus?.bot ?? (m.focus == nil ? "Quiet" : m.computer) }
    if redaction.contains(.privacy) { return "Locked" }
    if let last { return last.bot ?? "Last result" }
    if history != nil { return "Last sync" }
    return entry.mission == nil ? "Connect" : "Out of date"
  }
  private var footer: String {
    guard let m = data else { return stamp ?? "Unlock and sync" }
    if m.partial && (sky == .working || sky == .waiting) { return "Some hosts offline" }
    if let recent = m.outcome { return recent.label + ": " + recent.context }
    if m.working > 0 { return "\(m.working) in progress" }
    return m.computer
  }

  var body: some View {
    GeometryReader { proxy in
      let h = proxy.size.height
      let w = proxy.size.width
      let accent = Color(hex: sky.colors.light)
      ZStack(alignment: .leading) {
        Observatory(sky: sky).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 0) {
          HStack(spacing: 9) {
            Circle().fill(accent).frame(width: 6, height: 6).padding(3).background(accent.opacity(0.15), in: Circle())
            Text("MISSION CONTROL").font(.system(size: h * 0.061, weight: .bold))
          }.foregroundStyle(Color(hex: "#CACBE1"))
          Spacer(minLength: 0)
          Text(title).font(.system(size: h * 0.17, weight: .bold))
          Text(data?.focus?.label ?? last?.label ?? (history != nil ? "Activity paused" : data == nil ? "Activity unavailable" : "Nothing running"))
            .font(.system(size: h * 0.094))
          Text(data?.focus?.context ?? last?.context ?? history?.computer ?? data.map { "Synced " + Date(timeIntervalSince1970: $0.at).formatted(date: .omitted, time: .shortened) } ?? "Paired computer")
            .font(.system(size: h * 0.071, weight: .bold)).foregroundStyle(Color(hex: "#C4C4DC")).padding(.top, 3)
          Spacer(minLength: 0)
          Rectangle().fill(.white.opacity(0.25)).frame(height: 0.5)
          Label(status, systemImage: sky.symbol).font(.system(size: h * 0.07, weight: .bold))
            .foregroundStyle(accent).padding(.top, h * 0.048)
          Text(footer).font(.system(size: h * 0.068)).foregroundStyle(Color(hex: "#D4D5E9")).padding(.top, 3)
        }
        .lineLimit(1).minimumScaleFactor(0.77).foregroundStyle(.white)
        .frame(width: w * 0.49, height: h * 0.855, alignment: .leading)
        .padding(.leading, w * 0.049).privacySensitive(data != nil || history != nil)
      }
    }
    .accessibilityElement(children: .combine)
    .widgetURL(Links.mission(data?.focus))
  }
}
