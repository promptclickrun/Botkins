import AppIntents
import CryptoKit
import SwiftUI
import WidgetKit

struct SavedWidget: Identifiable {
  let host: String
  let computer: String
  let widget: Snapshot.HomeWidget
  var id: String { host + "|" + widget.id }

  static func all() -> [SavedWidget] {
    guard let snapshot = Snapshot.load() else { return [] }
    return snapshot.ordered.flatMap { host, computer in
      (computer.widgets ?? []).map { SavedWidget(host: host, computer: computer.name, widget: $0) }
    }
  }
}

@available(iOS 17.0, *)
struct CustomWidgetEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Saved widget"
  static let defaultQuery = CustomWidgetQuery()
  let id: String
  let name: String
  let computer: String
  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)", subtitle: "\(computer)") }
}

@available(iOS 17.0, *)
struct CustomWidgetQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [CustomWidgetEntity] {
    try await suggestedEntities().filter { identifiers.contains($0.id) }
  }

  func suggestedEntities() async throws -> [CustomWidgetEntity] {
    SavedWidget.all().map { CustomWidgetEntity(id: $0.id, name: $0.widget.title ?? "Custom", computer: $0.computer) }
  }
}

@available(iOS 17.0, *)
struct CustomConfiguration: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Custom"
  @Parameter(title: "Saved widget") var widget: CustomWidgetEntity?
}

extension Snapshot.HomeWidget.Item {
  var start: Date? { at.map { Date(timeIntervalSince1970: $0 / 1000) } }
  var expiry: Date? { until.map { Date(timeIntervalSince1970: $0 / 1000) } ?? start }

  var meetingURL: URL? {
    guard let url, let link = URL(string: url), link.scheme?.lowercased() == "https",
          link.host?.isEmpty == false, link.user == nil, link.password == nil else { return nil }
    return link
  }
}

extension Snapshot.HomeWidget {
  var staleDate: Date? {
    guard let updatedAt, let everyMinutes, everyMinutes > 0 else { return nil }
    // Stop offering a meeting link after two missed refreshes, even if the phone hasn't synced.
    return Date(timeIntervalSince1970: updatedAt / 1000 + 2 * Double(everyMinutes) * 60)
  }

  func isStale(at date: Date) -> Bool {
    stale == true || (updatedAt ?? 0) <= 0 || (staleDate.map { $0 <= date } ?? false)
  }

  func agenda(at date: Date) -> [Item] {
    guard !isStale(at: date) else { return [] }
    return (items ?? []).filter { item in
      guard let start = item.start, let end = item.expiry else { return false }
      return end >= start && end > date
    }.sorted { ($0.at ?? 0) < ($1.at ?? 0) }
  }
}

// Both the intent and the provider run in this extension. Serialize the entire
// read/modify/write, including two taps made against the same rendered score.
private actor LocalScore {
  static let shared = LocalScore()
  enum Failure: Error { case unavailable }

  func points(for saved: SavedWidget, increment: Int? = nil) throws -> [Int] {
    guard saved.widget.kind == "score", let teams = saved.widget.items, teams.count == 2,
          let folder = Snapshot.appGroupFolder() else { throw Failure.unavailable }
    let key = SHA256.hash(data: Data(saved.id.utf8)).map { String(format: "%02x", $0) }.joined()
    let file = folder.appendingPathComponent("score-\(key).json")
    var points: [Int]
    do {
      points = try JSONDecoder().decode([Int].self, from: Data(contentsOf: file))
    } catch CocoaError.fileReadNoSuchFile {
      points = try teams.map { team in
        guard let score = team.value, let value = Int(exactly: score) else { throw Failure.unavailable }
        return value
      }
    }
    guard points.count == 2 else { throw Failure.unavailable }
    if let increment {
      guard points.indices.contains(increment), points[increment] < Int.max else { throw Failure.unavailable }
      points[increment] += 1
      try JSONEncoder().encode(points).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
    return points
  }
}

@available(iOS 17.0, *)
struct AddWidgetPoint: AppIntent {
  static let title: LocalizedStringResource = "Add a point"
  static let isDiscoverable = false
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication
  @Parameter(title: "Widget") var widgetID: String
  @Parameter(title: "Side") var side: Int

  init() {}
  init(widgetID: String, side: Int) {
    self.widgetID = widgetID
    self.side = side
  }

  func perform() async throws -> some IntentResult {
    guard let saved = SavedWidget.all().first(where: { $0.id == widgetID }) else { throw LocalScore.Failure.unavailable }
    _ = try await LocalScore.shared.points(for: saved, increment: side)
    WidgetCenter.shared.reloadTimelines(ofKind: CustomWidget.kind)
    return .result()
  }
}

struct CustomEntry: TimelineEntry {
  let date: Date
  let saved: SavedWidget?
  let points: [Int]?
}

@available(iOS 17.0, *)
struct CustomProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> CustomEntry { CustomEntry(date: .now, saved: nil, points: nil) }

  func snapshot(for configuration: CustomConfiguration, in context: Context) async -> CustomEntry {
    guard !context.isPreview, let id = configuration.widget?.id,
          let saved = SavedWidget.all().first(where: { $0.id == id }) else { return placeholder(in: context) }
    var points: [Int]?
    if saved.widget.kind == "score" { points = try? await LocalScore.shared.points(for: saved) }
    return CustomEntry(date: .now, saved: saved, points: points)
  }

  func timeline(for configuration: CustomConfiguration, in context: Context) async -> Timeline<CustomEntry> {
    let first = await snapshot(for: configuration, in: context)
    var changes = Set<Date>()
    if let widget = first.saved?.widget {
      if let stale = widget.staleDate, stale > first.date { changes.insert(stale) }
      if widget.kind == "agenda" {
        for item in widget.agenda(at: first.date) {
          if let expiry = item.expiry { changes.insert(expiry) }
        }
      }
    }
    let next = changes.sorted().map { CustomEntry(date: $0, saved: first.saved, points: first.points) }
    return Timeline(entries: [first] + next, policy: .after(first.date.addingTimeInterval(30 * 60)))
  }
}

@available(iOS 17.0, *)
struct CustomWidget: Widget {
  static var families: [WidgetFamily] {
    var result: [WidgetFamily] = [.systemSmall, .systemMedium, .systemLarge, .systemExtraLarge]
    #if compiler(>=6.4)
    if #available(iOS 27.0, *) { result.append(.systemExtraLargePortrait) }
    #endif
    return result
  }

  nonisolated static let kind = "BotkinsCustom"
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: Self.kind, intent: CustomConfiguration.self, provider: CustomProvider()) { entry in
      CustomWidgetView(entry: entry)
    }
    .configurationDisplayName("Custom")
    .description("Choose a widget you saved in a Botkins chat.")
    .contentMarginsDisabled()
    .supportedFamilies(Self.families)
  }
}
