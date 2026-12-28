import SwiftUI
import WatchKit

struct ChatPage: View {
  @EnvironmentObject private var session: WatchSession
  @Bindable var thread: WatchThread
  @State private var readingHistory = false
  @AppStorage("chat.showNameAndRole") private var showNameAndRole = true

  private var chat: WatchChat? {
    guard let chat = session.snapshot.chat, chat.id == thread.chatId, chat.botId == thread.bot.id else { return nil }
    return chat
  }

  var body: some View {
    let bot = session.snapshot.botFor(thread.bot.id) ?? thread.bot
    VStack(spacing: 4) {
      Conversation(chat: chat, loading: thread.chatId != nil && chat == nil, headerHeight: showNameAndRole ? 54 : 44,
                   readingHistory: $readingHistory)
        .overlay(alignment: .top) {
          Button { session.closeChat() } label: {
            ChatIdentity(bot: bot, compact: readingHistory, showLabel: showNameAndRole,
                         thinking: chat?.activity.isEmpty == false, visible: !thread.composing)
              .frame(minWidth: 44, minHeight: 44, alignment: .top)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(thread.sending)
          .accessibilityLabel("Back to \(bot.name)")
          .accessibilityHint("Open the bot, then swipe up for recent chats and header settings.")
        }
      if thread.sending && !thread.composing {
        ProgressView("Sending…").font(.caption2)
      }
      HStack(spacing: 0) {
        WatchAction(icon: thread.draft.isEmpty ? "keyboard" : "square.and.pencil",
                    label: thread.draft.isEmpty ? "Type a message" : "Edit draft") {
          thread.compose(dictation: false)
        }
        Spacer(minLength: 2)
        WatchAction(icon: "phone.fill", label: "Call \(bot.name)") {
          session.startVoice(chatId: thread.chatId)
        }
        Spacer(minLength: 2)
        WatchAction(icon: "mic.fill", label: "Dictate a message") { dictate() }
      }
      .frame(maxWidth: 168)
      .disabled(thread.sending)
    }
    .sheet(isPresented: $thread.composing) {
      MessageComposer(thread: thread)
    }
    .task {
      // Let the hosting controller become visible when dictating straight from Home.
      if thread.dictating {
        await Task.yield()
        if !Task.isCancelled { dictate() }
      }
    }
  }

  private func dictate() {
    guard session.thread === thread, !thread.sending else { return }
    thread.dictating = false
    guard let controller = WKApplication.shared().visibleInterfaceController else {
      thread.compose(dictation: false)
      return
    }
    // A nonempty result is the system input controller’s Send action. Cancel returns nil.
    controller.presentTextInputController(withSuggestions: nil, allowedInputMode: .plain) { results in
      let text = results?.first as? String
      Task { @MainActor in
        guard session.thread === thread, thread.acceptDictation(text) else { return }
        session.sendMessage(thread)
      }
    }
  }
}

/// Keep the scroll view in place while the floating identity folds into one line.
private struct ChatIdentity: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let bot: WatchBot
  let compact: Bool
  let showLabel: Bool
  let thinking: Bool
  let visible: Bool

  private var label: some View {
    let nameOnly = bot.role.isEmpty || bot.role.localizedCaseInsensitiveCompare(bot.name) == .orderedSame
    return Text(nameOnly ? bot.name : "\(bot.name) · \(bot.role)")
      .font(.caption2.weight(.semibold))
      .lineLimit(1)
      .minimumScaleFactor(0.85)
  }

  var body: some View {
    Group {
      if compact {
        HStack(spacing: 4) {
          BotkinFace(look: bot.look, size: 20)
          if showLabel { label }
        }
        .padding(.horizontal, showLabel ? 7 : 4).padding(.vertical, 3)
        .modifier(ChatGlass())
      } else {
        VStack(spacing: -2) {
          AnimatedFace(look: bot.look, size: showLabel ? 30 : 40, state: thinking ? "thinking" : "idle", visible: visible)
            .zIndex(1)
          if showLabel {
            label.padding(.horizontal, 8).padding(.vertical, 3).modifier(ChatGlass())
          }
        }
      }
    }
    .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: compact)
  }
}

private struct ChatGlass: ViewModifier {
  func body(content: Content) -> some View {
    if #available(watchOS 26.0, *) {
      content.glassEffect(.regular, in: Capsule())
    } else {
      content.background(.ultraThinMaterial, in: Capsule())
        .overlay(Capsule().strokeBorder(.white.opacity(0.18), lineWidth: 0.6))
    }
  }
}

private struct MessageComposer: View {
  @EnvironmentObject private var session: WatchSession
  @Bindable var thread: WatchThread
  @FocusState private var editing: Bool

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 6) {
          TextField("Message", text: $thread.draft)
            .focused($editing)
            .submitLabel(.send)
            .onSubmit { session.sendMessage(thread) }
            .disabled(thread.sending)
            .accessibilityLabel("Message to \(thread.bot.name)")
          if thread.tooLong {
            Text("Shorten your message to 1,500 characters.")
              .font(.caption2).foregroundStyle(.orange)
          } else if let problem = thread.problem {
            Text(problem).font(.caption2).foregroundStyle(.orange)
          }
          Button { session.sendMessage(thread) } label: {
            Label(thread.sending ? "Sending…" : "Send", systemImage: "arrow.up.circle.fill")
              .frame(maxWidth: .infinity)
          }
          .buttonStyle(.borderedProminent)
          .tint(.white)
          .foregroundStyle(.black)
          .disabled(!thread.canSend)
          if thread.text.count > 16 {
            Text(thread.text)
              .font(.footnote)
              .fixedSize(horizontal: false, vertical: true)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
        }
      }
      .navigationTitle(thread.bot.name)
    }
    .interactiveDismissDisabled(thread.sending)
    .task { editing = thread.draft.isEmpty }
  }
}

struct Conversation: View {
  @EnvironmentObject private var session: WatchSession
  let chat: WatchChat?
  let loading: Bool
  let headerHeight: CGFloat
  @Binding var readingHistory: Bool
  @State private var waiting = true

  init(chat: WatchChat?, loading: Bool, headerHeight: CGFloat = 0, readingHistory: Binding<Bool> = .constant(false)) {
    self.chat = chat
    self.loading = loading
    self.headerHeight = headerHeight
    _readingHistory = readingHistory
  }

  var body: some View {
    let tracksHeader = headerHeight > 0
    ScrollViewReader { scroll in
      ScrollView {
        LazyVStack(spacing: 5) {
          if loading {
            if !session.reachable && !session.connecting {
              Text("Phone unavailable").font(.footnote).foregroundStyle(.secondary)
            } else if waiting {
              ProgressView("Opening chat…").font(.footnote)
            } else {
              Button("Refresh") { session.refresh() }
            }
          } else if chat?.messages.isEmpty != false {
            Text("Type or dictate a message.")
              .multilineTextAlignment(.center)
              .font(.footnote)
              .foregroundStyle(.secondary)
          }
          ForEach(chat?.messages ?? []) { message in
            MessageBubble(message: message)
          }
          if let chat, !chat.activity.isEmpty {
            Text(chat.activity).font(.caption2).foregroundStyle(.secondary)
          }
          Color.clear.frame(height: 1).id("bottom")
        }
        .padding(.horizontal, 2)
        .padding(.top, headerHeight)
      }
      .defaultScrollAnchor(.bottom, for: .initialOffset)
      .onScrollGeometryChange(for: Bool.self) { geometry in
        tracksHeader && geometry.contentSize.height - geometry.visibleRect.maxY > 12
      } action: { _, reading in
        readingHistory = reading
      }
      .task(id: loading) {
        guard loading else { return }
        waiting = true
        try? await Task.sleep(for: .seconds(4))
        if !Task.isCancelled { waiting = false }
      }
      .onChange(of: chat?.messages.last?.id) { scroll.scrollTo("bottom", anchor: .bottom) }
    }
  }
}

private struct MessageBubble: View {
  let message: WatchMessage
  private var mine: Bool { message.who == "you" }

  var body: some View {
    HStack {
      if mine { Spacer(minLength: 20) }
      Text(message.text)
        .font(.footnote)
        .foregroundStyle(mine ? Color.black : Color.white)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(mine ? Color.white : Color.white.opacity(0.16), in: RoundedRectangle(cornerRadius: 14))
        .opacity(message.final ? 1 : 0.75)
      if !mine { Spacer(minLength: 16) }
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel((mine ? "You, " : "Botkin, ") + message.text)
  }
}
