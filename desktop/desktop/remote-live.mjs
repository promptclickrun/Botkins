// Live voice in another computer's chat, from this window ("If I'm on a trusted device, everything
// should work": the owner, 2026-12-05). The microphone and speaker are here; the chat, the bot and the
// provider's keys are on the other computer.
//
// Each call is bound, from its first step to its last, to one computer and one session with it
// (RemoteHosts.bind: that host and that link client), one chat and one voice session id:
//   - every send goes to that computer only, and stops once the window moved to another one;
//   - what the voice is told is from that computer's chat only, as that same client last sent it. A reply is found
//     by the message's voice id and its run, never by position or by "the newest bot text" (link/voice-call.mjs);
//   - a switch, the end of the call or a new call ends it here: its waits, timers and listeners stop,
//     the window is told to close its microphone and connection, and the other computer is told to end it.
//
// Where the audio goes is checked here too (live-endpoints.mjs): the session's provider, kind and every
// address must be that provider's, and a WebRTC offer goes from this computer to the provider's own TLS
// address with the short-lived secret the other computer minted. The other computer never sees the offer.
// Codex sessions run inside the other computer, so they aren't offered here.
import { VoiceTurns } from "./link/voice-history.mjs";
import { askWaitMs, BOT_STATUS, isUpdate, STOP_BOT, VOICE_CALL, VoiceCall } from "./link/voice-call.mjs";
import { checkSession, exchangeOffer } from "./live-endpoints.mjs";

export const ASK_BOT = "ask_bot";
export const SWITCHED = "You switched computers, so the voice call ended.";
export const CODEX_HERE = "ChatGPT live voice works on the computer itself. Choose another live voice in Settings › Voice to talk from here.";
export const NEEDS_UPDATE = (name) => "Update " + name + " to talk with its bots from here.";

/**
 * `bind()` holds the computer in use (remotehosts.mjs): `{ hostId, name, still(), call(method, args), chat(chatId),
 * follow(chatId), onChange(fn), capabilities, liveProvider(botId) }`, every one about that computer and that client
 * only. `ended(sessionId, reason)` tells the window to close the call's microphone and connection. `say(sessionId,
 * text, { runId })` gives the window words for the voice to say when nobody speaks; false when there is no window.
 */
export const NOT_SELECTED = "The live voice that started isn't the one chosen in Settings › Voice, so nothing was sent. Try again.";
export const PENDING_GONE = "That voice call was ended before it started. Try again.";

export function remoteLive({ bind, ended = () => {}, say = () => false, fetch: fetchImpl = globalThis.fetch, timeoutMs, settleMs = 800, newId = () => crypto.randomUUID() }) {
  const calls = new Map();
  /**
   * Calls the window asked for and that haven't got a session yet, by an opaque handle: each bound, before the
   * microphone opens, to the computer and client shown then, the chat, and the provider the window chose (and for
   * Azure the resource's origin). Only the newest is live: a new one, End, or a switch away ends the one before.
   */
  const pending = new Map();
  function dropPending(handle, reason) {
    const entry = pending.get(handle);
    if (!entry) return;
    pending.delete(handle);
    entry.stopWatch();
    if (reason) entry.reason = reason;
  }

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

  /** Follows the bot's work there for one call (link/voice-call.mjs), from what the bound client is sent. */
  function follow(call, name, provider) {
    const mine = call.bound.memberId;
    call.work = new VoiceCall({
      name,
      waitMs: timeoutMs ?? askWaitMs(provider),
      settleMs,
      read: () => (live(call) ? (call.bound.chat(call.chatId)?.work ?? null) : null),
      send: async (text, { voiceId }) => {
        const delivery = call.bound.chat(call.chatId)?.delivery;
        await call.bound.call("send", [call.chatId, text, { voiceId, ...(delivery && { delivery }) }]);
        return { delivery };
      },
      stop: () => call.bound.call("stop", [call.chatId]),
      mine: (message) => message.author?.memberId === mine,
      tell: (text, { runId } = {}) => live(call) && !!say(call.id, text, { runId }),
    });
    const offChange = call.bound.onChange(() => call.work.changed());
    call.cleanups.add(() => {
      offChange();
      call.work.end();
    });
    call.work.begin();
  }

  return {
    /**
     * The window's beginLiveVoice(chatId, { provider, azureOrigin }), before it opens the microphone: binds the call to the
     * computer and client shown now, that chat and the chosen provider, and gives back an opaque handle for its start.
     */
    begin(chatId, { provider, azureOrigin } = {}) {
      const bound = bind();
      if (!bound.capabilities.includes("live-endpoint-v1")) throw new Error(NEEDS_UPDATE(bound.name));
      if (provider === "codex") throw new Error(CODEX_HERE);
      if (!["openai", "azure", "gemini", "elevenlabs"].includes(provider)) throw new Error("Choose a live voice in Settings › Voice.");
      const now = bound.chat(chatId);
      if (!now) throw new Error("That chat is gone.");
      if (!now.botId) throw new Error("That chat's bot is gone.");
      // What that computer will start must be what the window chose (a bot's own live voice over the shared one).
      if (bound.liveProvider(now.botId) !== provider) throw new Error(NOT_SELECTED);
      // One call at a time from this window: a new one ends the ones before, started or not.
      for (const other of calls.values()) close(other, "A new voice call started.");
      for (const handle of [...pending.keys()]) dropPending(handle, "A new voice call started.");
      const handle = newId();
      const entry = { bound, chatId, botId: now.botId, provider, ...(provider === "azure" && { azureOrigin: String(azureOrigin ?? "") }) };
      entry.stopWatch = bound.onChange(() => {
        if (!bound.still()) dropPending(handle, SWITCHED);
      });
      pending.set(handle, entry);
      return { handle };
    },
    /** The window's startLiveVoice(chatId, options): `options.handle` from begin, and for WebRTC the offer. */
    async start(chatId, options = {}) {
      if (options.prepare) return undefined;
      const entry = pending.get(options.handle);
      if (!entry) throw new Error(PENDING_GONE);
      dropPending(options.handle);
      const { bound, provider } = entry;
      if (!bound.still()) throw new Error(SWITCHED);
      if (entry.chatId !== chatId) throw new Error(PENDING_GONE);
      const now = bound.chat(chatId);
      if (!now || now.botId !== entry.botId || bound.liveProvider(now.botId) !== provider) throw new Error(NOT_SELECTED);
      const call = open(bound, chatId);
      try {
        bound.follow(chatId);
        // The offer never goes to the other computer: it asks for a socket session (a short-lived secret), and this
        // computer makes the call with the provider itself.
        const session = await bound.call("link.voice.live", [{ chatId, botId: now.botId, ...(bound.capabilities.includes(VOICE_CALL) && { call: true }) }]);
        if (!live(call)) {
          if (session?.id && bound.still()) void Promise.resolve(bound.call("link.voice.endLive", [session.id])).catch(() => {});
          throw new Error(SWITCHED);
        }
        if (!session?.id) throw new Error("Live voice didn't start. Try again.");
        call.id = String(session.id);
        call.turns = new VoiceTurns(call.id);
        calls.set(call.id, call);
        const webrtc = typeof options.sdp === "string" && options.sdp.length > 0;
        // The session is with the provider the window chose, checked against that choice and not against the reply
        // itself; for Azure, at the chosen resource too. Then its addresses must be that provider's own.
        if (session.provider !== provider) throw new Error(NOT_SELECTED);
        checkSession(session, { webrtc, ...(entry.azureOrigin !== undefined && { azureOrigin: entry.azureOrigin }) });
        if (!webrtc) {
          follow(call, now.botName ?? "The bot", provider);
          return { ...session };
        }
        const answered = await exchangeOffer(session, options.sdp, fetchImpl, { azureOrigin: entry.azureOrigin });
        if (!live(call)) throw new Error(SWITCHED);
        follow(call, now.botName ?? "The bot", provider);
        return answered;
      } catch (error) {
        close(call);
        throw error;
      }
    },
    /** The window's liveVoiceTranscript: a line of the person's or the voice's, written into that chat there. */
    async transcript(sessionId, text, final, { role = "user", item, replace, started, runId } = {}) {
      const call = ofSession(sessionId);
      if (typeof text !== "string" || typeof final !== "boolean" || !["user", "assistant"].includes(role)) return;
      if (role === "user" && isUpdate(text)) return;
      if (role === "assistant" && typeof runId === "string" && runId) call.turns.tell(runId);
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
      const { afterVoiceId, runId: reads } = call.turns.output(key);
      if (final) call.turns.finishOutput(key);
      return call.bound.call("recordVoiceLine", [call.chatId, call.id + ":assistant-" + key, words, final, { role: "assistant", sessionId: call.id, ...(afterVoiceId && { afterVoiceId }), ...(reads && { runId: reads }) }]);
    },
    /** The window's liveVoiceTool: `ask_bot` sends the person's words to that chat there; the others are about the work under way. */
    async tool(sessionId, name, args) {
      const call = ofSession(sessionId);
      let answer;
      if (name === BOT_STATUS.name) answer = call.work.status();
      else if (name === STOP_BOT.name) answer = await call.work.stopWork();
      else if (name === ASK_BOT) answer = await call.work.ask(args?.request ?? args?.message, () => ({ voiceId: call.turns.claim() }));
      else throw new Error("The voice asked for a tool it doesn't have.");
      return live(call) ? answer : SWITCHED;
    },
    /** The window's endLiveVoice. An empty id ends every call this window started. */
    async end(sessionId) {
      // A call not started yet is ended by its handle, or with every call ("").
      if (sessionId && pending.has(String(sessionId))) return dropPending(String(sessionId), "ended");
      if (!sessionId) for (const handle of [...pending.keys()]) dropPending(handle, "ended");
      const ids = sessionId ? [String(sessionId)] : [...calls.keys()];
      for (const id of ids) {
        const call = calls.get(id);
        if (call) close(call);
      }
    },
    has: (sessionId) => calls.has(String(sessionId)),
    /** How many calls are open, and not yet started (tests). */
    open: () => calls.size,
    waiting: () => pending.size,
  };
}
