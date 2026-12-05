// Live voice in another computer's chat, from this window ("If I'm on a trusted device, everything
// should work": the owner, 2026-12-05). The microphone and speaker are here; the chat, the bot and the
// provider's keys are on the other computer.
//
// Each call is bound, from its first step to its last, to one computer and one session with it
// (RemoteHosts.bind: that host and that link client), one chat and one voice session id:
//   - every send goes to that computer only, and stops once the window moved to another one;
//   - what `ask_bot` reads is that computer's chat only, as that same client last sent it, and only the
//     reply to that request, found by the message's voice id and its run, never by position or by "the
//     newest bot text". With no correlated reply there is no answer, and the voice says so;
//   - a switch, the end of the call or a new call ends it here: its waits, timers and listeners stop,
//     the window is told to close its microphone and connection, and the other computer is told to end it.
//
// Where the audio goes is checked here too (live-endpoints.mjs): the session's provider, kind and every
// address must be that provider's, and a WebRTC offer goes from this computer to the provider's own TLS
// address with the short-lived secret the other computer minted. The other computer never sees the offer.
// Codex sessions run inside the other computer, so they aren't offered here.
import { VoiceTurns } from "./link/voice-history.mjs";
import { checkSession, exchangeOffer } from "./live-endpoints.mjs";

export const ASK_BOT = "ask_bot";
const MAX_REPLY = 4000;
const CUT_NOTE = " (The reply was cut here. The rest is in the chat.)";
const STILL_WORKING = "The bot is still working on it. Tell the person the answer will be in the chat.";
const NO_REPLY = "The bot finished without a written reply.";
const LOOK = "The bot needs the person to answer something first. Ask them to look at the chat and answer there, then ask again.";
export const SWITCHED = "You switched computers, so the voice call ended.";
export const CODEX_HERE = "ChatGPT live voice works on the computer itself. Choose another live voice in Settings › Voice to talk from here.";
export const NEEDS_UPDATE = (name) => "Update " + name + " to talk with its bots from here.";

/**
 * `bind()` holds the computer in use (remotehosts.mjs): `{ hostId, name, still(), call(method, args), chat(chatId),
 * follow(chatId), onChange(fn), capabilities, liveProvider(botId) }`, every one about that computer and that client
 * only. `ended(sessionId, reason)` tells the window to close the call's microphone and connection.
 */
export function remoteLive({ bind, ended = () => {}, fetch: fetchImpl = globalThis.fetch, timeoutMs = 10 * 60_000, settleMs = 800 }) {
  const calls = new Map();

  /** One call, from start to end. */
  function open(bound, chatId) {
    const call = { bound, chatId, id: null, turns: null, lanes: {}, done: false, cleanups: new Set(), offers: new Set() };
    // A switch away from that computer ends the call, whatever it is doing.
    const stopWatch = bound.onChange(() => {
      if (!bound.still()) close(call, SWITCHED);
    });
    call.cleanups.add(stopWatch);
    return call;
  }
  function close(call, reason) {
    if (call.done) return;
    call.done = true;
    if (call.id) calls.delete(call.id);
    for (const cleanup of call.cleanups) {
      try {
        cleanup();
      } catch {}
    }
    call.cleanups.clear();
    if (call.id && call.bound.still()) void Promise.resolve(call.bound.call("link.voice.endLive", [call.id])).catch(() => {});
    if (call.id && reason) ended(call.id, reason);
  }
  const live = (call) => !call.done && call.bound.still();
  const ofSession = (id) => {
    const call = calls.get(String(id));
    if (!call || !live(call)) throw new Error(call ? SWITCHED : "This voice call has ended.");
    return call;
  };

  /**
   * The written reply to the request with `voiceId`: the bot's messages of the run that request started (or was steered
   * into), once that run is over. Found by ids in the chat that bound client follows; position and page length play no part.
   */
  function replyTo(call, voiceId) {
    return new Promise((resolve) => {
      let settle = null;
      let answered = false;
      // The one way out: every wait, timer and listener of this request stops, and it answers once.
      const finish = (text) => {
        if (answered) return;
        answered = true;
        offChange();
        clearTimeout(limit);
        clearTimeout(settle);
        call.cleanups.delete(cancel);
        resolve(text);
      };
      // The call ended (a switch, End, a new call): this request answers with why.
      const cancel = () => finish(SWITCHED);
      const look = () => {
        if (!live(call)) return finish(SWITCHED);
        const now = call.bound.chat(call.chatId);
        if (!now) return;
        const messages = now.messages ?? [];
        const heard = messages.find((m) => m.voiceId === voiceId && m.role === "user");
        const runId = heard?.runId ?? heard?.steeredRunId;
        if (!runId) return;
        if (now.asking) return finish(LOOK);
        if (now.running.includes(runId)) return;
        const reply = messages.filter((m) => m.role === "assistant" && !m.interim && m.runId === runId && String(m.text ?? "").trim());
        if (!reply.length) return;
        clearTimeout(settle);
        settle = setTimeout(() => {
          if (!live(call)) return finish(SWITCHED);
          const text = reply.map((m) => m.text.trim()).join("\n\n");
          finish(text.length <= MAX_REPLY ? text : text.slice(0, MAX_REPLY - CUT_NOTE.length).trimEnd() + CUT_NOTE);
        }, settleMs);
      };
      const offChange = call.bound.onChange(look);
      const limit = setTimeout(() => finish(STILL_WORKING), timeoutMs);
      call.cleanups.add(cancel);
      look();
    });
  }

  return {
    /** The window's startLiveVoice(chatId, options) for another computer's chat. */
    async start(chatId, options = {}) {
      if (options.prepare) return undefined;
      const bound = bind();
      if (!bound.capabilities.includes("live-endpoint-v1")) throw new Error(NEEDS_UPDATE(bound.name));
      const now = bound.chat(chatId);
      if (!now) throw new Error("That chat is gone.");
      if (!now.botId) throw new Error("That chat's bot is gone.");
      if (bound.liveProvider(now.botId) === "codex") throw new Error(CODEX_HERE);
      // One call at a time from this window: a new one ends the one before.
      for (const other of calls.values()) close(other, "A new voice call started.");
      const call = open(bound, chatId);
      try {
        bound.follow(chatId);
        // The offer never goes to the other computer: it asks for a socket session (a short-lived secret), and this
        // computer makes the call with the provider itself.
        const session = await bound.call("link.voice.live", [{ chatId, botId: now.botId }]);
        if (!live(call)) {
          if (session?.id && bound.still()) void Promise.resolve(bound.call("link.voice.endLive", [session.id])).catch(() => {});
          throw new Error(SWITCHED);
        }
        if (!session?.id) throw new Error("Live voice didn't start. Try again.");
        call.id = String(session.id);
        call.turns = new VoiceTurns(call.id);
        calls.set(call.id, call);
        const webrtc = typeof options.sdp === "string" && options.sdp.length > 0;
        checkSession(session, { webrtc });
        if (!webrtc) return { ...session };
        const answered = await exchangeOffer(session, options.sdp, fetchImpl);
        if (!live(call)) throw new Error(SWITCHED);
        return answered;
      } catch (error) {
        close(call);
        throw error;
      }
    },
    /** The window's liveVoiceTranscript: a line of the person's or the voice's, written into that chat there. */
    async transcript(sessionId, text, final, { role = "user", item, replace, started } = {}) {
      const call = ofSession(sessionId);
      if (typeof text !== "string" || typeof final !== "boolean" || !["user", "assistant"].includes(role)) return;
      const lane = (call.lanes[role] ??= { number: 1, partial: new Map(), finished: new Set() });
      const named = typeof item === "string" && item.length > 0 && item.length <= 128;
      const key = named ? "item-" + item : String(lane.number);
      if (lane.finished.has(key) && !(role === "assistant" && final && replace)) return;
      if (started) {
        if (role === "user") call.turns.start(key);
        else call.turns.output(key);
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
      if (role === "user") return call.bound.call("recordVoiceLine", [call.chatId, call.turns.input(key), words, final]);
      const { afterVoiceId } = call.turns.output(key);
      if (final) call.turns.finishOutput(key);
      return call.bound.call("recordVoiceLine", [call.chatId, call.id + ":assistant-" + key, words, final, { role: "assistant", sessionId: call.id, ...(afterVoiceId && { afterVoiceId }) }]);
    },
    /** The window's liveVoiceTool: `ask_bot` sends the request to that chat there and waits for the reply to it. */
    async tool(sessionId, name, args) {
      const call = ofSession(sessionId);
      if (name !== ASK_BOT) throw new Error("The voice asked for a tool it doesn't have.");
      const request = String(args?.request ?? args?.message ?? "").trim().slice(0, 32000);
      if (!request) return "The request was empty.";
      const voiceId = call.turns.claim();
      try {
        await call.bound.call("send", [call.chatId, request, { voiceId, delivery: "steer" }]);
      } catch (error) {
        return live(call) ? "The message didn't reach the bot: " + (error?.message || "the computer didn't answer.") : SWITCHED;
      }
      return replyTo(call, voiceId);
    },
    /** The window's endLiveVoice. An empty id ends every call this window started. */
    async end(sessionId) {
      const ids = sessionId ? [String(sessionId)] : [...calls.keys()];
      for (const id of ids) {
        const call = calls.get(id);
        if (call) close(call);
      }
    },
    has: (sessionId) => calls.has(String(sessionId)),
    /** How many calls are open (tests). */
    open: () => calls.size,
  };
}
