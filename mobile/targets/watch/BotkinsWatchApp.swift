import SwiftUI

@main
struct BotkinsWatchApp: App {
  @StateObject private var session = WatchSession()

  var body: some Scene {
    WindowGroup {
      WatchHome()
        .environmentObject(session)
    }
  }
}

/// Three places, one primary action each, and nothing drawn under the clock: Home (Start session with
/// the primary Botkin), Sessions (recent chats of every Botkin, a swipe or Crown turn away) and, while
/// a call is open, the call with its transcript one page below.
struct WatchHome: View {
  @EnvironmentObject private var session: WatchSession
  @Environment(\.scenePhase) private var scenePhase
  @State private var showingProblem = false

  private var problem: String? { session.issue ?? session.voice.problem }

  var body: some View {
    NavigationStack {
      if let bot = session.snapshot.bot {
        if session.voice.active {
          CallPages(fallback: bot)
        } else {
          TabView {
            HomePage(bot: bot)
              .navigationTitle("Botkins")
            SessionsPage()
              .navigationTitle("Sessions")
          }
          .tabViewStyle(.verticalPage)
        }
      } else {
        SetupPage()
      }
    }
    .task { session.handleSceneActive() }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active { session.handleSceneActive() }
    }
    .onChange(of: problem, initial: true) { _, value in
      showingProblem = value != nil
    }
    .alert("Watch voice", isPresented: $showingProblem) {
      Button("OK") {}
    } message: {
      Text(problem ?? "")
    }
  }
}

private struct SetupPage: View {
  @EnvironmentObject private var session: WatchSession

  private var syncing: Bool {
    session.connecting || session.snapshot.computer != nil
  }

  var body: some View {
    ScrollView {
      VStack(spacing: 10) {
        if syncing {
          ProgressView()
            .tint(.orange)
          Text(session.snapshot.computer == nil ? "Connecting..." : "Syncing Botkins...")
            .font(.headline)
          Text(session.snapshot.computer?.name ?? "Waking your iPhone...")
            .font(.footnote)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
        } else {
          Image(systemName: "iphone.gen2")
            .font(.system(size: 30))
            .foregroundStyle(.orange)
          Text("Open Botkins")
            .font(.headline)
          Text("Pair with a computer on your iPhone.")
            .font(.footnote)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
        }
        Button("Refresh") { session.refresh() }
          .buttonStyle(.bordered)
      }
      .frame(maxWidth: .infinity)
    }
    .navigationTitle("Botkins")
  }
}

private struct HomePage: View {
  @EnvironmentObject private var session: WatchSession
  let bot: WatchBot

  private var online: Bool { session.reachable && session.snapshot.computer?.online == true }
  private var canStart: Bool { session.reachable || session.connecting }
  private var statusText: String {
    if session.reachable {
      return session.snapshot.computer?.name ?? "Connected"
    }
    if session.connecting {
      return session.snapshot.computer?.name ?? "Connecting..."
    }
    return "Phone unavailable"
  }

  var body: some View {
    VStack(spacing: 0) {
      Spacer(minLength: 0)
      Button { session.refresh() } label: {
        BotkinFace(look: bot.look, size: 72)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Refresh \(bot.name)")
      Text(bot.name)
        .font(.headline)
        .lineLimit(1)
        .padding(.top, 4)
      HStack(spacing: 4) {
        Circle()
          .fill(online ? Color.green : Color.secondary)
          .frame(width: 6, height: 6)
        Text(statusText)
          .lineLimit(1)
      }
      .font(.caption2)
      .foregroundStyle(.secondary)
      Spacer(minLength: 6)
      Button {
        session.startVoice()
      } label: {
        Label("Start session", systemImage: "mic.fill")
          .font(.body.weight(.semibold))
          .frame(maxWidth: .infinity)
      }
      .buttonStyle(.borderedProminent)
      .tint(.orange)
      .foregroundStyle(.black)
      .disabled(!canStart)
      .accessibilityHint("Starts voice in a new chat with \(bot.name)")
    }
    .padding(.horizontal, 4)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

private struct SessionsPage: View {
  @EnvironmentObject private var session: WatchSession

  var body: some View {
    Group {
      if let rows = session.snapshot.sessions {
        if rows.isEmpty {
          Text("No recent chats yet. Start a session to make one.")
            .font(.footnote)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          List(rows) { row in
            Button {
              session.startVoice(chatId: row.id)
            } label: {
              SessionRow(row: row, bot: session.snapshot.botFor(row.botId))
            }
            .disabled(!(session.reachable || session.connecting))
            .accessibilityHint("Starts voice in this chat")
          }
        }
      } else {
        Text("Update Botkins on your iPhone to pick a session here.")
          .font(.footnote)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
  }
}

private struct SessionRow: View {
  let row: WatchSessionRow
  let bot: WatchBot?

  var body: some View {
    HStack(spacing: 8) {
      if let bot {
        BotkinFace(look: bot.look, size: 30)
      }
      VStack(alignment: .leading, spacing: 1) {
        Text(row.title)
          .font(.footnote.weight(.semibold))
          .lineLimit(1)
        Text([bot?.name, row.activity.isEmpty ? shortAge(row.updatedAt) : row.activity].compactMap { $0 }.joined(separator: " · "))
          .font(.caption2)
          .foregroundStyle(row.activity.isEmpty ? Color.secondary : Color.orange)
          .lineLimit(1)
      }
      Spacer(minLength: 0)
    }
    .padding(.vertical, 2)
  }
}

/// "now", "5m", "3h", "2d": short enough for one Watch line.
private func shortAge(_ millis: Double) -> String {
  let seconds = max(0, Date().timeIntervalSince1970 - millis / 1000)
  if seconds < 60 { return "now" }
  if seconds < 3600 { return "\(Int(seconds / 60))m" }
  if seconds < 86_400 { return "\(Int(seconds / 3600))h" }
  return "\(Int(seconds / 86_400))d"
}

private struct CallPages: View {
  @EnvironmentObject private var session: WatchSession
  let fallback: WatchBot

  private var chat: WatchChat? {
    guard let chat = session.snapshot.chat, chat.id == session.voice.chatId else { return nil }
    return chat
  }

  private var bot: WatchBot { session.snapshot.botFor(chat?.botId) ?? fallback }

  var body: some View {
    TabView {
      CallPage(bot: bot)
        .navigationTitle(bot.name)
      Group {
        if let chat {
          Conversation(chat: chat)
        } else {
          Text("The transcript shows here once the chat starts.")
            .font(.footnote)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
      .navigationTitle("Transcript")
    }
    .tabViewStyle(.verticalPage)
  }
}

private struct CallPage: View {
  @EnvironmentObject private var session: WatchSession
  let bot: WatchBot
  @State private var holding = false

  private var voice: WatchVoice { session.voice }

  var body: some View {
    VStack(spacing: 4) {
      Spacer(minLength: 0)
      Button {
        if voice.status == "talking" { session.interrupt() }
      } label: {
        BotkinFace(look: bot.look, size: 56, talking: voice.status == "talking")
      }
      .buttonStyle(.plain)
      .accessibilityLabel(voice.status == "talking" ? "Interrupt \(bot.name)" : bot.name)
      if voice.push {
        PressToTalk(holding: $holding)
          .padding(.horizontal, 12)
      } else {
        Wave(level: voice.level, active: voice.status == "talking")
      }
      Text(session.audioPaused ? "Call paused" : voice.label)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(voice.status == "talking" ? .orange : .secondary)
        .lineLimit(1)
      Spacer(minLength: 4)
      HStack(spacing: 12) {
        Button {
          session.mute(!voice.muted)
        } label: {
          Image(systemName: voice.muted ? "mic.slash.fill" : "mic.fill")
            .font(.title3)
            .frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .background(Circle().fill(voice.muted ? Color.white.opacity(0.35) : Color.white.opacity(0.14)))
        .accessibilityLabel(voice.muted ? "Unmute" : "Mute")

        Button {
          session.endVoice()
        } label: {
          Image(systemName: "phone.down.fill")
            .font(.title3)
            .frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .background(Circle().fill(Color.red))
        .accessibilityLabel("End session")
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

private struct Conversation: View {
  let chat: WatchChat

  var body: some View {
    ScrollView {
      LazyVStack(spacing: 6) {
        if chat.messages.isEmpty {
          Text("No messages yet")
            .foregroundStyle(.secondary)
        }
        ForEach(chat.messages) { message in
          MessageBubble(message: message)
        }
        if !chat.activity.isEmpty {
          Text(chat.activity)
            .font(.caption2)
            .foregroundStyle(.orange)
        }
      }
      .padding(.horizontal, 3)
    }
    .defaultScrollAnchor(.bottom, for: .initialOffset)
  }
}

private struct MessageBubble: View {
  let message: WatchMessage

  var body: some View {
    HStack {
      if message.who == "you" { Spacer(minLength: 22) }
      Text(message.text)
        .font(.footnote)
        .foregroundStyle(message.final ? .primary : .secondary)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .background(message.who == "you" ? Color.orange.opacity(0.22) : Color.white.opacity(0.075))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
      if message.who != "you" { Spacer(minLength: 18) }
    }
  }
}

private struct Wave: View {
  let level: Double
  let active: Bool
  private let heights: [CGFloat] = [5, 12, 20, 10, 17, 7]

  var body: some View {
    HStack(spacing: 2) {
      ForEach(heights.indices, id: \.self) { index in
        RoundedRectangle(cornerRadius: 2)
          .fill(active ? Color.orange : Color.gray)
          .frame(width: 3, height: max(3, heights[index] * CGFloat(0.3 + level)))
      }
    }
    .frame(height: 22)
  }
}

private struct PressToTalk: View {
  @EnvironmentObject private var session: WatchSession
  @Binding var holding: Bool

  var body: some View {
    Text(holding ? "Speaking..." : "Hold to talk")
      .font(.caption2.weight(.semibold))
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity)
      .background(holding ? Color.orange : Color.white.opacity(0.09))
      .foregroundStyle(holding ? .black : .primary)
      .clipShape(Capsule())
      .onLongPressGesture(minimumDuration: 0, maximumDistance: 80, pressing: { pressing in
        guard pressing != holding else { return }
        holding = pressing
        if pressing { session.talkDown() } else { session.talkUp() }
      }, perform: {})
  }
}
