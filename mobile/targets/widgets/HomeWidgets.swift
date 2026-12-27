// The Home Screen and Lock Screen widgets (the mockups in design/mockups/widgets-live-activities.html):
//   BotkinWidget  one Botkin; a tap opens its last chat, a new chat, or talking (Edit Widget)
//   CrewWidget    the Botkins at a glance, and what needs the person
//   UsageWidget   what is left of each provider's plan, in the app's own words
// They read the snapshot the app writes (Snapshot.swift). Timers count by themselves; the app asks
// iOS to draw them again when something changes.
import AppIntents
import SwiftUI
import WidgetKit

private let refresh: TimeInterval = 15 * 60
private let ink = Color.primary
private let mutedInk = Color.secondary
private let amberInk = Color(light: "#9A6200", dark: "#F0BE5E")
private let okInk = Color(light: "#2E7D4A", dark: "#8FD0A2")
private let badInk = Color(light: "#B3261E", dark: "#FF9E94")

extension Color {
  init(light: String, dark: String) {
    self.init(UIColor { $0.userInterfaceStyle == .dark ? UIColor(Color(hex: dark)) : UIColor(Color(hex: light)) })
  }
}

/// The eyes a Botkin shows for its state (sessionActivity.ts names them).
private func eyesFor(_ bot: Snapshot.Bot) -> String {
  switch bot.state {
  case "waiting", "needs-input", "thinking", "listening": return "curious"
  case "happy", "completed": return "smile"
  case "sleeping", "pending": return "sleepy"
  default: return bot.eyes
  }
}

private func face(_ bot: Snapshot.Bot, _ size: CGFloat, pixels: CGFloat = 192) -> some View {
  BotkinFace(look: Look(head: bot.head, palette: bot.palette, eyes: bot.eyes, colors: bot.colors ?? []), expression: eyesFor(bot), size: size, pixels: pixels)
}

// ── Choosing what a widget shows (Edit Widget) ─────────────────────────────────────────────────

@available(iOS 17.0, *)
struct BotkinEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Botkin"
  static let defaultQuery = BotkinQuery()
  /// "<computer id>|<bot id>"
  let id: String
  let name: String
  let computer: String
  /// The Botkin's character, for a control's symbol.
  let head: String
  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)", subtitle: "\(computer)") }
}

/// A paired computer to take Botkins from, as the snapshot knows it. With unified view on, the
/// snapshot has every paired computer's Botkins; this picks one of them, the one in use, or all.
@available(iOS 17.0, *)
struct ComputerEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Computer"
  static let defaultQuery = ComputerQuery()
  static let inUse = Self(id: "inUse", name: "Computer in use")
  static let all = Self(id: "all", name: "All computers")
  /// "inUse", "all" or a computer's id
  let id: String
  let name: String
  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)", image: .init(systemName: "desktopcomputer")) }
}

@available(iOS 17.0, *)
struct ComputerQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [ComputerEntity] { all().filter { identifiers.contains($0.id) } }
  func suggestedEntities() async throws -> [ComputerEntity] { all() }
  func defaultResult() async -> ComputerEntity? { .inUse }
  private func all() -> [ComputerEntity] {
    let computers = (Snapshot.load()?.ordered ?? []).map { ComputerEntity(id: $0.id, name: $0.computer.name) }
    return [.inUse] + (computers.count > 1 ? [.all] : []) + computers
  }
}

@available(iOS 17.0, *)
struct BotkinQuery: EntityQuery {
  // The Botkin pickers list only the chosen computer's Botkins. Whichever widget is being edited
  // fills its own dependency; the other stays nil.
  @IntentParameterDependency<BotkinConfiguration>(\.$computer) var single
  @IntentParameterDependency<CrewConfiguration>(\.$computer) var crew

  func entities(for identifiers: [String]) async throws -> [BotkinEntity] { Self.every().filter { identifiers.contains($0.id) } }
  func suggestedEntities() async throws -> [BotkinEntity] { shown() }
  func defaultResult() async -> BotkinEntity? { shown().first }
  private func shown() -> [BotkinEntity] { Self.every(on: single?.computer.id ?? crew?.computer.id) }
  /// Every Botkin, or those of one computer ("inUse", or a computer's id). No choice, or "all": every one.
  static func every(on computer: String? = nil) -> [BotkinEntity] {
    guard let snapshot = Snapshot.load() else { return [] }
    let host = computer == ComputerEntity.inUse.id ? snapshot.inUse : computer == ComputerEntity.all.id ? nil : computer
    return snapshot.ordered.filter { host == nil || $0.id == host }.flatMap { id, computer in
      computer.bots.map { BotkinEntity(id: id + "|" + $0.id, name: $0.name, computer: computer.name, head: $0.head) }
    }
  }
}

@available(iOS 17.0, *)
enum BotkinOpens: String, AppEnum {
  case last, new, talk
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Opens"
  static let caseDisplayRepresentations: [BotkinOpens: DisplayRepresentation] = [.last: "Last chat", .new: "New chat", .talk: "Talk"]
}

@available(iOS 17.0, *)
struct BotkinConfiguration: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Botkin"
  static let description = IntentDescription("Opens one Botkin in a tap.")
  @Parameter(title: "Computer", description: "Narrows the Botkin list to one paired computer.") var computer: ComputerEntity?
  @Parameter(title: "Botkin") var botkin: BotkinEntity?
  @Parameter(title: "Opens", default: .last) var opens: BotkinOpens
  @Parameter(title: "Show its plan", default: false) var plan: Bool
}

@available(iOS 17.0, *)
struct ProviderEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Provider"
  static let defaultQuery = ProviderQuery()
  let id: String
  let name: String
  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

@available(iOS 17.0, *)
struct ProviderQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [ProviderEntity] { all().filter { identifiers.contains($0.id) } }
  func suggestedEntities() async throws -> [ProviderEntity] { all() }
  func defaultResult() async -> ProviderEntity? { all().first }
  private func all() -> [ProviderEntity] {
    (Snapshot.load()?.current?.computer.usage ?? []).map { ProviderEntity(id: $0.provider, name: LimitWords.providerName($0)) }
  }
}

@available(iOS 17.0, *)
struct UsageConfiguration: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Plans and limits"
  static let description = IntentDescription("What is left of a provider's plan.")
  @Parameter(title: "Provider") var provider: ProviderEntity?
}

// ── One Botkin ─────────────────────────────────────────────────────────────────────────────────

@available(iOS 17.0, *)
struct BotkinEntry: TimelineEntry {
  let date: Date
  let snapshot: Snapshot?
  let configuration: BotkinConfiguration
}

@available(iOS 17.0, *)
struct BotkinProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> BotkinEntry { BotkinEntry(date: .now, snapshot: nil, configuration: BotkinConfiguration()) }
  func snapshot(for configuration: BotkinConfiguration, in context: Context) async -> BotkinEntry { BotkinEntry(date: .now, snapshot: Snapshot.load(), configuration: configuration) }
  func timeline(for configuration: BotkinConfiguration, in context: Context) async -> Timeline<BotkinEntry> {
    Timeline(entries: [BotkinEntry(date: .now, snapshot: Snapshot.load(), configuration: configuration)], policy: .after(.now.addingTimeInterval(refresh)))
  }
}

@available(iOS 17.0, *)
struct BotkinWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: "BotkinsBot", intent: BotkinConfiguration.self, provider: BotkinProvider()) { entry in
      BotkinWidgetView(entry: entry)
    }
    .configurationDisplayName("Botkin")
    .description("Open one Botkin in a tap.")
    .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline])
  }
}

@available(iOS 17.0, *)
struct BotkinWidgetView: View {
  let entry: BotkinEntry
  @Environment(\.widgetFamily) private var shownAs
  /// The size to draw at in a preview; a widget on a screen takes its own.
  var previewFamily: WidgetFamily? = nil
  private var family: WidgetFamily { previewFamily ?? shownAs }

  private var found: (host: String, computer: Snapshot.Computer, bot: Snapshot.Bot)? {
    guard let snapshot = entry.snapshot else { return nil }
    if let id = entry.configuration.botkin?.id { return snapshot.bot(id) }
    guard let first = snapshot.crew(computer: entry.configuration.computer?.id, picked: []).slots.first,
          let computer = snapshot.computers[first.host] else { return nil }
    return (first.host, computer, first.bot)
  }

  var body: some View {
    Group {
      if let found {
        let tap = found.bot.needsYou ? found.bot.requestId.map { Links.request($0, host: found.host) } : nil
        content(host: found.host, computer: found.computer, bot: found.bot)
          .widgetURL(tap ?? Links.bot(found.bot.id, host: found.host, opens: entry.configuration.opens.rawValue))
      } else {
        empty
      }
    }
    .containerBackground(for: .widget) {
      if family == .systemSmall, let found { SmallBackdrop(bot: found.bot) } else { Color(.systemBackground) }
    }
  }

  @ViewBuilder private var empty: some View {
    switch family {
    case .accessoryInline: Text("Choose a Botkin")
    case .accessoryCircular, .accessoryRectangular: ZStack { AccessoryWidgetBackground(); Image(systemName: "plus") }
    default:
      VStack(spacing: 8) {
        Image(systemName: "plus.circle").font(.system(size: 28)).foregroundStyle(mutedInk)
        Text(entry.snapshot == nil ? "Open Botkins to pair" : "Choose a Botkin").font(.system(size: 13)).foregroundStyle(mutedInk).multilineTextAlignment(.center)
      }
      .widgetURL(URL(string: "botkins://"))
    }
  }

  @ViewBuilder private func content(host: String, computer: Snapshot.Computer, bot: Snapshot.Bot) -> some View {
    switch family {
    case .accessoryInline:
      Text(bot.name + " · " + (bot.needsYou ? "Needs you" : bot.label))
    case .accessoryCircular:
      ZStack {
        AccessoryWidgetBackground()
        face(bot, 50)
      }
      .overlay(alignment: .topTrailing) { if bot.needsYou { Image(systemName: "exclamationmark.circle.fill").font(.system(size: 14)) } }
    case .accessoryRectangular:
      VStack(alignment: .leading, spacing: 1) {
        HStack(spacing: 6) {
          face(bot, 28)
          VStack(alignment: .leading, spacing: 0) {
            Text(bot.name).font(.headline).lineLimit(1)
            HStack(spacing: 3) {
              Text(bot.needsYou ? "Needs you" : bot.label).lineLimit(1)
              if bot.working, let since = bot.chat?.startedAt { Running(since: since).frame(maxWidth: 40, alignment: .leading) }
            }
            .font(.caption)
          }
        }
        if let title = bot.chat?.title { Text(title).font(.caption).lineLimit(1).privacySensitive() }
      }
    case .systemMedium:
      MediumBotkin(host: host, computer: computer, bot: bot, plan: entry.configuration.plan)
    default:
      SmallBotkin(bot: bot)
    }
  }
}

/// Only the Botkin, in the middle of the whole tile. VoiceOver says its name and state.
@available(iOS 17.0, *)
struct SmallBotkin: View {
  let bot: Snapshot.Bot
  @Environment(\.widgetContentMargins) private var margins
  @Environment(\.widgetRenderingMode) private var mode
  @Environment(\.displayScale) private var displayScale

  var body: some View {
    GeometryReader { tile in
      // A head's picture has clear space around it: at 85% of the tile the Botkin itself covers about 72%.
      art(min(tile.size.width, tile.size.height) * 0.85)
        .frame(width: tile.size.width, height: tile.size.height)
    }
    // Measure the tile, not the area inside the system's margins.
    .padding(EdgeInsets(top: -margins.top, leading: -margins.leading, bottom: -margins.bottom, trailing: -margins.trailing))
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(bot.name)
    .accessibilityValue(bot.needsYou ? "Needs you" : bot.label)
  }

  @ViewBuilder private func art(_ side: CGFloat) -> some View {
    // On a clear or tinted Home Screen iOS paints drawn shapes white, which hides the eyes and turns
    // the shadow into a glow. One full-color picture keeps both, and the Botkin's own colors.
    if #available(iOS 18.0, *), mode == .accented, let flat = flattened(side) {
      Image(uiImage: flat).resizable().widgetAccentedRenderingMode(.fullColor).frame(width: side, height: side)
    } else {
      grounded(side)
    }
  }

  private func grounded(_ side: CGFloat) -> some View {
    face(bot, side, pixels: 448)
      .background(alignment: .bottom) {
        // A faint wash of the shell color just below the contact shadow.
        ZStack {
          EllipticalGradient(colors: [bot.shellColor.opacity(0.24), .clear])
            .frame(width: side * 0.56, height: side * 0.09)
          EllipticalGradient(colors: [.black.opacity(0.65), .clear])
            .frame(width: side * 0.68, height: side * 0.065)
            .offset(y: -side * 0.035)
        }
      }
  }

  @MainActor private func flattened(_ side: CGFloat) -> UIImage? {
    let renderer = ImageRenderer(content: grounded(side))
    renderer.scale = displayScale
    return renderer.uiImage
  }
}

private extension Snapshot.Bot {
  var faceColors: [String]? { palette == "custom" ? colors : botkinPaletteColors[palette] }
  var shellColor: Color { faceColors?.first.map { Color(hex: $0) } ?? .white }
  var accentColor: Color { faceColors?.dropFirst().first.map { Color(hex: $0) } ?? shellColor }
}

/// Clear and Tinted replace this whole background. Full-color widgets have an opaque system
/// base, so bounce the Botkin's own colors through the glass instead of painting a dark tile.
@available(iOS 17.0, *)
struct SmallBackdrop: View {
  let bot: Snapshot.Bot

  var body: some View {
    ZStack {
      LinearGradient(colors: [.primary.opacity(0.22), .primary.opacity(0.14), .primary.opacity(0.24)],
                     startPoint: .topLeading, endPoint: .bottomTrailing)
      EllipticalGradient(colors: [bot.accentColor.opacity(0.36), .clear], center: .topLeading, endRadiusFraction: 0.8)
      EllipticalGradient(colors: [bot.shellColor.opacity(0.32), .clear], center: .bottomTrailing, endRadiusFraction: 0.7)
      // A broad reflection along the bottom edge keeps the contact shadow visible in either appearance.
      EllipticalGradient(colors: [.white.opacity(0.32), .clear], center: .init(x: 0.68, y: 0.5))
        .frame(height: 30).frame(maxHeight: .infinity, alignment: .bottom)
      if #available(iOS 26.0, *) {
        Color.clear.glassEffect(.clear, in: ContainerRelativeShape())
      }
      ContainerRelativeShape().strokeBorder(
        LinearGradient(colors: [.white.opacity(0.75), .clear, .white.opacity(0.52)],
                       startPoint: .topLeading, endPoint: .bottomTrailing), lineWidth: 1)
    }
  }
}

@available(iOS 17.0, *)
struct MediumBotkin: View {
  let host: String
  let computer: Snapshot.Computer
  let bot: Snapshot.Bot
  let plan: Bool

  var body: some View {
    HStack(alignment: .top, spacing: 14) {
      VStack(alignment: .leading, spacing: 2) {
        face(bot, 62).padding(.leading, -6).padding(.top, -4)
        Text(bot.name).font(.system(size: 17, weight: .semibold)).lineLimit(1)
        Spacer(minLength: 0)
        Link(destination: Links.bot(bot.id, host: host, opens: "new")) {
          HStack(spacing: 4) {
            Image(systemName: "plus").font(.system(size: 11, weight: .bold))
            Text("New chat").lineLimit(1)
          }
          .font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Color(.systemBackground))
          .padding(.horizontal, 10).frame(height: 28).background(Capsule().fill(ink)).fixedSize()
        }
      }
      .frame(width: 104, alignment: .leading)
      VStack(spacing: 0) {
        let chats = computer.chats[bot.id] ?? []
        if chats.isEmpty {
          Text(bot.role).font(.system(size: 13)).foregroundStyle(mutedInk).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
        ForEach(Array(chats.enumerated()), id: \.element.id) { index, chat in
          Link(destination: Links.chat(chat.id, host: host)) {
            HStack(spacing: 9) {
              VStack(alignment: .leading, spacing: 1) {
                Text(chat.title).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(ink).lineLimit(1).privacySensitive()
                HStack(spacing: 4) {
                  if chat.state == "working" { Circle().fill(okInk).frame(width: 6, height: 6) }
                  Text(chatLine(chat)).lineLimit(1)
                  if chat.state == "working", let since = chat.startedAt { Running(since: since).frame(maxWidth: 40, alignment: .leading).foregroundStyle(mutedInk) }
                }
                .font(.system(size: 11)).foregroundStyle(chat.state == "working" ? okInk : chat.state == "needs-you" ? amberInk : mutedInk)
              }
              Spacer(minLength: 4)
              ProviderMark(id: chat.provider, size: 13).foregroundStyle(ink)
            }
            .padding(.vertical, 6)
          }
          if index < chats.count - 1 { Divider() }
        }
      }
    }
  }

  private func chatLine(_ chat: Snapshot.Chat) -> String {
    if chat.state == "done", let end = chat.finishedAt {
      return "Done · " + Date(timeIntervalSince1970: end).formatted(date: .omitted, time: .shortened)
    }
    return chat.label.isEmpty ? " " : chat.label
  }
}

// ── The crew ───────────────────────────────────────────────────────────────────────────────────

@available(iOS 17.0, *)
struct CrewConfiguration: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Botkins"
  static let description = IntentDescription("Your Botkins at a glance, and what needs you.")
  @Parameter(title: "Computer", description: "Whose Botkins to show. All computers shows every paired computer's.") var computer: ComputerEntity?
  @Parameter(title: "Botkins", description: "Leave empty to show every Botkin on the computer.") var botkins: [BotkinEntity]?
}

@available(iOS 17.0, *)
struct CrewEntry: TimelineEntry {
  let date: Date
  let snapshot: Snapshot?
  let configuration: CrewConfiguration
}

@available(iOS 17.0, *)
struct CrewProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> CrewEntry { CrewEntry(date: .now, snapshot: nil, configuration: CrewConfiguration()) }
  func snapshot(for configuration: CrewConfiguration, in context: Context) async -> CrewEntry { CrewEntry(date: .now, snapshot: Snapshot.load(), configuration: configuration) }
  func timeline(for configuration: CrewConfiguration, in context: Context) async -> Timeline<CrewEntry> {
    Timeline(entries: [CrewEntry(date: .now, snapshot: Snapshot.load(), configuration: configuration)], policy: .after(.now.addingTimeInterval(refresh)))
  }
}

@available(iOS 17.0, *)
struct CrewWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: "BotkinsCrew", intent: CrewConfiguration.self, provider: CrewProvider()) { entry in
      CrewView(entry: entry)
    }
    .configurationDisplayName("Botkins")
    .description("Your Botkins at a glance, and what needs you.")
    .supportedFamilies([.systemMedium, .systemLarge])
  }
}

@available(iOS 17.0, *)
struct CrewView: View {
  let entry: CrewEntry
  @Environment(\.widgetFamily) private var shownAs
  /// The size to draw at in a preview; a widget on a screen takes its own.
  var previewFamily: WidgetFamily? = nil
  private var family: WidgetFamily { previewFamily ?? shownAs }

  var body: some View {
    Group {
      if let crew = entry.snapshot?.crew(computer: entry.configuration.computer?.id, picked: (entry.configuration.botkins ?? []).map(\.id)), !crew.slots.isEmpty {
        if family == .systemLarge {
          LargeCrew(slots: crew.slots, name: crew.name)
        } else {
          HStack(alignment: .top, spacing: 0) {
            ForEach(crew.slots.prefix(4)) { slot in
              Link(destination: Links.bot(slot.bot.id, host: slot.host)) { CrewMember(bot: slot.bot, size: 62) }
                .frame(maxWidth: .infinity)
            }
          }
        }
      } else {
        Text(entry.snapshot == nil ? "Open Botkins to pair" : "No Botkins yet").font(.system(size: 13)).foregroundStyle(mutedInk)
      }
    }
    .widgetURL(URL(string: "botkins://"))
    .containerBackground(for: .widget) { Color(.systemBackground) }
  }
}

@available(iOS 17.0, *)
struct CrewMember: View {
  let bot: Snapshot.Bot
  let size: CGFloat

  var body: some View {
    VStack(spacing: 2) {
      face(bot, size)
      Text(bot.name).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(ink).lineLimit(1).padding(.top, 4)
      Text(bot.needsYou ? "Needs you" : bot.label).font(.system(size: 11, weight: bot.needsYou ? .semibold : .regular))
        .foregroundStyle(bot.needsYou ? amberInk : bot.working ? okInk : mutedInk).lineLimit(1).minimumScaleFactor(0.85)
      if bot.working, let since = bot.chat?.startedAt {
        Running(since: since).font(.system(size: 11)).foregroundStyle(mutedInk).multilineTextAlignment(.center).frame(maxWidth: 60)
      }
    }
    .multilineTextAlignment(.center)
  }
}

@available(iOS 17.0, *)
struct LargeCrew: View {
  let slots: [Snapshot.CrewSlot]
  /// The computer's name, shown when more than one is paired.
  let name: String?

  var body: some View {
    let asking = slots.filter { $0.bot.needsYou }.prefix(2)
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text(asking.isEmpty ? "Botkins" : "Needs you").font(.system(size: 13, weight: .semibold))
        Spacer()
        if let name { Text(name).font(.system(size: 11)).foregroundStyle(.tertiary) }
      }
      ForEach(Array(asking)) { slot in
        let bot = slot.bot
        let host = slot.host
        Link(destination: bot.requestId.map { Links.request($0, host: host) } ?? bot.chat.map { Links.chat($0.id, host: host) } ?? Links.bot(bot.id, host: host)) {
          HStack(spacing: 10) {
            face(bot, 34)
            VStack(alignment: .leading, spacing: 1) {
              Text(bot.name).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(ink)
              Text(bot.ask ?? "Needs you").font(.system(size: 12.5)).foregroundStyle(mutedInk).lineLimit(1).privacySensitive()
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(.tertiary)
          }
          .padding(.vertical, 7)
        }
        Divider()
      }
      Spacer(minLength: 8)
      LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 3), spacing: 12) {
        ForEach(slots.prefix(asking.isEmpty ? 9 : 6)) { slot in
          Link(destination: Links.bot(slot.bot.id, host: slot.host)) { CrewMember(bot: slot.bot, size: 52) }
        }
      }
      Spacer(minLength: 0)
    }
  }
}

// ── Plans and limits ───────────────────────────────────────────────────────────────────────────

@available(iOS 17.0, *)
struct UsageEntry: TimelineEntry {
  let date: Date
  let snapshot: Snapshot?
  let configuration: UsageConfiguration
}

@available(iOS 17.0, *)
struct UsageProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> UsageEntry { UsageEntry(date: .now, snapshot: nil, configuration: UsageConfiguration()) }
  func snapshot(for configuration: UsageConfiguration, in context: Context) async -> UsageEntry { UsageEntry(date: .now, snapshot: Snapshot.load(), configuration: configuration) }
  func timeline(for configuration: UsageConfiguration, in context: Context) async -> Timeline<UsageEntry> {
    // The words change with the time ("resets 2:10 PM", "updated 5 min ago"), so it is drawn again now and then.
    Timeline(entries: [UsageEntry(date: .now, snapshot: Snapshot.load(), configuration: configuration)], policy: .after(.now.addingTimeInterval(refresh)))
  }
}

@available(iOS 17.0, *)
struct UsageWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: "BotkinsUsage", intent: UsageConfiguration.self, provider: UsageProvider()) { entry in
      UsageView(entry: entry)
    }
    .configurationDisplayName("Plans and limits")
    .description("What is left of your plans.")
    .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryCircular, .accessoryRectangular, .accessoryInline])
  }
}

private struct UsageBar: View {
  let left: Double
  var height: CGFloat = 6
  var body: some View {
    GeometryReader { geometry in
      ZStack(alignment: .leading) {
        Capsule().fill(Color.primary.opacity(0.1))
        Capsule().fill(LimitWords.low(left) ? badInk : ink).frame(width: max(height, geometry.size.width * left / 100))
      }
    }
    .frame(height: height)
  }
}

@available(iOS 17.0, *)
struct UsageView: View {
  let entry: UsageEntry
  @Environment(\.widgetFamily) private var shownAs
  /// The size to draw at in a preview; a widget on a screen takes its own.
  var previewFamily: WidgetFamily? = nil
  private var family: WidgetFamily { previewFamily ?? shownAs }

  var body: some View {
    let current = entry.snapshot?.current
    let all = current?.computer.usage ?? []
    let chosen = entry.configuration.provider.flatMap { pick in all.first { $0.provider == pick.id } } ?? all.first { LimitWords.primary($0) != nil } ?? all.first
    Group {
      if let chosen {
        switch family {
        case .accessoryInline: inline(chosen)
        case .accessoryCircular: circular(chosen)
        case .accessoryRectangular: rectangular(Array(all.prefix(3)))
        case .systemMedium: medium(Array(all.prefix(3)))
        case .systemLarge: large(Array(all.prefix(3)), computer: current?.computer.name, named: (entry.snapshot?.computers.count ?? 0) > 1)
        default: small(chosen)
        }
      } else {
        VStack(spacing: 6) {
          Image(systemName: "gauge.with.dots.needle.33percent").font(.system(size: 24)).foregroundStyle(mutedInk)
          Text(entry.snapshot == nil ? "Open Botkins to pair" : "Open Botkins to load your plans").font(.system(size: 12.5)).foregroundStyle(mutedInk).multilineTextAlignment(.center)
        }
      }
    }
    .widgetURL(Links.usage(host: current?.id))
    .containerBackground(for: .widget) { Color(.systemBackground) }
  }

  private func header(_ usage: Snapshot.Usage) -> some View {
    HStack(spacing: 6) {
      ProviderMark(id: usage.provider, size: 16).foregroundStyle(ink)
      Text(LimitWords.providerName(usage)).font(.system(size: 13, weight: .semibold)).lineLimit(1)
      Spacer(minLength: 4)
      if let plan = usage.plan { Text(shortPlan(plan, usage)).font(.system(size: 11)).foregroundStyle(.tertiary).lineLimit(1) }
    }
  }

  /// "Claude Max 20x" under Claude's own mark reads "Max 20x".
  private func shortPlan(_ plan: String, _ usage: Snapshot.Usage) -> String {
    for prefix in [LimitWords.providerName(usage) + " ", "GitHub Copilot ", "ChatGPT ", "Claude "] where plan.hasPrefix(prefix) { return String(plan.dropFirst(prefix.count)) }
    return plan
  }

  @ViewBuilder private func small(_ usage: Snapshot.Usage) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      header(usage)
      Spacer(minLength: 0)
      if let limit = LimitWords.primary(usage), let left = limit.percentRemaining {
        Text(LimitWords.percent(left)).font(.system(size: 38, weight: .bold)).tracking(-1).foregroundStyle(LimitWords.low(left) ? badInk : ink).minimumScaleFactor(0.7)
        Text("of " + LimitWords.noun(limit) + " left").font(.system(size: 12.5)).foregroundStyle(mutedInk).lineLimit(1).minimumScaleFactor(0.75).padding(.bottom, 8)
        UsageBar(left: left)
        let tail = LimitWords.tail(usage, limit, now: entry.date)
        Text(LimitWords.counts(limit, unit: false) ?? (tail.isEmpty ? " " : tail.prefix(1).uppercased() + tail.dropFirst()))
          .font(.system(size: 11)).foregroundStyle(LimitWords.stale(usage, now: entry.date) ? amberInk : Color.secondary).lineLimit(1).padding(.top, 7)
      } else if usage.account == "api-key" {
        Text("API key").font(.system(size: 15, weight: .semibold))
        Text("Billed by use").font(.system(size: 12.5)).foregroundStyle(mutedInk)
        Spacer(minLength: 0)
      } else {
        Text("Not available").font(.system(size: 15, weight: .semibold)).foregroundStyle(mutedInk)
        Spacer(minLength: 0)
      }
    }
  }

  @ViewBuilder private func medium(_ items: [Snapshot.Usage]) -> some View {
    VStack(spacing: 0) {
      ForEach(Array(items.enumerated()), id: \.element.provider) { index, usage in
        let limit = LimitWords.primary(usage)
        VStack(spacing: 5) {
          HStack(spacing: 8) {
            ProviderMark(id: usage.provider, size: 15).foregroundStyle(ink)
            Text(LimitWords.providerName(usage)).font(.system(size: 13.5, weight: .semibold)).lineLimit(1)
            Spacer(minLength: 4)
            if let left = limit?.percentRemaining {
              Text(LimitWords.percent(left)).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(LimitWords.low(left) ? badInk : ink)
              Text(limit.map { LimitWords.tail(usage, $0, now: entry.date) } ?? "").font(.system(size: 11)).foregroundStyle(LimitWords.stale(usage, now: entry.date) ? amberInk : Color.secondary).frame(width: 96, alignment: .trailing).lineLimit(1)
            } else {
              Text(usage.account == "api-key" ? "API key · billed by use" : "Not available").font(.system(size: 11)).foregroundStyle(mutedInk)
            }
          }
          if let left = limit?.percentRemaining { UsageBar(left: left).padding(.leading, 23) }
        }
        if index < items.count - 1 { Spacer(minLength: 6) }
      }
    }
  }

  @ViewBuilder private func large(_ items: [Snapshot.Usage], computer: String?, named: Bool) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("Plans and limits").font(.system(size: 15, weight: .semibold))
        Spacer()
        if named, let computer { Text(computer).font(.system(size: 11)).foregroundStyle(.tertiary) }
      }
      ForEach(Array(items.enumerated()), id: \.element.provider) { index, usage in
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 7) {
            ProviderMark(id: usage.provider, size: 15).foregroundStyle(ink)
            Text(usage.plan ?? LimitWords.providerName(usage)).font(.system(size: 13, weight: .semibold)).lineLimit(1)
            Spacer(minLength: 4)
            if LimitWords.stale(usage, now: entry.date), let updatedAt = usage.updatedAt {
              Text(LimitWords.ago(updatedAt, now: entry.date)).font(.system(size: 11)).foregroundStyle(amberInk)
            } else if let credits = usage.credits {
              Text(credits.label + " " + NumberFormatter.localizedString(from: NSNumber(value: credits.amount), number: .decimal)).font(.system(size: 11)).foregroundStyle(.tertiary)
            } else if let limit = LimitWords.primary(usage), let reset = limit.resetAt {
              let words = LimitWords.reset(reset, now: entry.date)
              if !words.isEmpty { Text("resets " + words).font(.system(size: 11)).foregroundStyle(.tertiary) }
            }
          }
          ForEach(usage.limits.prefix(3), id: \.id) { limit in
            HStack(spacing: 8) {
              Text(limit.label).font(.system(size: 12.5)).foregroundStyle(mutedInk).frame(width: 118, alignment: .leading).lineLimit(1)
              if limit.unlimited == true {
                Text("Unlimited").font(.system(size: 12.5)).foregroundStyle(mutedInk)
                Spacer(minLength: 0)
              } else if let left = limit.percentRemaining {
                UsageBar(left: left)
                Text(LimitWords.percent(left)).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(LimitWords.low(left) ? badInk : ink).frame(width: 40, alignment: .trailing)
              } else {
                Text("Not available").font(.system(size: 12.5)).foregroundStyle(mutedInk)
                Spacer(minLength: 0)
              }
            }
            .frame(height: 19)
          }
        }
        if index < items.count - 1 { Divider() }
      }
      Spacer(minLength: 0)
      if let error = items.compactMap({ $0.error }).first { Text(error).font(.system(size: 11)).foregroundStyle(.tertiary).lineLimit(1) }
    }
  }

  @ViewBuilder private func circular(_ usage: Snapshot.Usage) -> some View {
    if let left = LimitWords.primary(usage)?.percentRemaining {
      Gauge(value: left, in: 0...100) {
        ProviderMark(id: usage.provider, size: 14)
      } currentValueLabel: {
        Text(String(Int(left.rounded())))
      }
      .gaugeStyle(.accessoryCircularCapacity)
    } else {
      ZStack { AccessoryWidgetBackground(); ProviderMark(id: usage.provider, size: 22) }
    }
  }

  @ViewBuilder private func rectangular(_ items: [Snapshot.Usage]) -> some View {
    VStack(spacing: 4) {
      ForEach(items, id: \.provider) { usage in
        HStack(spacing: 6) {
          ProviderMark(id: usage.provider, size: 11)
          if let left = LimitWords.primary(usage)?.percentRemaining {
            Gauge(value: left, in: 0...100) { EmptyView() }.gaugeStyle(.accessoryLinearCapacity)
            Text(String(Int(left.rounded()))).font(.system(size: 12, weight: .semibold)).frame(width: 24, alignment: .trailing)
          } else {
            Text("Not available").font(.system(size: 11))
            Spacer(minLength: 0)
          }
        }
      }
    }
  }

  @ViewBuilder private func inline(_ usage: Snapshot.Usage) -> some View {
    if let limit = LimitWords.primary(usage), let left = limit.percentRemaining {
      Text(LimitWords.providerName(usage) + " · " + LimitWords.percent(left) + " of " + LimitWords.noun(limit) + " left")
    } else {
      Text(LimitWords.providerName(usage) + " · Not available")
    }
  }
}
