// The card for all Botkins ("activity-all-v1"; docs/live-cards.md), on the Lock Screen and in the
// Dynamic Island. One active chat has room for an update. Several share the space as rows.
// A request takes priority. Finished chats return when the last active chat ends.
//
// The words come from the sealed part (Sealed.swift). A Botkin's name and look come from the card,
// else from the widgets' snapshot (Snapshot.swift), which the app keeps on this phone.
import ActivityKit
import SwiftUI
import WidgetKit

typealias CardChat = BotkinActivityAttributes.ContentState.Chat

/// A name a person would recognize: not empty, and not the placeholder a new chat starts with.
func named(_ text: String?) -> String? {
  guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
  return ["chat", "new chat"].contains(text.lowercased()) ? nil : text
}

extension CardModel {
  /// A row's Botkin: its look on the card, else the snapshot's, else none (a plain face).
  func look(_ chat: CardChat) -> Look? {
    if let head = chat.head, !head.isEmpty { return Look(head: head, palette: chat.palette ?? "original", eyes: chat.eyes ?? "oval", colors: chat.colors ?? []) }
    if let bot = snapshotBot(chat.bot) { return Look(head: bot.head, palette: bot.palette, eyes: bot.eyes, colors: bot.colors ?? []) }
    return nil
  }

  /// A row's Botkin's name: sealed on the card, else plain on the card, else the snapshot's.
  func botName(_ chat: CardChat) -> String? { named(words(chat)?.b) ?? named(chat.name) ?? named(snapshotBot(chat.bot)?.name) }

  /// A row's title, as the chat list names the chat: the sealed one (the chat's, else its task's,
  /// else its Botkin's name), else its Botkin's name, else "Botkins". Never "Chat" or "New chat"
  /// (link-host/cards.mjs, rowTitle). A chat's title is only ever read from the sealed part: with
  /// previews off nothing is sealed, and the Lock Screen must not show it from the snapshot either.
  func title(_ chat: CardChat) -> String {
    named(words(chat)?.t) ?? botName(chat) ?? "Botkins"
  }

  // The counts are the whole card's (the chats in `more` too), from the computer. An older one
  // sends none: then the rows on show are counted.
  private var shownWorking: [CardChat] { chats.filter { $0.phase == "working" || $0.phase == "thinking" } }
  var needYou: Int { state.asking ?? chats.filter { $0.phase == "needs-you" }.count }
  var atWork: Int { state.working ?? shownWorking.count }
  var allEnded: Bool { !chats.isEmpty && chats.allSatisfy { $0.phase == "done" || $0.phase == "failed" } && atWork == 0 && needYou == 0 }
  var stopped: Int { state.stopped ?? chats.filter { $0.phase == "failed" }.count }

  var feedChats: [CardChat] {
    if let first, first.phase == "needs-you" { return [first] }
    let active = shownWorking
    return active.isEmpty ? chats : active
  }

  /// `more` can contain both active and finished chats. Count them separately.
  var feedNote: String {
    if stale && !allEnded { return "Out of date" }
    let more = state.more ?? 0
    if needYou > 0 { return atWork > 0 ? "\(atWork) still working" : "" }
    if allEnded || state.working == nil { return more > 0 ? "+\(more) more" : "" }
    let hidden = atWork - shownWorking.count
    if hidden > 0 { return "+\(hidden) more" }
    let finished = chats.count + more - atWork - stopped
    if stopped > 0 { return "\(stopped) stopped" }
    return finished > 0 ? "\(finished) finished" : ""
  }

  func feedTitle(_ chat: CardChat) -> String {
    if words(chat) != nil { return title(chat) }
    switch chat.phase {
    case "done": return "Chat finished"
    case "failed": return "Chat stopped"
    default: return atWork == 1 ? "1 chat in progress" : botName(chat) ?? "Botkins"
    }
  }

  /// A row's status line: what the chat is doing, or how it ended (the Botkin's name has its own place).
  func feedLine(_ chat: CardChat) -> String {
    if stale && !allEnded { return "Open Botkins for the latest" }
    guard let words = words(chat) else {
      let hint = state.previewsOff == true ? "Previews off" : "Open Botkins for details"
      return chat.steps > 0 ? steps(chat) + " · " + hint : hint
    }
    if chat.phase == "done" || chat.phase == "failed" {
      return words.r ?? (chat.steps > 0 ? steps(chat) : "Open chat")
    }
    return words.l
  }

  func feedSubtitle(_ chat: CardChat) -> String {
    guard let name = botName(chat), words(chat) != nil || name != feedTitle(chat) else { return feedLine(chat) }
    return name + " · " + feedLine(chat)
  }
}

/// A row's Botkin, with an amber ring when its chat needs the person.
struct FeedFace: View {
  let model: CardModel
  let chat: CardChat
  let size: CGFloat

  var body: some View {
    // The computer sends every row's look; an older one may not, and then the snapshot's is used.
    let look = model.look(chat) ?? Look(head: "", palette: "original", eyes: "oval")
    return BotkinFace(look: look, expression: expression(chat.phase, own: look.eyes), size: size)
      .overlay {
        if chat.phase == "needs-you" { Circle().stroke(Tone.amber, lineWidth: 2).padding(-2) }
      }
  }
}

/// The right end of a row: a running count, or a colored word for a chat that needs you, ended or stopped.
struct FeedStatus: View {
  let model: CardModel
  let chat: CardChat
  var compact = false

  var body: some View {
    switch chat.phase {
    case "needs-you": chip("Your call", Tone.amber, symbol: nil)
    case "done": chip("Done", Tone.ok, symbol: "checkmark")
    case "failed": chip(model.label(chat), Tone.bad, symbol: nil)
    default: Running(since: chat.startedAt).font(.system(size: 13)).foregroundStyle(Tone.muted).frame(maxWidth: 52, alignment: .trailing)
    }
  }

  private func chip(_ words: String, _ tint: Color, symbol: String?) -> some View {
    HStack(spacing: 3) {
      if let symbol { Image(systemName: symbol).font(.system(size: 9, weight: .heavy)) }
      Text(words).lineLimit(1)
    }
    .font(.system(size: 11.5, weight: .bold))
    .foregroundStyle(tint)
    .padding(.horizontal, 8)
    .frame(height: compact ? 16 : 20)
    .background(Capsule().fill(tint.opacity(0.18)))
  }
}

/// One working chat, even when several earlier turns are still on the card.
struct FeedFocus: View {
  let model: CardModel
  let chat: CardChat
  let compact: Bool

  var body: some View {
    HStack(alignment: .top, spacing: compact ? 8 : 12) {
      FeedFace(model: model, chat: chat, size: compact ? 26 : 38)
      VStack(alignment: .leading, spacing: compact ? 2 : 4) {
        HStack(spacing: 5) {
          Text(model.botName(chat) ?? "Botkins").fontWeight(.semibold)
          if let duration = tookWords(chat.startedAt, chat.finishedAt) {
            Text("· " + duration)
          } else if !model.allEnded && !model.stale {
            Text("·")
            Running(since: chat.startedAt, alignment: .leading).frame(width: 60)
          }
          Spacer(minLength: 0)
          if model.allEnded {
            FeedStatus(model: model, chat: chat)
          } else if !model.feedNote.isEmpty {
            if model.stopped > 0 || model.stale {
              Text(model.feedNote).foregroundStyle(model.stale ? Tone.muted : Tone.bad)
            } else {
              Label(model.feedNote, systemImage: "checkmark").foregroundStyle(Tone.ok)
            }
          }
        }
        .font(.system(size: compact ? 12 : 13.5))
        .foregroundStyle(Tone.muted)
        .lineLimit(1)
        Text(model.feedTitle(chat)).font(.system(size: compact ? 15 : 18, weight: .semibold)).lineLimit(compact ? 1 : 2)
        Text(model.feedLine(chat)).font(.system(size: compact ? 13 : 15)).foregroundStyle(Color.white.opacity(0.82)).lineLimit(2)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .accessibilityElement(children: .combine)
  }
}

/// Keep the full width under the timer available for the update.
struct FeedRow: View {
  let model: CardModel
  let chat: CardChat
  let compact: Bool
  let note: String

  var body: some View {
    let title = model.feedTitle(chat)
    HStack(spacing: compact ? 8 : 10) {
      FeedFace(model: model, chat: chat, size: compact ? 20 : 28)
      VStack(alignment: .leading, spacing: 1) {
        HStack(spacing: 6) {
          Text(title).font(.system(size: compact ? 13 : 15, weight: .semibold)).foregroundStyle(Color.white)
          Spacer(minLength: 0)
          if !model.stale || model.allEnded {
            FeedStatus(model: model, chat: chat, compact: compact).fixedSize()
          }
        }
        HStack(spacing: 5) {
          Text(model.feedSubtitle(chat))
          if !note.isEmpty {
            Spacer(minLength: 0)
            Text(note).layoutPriority(1)
          }
        }
        .font(.system(size: compact ? 11 : 13))
        .foregroundStyle(Tone.muted)
      }
      .lineLimit(1)
    }
    .frame(minHeight: compact ? 32 : 44)
    .accessibilityElement(children: .combine)
  }
}

/// The chat that needs the person, opened up: its Botkin and title, what it asks, and the buttons.
struct FeedAsk: View {
  let model: CardModel
  let chat: CardChat

  private var status: String {
    if model.words(chat) != nil { return model.feedSubtitle(chat) }
    if model.needYou > 1 { return "\(model.needYou) need you" }
    return (model.botName(chat) ?? "Botkins") + " needs you"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        FeedFace(model: model, chat: chat, size: 30)
        VStack(alignment: .leading, spacing: 2) {
          if model.words(chat) != nil {
            Text(model.title(chat)).font(.system(size: 16, weight: .semibold))
          }
          HStack {
            Text(status).layoutPriority(1)
            Spacer(minLength: 4)
            Text(model.needYou > 1 && model.words(chat) != nil ? "\(model.needYou) need you" : model.feedNote)
          }
          .font(.system(size: 13, weight: .medium)).foregroundStyle(Tone.amber)
        }
        .lineLimit(1)
      }
      AskBlock(model: model, chat: chat)
    }
  }
}

/// Shared by the Lock Screen and the expanded island. A single chat uses the activity's widgetURL.
struct FeedBody: View {
  let model: CardModel
  var island = false

  var body: some View {
    let rows = model.feedChats
    if let first = rows.first {
      if first.phase == "needs-you" {
        FeedAsk(model: model, chat: first)
      } else if rows.count == 1 && (model.atWork == 1 || model.others == 0) {
        FeedFocus(model: model, chat: first, compact: island)
      } else {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(rows, id: \.id) { chat in
            Link(destination: Links.chat(chat.id, host: model.host)) {
              FeedRow(model: model, chat: chat, compact: island, note: chat.id == rows.last?.id ? model.feedNote : "")
            }
          }
        }
      }
    } else {
      Text("Open Botkins").font(.headline)
    }
  }
}

// ── The Lock Screen ─────────────────────────────────────────────────────────────────────────

struct FeedLock: View {
  let model: CardModel

  var body: some View {
    FeedBody(model: model)
      .padding(.horizontal, 16)
      .padding(.vertical, model.atWork == 1 && model.needYou == 0 ? 18 : 12)
      .environment(\.colorScheme, .dark)
  }
}

@available(iOS 18.0, *)
struct FeedAdaptive: View {
  @Environment(\.activityFamily) private var family
  let model: CardModel

  var body: some View {
    if family == .small {
      FeedSmall(model: model)
    } else {
      FeedLock(model: model)
    }
  }
}

/// A one-chat summary for CarPlay and the Watch Smart Stack (the same payload): the top chat's
/// title, its Botkin and what it is doing. The detailed FeedLock remains on iPhone.
struct FeedSmall: View {
  let model: CardModel

  var body: some View {
    if let chat = model.first {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 10) {
          FeedFace(model: model, chat: chat, size: 38)
          summary(chat).fixedSize(horizontal: true, vertical: false)
          Spacer(minLength: 4)
          FeedStatus(model: model, chat: chat)
        }.padding(.horizontal, 14)
        HStack(spacing: 6) {
          FeedFace(model: model, chat: chat, size: 26)
          summary(chat).fixedSize(horizontal: true, vertical: false)
        }.padding(.horizontal, 6)
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 5) {
            FeedFace(model: model, chat: chat, size: 18)
            title(chat)
          }
          subtitle(chat).minimumScaleFactor(0.85)
        }.padding(.horizontal, 6)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.vertical, 12)
      .environment(\.colorScheme, .dark)
    } else {
      Text("Open Botkins").font(.system(size: 15, weight: .semibold)).padding(14)
    }
  }

  private func summary(_ chat: CardChat) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      title(chat)
      subtitle(chat)
    }
  }

  private func title(_ chat: CardChat) -> some View {
    Text(model.feedTitle(chat)).font(.system(size: 15, weight: .semibold)).lineLimit(1)
  }

  private func subtitle(_ chat: CardChat) -> some View {
    Text(model.feedSubtitle(chat)).font(.system(size: 12.5)).foregroundStyle(chat.phase == "needs-you" ? Tone.amber : Tone.muted).lineLimit(1)
  }
}

// ── The Dynamic Island ──────────────────────────────────────────────────────────────────────

/// The compact island's right side: a word when a chat needs you, a check when all ended, else how many are at work or the time.
struct FeedCompact: View {
  let model: CardModel

  var body: some View {
    if model.needYou > 0 {
      Text("Your call").font(.system(size: 13, weight: .semibold)).foregroundStyle(Tone.amber).lineLimit(1)
    } else if model.allEnded {
      Image(systemName: model.stopped > 0 ? "exclamationmark.triangle.fill" : "checkmark.circle.fill").foregroundStyle(model.stopped > 0 ? Tone.bad : Tone.ok)
    } else if model.atWork > 1 {
      Text("\(model.atWork)").font(.system(size: 13, weight: .bold)).monospacedDigit().frame(minWidth: 22, minHeight: 22).background(Capsule().fill(Tone.pill))
    } else if let first = model.first {
      Running(since: first.startedAt).font(.system(size: 14, weight: .semibold)).frame(maxWidth: 46)
    }
  }
}

func feedIsland(_ context: ActivityViewContext<BotkinActivityAttributes>) -> DynamicIsland {
  let model = CardModel(context)
  return DynamicIsland {
    DynamicIslandExpandedRegion(.bottom) {
      FeedBody(model: model, island: true)
      .padding(.horizontal, 4)
      .environment(\.colorScheme, .dark)
    }
  } compactLeading: {
    if let first = model.first { FeedFace(model: model, chat: first, size: 24) }
  } compactTrailing: {
    FeedCompact(model: model)
  } minimal: {
    if let first = model.first { FeedFace(model: model, chat: first, size: 22) }
  }
  .widgetURL(model.first.map { Links.chat($0.id, host: model.host) })
  .keylineTint(model.needYou > 0 ? Tone.amber : Color.white.opacity(0.4))
}
