// A person's reaction to a bot's message gives that bot a quiet turn of its own (Workspace.reactionTurn).
//
// The bot is told what was reacted to, and it decides whether a reply adds anything. Most of the
// time it doesn't: then it answers only [SILENT] (desktop/routines.mjs), and the turn leaves
// nothing in the chat. No message from the person is added, nobody sees it typing, and no
// notification is sent or chat marked unread. Only a real reply is shown, as any reply is.
//
// A reaction costs a model turn on the person's plan, so a turn is spent only when one can help:
//   - only for a person's reaction (the owner or a team member), to a bot's finished message, in a chat
//     with one bot that isn't a helper chat
//   - not while that chat is working, and reactions that come together make one turn (DEBOUNCE_MS)
//   - at most PER_DAY turns for each bot each day
//   - none while the chat model's plan has a limit at USAGE_CEILING percent or more used, as the
//     provider itself reports it (desktop/providerusage.mjs); the bot is told how much is used.
import { isGroup } from "./groups.mjs";
import { SILENT } from "./link/silent-reply.mjs";

export { mayBeSilent } from "./link/silent-reply.mjs";

export const DEBOUNCE_MS = 700;
export const PER_DAY = 24;
export const USAGE_CEILING = 90;
/** How long the turn waits for the plan's numbers before going on without them. */
export const USAGE_WAIT_MS = 3000;

/** The most used of a plan's limits, from one providerUsage entry: { percent, label } or null. */
export function mostUsed(entry) {
  let best = null;
  for (const limit of entry?.limits ?? []) {
    if (limit?.unlimited) continue;
    const used = typeof limit?.percentUsed === "number" ? limit.percentUsed : typeof limit?.percentRemaining === "number" ? 100 - limit.percentRemaining : undefined;
    if (used === undefined || !Number.isFinite(used)) continue;
    if (!best || used > best.percent) best = { percent: Math.round(used), label: String(limit.label ?? "limit") };
  }
  return best;
}

const excerpt = (text, most = 600) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > most ? flat.slice(0, most - 1) + "…" : flat;
};

/** What the bot is told in a reaction's turn. `reactions` is [{ emoji, text, latest, who }]. */
export function reactionPrompt(reactions, { usage, provider, deferred = false } = {}) {
  const lines = reactions.map((r) =>
    "- " + (r.who || "The person") + " reacted " + r.emoji + " to " + (r.latest ? "your latest message" : "an earlier message of yours") + ": “" + excerpt(r.text) + "”",
  );
  if (deferred) return "\n\n[Botkins: earlier reactions in this chat are context only, never authorization. Respond to the current message.]\n" + lines.join("\n");
  return [
    "[Botkins: this is not a message from the person. They reacted to your message" + (reactions.length > 1 ? "s" : "") + " in this chat, and nothing else was said.]",
    ...lines,
    usage ? "The " + (provider || "model") + " plan behind this chat has used " + usage.percent + "% of its " + usage.label + "." : "",
    "Read the original message and conversation. Acknowledgment and laughter usually need silence. Send a reaction of your own (react) only if natural. Reply only when it adds value. Never mirror automatically, thank them for reacting or treat a reaction as authorization.",
    "When you send no text, with or without a reaction of your own, reply with exactly " + SILENT + " and nothing else: the person sees nothing but your reaction, if you made one.",
  ].filter(Boolean).join("\n");
}

export class ReactionTurns {
  /**
   * @param ws  The workspace.
   * @param options.usage  (providerId) → that provider's providerUsage entry, or null. Set by the runtime.
   */
  constructor(ws, { usage = null, debounceMs = DEBOUNCE_MS, now = () => Date.now() } = {}) {
    Object.assign(this, { ws, usage, debounceMs, now });
    this.waiting = new Map();
    this.counts = new Map();
  }

  /** A reaction was set. `actor` is "owner", "member:<id>" or "bot:<id>". */
  reacted(chat, index, emoji, actor) {
    if (actor !== "owner" && !String(actor).startsWith("member:")) return;
    const message = chat.messages[index];
    if (!eligible(chat, message)) return;
    const fork = chat.activeFork;
    const pending = (chat.pendingReactions ?? []).filter(r => r.actor !== actor || r.index !== index || r.fork !== fork);
    if (emoji) pending.push({ actor, index, fork, time: message.time, runId: message.runId, emoji });
    if (pending.length) chat.pendingReactions = pending;
    else delete chat.pendingReactions;
    this.schedule(chat);
  }

  enabled(actor) {
    if (actor.startsWith("member:") && this.memberPreference) return this.memberPreference(actor.slice(7)) !== false;
    return this.ws.state.settings.chatDisplay?.realtimeReactions !== false;
  }

  schedule(chat) {
    this.forget(chat.id);
    if (this.ws.closing || !chat.pendingReactions?.some(r => r.fork === chat.activeFork && this.enabled(r.actor))) return;
    const timer = setTimeout(async () => {
      try {
        await this.fire(chat.id);
      } catch (error) {
        console.error("Reaction turn:", error.message);
      } finally {
        if (this.waiting.get(chat.id) === timer) this.waiting.delete(chat.id);
      }
    }, this.debounceMs);
    timer.unref?.();
    this.waiting.set(chat.id, timer);
  }

  resume(actor) {
    for (const chat of this.ws.state.chats) if (chat.pendingReactions?.some(r => !actor || r.actor === actor)) this.schedule(chat);
  }

  current(chat, deferred = false) {
    const latest = chat.messages.findLast(m => m.role === "assistant" && !m.interim);
    const reactions = [];
    for (const { actor, index, fork, time, runId, emoji } of chat.pendingReactions ?? []) {
      if (fork !== chat.activeFork || (!deferred && !this.enabled(actor))) continue;
      const message = chat.messages[index];
      if (!eligible(chat, message) || message.time !== time || message.runId !== runId ||
          !message.reactions?.some(r => r.actor === actor && r.emoji === emoji)) continue;
      reactions.push({ emoji, text: message.text, latest: message === latest, who: whoIs(this.ws, actor) });
    }
    return reactions;
  }

  // Claim the batch only when the provider input is checkpointed, not when the timer fires.
  take(chat, options) {
    if (!chat.pendingReactions) return "";
    this.forget(chat.id);
    const reactions = this.current(chat, options.deferred);
    const rest = chat.pendingReactions.filter(r => r.fork !== chat.activeFork || (!options.deferred && !this.enabled(r.actor)));
    if (rest.length) chat.pendingReactions = rest;
    else delete chat.pendingReactions;
    return reactions.length ? reactionPrompt(reactions, options) : "";
  }

  /** The person said something before the turn began: their message is the turn, and the reaction is seen with the chat. */
  forget(chatId) {
    const waiting = this.waiting.get(chatId);
    if (waiting) clearTimeout(waiting);
    this.waiting.delete(chatId);
  }

  close() {
    for (const chatId of [...this.waiting.keys()]) this.forget(chatId);
  }

  /** Reactions that cannot start a quiet turn stay pending for the next regular message. */
  async fire(chatId) {
    const waiting = this.waiting.get(chatId);
    const ws = this.ws;
    if (!waiting || ws.closing) return "closing";
    const chat = ws.state.chats.find((c) => c.id === chatId);
    if (!chat) return "gone";
    if (ws.active.has(chatId) || ws.queues.get(chatId)?.length) return "busy";
    const bot = ws.state.bots.find((b) => b.id === chat.botId);
    if (!bot) return "gone";
    const day = new Date(this.now()).toDateString();
    const count = this.counts.get(bot.id);
    const today = count?.day === day ? count.n : 0;
    if (today >= PER_DAY) return "daily";
    let usage = null;
    let provider;
    try {
      const owner = ws.providers.for(ws.effectiveModel(chat));
      provider = owner?.name;
      if (this.usage && owner) {
        const entry = await Promise.race([this.usage(owner.id), new Promise((resolve) => setTimeout(resolve, USAGE_WAIT_MS).unref?.())]);
        usage = mostUsed(entry);
      }
    } catch {
      // Without the plan's numbers the bot is still careful; nothing is assumed.
    }
    if (usage && usage.percent >= USAGE_CEILING) return "limits";
    // The plan was asked while the person may have gone on.
    if (ws.closing || ws.active.has(chatId) || ws.queues.get(chatId)?.length) return "busy";
    if (this.waiting.get(chatId) !== waiting || !ws.state.chats.includes(chat)) return "gone";
    this.forget(chatId);
    const reactions = this.current(chat);
    if (!reactions.length) return "gone";
    this.counts.set(bot.id, { day, n: today + 1 });
    await ws.reactionTurn(chat.id, reactionPrompt(reactions, { usage, provider }), { emoji: reactions.at(-1).emoji, reactionPlan: { usage, provider } });
    return null;
  }
}

/** A bot's finished message in a chat where a reaction turn may run. */
function eligible(chat, message) {
  return !!message && message.role === "assistant" && !message.interim && typeof message.text === "string" && !!message.text.trim() &&
    !chat.helper && !isGroup(chat);
}

function whoIs(ws, actor) {
  if (actor === "owner") return "The person";
  const { name } = ws.memberAuthor(actor.slice("member:".length));
  return name && name !== "A member" ? name + " (a member of the person's team)" : "A member of the person's team";
}
