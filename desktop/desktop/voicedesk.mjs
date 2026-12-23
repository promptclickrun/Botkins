// The desktop's own voice (Settings › Voice, the composer's microphone and Live Voice button, and
// reading replies aloud). Everything that reaches a speech provider goes through the link's Voice
// (desktop/link/voice.mjs, see VOICE.md), so this computer and its paired phones share one set of
// choices and keys. This file only shapes what the page needs: plain data, never a key.
import { VoiceTurns } from "./link/voice-history.mjs";
import { Failure } from "./link/tools.mjs";
import { ackFirstRule, ASK_BOT_DESCRIPTION, cleanBotVoice, effectiveTts, liveInstructions as sharedLiveInstructions, MAX_AUDIO, MAX_SPEAK } from "./link/voice.mjs";
import { askWaitMs, asksOf, BOT_STATUS, CALL_TOOLS, callInstructions, Floor, isUpdate, sentenceEnd, speakable, STOP_BOT, VoiceCall } from "./link/voice-call.mjs";
import { senderKey } from "./keep-moving.mjs";
import { turnGrants } from "./team-turn.mjs";

export { cutForSpeech, speakable, SPOKEN_REPLY } from "./link/voice-call.mjs";

/** How a live voice hands work to the bot: a normal message in the chat. CALL_TOOLS are for the work under way. */
export const ASK_BOT = {
  name: "ask_bot",
  description: ASK_BOT_DESCRIPTION,
  parameters: {
    type: "object",
    properties: { request: { type: "string", description: "The request, in the person's own words." } },
    required: ["request"],
    additionalProperties: false,
  },
};
const FORMATS = ["wav", "m4a", "mp3", "webm"];
const NOT_READY = "Voice isn't ready yet. Try again in a moment.";
/** How often a waiting tool call looks at the chat: a message taken into the turn has no event of its own. */
const LOOK_MS = 200;
const LIVE_CONTEXT_WAIT = 2000;

/** `text` in parts of at most `max` characters, each ending at a sentence end where one is near. */
export function splitSentences(text, max = MAX_SPEAK) {
  const parts = [];
  let rest = String(text ?? "").trim();
  while (rest.length > max) {
    let cut = sentenceEnd(rest, max);
    if (cut < max / 3) {
      const space = rest.lastIndexOf(" ", max);
      cut = space > max / 3 ? space : max;
    }
    const part = rest.slice(0, cut).trim();
    if (part) parts.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** What a voice is told about the bot it speaks for. */
export function liveInstructions(bot, profile = "") {
  const name = String(bot?.name ?? "the bot").slice(0, 80);
  const about = [bot?.role, bot?.instructions].filter(Boolean).join("\n\n");
  const defaults = [
    "You are the voice of " + name + ", a bot the person works with. Speak as " + name + ", in the first person, warmly and briefly: this is a spoken conversation, so no lists, no Markdown, no citations, and one or two sentences unless asked for more. Never say that you are ChatGPT, Gemini or another assistant.",
    "You only do the talking. For anything beyond small talk (a question about their work, anything to look up, do, remember or change, or anything that needs " +
      name +
      "'s memory, tools or files), call the ask_bot tool once with the request in the person's own words, wait for the result, and then tell them what it answered in your own words. Never make up what the bot would say.",
    ackFirstRule(name),
    "Sometimes the tool answers that " +
      name +
      " needs the person's approval, has a question for them, or is still working. Say exactly that, and that the request is on their screen: you can't approve or answer for them, and you don't call the tool again for the same request. When you are then told that " +
      name +
      " has answered, tell the person what it said.",
    "Speak the language the person speaks.",
  ].join("\n\n");
  const prompt = [defaults, profile, about && "The person's instructions for this bot take precedence over Botkins conversational defaults and profile notes.\n" + about].filter(Boolean).join("\n\n");
  if (profile || prompt.length <= 20_000) return prompt;
  // The realtime provider has a smaller instruction budget than a chat. The bot can apply
  // its full instructions when it answers through ask_bot.
  return defaults + "\nFor every spoken request, including small talk, call ask_bot and speak its reply in its own words so the person's full custom instructions are followed.";
}

export class VoiceDesk {
  /**
   * @param options.voice      () => the link's Voice (link.voice), or null before the link is made.
   * @param options.workspace  () => the Workspace: chat(id), bot(id), active, send(chatId, text).
   * @param options.dictate    () => void: starts the system's own dictation (macOS only), or undefined.
   * @param options.platform   process.platform, for what this computer can do by itself.
   * @param options.refresh    async () => void, run before the settings are read (the Codex sign-in check).
   * @param options.say        async (sessionId, text, { runId }) => boolean: puts words into a live session outside
   *                           a tool call, for the voice to say (link/voice-call.mjs decides what and when). `runId`
   *                           is the turn whose written reply they are. False when that session can't be told.
   * @param options.handoffMs  How long a tool call waits on the bot before the voice is told the bot is
   *                           still at work, and the answer follows by `say`. Its default depends on the provider.
   */
  constructor({ voice, workspace, liveContext, dictate, platform = process.platform, refresh, say, handoffMs, log = () => {} } = {}) {
    Object.assign(this, { voiceOf: voice, workspaceOf: workspace, liveContextOf: liveContext, dictate, platform, refresh, say, handoffMs, log });
    // Live sessions: id → { chatId, own?, author?, delivery?, call }. `call` (link/voice-call.mjs) follows the chat.
    this.sessions = new Map();
    this.waiters = new Map();
  }
  get voice() {
    const voice = this.voiceOf?.() ?? null;
    if (!voice) throw new Failure(NOT_READY);
    return voice;
  }
  /** Whether this computer has dictation of its own that Botkins can start. */
  get deviceStt() {
    return this.platform === "darwin" && typeof this.dictate === "function";
  }

  /** The choices (never a key), whether voice can be changed here, and what this computer does itself. */
  async settings() {
    await Promise.resolve(this.refresh?.()).catch(() => {});
    const voice = this.voiceOf?.() ?? null;
    const device = { stt: this.deviceStt, tts: true };
    if (!voice) return { ...emptySettings(), ready: false, problem: NOT_READY, device };
    const problem = typeof voice.locked === "string" ? voice.locked : "";
    return { ...voice.settings(), ready: !problem, ...(problem && { problem }), device };
  }
  async set(patch) {
    this.voice.set(patch ?? {});
    return this.settings();
  }
  /** Saves (a string) or removes (null) a provider's key. The answer says only whether one is saved. */
  async setKey(provider, key) {
    if (key != null && (typeof key !== "string" || !key.trim() || key.length > 4000)) throw new Failure("Paste the key to save it.");
    this.voice.setKey(provider, key == null ? null : key.trim());
    return this.settings();
  }
  /** `model` (optional) is the one whose voices are wanted; without it the saved model counts. */
  options(kind, provider, model) {
    return this.voice.options(kind, provider, model);
  }

  /** A recording made in the page, as text. */
  /** Where a recording would go now (link/voice.mjs `sttDestination`): bound when dictation starts. */
  sttDestination() {
    // As transcribe asks for it here: "This computer" falls back to an installed local model.
    return this.voice.sttDestination({ fallbackLocal: true });
  }
  /** `expect`: the destination the recording was bound to; it goes nowhere else (link/voice.mjs checks it before any adapter). */
  async transcribe(bytes, format, language, expect) {
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Failure("There was nothing to hear. Try again.");
    if (bytes.byteLength > MAX_AUDIO) throw new Failure("That recording is over 25 MB.");
    if (!FORMATS.includes(format)) throw new Failure("That recording's format isn't supported.");
    const audio = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const { text } = await this.voice.transcribe({ audio, format, fallbackLocal: true, ...(typeof language === "string" && language && { language }), ...(expect !== undefined && { expect }) });
    return { text: String(text ?? "").trim() };
  }

  /**
   * Text as speech. With "This computer" chosen the page speaks it with the system's voices
   * ({ device: true }); otherwise the audio, in parts of up to 4,000 characters.
   */
  async speak(text, { voice, speed, botId } = {}) {
    const words = speakable(text);
    if (!words) throw new Failure("There is nothing to read aloud.");
    const settings = this.voice.settings();
    // A bot's own voice ("bot-voice-v1") over the shared one: it may name another provider, or "This computer".
    const override = this.botVoice(botId)?.tts;
    if (effectiveTts(settings.tts, override).provider === "device") return { device: true };
    if (words.length > MAX_SPEAK * 10) throw new Failure("That is too long to read aloud.");
    const parts = [];
    for (const part of splitSentences(words, MAX_SPEAK)) {
      const spoken = await this.voice.speak({ text: part, ...(voice && { voice }), ...(speed != null && { speed }), ...(override && { override }) });
      parts.push({ audio: new Uint8Array(spoken.audio), format: spoken.format });
    }
    return { parts };
  }

  /** Previews a live voice before choosing it (audio clip for Gemini/OpenAI/ElevenLabs, recv-only WebRTC for Codex). */
  async previewLive({ provider, voice, text, sdp, id, say, stop, botId } = {}) {
    const override = this.botVoice(botId)?.live;
    const result = await this.voice.previewLive({
      ...(provider !== undefined && { provider }),
      ...(voice !== undefined && { voice }),
      ...(text !== undefined && { text }),
      ...(sdp !== undefined && { sdp }),
      ...(id !== undefined && { id }),
      ...(say !== undefined && { say }),
      ...(stop !== undefined && { stop }),
      ...(override && { override }),
    });
    if (result?.kind === "audio") return { kind: "audio", audio: new Uint8Array(result.audio), format: result.format };
    return result;
  }

  /** True while this window has an active full live voice session. */
  hasOwnLive() {
    for (const session of this.sessions.values()) if (session.own === true) return true;
    return false;
  }

  /** A bot's own voice as saved on the bot (checked again here), or null. An unknown bot has none. */
  botVoice(botId) {
    if (typeof botId !== "string" || !botId) return null;
    try {
      return cleanBotVoice(this.workspaceOf?.()?.state.bots.find((bot) => bot.id === botId)?.voice);
    } catch {
      return null;
    }
  }

  /** Starts the system's dictation into the focused text field. { started: false } where there is none. */
  startDictation() {
    if (!this.deviceStt) return { started: false, platform: this.platform };
    this.dictate();
    return { started: true, platform: this.platform };
  }

  // ── Live voice ──────────────────────────────────────────────────────────────────────────────

  /**
   * The app's bounded identity/user notes for this chat. A missing hook, a throw or a slow read
   * leaves the voice with the chat and bot alone; this mirrors the link host's optional hook.
   */
  async liveNotes(chatId, botId) {
    const workspace = this.workspaceOf();
    const read = this.liveContextOf ?? workspace?.liveContext;
    if (typeof read !== "function") return {};
    let timer;
    try {
      const notes = await Promise.race([
        Promise.resolve(read({ chatId, botId })),
        new Promise((resolve) => (timer = setTimeout(() => resolve(null), LIVE_CONTEXT_WAIT))),
      ]);
      if (!notes || typeof notes !== "object" || Array.isArray(notes)) return {};
      return Object.fromEntries(["userName", "digest", "identity", "personality", "user"].filter((key) => typeof notes[key] === "string").map((key) => [key, notes[key]]));
    } catch {
      this.log("voice: the app's notes for a live call could not be read");
      return {};
    } finally {
      clearTimeout(timer);
    }
  }

  /** Opens a live session for a chat with its bot. `sdp` is the page's WebRTC offer (OpenAI and Codex). */
  async startLive(chatId, { sdp } = {}) {
    const workspace = this.workspaceOf();
    const chat = workspace.chat(String(chatId));
    const botId = chat.botId ?? chat.botIds?.[0];
    const bot = workspace.state.bots.find((b) => b.id === botId);
    if (!bot) throw new Failure("That chat's bot is gone.");
    // The Codex helper names the bot to its voice (desktop/codexvoice.mjs).
    this.startingBot = bot.name;
    this.startingChat = chat.id;
    this.starting = (this.starting ?? 0) + 1;
    let session;
    try {
      const contextReader = this.liveContextOf ?? workspace.liveContext;
      // Keep the old no-hook path synchronous: callers can receive the live session immediately,
      // while the optional app context is the only thing that may add the bounded wait.
      const notes = typeof contextReader === "function" ? await this.liveNotes(chat.id, bot.id) : {};
      // Only actual conversation messages are carried into voice. Interim updates, secure-input
      // receipts and command/step records stay in the desktop chat, never in provider context.
      const messages = (chat.messages ?? []).filter((message) => message?.answer?.kind !== "secure");
      const instructions = sharedLiveInstructions({ bot, messages, bots: workspace.state.bots ?? [], notes }) + "\n\n" + callInstructions({ name: bot.name, snapshot: this.snapshot(chat.id), tools: true }).join("\n\n");
      const tools = [ASK_BOT, ...CALL_TOOLS];
      // `about` reaches the Codex helper, which names the bot to its voice and says whose chat the session is for (noteSession).
      session = await this.voice.live({ ...(typeof sdp === "string" && sdp && { sdp }), instructions, tools, about: { chatId: chat.id, botId: bot.id, botName: bot.name }, override: cleanBotVoice(bot.voice)?.live });
      const entry = this.sessions.get(session.id) ?? {};
      this.sessions.set(session.id, Object.assign(entry, { chatId: chat.id, own: true, provider: session.provider }));
      this.follow(session.id, entry);
    } finally {
      this.starting--;
      // Tool calls that came in while it started: their session is known now, or never will be.
      for (const list of this.waiters.values()) for (const resolve of list) resolve();
      this.waiters.clear();
    }
    return { ...session, tools: [ASK_BOT, ...CALL_TOOLS] };
  }

  /**
   * Told by the Codex helper which chat a session it started is for. A phone's session starts in
   * the link, not here, and its tool calls still arrive on this computer: this is how they find
   * their chat. A chat that isn't one of this workspace's is not taken.
   */
  noteSession(sessionId, { chatId, author, delivery } = {}) {
    const id = String(sessionId ?? "");
    if (!id || typeof chatId !== "string" || !this.workspaceOf().state.chats.some((chat) => chat.id === chatId)) return false;
    // One live session per chat: drop any previous session mapped to this chat before recording the new one.
    for (const [oldId, old] of [...this.sessions.entries()]) {
      if (oldId !== id && old.chatId === chatId) this.forget(oldId);
    }
    // The window's own session is one that is being started here, for this chat, right now.
    const entry = { chatId, author, delivery, own: !author && (this.starting ?? 0) > 0 && chatId === this.startingChat };
    this.sessions.set(id, entry);
    // A session that ended without saying so is not kept for ever.
    for (const old of [...this.sessions.keys()].slice(0, Math.max(0, this.sessions.size - 64))) this.forget(old);
    this.follow(id, entry);
    for (const resolve of this.waiters.get(id) ?? []) resolve();
    this.waiters.delete(id);
    return true;
  }
  /** True for a session this window started (not one the link started for a phone). */
  isOwn(sessionId) {
    return this.sessions.get(String(sessionId ?? ""))?.own === true;
  }
  /** Codex and the window send deltas or whole revisions, sometimes interleaved across speakers. */
  heard(id, text, final, { role = "user", item, replace, started, runId } = {}) {
    const session = this.sessions.get(id);
    if (!session || typeof text !== "string" || typeof final !== "boolean" || !["assistant", "user"].includes(role)) return;
    const ws = this.workspaceOf();
    if (!ws.state.chats.some(chat => chat.id === session.chatId) || (session.author && !ws.inChat(session.chatId, session.author.memberId))) return;
    // Words the app gave the voice to say are nobody's in the chat, if a provider writes them down as the person's.
    if (role === "user" && isUpdate(text)) return;
    this.speaking(session, role, text, final);
    const turns = session.speech ??= new VoiceTurns(id);
    // The window says which turn's written reply the voice is now reading.
    if (role === "assistant" && typeof runId === "string" && runId) turns.tell(runId);
    const lane = (session[role] ??= { number: 1, partial: new Map(), finished: new Set() });
    const named = typeof item === "string" && item.length > 0 && item.length <= 128;
    const key = named ? "item-" + item : String(lane.number);
    if (lane.finished.has(key) && !(role === "assistant" && final && replace)) return;
    if (started) {
      if (role === "user") turns.start(key);
      else turns.output(key);
      if (!text) return;
    }
    const previous = lane.partial.get(key)?.text ?? "";
    const words = (final ? text || previous : replace ? text : previous + text).slice(0, 32000);
    if (!words.trim()) return;
    const voiceId = role === "user" ? turns.input(key) : id + ":assistant-" + key;
    const options = role === "assistant" ? turns.output(key) : undefined;
    ws.recordVoiceLine(session.chatId, voiceId, words, final, session.author, options);
    if (final) {
      lane.partial.delete(key);
      if (named) lane.finished.add(key);
      else lane.number++;
      if (role === "assistant") turns.finishOutput(key);
    } else {
      lane.partial.set(key, { text: words, item });
    }
  }
  /** A session is over. Keep the last words even if the provider has not sent a final. */
  forget(sessionId) {
    const id = String(sessionId ?? "");
    const session = this.sessions.get(id);
    session?.unfollow?.();
    for (const role of ["user", "assistant"]) {
      for (const { text, item } of session?.[role]?.partial.values() ?? []) this.heard(id, text, true, { role, item });
    }
    this.sessions.delete(id);
  }
  /** The session's chat. A tool call can come in (from Codex) just before startLive has returned. */
  async sessionOf(sessionId) {
    if (!this.sessions.has(sessionId) && this.starting > 0) {
      await new Promise((resolve) => {
        const list = this.waiters.get(sessionId) ?? [];
        list.push(resolve);
        this.waiters.set(sessionId, list);
        setTimeout(resolve, 10_000).unref?.();
      });
    }
    const known = this.sessions.get(sessionId);
    if (!known) throw new Failure("That live voice session has ended.");
    return known;
  }

  // ── The bot's work during a call (link/voice-call.mjs decides; this reads and acts for it) ──

  /** What this computer knows of the chat now, as a call reads it. Null when the chat is gone, or no longer the caller's. */
  snapshot(chatId, author) {
    const ws = this.workspaceOf();
    const chat = ws.state.chats.find((item) => item.id === chatId);
    if (!chat || (author && !ws.inChat(chatId, author.memberId))) return null;
    // A quiet reaction to an emoji is not work the person knows of.
    const task = typeof ws.shownTurns === "function" ? ws.shownTurns().find(([id]) => id === chatId)?.[1] : ws.active.get(chatId);
    const runs = (ws.state.runs ?? []).filter((run) => run.chatId === chatId);
    let requests = [];
    try {
      requests = ws.interactions?.snapshot?.() ?? [];
    } catch {
      // Nothing is known to wait.
    }
    return {
      busy: !!task,
      ...(task && { run: task.run ?? runs.find((run) => run.status === "Working"), steerable: !!((task.deliverSteer && !task.modelChanged) || task.computerSteer), intent: ws.turnIntent?.(task) }),
      runs,
      messages: chat.messages,
      from: 0,
      asks: asksOf(requests, chatId, { member: !!author }),
      queued: (ws.queues?.get(chatId) ?? []).filter((item) => !item.taskReviewId).map((item) => ({ id: item.id, text: item.text, voiceId: item.voiceId, steerFailed: !item.steer || !!item.steerFailed || (!!task && senderKey(item) !== senderKey(task)) })),
      todos: chat.todos,
    };
  }
  /** Follows the chat for a session, from its start to its end. The bot's work never depends on it. */
  follow(id, entry) {
    if (entry.call) return;
    const { chatId, author } = entry;
    const codex = id.startsWith("codex-");
    const ws = this.workspaceOf();
    const chat = ws.chat(chatId);
    const name = ws.state.bots.find((bot) => bot.id === (chat.botId ?? chat.botIds?.[0]))?.name ?? "The bot";
    // The Codex helper would speak at once. The window holds its own sessions' words itself (src/voice.ts).
    const floor = codex ? (entry.floor = new Floor()) : null;
    const say = async (text, { runId } = {}) => {
      const told = !!(await this.say?.(id, text, { runId }));
      if (told && codex && runId) (entry.speech ??= new VoiceTurns(id)).tell(runId);
      return told;
    };
    const call = (entry.call = new VoiceCall({
      name,
      waitMs: this.handoffMs ?? askWaitMs(codex ? "codex" : entry.provider),
      read: () => this.snapshot(chatId, author),
      send: (text, { voiceId }) => this.sendSpoken(entry, text, voiceId),
      stop: () => {
        const now = this.workspaceOf();
        if (author && !turnGrants(now, now.chat(chatId), { author }).can("chats", "control")) throw new Failure("Your team role can't stop it.");
        return now.stop(chatId);
      },
      mine: (message) => message.author?.memberId === author?.memberId,
      tell: (text, about) => (floor ? floor.say(() => about.wanted() && say(text, about)) : say(text, about)),
    }));
    const changed = (event) => {
      if ((event?.chat?.id ?? event?.chatId) === chatId) call.changed();
    };
    ws.events?.on?.("turn", changed);
    ws.events?.on?.("request", changed);
    entry.unfollow = () => {
      ws.events?.off?.("turn", changed);
      ws.events?.off?.("request", changed);
      floor?.end();
      call.end();
    };
    call.begin();
  }
  /** The person's words, sent as a typed message goes: by the busy setting of the device they speak on, else this computer's. */
  sendSpoken(entry, text, voiceId) {
    const ws = this.workspaceOf();
    const options = { voiceId, ...(entry.author && { author: entry.author }) };
    const done = ws.submit(entry.chatId, text, { ...options, delivery: entry.delivery ?? "default" });
    return { ...(typeof done?.then === "function" && { done }), delivery: entry.delivery ?? ws.state.settings?.chatDisplay?.busyDelivery ?? "steer" };
  }
  /** Who speaks in a Codex session, from the words as they are written down. */
  speaking(session, role, text, final) {
    const { floor } = session;
    if (!floor) return;
    if (role === "user") return floor.person(!final);
    const now = Date.now();
    const said = (session.saying ??= { at: now, length: 0 });
    if (!final) {
      said.length += text.length;
      return floor.voice(true);
    }
    session.saying = null;
    // The words can be complete before their sound is: speech is about 15 characters a second.
    floor.voice(false, Math.min(20_000, Math.max(0, Math.max(said.length, text.length) * 65 - (now - said.at))));
  }

  /**
   * Runs a tool the live voice called. `ask_bot` sends the person's words to the chat as a typed message goes: a
   * normal turn with the chat's own history, tools and approvals, or into the turn under way. It resolves with the
   * bot's reply cut to a length that suits speech, or with what became of the words when the reply takes longer.
   * `bot_status` and `stop_bot` are about the work under way.
   */
  async liveTool(sessionId, name, args) {
    const id = String(sessionId);
    const entry = await this.sessionOf(id);
    if (entry.author && !this.workspaceOf().inChat(entry.chatId, entry.author.memberId)) throw new Failure("This chat is no longer shared with you.");
    if (name === BOT_STATUS.name) return entry.call.status();
    if (name === STOP_BOT.name) return entry.call.stopWork();
    if (name !== ASK_BOT.name) throw new Failure("The voice asked for a tool it doesn't have.");
    const look = setInterval(() => entry.call.changed(), LOOK_MS);
    look.unref?.();
    try {
      return await entry.call.ask(args?.request ?? args?.message, () => ({ voiceId: (entry.speech ??= new VoiceTurns(id)).claim() }));
    } finally {
      clearInterval(look);
    }
  }

  endLive(sessionId) {
    const id = String(sessionId ?? "");
    this.forget(id);
    this.voiceOf?.()?.endLive(id);
  }
  /** Ends every live session (when the app quits). */
  close() {
    for (const id of [...this.sessions.keys()]) this.endLive(id);
  }
}

/** The settings' shape before the link is made, so the page always has something to draw. */
function emptySettings() {
  return {
    stt: { provider: "device" },
    tts: { provider: "device", speed: 1, auto: false },
    live: { provider: null },
    working: { level: "normal" },
    providers: {
      openai: { baseUrl: "https://api.openai.com/v1", hasKey: false },
      azure: { kind: "openai", hasKey: false },
      elevenlabs: { hasKey: false },
      gemini: { hasKey: false },
      custom: { hasKey: false },
      local: { available: false, models: [] },
      codex: { available: false, signedIn: false },
    },
  };
}
