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

struct WatchHome: View {
  @EnvironmentObject private var session: WatchSession
  @Environment(\.scenePhase) private var scenePhase
  @State private var showingProblem = false
  @State private var page = 0
  @State private var selected: WatchSessionRow?
  @State private var pendingShortcut: String?
  @State private var awaitingHome = true

  private var problem: String? { session.issue ?? session.voice.problem }
  private var snapshot: WatchSnapshot { session.snapshot }

  var body: some View {
    NavigationStack {
      if let primary = snapshot.bot {
        let bot = snapshot.botFor(selected?.botId) ?? primary
        if session.voice.active {
          CallPages(fallback: bot)
        } else if let thread = session.thread {
          ChatPage(thread: thread)
            .id(ObjectIdentifier(thread))
        } else {
          TabView(selection: $page) {
            HomePage(bot: bot, selected: selected, visible: page == 0)
              .navigationTitle(bot.name)
              .tag(0)
            SessionsPage(primary: primary, selected: selected) { row, call in
              selected = row
              page = 0
              if call, let row {
                session.startVoice(chatId: row.id)
              } else if let row, let recipient = snapshot.botFor(row.botId) {
                session.openChat(bot: recipient, chatId: row.id)
              }
            }
            .navigationTitle("Chats")
            .tag(1)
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
    .onChange(of: snapshot.computer?.id) {
      selected = nil
      page = 0
      awaitingHome = true
    }
    .onChange(of: snapshot.revision, initial: true) {
      if let selected, snapshot.botFor(selected.botId) == nil { self.selected = nil }
      if pendingShortcut != nil {
        openShortcut()
      } else if awaitingHome, let bot = snapshot.bot, let chatId = snapshot.primaryChatId {
        // Only on launch or a computer change. Never replace a call, draft or explicit selection.
        awaitingHome = false
        if page == 0 && selected == nil && !session.voice.active && session.thread == nil {
          session.openChat(bot: bot, chatId: chatId)
        }
      }
    }
    .onOpenURL { url in
      guard url.scheme == "botkins-watch", let route = url.host, ["home", "chat"].contains(route) else { return }
      pendingShortcut = route
      openShortcut()
    }
    .onChange(of: problem, initial: true) { _, value in showingProblem = value != nil }
    .alert("Botkins", isPresented: $showingProblem) {
      Button("OK") {}
    } message: {
      Text(problem ?? "")
    }
  }

  private func openShortcut() {
    guard let route = pendingShortcut, let primary = snapshot.bot else { return }
    awaitingHome = false
    pendingShortcut = nil
    guard !session.voice.active, session.thread?.sending != true, session.thread?.draft.isEmpty != false else { return }
    selected = nil
    page = 0
    if route == "chat" {
      session.openChat(bot: primary, chatId: snapshot.primaryChatId)
    } else {
      session.closeChat()
    }
  }
}

private struct SetupPage: View {
  @EnvironmentObject private var session: WatchSession

  private var syncing: Bool {
    session.connecting || session.snapshot.hydrating == true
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
        } else if session.snapshot.computer != nil {
          Text("No Botkins yet").font(.headline)
          Text("Add a Botkin on your computer.")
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
  let selected: WatchSessionRow?
  let visible: Bool

  private var chatId: String? { selected?.id ?? session.snapshot.primaryChatId }
  private var status: String? {
    if !session.reachable { return session.connecting ? "Connecting…" : "Phone unavailable" }
    if session.snapshot.computer?.online == false { return "Computer offline" }
    return selected?.title
  }

  var body: some View {
    VStack(spacing: 0) {
      GeometryReader { proxy in
        let size = min(proxy.size.width, proxy.size.height * 1.09)
        Button { session.refresh() } label: {
          AnimatedFace(look: bot.look, size: size, state: activity, visible: visible)
            .frame(width: proxy.size.width, height: proxy.size.height)
            .offset(y: -size * 0.04)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Refresh \(bot.name)")
        .accessibilityHint("Swipe up for recent chats.")
      }
      .overlay(alignment: .bottom) {
        if let status {
          Text(status)
            .font(.caption2.weight(.semibold))
            .lineLimit(1)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(.black.opacity(0.8), in: Capsule())
        }
      }
      HStack(spacing: 0) {
        WatchAction(icon: "phone.fill", label: "Call \(bot.name)") {
          session.startVoice(chatId: selected?.id)
        }
        Spacer(minLength: 2)
        WatchAction(icon: "bubble.left.fill", label: "Chat with \(bot.name)") {
          session.openChat(bot: bot, chatId: chatId)
        }
        Spacer(minLength: 2)
        WatchAction(icon: "mic.fill", label: "Dictate a message to \(bot.name)") {
          session.openChat(bot: bot, chatId: chatId, dictate: true)
        }
      }
      .frame(maxWidth: 168)
    }
    .task(id: bot.look.head) { session.fetchArt(for: bot) }
  }

  private var activity: String {
    guard let chat = session.snapshot.chat, chat.id == chatId, !chat.activity.isEmpty else { return "idle" }
    return "thinking"
  }
}

private struct SessionsPage: View {
  @EnvironmentObject private var session: WatchSession
  @AppStorage("chat.showNameAndRole") private var showNameAndRole = true
  let primary: WatchBot
  let selected: WatchSessionRow?
  let choose: (WatchSessionRow?, Bool) -> Void

  var body: some View {
    List {
      if selected != nil {
        Button { choose(nil, false) } label: {
          Label(primary.name, systemImage: "house.fill")
        }
      }
      let rows = session.snapshot.sessions ?? []
      if rows.isEmpty {
        Text("No recent chats yet.").font(.footnote).foregroundStyle(.secondary)
      }
      ForEach(rows) { row in
        let bot = session.snapshot.botFor(row.botId)
        Button { choose(row, false) } label: {
          SessionRow(row: row, bot: bot)
        }
        .disabled(bot == nil)
        .accessibilityHint("Open this chat")
        .task(id: bot?.look.head) { session.fetchArt(for: bot) }
        .swipeActions {
          Button { choose(row, true) } label: {
            Label("Call", systemImage: "phone.fill")
          }
          .tint(.green)
        }
      }
      Section("Chat header") {
        Toggle("Show name and role", isOn: $showNameAndRole)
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
  @State private var page = 0

  private var chat: WatchChat? {
    guard let chat = session.snapshot.chat, chat.id == session.voice.chatId else { return nil }
    return chat
  }

  var body: some View {
    let bot = session.snapshot.botFor(chat?.botId) ?? fallback
    TabView(selection: $page) {
      CallPage(bot: bot, visible: page == 0) { page = 1 }
        .navigationTitle(bot.name)
        .tag(0)
      VStack(spacing: 4) {
        Conversation(chat: chat, loading: chat == nil)
        WatchAction(icon: "waveform", label: "Back to call") { page = 0 }
      }
      .navigationTitle("Transcript")
      .tag(1)
    }
    .tabViewStyle(.verticalPage)
  }
}

private struct CallPage: View {
  @EnvironmentObject private var session: WatchSession
  let bot: WatchBot
  let visible: Bool
  let transcript: () -> Void
  @State private var holding = false

  private var voice: WatchVoice { session.voice }
  private var status: String {
    if session.audioPaused { return "Call paused" }
    if voice.status == "connecting" { return "Calling…" }
    if voice.push { return holding ? "Listening" : "Hold to talk" }
    if voice.muted && voice.status == "listening" { return "Muted" }
    return voice.label
  }

  var body: some View {
    VStack(spacing: 3) {
      GeometryReader { proxy in
        let size = min(proxy.size.width, proxy.size.height * 1.08)
        AnimatedFace(look: bot.look, size: size, state: voice.status, level: voice.level, visible: visible)
          .frame(width: proxy.size.width, height: proxy.size.height)
          .offset(y: -size * 0.03)
          .overlay(alignment: .bottom) {
            Label(status, systemImage: voice.status == "talking" ? "waveform" : "mic.fill")
              .font(.caption2.weight(.semibold))
              .lineLimit(1)
              .minimumScaleFactor(0.75)
              .padding(.horizontal, 8).padding(.vertical, 3)
              .background(.black.opacity(0.8), in: Capsule())
          }
          .contentShape(Rectangle())
          .onLongPressGesture(minimumDuration: 0, maximumDistance: 80, pressing: { down in
            guard voice.push, down != holding else { return }
            setHolding(down)
          }, perform: {})
          .simultaneousGesture(TapGesture().onEnded {
            if !voice.push && voice.status == "talking" { session.interrupt() }
          })
          .accessibilityElement(children: .ignore)
          .accessibilityLabel(status)
          .accessibilityAddTraits(.isButton)
          .accessibilityAction {
            if voice.push { setHolding(!holding) }
            else if voice.status == "talking" { session.interrupt() }
          }
      }
      HStack(spacing: 0) {
        WatchAction(icon: voice.muted ? "mic.slash.fill" : "mic.fill",
                    label: voice.muted ? "Unmute" : "Mute",
                    fill: voice.muted ? .white : .white.opacity(0.15),
                    ink: voice.muted ? .black : .white) { session.mute(!voice.muted) }
        Spacer(minLength: 2)
        WatchAction(icon: "phone.down.fill", label: "End call", fill: .red) { session.endVoice() }
        Spacer(minLength: 2)
        WatchAction(icon: "text.bubble.fill", label: "Show transcript", action: transcript)
      }
      .frame(maxWidth: 168)
    }
    .onChange(of: visible) {
      if !visible && holding { setHolding(false) }
    }
  }

  private func setHolding(_ down: Bool) {
    holding = down
    if down { session.talkDown() } else { session.talkUp() }
  }
}
