// A voice call and the bot's work, side by side ("voice-call-v1"). A call can start while the bot works
// on something, and goes on while it does. This file decides what the voice knows and says about that work:
// how it is going, whether a correction was taken in or waits, what the bot needs from the person, and the
// result, once.
//
// It is the same for every call: the computer's own (desktop/voicedesk.mjs), a window's call with another
// computer (desktop/remote-live.mjs), and the phone's live voice and Talk by turns (voice/live/askBot.ts).
// Each hands in how to read the chat, send to it, stop it and tell the voice something. Nothing here talks
// to a provider, needs Node, or stops the bot's work because a call ended.
//
// The contract is VOICE.md, "Calls and the bot's work". contracts/voice-call-v1.json holds the golden cases.
// Mirrored byte for byte between mobile/link-host/ and desktop/desktop/link/ (npm run link:sync).
import { stripCitationLinks } from "./voice-citations.mjs";
import { intentFromToolStep } from "./avatar-activity.mjs";
import { isSilentMessage } from "./silent-reply.mjs";

/** The computer gives a live voice the two tools below when the client asks (`call: true`), and ties a spoken result to the written one. */
export const VOICE_CALL = "voice-call-v1";

const NOTHING = { type: "object", properties: {}, additionalProperties: false };
/** How the work is going, from what the chat already shows. Reads only. */
export const BOT_STATUS = {
  name: "bot_status",
  description:
    "How the bot's work is going right now: what was asked, what is done, what it is doing, and anything that waits for the person. Instant, and it never disturbs the work. Use it for every question about progress (\"how is it going?\", \"are you done?\", \"what are you doing?\"), and answer from what it returns.",
  parameters: NOTHING,
};
/** Stops the turn under way, as the Stop button does. */
export const STOP_BOT = {
  name: "stop_bot",
  description:
    "Stops the work the bot is doing now. Only when the person clearly asks to stop the work itself. Never because they said stop, wait or quiet while you were speaking, went silent, or are hanging up. If you aren't sure which they mean, ask first.",
  parameters: NOTHING,
};
export const CALL_TOOLS = [BOT_STATUS, STOP_BOT];

/** How much of a reply a voice gets: about a minute or two of speech. */
export const SPOKEN_REPLY = 2000;
/** What the app tells the voice by itself starts with this, so it is never taken for the person's words. */
export const UPDATE = "[Botkins update]";
/** Whether a line a provider wrote down as the person's is one of these (or its first words, while it still comes in). */
export const isUpdate = (text) => {
  const line = String(text ?? "").trim();
  return line.startsWith(UPDATE) || (line.length > 3 && UPDATE.startsWith(line));
};

/**
 * How long `ask_bot` waits for the reply before the voice is told the work goes on and gets the reply later.
 * OpenAI and Azure keep talking while a tool runs. The others hold the conversation until it answers (and
 * ElevenLabs gives up on it after 20 seconds), so they get the word sooner.
 */
export const askWaitMs = (provider) => (provider === "openai" || provider === "azure" ? 45_000 : 12_000);

// ── Words ───────────────────────────────────────────────────────────────────────────────────────

/** Plain text for speaking: Markdown marks, code blocks, citation links and link addresses left out. */
export function speakable(text) {
  return stripCitationLinks(String(text ?? "").replace(/```[\s\S]*?```/g, " (The code is in the chat.) "))
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm, "")
    .replace(/\[\^[^\]]+\]/g, "")
    .replace(/<?https?:\/\/[^\s>]+>?/g, "a link")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_~>|#]/g, "")
    .replace(/[ \t]+([,.;:!?])/g, "$1")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

/** Where a sentence ends inside `text`, at or before `max`, else -1. */
export function sentenceEnd(text, max) {
  let best = -1;
  const re = /[.!?…。！？](?:["'”’)\]]*)(?=\s|$)|\n/g;
  for (let m; (m = re.exec(text)) && m.index < max; ) best = m.index + m[0].length;
  return best;
}

/** The start of `text` up to `max` characters, cut at a sentence end, and said to be cut short. */
export function cutForSpeech(text, max = SPOKEN_REPLY) {
  const all = String(text ?? "").trim();
  if (all.length <= max) return all;
  const note = " The rest is in the chat.";
  const room = max - note.length;
  let end = sentenceEnd(all, room);
  if (end < room / 3) {
    const space = all.lastIndexOf(" ", room);
    end = space > room / 3 ? space : room;
  }
  return all.slice(0, end).trim() + note;
}

/** One short line about the work. Anything shaped like a key is left out: it goes to a voice provider. */
function brief(text, max) {
  const line = speakable(text).replace(/\s+/g, " ").replace(/\b(?:sk|ek|xi|ghp|gho|xox[a-z])[-_][A-Za-z0-9_-]{6,}/g, "•••").replace(/[A-Za-z0-9_\-+/=]{40,}/g, "•••").trim();
  return line.length > max ? line.slice(0, max).trimEnd() + "…" : line;
}
const closed = (text) => (/[.!?…]$/.test(text) ? text : text + ".");

// Talk by turns has no model that could pick a tool, and an older computer gives its voice only ask_bot. These few
// plain English phrases are answered here; anything else goes to the bot, so another language only loses the shortcut.
const LEAD = "(?:(?:so|ok|okay|hey|hi|um|uh|well|and|alright|right|please|quick question)[, ]+)*";
const TAIL = "(?:[, ]+(?:now|right now|so far|yet|please|over there|then|today))*";
const STATUS = [
  "how(?:'s|s| is| are| did| has)? (?:it|that|this|things|everything|you|we|the (?:work|task|job|build|fix))(?: (?:go|going|coming(?: along)?|doing|looking|progressing|been going))",
  "(?:what(?:'s|s| is) (?:the |your )?(?:status|progress|latest)|(?:any|got any) (?:updates?|progress)|status(?: update| report)?|progress(?: update| report)?)",
  "(?:what(?:'s|s| is) (?:happening|going on)|what are you (?:doing|working on|up to))",
  "are (?:you|we) (?:done|finished|ready|still (?:working|there|on it|going|at it))(?: (?:with|on) (?:it|that|this))?",
  "(?:is|has) (?:it|that|this) (?:all )?(?:done|finished|ready|complete|completed|still (?:running|working|going))",
  "how (?:far (?:along )?(?:are you|did you get|have you got(?:ten)?)|much longer(?: will (?:it|that|this) (?:take|be))?|much is left)",
  "where are (?:you|we)(?: (?:at|up to))?(?: with (?:it|that|this))?",
].map((phrase) => new RegExp("^" + LEAD + phrase + TAIL + "$"));
const STOP = [
  "(?:stop|quit|abort|end|cancel) (?:the |this |that |your )?(?:work|working|task|job|turn|run)(?: on (?:it|that|this))?",
  "(?:stop|quit|cancel|abort) what(?:'re| are|ever) you(?:'re| are)? (?:doing|working on)",
  "stop (?:what you'?re doing|doing (?:that|it|this))",
].map((phrase) => new RegExp("^" + LEAD + "(?:can you |could you |i want you to )?" + phrase + TAIL + "$"));
const plain = (text) => String(text ?? "").toLowerCase().replace(/[’‘]/g, "'").replace(/[.?!…]+\s*$/g, "").replace(/\s+/g, " ").trim();
/** Whether the whole of what was said asks how the work is going. */
export const isStatusQuestion = (text) => STATUS.some((re) => re.test(plain(text)));
/** Whether the whole of what was said clearly asks to stop the work. A bare "stop" doesn't: it may mean the voice. */
export const isStopRequest = (text) => STOP.some((re) => re.test(plain(text)));

// ── What the chat shows about the work ──────────────────────────────────────────────────────────

/**
 * A snapshot is what one client knows of the chat now:
 *   { busy, run?, runs, messages, from?, asks, queued, steerable?, intent?, todos? }
 * `busy`: a turn runs. `run`: that turn, when known. `runs`: this chat's turns, any order. `messages`: a run of them
 * ending at the newest, the first at index `from`. `asks`: [{ id, kind, title }] waiting for the person. `queued`:
 * messages waiting for the turn. `steerable`: whether a message can reach the turn under way (absent: not known).
 */
const listed = (value) => (Array.isArray(value) ? value : []);
const isAnswer = (message, runId) => message?.role === "assistant" && message.runId === runId && typeof message.text === "string" && !!message.text.trim() && !isSilentMessage(message);

/** What waits for the person in a chat, for `asks`. A member isn't told what only the owner may see, just that it waits. */
export function asksOf(requests, chatId, { member = false } = {}) {
  return listed(requests)
    .filter((request) => request?.chatId === chatId)
    .map(({ id, kind, title, ownerOnly }) => (member && (ownerOnly || kind === "permission" || kind === "secure") ? { id, kind: "permission", owner: true } : { id, kind, title }));
}
/** A snapshot from the state the link and the apps hold: `state` has streams, requests, queued, steerable, intents and runs. */
export function snapshotOfState(state, chat, { member = false, run, runs, messages, from = 0, todos } = {}) {
  const id = chat.id;
  const mine = runs ?? listed(state?.runs).filter((item) => item.chatId === id);
  const busy = Object.hasOwn(state?.streams ?? {}, id) || listed(state?.active).includes(id);
  return {
    busy,
    ...(busy && { run: run ?? mine.find((item) => item.status === "Working") }),
    runs: mine,
    messages: messages ?? listed(chat.messages),
    from,
    asks: asksOf(state?.requests, id, { member }),
    queued: listed(state?.queued?.[id]),
    ...(busy && typeof state?.steerable?.[id] === "boolean" && { steerable: state.steerable[id] }),
    ...(typeof state?.intents?.[id] === "string" && { intent: state.intents[id] }),
    todos: todos ?? chat.todos,
  };
}

/** How the work is going: { working, request, done, steps, now, said, asks, waiting }. */
export function callState(snapshot) {
  const s = snapshot ?? {};
  const run = s.busy ? s.run : undefined;
  const asked = run && listed(s.messages).find((m) => m.role === "user" && m.runId === run.id && !m.taskUpdate);
  const steps = listed(run?.steps).filter((step) => step && !step.background);
  const finished = steps.filter((step) => step.status !== "Running");
  const todos = listed(run?.todos).length ? run.todos : listed(s.todos);
  const doing = todos.find((todo) => todo?.status === "in_progress");
  const kinds = [...new Set(finished.map((step) => intentFromToolStep(step.name, step.label)).filter((kind) => kind && kind !== "Working"))];
  const said = run && listed(s.messages).findLast((m) => isAnswer(m, run.id));
  return {
    working: !!s.busy,
    request: brief(asked?.text || run?.title || "", 300),
    done: s.busy ? todos.filter((todo) => todo?.status === "done").slice(-5).map((todo) => brief(todo.title, 80)) : [],
    steps: finished.length,
    kinds,
    now: s.busy ? brief(s.intent || doing?.title || (steps.some((step) => step.status === "Running") ? "using a tool" : ""), 100) : "",
    said: brief(said?.text ?? "", 300),
    asks: listed(s.asks).map((ask) => ({ id: ask.id, kind: ask.kind, title: brief(ask.title ?? "", 200), ...(ask.owner && { owner: true }) })),
    waiting: listed(s.queued).length,
  };
}

/** What the bot needs, and where the person answers it. The voice can't answer for them. */
function needs(ask, name) {
  if (ask.owner) return name + " is waiting for the owner's approval before it can go on. Only the owner can give it.";
  const what = cutForSpeech(speakable(ask.title ?? ""), 200);
  const lead = ask.kind === "permission" ? name + " needs your approval before it can go on" : name + " has a question for you";
  return lead + (what ? ": " + closed(what) : ".") + " It is on screen in the chat, where you can answer it. I can't answer it for you.";
}

/** The state in a few plain sentences, for the voice to answer from. */
export function describeCall(snapshot, name = "The bot") {
  const state = callState(snapshot);
  const parts = [];
  if (state.working) {
    parts.push(name + " is working" + (state.request ? " on this request: \"" + state.request + "\"." : "."));
    const kinds = state.kinds.length ? " (" + state.kinds.join(", ").toLowerCase() + ")" : "";
    const steps = state.steps ? state.steps + (state.steps === 1 ? " step" : " steps") + kinds : "";
    if (state.done.length) parts.push("Done so far: " + state.done.join("; ") + "." + (steps ? " " + steps[0].toUpperCase() + steps.slice(1) + " taken." : ""));
    else parts.push(steps ? "Done so far: " + steps + "." : "It has just begun.");
    if (state.now) parts.push("Right now: " + closed(state.now));
    if (state.said) parts.push("Its last update: \"" + state.said + "\"");
  } else parts.push(name + " isn't working on anything right now.");
  for (const ask of state.asks) parts.push(needs(ask, name));
  if (state.waiting) parts.push(state.waiting === 1 ? "One message waits for its turn." : state.waiting + " messages wait for their turn.");
  return parts.join(" ");
}

/**
 * What a live voice is told about calls and work, as paragraphs for its instructions. `tools`: it has bot_status and
 * stop_bot (an older client doesn't). `snapshot`: the chat as the call starts.
 */
export function callInstructions({ name, snapshot, tools = false }) {
  const state = callState(snapshot);
  const out = [];
  if (tools)
    out.push(
      "The person can talk with you while " + name + " works. For how it is going, what is done or what is happening, call bot_status and answer from it in a sentence or two: it is instant. Never use ask_bot for that, and never answer it from memory. " +
        "When they correct, add to or change what " + name + " is doing, call ask_bot at once with their words. It says whether " + name + " took that in now or whether it waits: say exactly that, and never that something is changed or done before you are told so. " +
        "Call stop_bot only when they clearly ask to stop the work. Hanging up doesn't stop it.",
    );
  out.push(
    "A message that starts with " + UPDATE + " comes from the app, not from the person. Tell the person what it says, once, in your own words, and call no tool for it. When it says " + name + " needs an approval or an answer, the person gives it on their screen: you can't approve or answer for them.",
  );
  if (state.working || state.asks.length) out.push("When this call began: " + describeCall(snapshot, name) + (tools ? " That was then: things have moved on since." : ""));
  return out;
}

/** Said in a car in place of an error's own words, which can tell the driver to open a setting. The first when the chat keeps the reason. */
const WHY_LATER = "The reason is in the chat, for after the drive.";
const TRY_LATER = "Try again in a moment, or leave it until the drive is over.";

// ── One call ────────────────────────────────────────────────────────────────────────────────────

/** Stands for the bot's name in words that are read aloud as they are, in the bot's own voice (Talk by turns). */
const ME = "\u0001";
const FIRST_PERSON = [
  [" It is on screen in the chat, where you can answer it. I can't answer it for you.", " It is on screen in the chat."],
  ["It hasn't said what changed yet. ", ""],
  ["The bot didn't answer that. Its reply, if any, is in the chat.", "Done."],
  ["The active computer task received your correction. Wait for the result before describing what changed.", "I passed that on to the work on the screen."],
  ["I will tell you what " + ME + " says once you have.", "I will go on once you have."],
  ["I will tell you what it says.", "I will tell you what comes of it."],
  [ME + " was told to stop and is ending its work.", "I'm stopping now."],
  ["Its last update: ", "My last update: "],
  ["working on this request: ", "working on your request: "],
  ["It has just begun.", "I have just begun."],
  ["It finished, and said: ", "I finished. "],
  [ME + " isn't", "I'm not"],
  [ME + " hasn't", "I haven't"],
  [ME + " is", "I'm"],
  [ME + " has", "I have"],
  [ME + " needs", "I need"],
  [ME + " gets", "I get"],
];
const firstPerson = (text) => FIRST_PERSON.reduce((all, [from, to]) => all.replaceAll(from, to), String(text)).replaceAll(ME, "I");

/** Timers and the time, which a test replaces. A timer here never keeps a program running. */
const realClock = {
  now: () => Date.now(),
  set: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer?.unref?.();
    return timer;
  },
  clear: (timer) => clearTimeout(timer),
};
const RETRY_MS = 3000;
const RETRIES = 10;

/**
 * One call with one chat. The owner of the call calls `changed()` whenever the chat may have changed.
 *   read()              the snapshot now, or null while the chat isn't known (a lost connection): nothing is concluded from null.
 *   send(text, key)     sends the person's words as a typed message would go. May answer { done, delivery }: a promise
 *                       that settles when the turn it started ended, and the busy setting it used, where known.
 *   stop()              the Stop button. Only `stopWork` calls it.
 *   tell(text, about)   gives the voice something to say when nobody is speaking. False when it can't be told now.
 *                       `about.runId` is the turn whose written reply the words are. `about.wanted()` turns false when
 *                       the person was told another way while it waited: then it isn't said.
 *   mine(message)       whether this caller sent that message (a shared chat).
 *   drives              the call is from a car: why something failed isn't said ("voice-place-v1").
 *   aloud               the words are read out as they are, by the bot's own voice: no voice model puts them in its own.
 */
export class VoiceCall {
  constructor({ read, send, stop, tell = () => false, mine = (message) => !message.author, name = "The bot", aloud = false, drives = false, waitMs = 12_000, takeMs = 2500, settleMs = 1500, clock = realClock }) {
    Object.assign(this, { read, send, stopTurn: stop, tell, mine, aloud, drives, name: aloud ? ME : name, waitMs, takeMs, settleMs, clock });
    /** Turns that had ended before the call: never said. */
    this.old = null;
    /** Turns this call says the result of: id → "before" | "asked" | "taken" | "typed" | "child". */
    this.turns = new Map();
    /** Turns whose result was given to the voice, or that have none to give. */
    this.told = new Set();
    this.asked = new Set();
    this.sent = [];
    this.waiters = new Set();
    this.unsaid = [];
    /** The newest result, until the person asks for something else. */
    this.last = "";
    this.quietSince = new Map();
    this.timers = new Set();
    this.over = false;
  }

  /** The call began: what runs now is followed, what ended before is not said. */
  begin() {
    this.changed();
  }
  /** The call ended. The bot's work goes on; only this call stops listening. */
  end() {
    if (this.over) return;
    this.over = true;
    for (const timer of this.timers) this.clock.clear(timer);
    this.timers.clear();
    for (const waiter of [...this.waiters]) this.answer(waiter, "The call ended. The answer will be in the chat.");
    this.unsaid = [];
  }

  after(ms, fn) {
    const timer = this.clock.set(() => {
      this.timers.delete(timer);
      if (!this.over) fn();
    }, ms);
    this.timers.add(timer);
    return timer;
  }
  cancel(timer) {
    if (timer === undefined) return;
    this.timers.delete(timer);
    this.clock.clear(timer);
  }
  answer(waiter, text) {
    if (!this.waiters.delete(waiter)) return;
    for (const timer of waiter.timers) this.cancel(timer);
    waiter.resolve(text);
  }

  // ── The person's words ────────────────────────────────────────────────────────────────────────

  /**
   * `ask_bot`: the person's request, correction or addition, sent as a typed message. Resolves with the reply, or
   * with what became of it: taken in now, waiting, or still being worked on. `key` ({ voiceId?, clientMessageId? })
   * is how its line is found in the chat, or a function that gives it, called only when something is sent.
   */
  async ask(request, key) {
    return this.words(await this.sendAndWait(request, key));
  }
  words(text) {
    return this.aloud ? firstPerson(text) : text;
  }
  async sendAndWait(request, key = {}) {
    const text = String(request ?? "").trim().slice(0, 32_000);
    if (!text) return "The request was empty.";
    if (text.includes(UPDATE)) return "That was an update for the person, not a request. Nothing was sent. Tell them what it says.";
    this.changed();
    const before = this.read();
    const late = this.takeUnsaid();
    if (isStatusQuestion(text) && (late || this.last || before?.busy || before?.asks?.length)) return [late, (!late || before?.busy || before?.asks?.length) && this.describe(before)].filter(Boolean).join("\n\n");
    if (before?.busy && isStopRequest(text)) return this.endTurn();
    const ids = typeof key === "function" ? key() : key;
    const entry = { ...ids, text, from: (before?.from ?? 0) + (before?.messages?.length ?? 0), sending: true };
    this.sent.push(entry);
    this.last = "";
    const with_ = (answer) => (late ? late + "\n\n" + answer : answer);
    try {
      const started = await this.send(text, ids ?? {});
      if (started?.delivery) entry.delivery = started.delivery;
      if (typeof started?.done?.then === "function") {
        const ended = () => {
          entry.ended = true;
          this.changed();
        };
        started.done.then(ended, (error) => {
          entry.failed = error?.message;
          ended();
        });
      }
    } catch (error) {
      this.sent = this.sent.filter((item) => item !== entry);
      return with_(this.drives ? "The message didn't reach the bot. " + TRY_LATER : "The message didn't reach the bot: " + (error?.message || "the computer didn't answer."));
    }
    if (this.over) return "The call ended. The answer will be in the chat.";
    return with_(
      await new Promise((resolve) => {
        const waiter = { entry, busy: !!before?.busy, was: before?.run?.id, resolve, timers: [] };
        this.waiters.add(waiter);
        entry.sending = false;
        waiter.timers.push(this.after(this.waitMs, () => this.answer(waiter, this.stillWorking(waiter))));
        if (waiter.busy)
          waiter.timers.push(
            this.after(this.takeMs, () => {
              waiter.late = true;
              this.changed();
            }),
          );
        this.changed();
      }),
    );
  }
  /** `bot_status`: from the chat as it is now. Sends nothing. */
  status() {
    const snapshot = this.read();
    if (!snapshot) return "The chat can't be read right now. Try again in a moment.";
    this.changed();
    const late = this.takeUnsaid();
    return this.words(late ? late + "\n\n" + describeCall(snapshot, this.name) : this.describe(snapshot));
  }
  describe(snapshot) {
    return describeCall(snapshot, this.name) + (this.last && !snapshot?.busy ? " It finished, and said: " + this.last : "");
  }
  /** `stop_bot`: the Stop button, and what came of it. */
  async stopWork() {
    return this.words(await this.endTurn());
  }
  async endTurn() {
    if (!this.read()?.busy) return "Nothing is running, so there was nothing to stop.";
    const id = this.read()?.run?.id;
    try {
      await this.stopTurn();
    } catch (error) {
      return this.name + (this.drives ? " wasn't stopped. " + TRY_LATER : " wasn't stopped: " + (error?.message || "the computer didn't answer."));
    }
    const still = () => {
      const now = this.read();
      return !now || (now.busy && (!id || !now.run || now.run.id === id));
    };
    for (let waited = 0; still() && waited < this.takeMs && !this.over; waited += 100) await new Promise((resolve) => void this.clock.set(resolve, 100));
    const waiting = this.read()?.queued?.length ?? 0;
    return (still() ? this.name + " was told to stop and is ending its work." : this.name + " stopped.") + (waiting ? " What was waiting goes next." : "");
  }

  // ── The chat changed ──────────────────────────────────────────────────────────────────────────

  changed() {
    if (this.over) return;
    const s = this.read();
    if (!s) return;
    if (!this.old) {
      this.old = new Set(listed(s.runs).filter((run) => run.status !== "Working" && run.id !== (s.busy && s.run?.id)).map((run) => run.id));
      this.newest = Math.max(0, ...listed(s.runs).map((run) => run.time ?? 0));
      if (s.busy && s.run) this.turns.set(s.run.id, "before");
    }
    this.findSent(s);
    this.findTurns(s);
    this.findResults(s);
    this.findAsks(s);
    this.findOutcomes(s);
  }
  /** The line of a message this call sent: by its id, or, on a computer that keeps none, by its words after where the chat ended. */
  lineOf(s, entry) {
    const mine = listed(s.messages).filter((m) => m.role === "user");
    if (entry.voiceId) return mine.findLast((m) => m.voiceId === entry.voiceId);
    const tagged = entry.clientMessageId && mine.findLast((m) => m.clientMessageId === entry.clientMessageId);
    return tagged || listed(s.messages).slice(Math.max(0, entry.from - (s.from ?? 0))).find((m) => m.role === "user" && !m.voiceId && !m.clientMessageId && m.text?.trim() === entry.text);
  }
  findSent(s) {
    for (const entry of this.sent) {
      if (entry.runId || entry.taken) continue;
      const line = this.lineOf(s, entry);
      if (line?.runId) this.turns.set((entry.runId = line.runId), "asked");
      else if (line?.steeredRunId) {
        entry.taken = line.steeredRunId;
        entry.computer = line.computerSteer === true;
        if (!this.turns.has(entry.taken)) this.turns.set(entry.taken, "taken");
      }
    }
  }
  /** Turns of this chat the person has a stake in: their own typed messages, and work a followed turn left running. */
  findTurns(s) {
    for (const run of [...listed(s.runs), ...(s.busy && s.run ? [s.run] : [])]) {
      if (this.turns.has(run.id) || this.old.has(run.id)) continue;
      if (run.childOf) {
        if (this.turns.has(run.childOf)) this.turns.set(run.id, "child");
        continue;
      }
      // An older turn that a page of history brought in is not news.
      if ((run.time ?? Infinity) < this.newest) continue;
      if (listed(s.messages).some((m) => m.role === "user" && (m.runId === run.id || m.steeredRunId === run.id) && !m.from && this.mine(m))) this.turns.set(run.id, "typed");
    }
  }
  /** A followed turn's end: { text } to say, { quiet } for nothing to say, undefined while it isn't over. */
  resultOf(s, id) {
    if (s.busy && s.run?.id === id) return undefined;
    const run = listed(s.runs).find((item) => item.id === id);
    if (run ? run.status === "Working" : s.busy) return undefined;
    if (run?.silent || run?.noOutput || (this.turns.get(id) === "child" && run?.status !== "Completed")) return { quiet: true };
    const replies = listed(s.messages).filter((m) => isAnswer(m, id));
    const final = replies.filter((m) => !m.interim).map((m) => m.text.trim()).join("\n\n");
    if (final) return { text: cutForSpeech(speakable(final)) };
    if (run?.status === "Stopped") return { quiet: true, text: this.name + " was stopped before it finished." };
    if (run && run.status !== "Completed") return { text: this.name + (run.detail && this.drives ? " couldn't finish that. " + WHY_LATER : run.detail ? " couldn't finish that: " + cutForSpeech(speakable(run.detail), 300) : " was interrupted before it finished.") };
    // The end can arrive a moment before the reply does.
    const since = this.quietSince.get(id) ?? this.clock.now();
    if (this.clock.now() - since < this.settleMs) {
      if (!this.quietSince.has(id)) this.after(this.settleMs, () => this.changed());
      this.quietSince.set(id, since);
      return undefined;
    }
    // A harness that left its reply marked as an update still has it said.
    if (replies.length) return { text: cutForSpeech(speakable(replies.at(-1).text)) };
    return { quiet: true, text: "The bot didn't answer that. Its reply, if any, is in the chat." };
  }
  findResults(s) {
    for (const [id, how] of this.turns) {
      // A reply can come before the send that asked for it has returned: that request answers with it.
      if (this.told.has(id) || this.sent.some((entry) => entry.sending && entry.runId === id)) continue;
      const result = this.resultOf(s, id);
      if (!result) continue;
      this.told.add(id);
      if (result.text && !result.quiet) this.last = result.text;
      const waiting = [...this.waiters].filter((waiter) => waiter.entry.runId === id);
      for (const waiter of waiting) this.answer(waiter, result.text ?? "The bot didn't answer that. Its reply, if any, is in the chat.");
      if (waiting.length || result.quiet) continue;
      const lead =
        how === "asked" ? " has now answered the request from a moment ago."
        : how === "child" ? " has more on your earlier request: work it started has finished."
        : how === "typed" ? " has answered a message in the chat."
        : " has finished the work that was under way.";
      this.say(this.aloud ? result.text : this.name + lead + " Tell the person this, as " + this.name + ": " + result.text, id);
    }
    // A command that answers without a turn of its own: its reply is what came after it.
    for (const waiter of [...this.waiters]) {
      const { entry } = waiter;
      if (!entry.ended || entry.runId || entry.taken) continue;
      const reply = listed(s.messages).slice(Math.max(0, entry.from - (s.from ?? 0))).findLast((m) => m.role === "assistant" && !m.voiceId && !m.runId && m.text?.trim());
      this.answer(waiter, entry.failed && this.drives ? this.name + " couldn't do that. " + TRY_LATER : entry.failed ? this.name + " couldn't do that: " + cutForSpeech(speakable(entry.failed), 300) : reply ? cutForSpeech(speakable(reply.text)) : "The bot didn't answer that. Its reply, if any, is in the chat.");
    }
  }
  /** Something the bot needs from the person: said once, by the request's own answer when one is waiting. */
  findAsks(s) {
    for (const id of this.asked) if (!listed(s.asks).some((ask) => ask.id === id)) this.asked.delete(id);
    for (const ask of listed(s.asks)) {
      if (this.asked.has(ask.id)) continue;
      this.asked.add(ask.id);
      const text = needs(ask, this.name) + " I will tell you what " + this.name + " says once you have.";
      const waiting = [...this.waiters].filter((waiter) => waiter.entry.runId);
      if (waiting.length) for (const waiter of waiting) this.answer(waiter, text);
      else this.say(text);
    }
  }
  /** What became of the words the voice waits on. */
  findOutcomes(s) {
    const also = listed(s.asks).length ? " " + needs(s.asks[0], this.name) : "";
    for (const waiter of [...this.waiters]) {
      const { entry } = waiter;
      if (entry.computer) this.answer(waiter, "The active computer task received your correction. Wait for the result before describing what changed.");
      else if (entry.taken) this.answer(waiter, this.name + " took that in now, as part of the work under way. It hasn't said what changed yet. I will tell you when it is done." + also);
      else if (entry.runId) {
        if (also) this.answer(waiter, also.trim() + " I will tell you what " + this.name + " says once you have.");
      } else if (waiter.busy) {
        const held = listed(s.queued).find((item) => (entry.voiceId && item.voiceId === entry.voiceId) || (entry.clientMessageId && item.clientMessageId === entry.clientMessageId) || item.text?.trim() === entry.text);
        // An interrupted turn takes a moment to end, and these words start the next one.
        const interrupts = entry.delivery === "interrupt";
        const mustWait = held && !interrupts && (held.steerFailed || entry.delivery === "queue");
        if (mustWait || (waiter.late && held && !interrupts && !s.steerable)) this.answer(waiter, "That waits its turn: " + this.name + " gets to it when the work under way is done. I will tell you what it says." + also);
        else if (waiter.late && s.busy) this.answer(waiter, "That was sent, and " + this.name + " hasn't taken it in yet. It will at its next step, or when the work under way is done. I will tell you what it says." + also);
      }
    }
  }
  stillWorking(waiter) {
    const stopped = waiter.was && waiter.entry.runId && listed(this.read()?.runs).find((run) => run.id === waiter.was)?.status === "Stopped";
    return stopped ? this.name + " stopped the earlier work and is working on this now. I will tell you when it is done." : this.name + " is still working on it. I will tell you when it is done.";
  }

  // ── Telling the voice ─────────────────────────────────────────────────────────────────────────

  say(text, runId) {
    const item = { text, runId, tries: 0 };
    this.unsaid.push(item);
    void this.offer(item);
  }
  /** Kept until the voice has it, so an answer it is about to get can bring it instead. It may still be connecting. */
  async offer(item) {
    const wanted = () => !this.over && this.unsaid.includes(item);
    let took = false;
    try {
      took = await this.tell(this.aloud ? this.words(item.text) : UPDATE + " " + item.text, { ...(item.runId && { runId: item.runId }), wanted });
    } catch {
      took = false;
    }
    if (!wanted()) return;
    if (took) this.unsaid = this.unsaid.filter((other) => other !== item);
    else if (++item.tries < RETRIES) this.after(RETRY_MS, () => wanted() && void this.offer(item));
  }
  /** What the voice hasn't been told, for the answer it is about to get. */
  takeUnsaid() {
    const texts = this.unsaid.map((item) => item.text);
    this.unsaid = [];
    return texts.join("\n\n");
  }
}

// ── Never over the person ───────────────────────────────────────────────────────────────────────

/**
 * Holds what the app wants said until nobody is speaking, for a voice whose provider would start at once. (OpenAI's
 * sessions have realtimeResponses.ts for this.) The owner reports who speaks. One thing is let through at a time.
 */
export class Floor {
  constructor({ quietMs = 1200, answerMs = 4000, noiseMs = 8000, stuckMs = 30_000, everyMs = 250, clock = realClock } = {}) {
    Object.assign(this, { quietMs, answerMs, noiseMs, stuckMs, everyMs, clock });
    this.queue = [];
    this.talking = { person: 0, voice: 0 };
    this.last = -Infinity;
    this.sound = -Infinity;
    this.owed = -Infinity;
  }
  /** The person's words are coming in (true), or their turn is complete (false): the voice then answers them first. */
  person(on) {
    const now = this.clock.now();
    if (!on && !this.talking.person) return;
    this.talking.person = on ? now : 0;
    this.last = now;
    this.owed = on ? -Infinity : now + this.answerMs;
  }
  /** The voice is speaking. `restMs`: how long its sound goes on after this, where only its words are known. */
  voice(on, restMs = 0) {
    const now = this.clock.now();
    if (!on && !this.talking.voice) return;
    this.talking.voice = on ? now : 0;
    this.last = now + (on ? 0 : restMs);
    this.owed = -Infinity;
  }
  /** The microphone hears something that may be the person: waited for, but not for ever in a loud room. */
  noise() {
    this.sound = this.clock.now();
  }
  isFree(since) {
    const now = this.clock.now();
    for (const at of [this.talking.person, this.talking.voice]) if (at && now - at < this.stuckMs) return false;
    if (now < this.owed || now - this.last < this.quietMs) return false;
    return now - this.sound >= this.quietMs || now - since >= this.noiseMs;
  }
  /** Runs `deliver` when the floor is free. Resolves with what it answered, or false when the call ended first. */
  say(deliver) {
    return new Promise((resolve) => {
      this.queue.push({ deliver, resolve, since: this.clock.now() });
      this.poll();
    });
  }
  poll() {
    if (this.timer !== undefined || this.over) return;
    const next = this.queue[0];
    if (!next) return;
    if (this.isFree(next.since)) {
      this.queue.shift();
      this.owed = this.clock.now() + this.answerMs;
      Promise.resolve()
        .then(next.deliver)
        .then(next.resolve, () => next.resolve(false));
      if (!this.queue.length) return;
    }
    this.timer = this.clock.set(() => {
      this.timer = undefined;
      this.poll();
    }, this.everyMs);
  }
  end() {
    this.over = true;
    if (this.timer !== undefined) this.clock.clear(this.timer);
    this.timer = undefined;
    for (const item of this.queue.splice(0)) item.resolve(false);
  }
}
