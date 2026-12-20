import SwiftUI
import WidgetKit

@main
struct BotkinsWatchWidgets: WidgetBundle {
  var body: some Widget {
    BotkinShortcut()
    BotkinShortcut(destination: .chat)
  }
}

private enum Destination: String {
  case home, chat
}

private struct BotkinShortcut: Widget {
  let destination: Destination

  init() { self.init(destination: .home) }

  init(destination: Destination) { self.destination = destination }

  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "app.botkins.watch." + destination.rawValue, provider: IdentityProvider()) { entry in
      Complication(identity: entry.identity, destination: destination)
        .widgetURL(URL(string: "botkins-watch://" + destination.rawValue))
        .containerBackground(.black, for: .widget)
    }
    .configurationDisplayName(destination == .home ? "My Botkin" : "Botkins Chat")
    .description(destination == .home ? "Open your primary Botkin." : "Open your latest chat to type or dictate a message.")
    .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryInline, .accessoryRectangular])
  }
}

private struct IdentityEntry: TimelineEntry {
  let date = Date()
  let identity: WatchIdentity
}

private struct IdentityProvider: TimelineProvider {
  func placeholder(in context: Context) -> IdentityEntry { IdentityEntry(identity: .placeholder) }

  func getSnapshot(in context: Context, completion: @escaping (IdentityEntry) -> Void) {
    completion(IdentityEntry(identity: WatchIdentity.current ?? .placeholder))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<IdentityEntry>) -> Void) {
    // The companion requests a reload when the name or art changes.
    completion(Timeline(entries: [IdentityEntry(identity: WatchIdentity.current ?? .placeholder)], policy: .never))
  }
}

private struct Complication: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.widgetRenderingMode) private var mode
  let identity: WatchIdentity
  let destination: Destination

  private var chat: Bool { destination == .chat }
  private var title: String { chat ? "Chat with " + identity.name : identity.name }
  private var symbol: String { chat ? "bubble.left.fill" : "waveform" }

  var body: some View {
    Group {
      switch family {
      case .accessoryInline:
        Label(title, systemImage: symbol)
      case .accessoryRectangular:
        HStack(spacing: 6) {
          avatar
            .aspectRatio(1, contentMode: .fit)
          VStack(alignment: .leading, spacing: 1) {
            Text(identity.name).font(.headline)
            Label(chat ? "Chat" : "Botkins", systemImage: symbol)
              .font(.caption2).foregroundStyle(.secondary)
          }
          .lineLimit(1)
          .minimumScaleFactor(0.75)
          .frame(maxWidth: .infinity, alignment: .leading)
        }
      case .accessoryCorner:
        shortcut.widgetLabel { Text(title) }
      default:
        shortcut
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(title)
  }

  @ViewBuilder private var shortcut: some View {
    if chat {
      Image(systemName: "bubble.left.and.text.bubble.right.fill")
        .resizable().scaledToFit().padding(3).widgetAccentable()
    } else {
      avatar
    }
  }

  private var avatar: some View {
    GeometryReader { proxy in
      BotkinFace(look: identity.look, size: min(proxy.size.width, proxy.size.height), monochrome: mode != .fullColor)
        .widgetAccentable()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }
}
