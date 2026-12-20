import SwiftUI
import WatchKit

struct ChatPage: View {
  @EnvironmentObject private var session: WatchSession
  @Bindable var thread: WatchThread

  private var chat: WatchChat? {
    guard let chat = session.snapshot.chat, chat.id == thread.chatId, chat.botId == thread.bot.id else { return nil }
    return chat
  }

  var body: some View {
    let bot = session.snapshot.botFor(thread.bot.id) ?? thread.bot
    VStack(spacing: 4) {
      Conversation(chat: chat, loading: thread.chatId != nil && chat == nil)
      HStack(spacing: 0) {
        WatchAction(icon: thread.draft.isEmpty ? "keyboard" : "square.and.pencil",
                    label: thread.draft.isEmpty ? "Type a message" : "Edit draft") {
          thread.compose(dictation: false)
        }
        Spacer(minLength: 2)
        Button { session.closeChat() } label: {
          AnimatedFace(look: bot.look, size: 42, state: chat?.activity.isEmpty == false ? "thinking" : "idle",
                       visible: !thread.composing)
            .frame(width: 44, height: 44)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Back to \(bot.name)")
        Spacer(minLength: 2)
        WatchAction(icon: "mic.fill", label: "Dictate a message") { dictate() }
      }
      .frame(maxWidth: 168)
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
    thread.dictating = false
    guard let controller = WKApplication.shared().visibleInterfaceController else {
      thread.compose(dictation: false)
      return
    }
    // nil suggestions asks watchOS for dictation. The system controls available languages
    // and input modes. Always show the transcript for review before sending.
    controller.presentTextInputController(withSuggestions: nil, allowedInputMode: .plain) { results in
      guard let text = (results?.first as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return }
      Task { @MainActor in
        thread.draft = thread.draft.isEmpty ? text : thread.draft + " " + text
        thread.compose(dictation: false)
      }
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
  @State private var waiting = true

  var body: some View {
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
      }
      .defaultScrollAnchor(.bottom, for: .initialOffset)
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
