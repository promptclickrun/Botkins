// Live voice in another computer's chat, from this window ("If I'm on a trusted device, everything
// should work": the owner, 2026-12-05). The window's microphone and speaker are here; the chat, the bot
// and the provider's keys are on the other computer. That computer starts the session for this device with
// the link call a phone uses (`link.voice.live`): the provider's address and a short-lived token or an SDP
// answer come back, never a key. Then this window talks to the provider itself, as it does for its own chat.
//
// What the voice hears and says is written into the chat there with `recordVoiceLine`, as a phone does:
// the person's words under their own ids, the bot's under the session's (the computer checks those belong
// to this device's session). `ask_bot`, the one tool, sends the request to the chat with its voice id and
// waits for the bot's written reply in the chat this window follows. Ending it is `link.voice.endLive`.
//
// Codex sessions are run by the computer itself, which records both speakers there; Codex isn't offered here.
import { VoiceTurns } from "./link/voice-history.mjs";

export const ASK_BOT = "ask_bot";
const MAX_REPLY = 4000;
const CUT_NOTE = " (The reply was cut here. The rest is in the chat.)";
const STILL_WORKING = "The bot is still working on it. Tell the person the answer will be in the chat.";
const NO_REPLY = "The bot finished without a written reply.";
const LOOK = "The bot needs the person to answer something first. Ask them to look at the chat and answer there, then ask again.";

/**
 * `bind()` holds the computer in use (remotehosts.mjs). `chat(chatId)` reads that computer's chat as this window
 * follows it: `{ busy, asking, messages }`. `follow(chatId)` makes sure its messages are followed. `changed(fn)`
 * calls `fn` when that computer's state changes, and gives back a way to stop.
 */
export const CODEX_HERE = "ChatGPT live voice works on the computer itself. Choose another live voice in Settings › Voice to talk from here.";

export function remoteLive({ bind, chat, follow, changed, provider = () => null, timeoutMs = 10 * 60_000, settleMs = 800 }) {
  const sessions = new Map();
  const ofSession = (id) => {
    const entry = sessions.get(String(id));
    if (!entry) throw new Error("This voice call has ended.");
    if (!entry.bound.still()) throw new Error("You switched computers, so the voice call ended.");
    return entry;
  };
  /** The bot's written reply to the request with `voiceId`, as soon as its turn is over, or a sentence for the voice. */
  function replyTo(chatId, voiceId, before) {
    return new Promise((resolve) => {
      let done = false;
      let settle = null;
      const finish = (text) => {
        if (done) return;
        done = true;
        stop();
        clearTimeout(limit);
        clearTimeout(settle);
        resolve(text);
      };
      const look = () => {
        const now = chat(chatId);
        if (!now) return;
        if (now.asking) return finish(LOOK);
        if (now.busy) return;
        const messages = now.messages ?? [];
        const heard = messages.find((m) => m.voiceId === voiceId);
        const runId = heard?.runId ?? heard?.steeredRunId;
        const after = messages.slice(before).filter((m) => m.role === "assistant" && !m.interim && (runId ? m.runId === runId : true) && String(m.text ?? "").trim());
        if (!after.length) return;
        clearTimeout(settle);
        settle = setTimeout(() => {
          const text = after.map((m) => m.text.trim()).join("\n\n");
          finish(!text ? NO_REPLY : text.length <= MAX_REPLY ? text : text.slice(0, MAX_REPLY - CUT_NOTE.length).trimEnd() + CUT_NOTE);
        }, settleMs);
      };
      const stop = changed(look);
      const limit = setTimeout(() => finish(STILL_WORKING), timeoutMs);
      look();
    });
  }
  return {
    /** The window's startLiveVoice(chatId, options), for another computer's chat. */
    async start(chatId, options = {}) {
      if (options.prepare) return undefined;
      const bound = bind();
      const now = chat(chatId);
      if (!now) throw new Error("That chat is gone.");
      if (!now.botId) throw new Error("That chat's bot is gone.");
      if (provider(now.botId) === "codex") throw new Error(CODEX_HERE);
      follow(chatId);
      const session = await bound.call("link.voice.live", [{ chatId, botId: now.botId, ...(typeof options.sdp === "string" && options.sdp && { sdp: options.sdp }) }]);
      if (!session?.id) throw new Error("Live voice didn't start. Try again.");
      sessions.set(session.id, { bound, chatId, turns: new VoiceTurns(session.id), lanes: {} });
      return session;
    },
    /** The window's liveVoiceTranscript: a line of the person's or the voice's, written into the chat there. */
    async transcript(sessionId, text, final, { role = "user", item, replace, started } = {}) {
      const entry = ofSession(sessionId);
      if (typeof text !== "string" || typeof final !== "boolean" || !["user", "assistant"].includes(role)) return;
      const lane = (entry.lanes[role] ??= { number: 1, partial: new Map(), finished: new Set() });
      const named = typeof item === "string" && item.length > 0 && item.length <= 128;
      const key = named ? "item-" + item : String(lane.number);
      if (lane.finished.has(key) && !(role === "assistant" && final && replace)) return;
      if (started) {
        if (role === "user") entry.turns.start(key);
        else entry.turns.output(key);
        if (!text) return;
      }
      const previous = lane.partial.get(key) ?? "";
      const words = (final ? text || previous : replace ? text : previous + text).slice(0, 32000);
      if (!words.trim()) return;
      if (final) {
        lane.partial.delete(key);
        if (named) lane.finished.add(key);
        else lane.number++;
      } else lane.partial.set(key, words);
      if (role === "user") return entry.bound.call("recordVoiceLine", [entry.chatId, entry.turns.input(key), words, final]);
      const { afterVoiceId } = entry.turns.output(key);
      if (final) entry.turns.finishOutput(key);
      return entry.bound.call("recordVoiceLine", [entry.chatId, sessionId + ":assistant-" + key, words, final, { role: "assistant", sessionId, ...(afterVoiceId && { afterVoiceId }) }]);
    },
    /** The window's liveVoiceTool: `ask_bot` sends the request to the chat there and waits for the bot's reply. */
    async tool(sessionId, name, args) {
      const entry = ofSession(sessionId);
      if (name !== ASK_BOT) throw new Error("The voice asked for a tool it doesn't have.");
      const request = String(args?.request ?? args?.message ?? "").trim().slice(0, 32000);
      if (!request) return "The request was empty.";
      const voiceId = entry.turns.claim();
      const before = chat(entry.chatId)?.messages?.length ?? 0;
      try {
        await entry.bound.call("send", [entry.chatId, request, { voiceId, delivery: "steer" }]);
      } catch (error) {
        return "The message didn't reach the bot: " + (error?.message || "the computer didn't answer.");
      }
      return replyTo(entry.chatId, voiceId, before);
    },
    /** The window's endLiveVoice. An empty id ends every call this window started. */
    async end(sessionId) {
      const ids = sessionId ? [String(sessionId)] : [...sessions.keys()];
      for (const id of ids) {
        const entry = sessions.get(id);
        sessions.delete(id);
        if (entry?.bound.still()) await entry.bound.call("link.voice.endLive", [id]).catch(() => {});
      }
    },
    has: (sessionId) => sessions.has(String(sessionId)),
  };
}
