import { AppState } from "react-native";
import { usePhoneVoice } from "./prefs";
import { useChatPrefs } from "@/state/chatPrefs";
import { TurnSpeech, prose } from "../../../../desktop/src/shared/turnSpeech";
// Talking with a bot by turns, on the one voice button: the phone listens, what was said is sent to
// the chat as a normal message, the bot's reply is read aloud, and the phone listens again. It uses
// the dictation and the reading aloud chosen in Settings › Voice. Live voice, when it is on, takes
// the button instead (full duplex; see VoiceDock.tsx).
//
// The bot may be working when the talk starts, and may go on for longer than one turn of it. A reply
// that takes long is told of and said when it comes, between the person's turns, never over them; so
// is what the bot needs on the screen (link-host/voice-call.mjs). Ending the talk never stops the bot.
//
// `Talk` is one talk, and knows no screen. The phone's button has one at a time, app-wide (`startTalk`),
// and CarPlay has its own (features/car), in a sound that stays open (callSound.ts). A talk ends when the
// person ends it, when nothing is said twice in a row while the bot has nothing under way, or when the
// chat's screen closes.
import { create } from "zustand";
import { holdBackgroundLink } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { chatAccess } from "./chatAccess";
import { canListen, type Handlers, listen, type Session } from "./dictation";
import { type ChatCall, followChat } from "./live/askBot";
import { isVoiceHostActive, resolveVoiceHost, sttProviderFor } from "./state";
import { type CallPlayer, speakText, stopSpeech, useSpeakingNow } from "./tts";
import { phoneWorkingLevel, talkWorkingSound, type WorkingSound } from "./workingSound";
import { NOT_CONNECTED, NOT_SENT, type TalkPhase } from "./phase";

export type { TalkPhase } from "./phase";
export type TalkState = { phase: TalkPhase; heard: string; level: number; problem: string };
/** `problem` is the last failure in plain words (line 2 of the bar), cleared when the next turn starts. */
export const useTalk = create<TalkState & { chatId: string | null }>(() => ({ chatId: null, phase: "off", heard: "", level: 0, problem: "" }));

/** How long a pause ends what the person is saying. */
const PAUSE_MS = 1700;
/** How long the phone listens for a first word before it gives the turn up. */
const NOTHING_MS = 12_000;
/** The longest one turn of speech is listened to. */
const LONGEST_MS = 90_000;
/** A recording's level (0 to 1) that counts as speech; a quiet room sits well under it. */
const LOUD = 0.5;
/** How long a reply is waited for before the person may speak again. It is said when it comes. */
const REPLY_MS = 30_000;
/** How long the talk goes on listening to nothing while the bot works. */
const QUIET_WORK_MS = 10 * 60_000;

/** What a talk hears and speaks with: the phone's own dictation and reading, or a car's open sound. */
export type TalkSound = {
  listen(handlers: Handlers, botId?: string, hostId?: string): Promise<Session | null>;
  /** Reads `text` aloud and resolves when it is over (or was stopped). */
  say(text: string, alive: () => boolean, hostId: string, botId?: string): Promise<void>;
  /** Stops what is being read. */
  hush(): void;
  working: Pick<WorkingSound, "start" | "stop">;
};
const phoneSound: TalkSound = { listen, say: readAloud, hush: stopSpeech, working: talkWorkingSound };

export type TalkOptions = {
  chatId: string;
  hostId: string;
  botId?: string;
  sound: TalkSound;
  tell(state: Partial<TalkState>): void;
  /** The talk ended by itself, with why when it failed. */
  ended(problem?: string): void;
  /** Rewords what is read aloud, for where the person is. */
  words?(text: string): string;
  /** The person is driving: an error's own words aren't read aloud. */
  drives?: boolean;
};

/** What the bot has to say between the person's turns, and how listening is told of it. */
type Update = { text: string; wanted(): boolean; said(done: boolean): void };

export class Talk {
  private over = false;
  private interrupt?: () => void;
  private readonly spoken = new Map<string, TurnSpeech>();
  private phase: TalkPhase = "off";
  private problem = "";
  private muted = false;
  private session: Session | null = null;
  private work: ChatCall | null = null;
  private updates: Update[] = [];
  /** Listening, or waiting while muted, hears of an update here. */
  private updateCame: (() => void) | null = null;
  /** The turn that was open when the microphone was muted: its words are dropped. */
  private dropped = false;
  private offs: (() => void)[] = [];

  constructor(private readonly options: TalkOptions) {}

  start() {
    if (!this.options.drives) {
      const sub = AppState.addEventListener("change", state => {
        if (state === "background" && usePhoneVoice.getState().tiny) this.finish();
      });
      this.offs.push(() => sub.remove());
    }
    this.offs.push(
      holdBackgroundLink("voice"),
      useApp.subscribe(() => {
        if (!this.over && !isVoiceHostActive(this.options.hostId)) this.finish(NOT_CONNECTED);
      }),
    );
    this.tell({ phase: "listening", heard: "", level: 0, problem: "" });
    void this.loop();
  }

  /** Stops listening and stops what is being read. */
  end() {
    if (this.over) return;
    this.over = true;
    for (const off of this.offs.splice(0)) off();
    this.session?.cancel();
    this.session = null;
    this.interrupt?.();
    this.work?.end();
    this.work = null;
    for (const update of this.updates.splice(0)) update.said(false);
    void this.options.sound.working.stop();
    this.options.sound.hush();
    this.updateCame?.();
  }

  /** While the reply is read: stop reading and listen again. */
  skip() {
    if (this.phase === "speaking") {
      this.interrupt?.();
      this.options.sound.hush();
    }
  }

  /** Shuts the microphone, also in the middle of a sentence. The bot's work and its replies go on. */
  mute(on: boolean) {
    if (this.muted === on) return;
    this.muted = on;
    if (!on) this.updateCame?.();
    // What was already said to the end still goes to the bot.
    else if (this.phase === "listening") {
      this.dropped = true;
      this.session?.cancel();
    }
  }

  private readonly alive = () => !this.over && isVoiceHostActive(this.options.hostId);

  private tell(state: Partial<TalkState>) {
    if (this.over) return;
    if (state.phase) this.phase = state.phase;
    if (state.problem !== undefined) this.problem = state.problem;
    this.options.tell(state);
  }

  private finish(problem?: string) {
    if (this.over) return;
    this.end();
    this.options.ended(problem);
  }

  private async loop() {
    const { chatId, hostId, sound, words = (text: string) => text } = this.options;
    // The bot reads in its own voice when it has one.
    const botId = this.options.botId ?? useApp.getState().parts.chats?.find((chat) => chat.id === chatId)?.botId;
    const { alive } = this;
    let silent = 0;
    let quietSince = Date.now();
    const chat = chatAccess(chatId, hostId);
    const { work: call } = (this.work = followChat(chat, {
      aloud: true,
      drives: this.options.drives,
      waitMs: REPLY_MS,
      tell: (text, { wanted, runId }) =>
        new Promise((said) => {
          if (usePhoneVoice.getState().speakUpdates) {
            if (!runId) return said(false);
            const ledger = this.spoken.get(runId) ?? new TurnSpeech();
            const lines = chat.read()?.messages.filter(m => m.runId === runId && !m.interim && prose(m)) ?? [];
            text = lines.flatMap(m => ledger.take(m.text, true)).join(" ");
            if (!text) return said(true);
          }
          this.updates.push({ text, wanted, said });
          this.updateCame?.();
        }),
    }));
    while (alive()) {
      const update = this.updates.shift();
      if (update) {
        const wanted = update.wanted();
        update.said(wanted);
        if (!wanted) continue;
        this.tell({ phase: "speaking", problem: "" });
        await sound.say(words(update.text), alive, hostId, botId);
        silent = 0;
        quietSince = Date.now();
        continue;
      }
      this.tell({ phase: "listening", heard: "", level: 0, problem: "" });
      if (this.muted) {
        await new Promise<void>((resolve) => (this.updateCame = resolve));
        this.updateCame = null;
        silent = 0;
        quietSince = Date.now();
        continue;
      }
      this.dropped = false;
      const said = await this.hearOnce(hostId, botId);
      if (!alive()) return;
      if (this.dropped) continue;
      if (this.problem) return this.finish(this.problem);
      if (!said) {
        if (this.updates.length) continue;
        // Nothing was said: once more, then the talk ends by itself. While the bot works, its answer is still to come.
        if (chat.read()?.busy && Date.now() - quietSince < QUIET_WORK_MS) silent = 0;
        else if (++silent >= 2) break;
        continue;
      }
      silent = 0;
      quietSince = Date.now();
      this.tell({ phase: "thinking", heard: said, level: 0 });
      // The bot works: a chime, then a quiet tick, unless the reply comes within the grace window.
      sound.working.start(phoneWorkingLevel(botId, undefined, undefined, hostId));
      let reply: string;
      const key = chat.tag();
      const stream = usePhoneVoice.getState().speakUpdates === true && !this.options.drives;
      let interrupted = false;
      let chain = Promise.resolve();
      let run: string | undefined;
      const ledger = new TurnSpeech();
      const check = () => {
        if (interrupted || !alive() || !key.clientMessageId) return;
        const view = chat.read();
        if (!view) return;
        const own = view.messages.find(m => m.role === "user" && m.clientMessageId === key.clientMessageId);
        if (!own?.runId || run && run !== own.runId) return;
        run = own.runId;
        this.spoken.set(run, ledger);
        if (this.spoken.size > 12) this.spoken.delete(this.spoken.keys().next().value!);
        const prefs = useChatPrefs.getState();
        if (!prefs.updates || prefs.work === "off" || view.run?.id !== run || view.asks.length) return;
        const state = useApp.getState();
        const raw = state.texts[chatId]?.stream ?? "";
        for (const chunk of ledger.updates(view.messages, run, raw, botId)) {
          chain = chain.then(async () => {
            await sound.working.stop();
            if (!alive() || interrupted || !usePhoneVoice.getState().speakUpdates) return;
            this.tell({ phase: "speaking" });
            await sound.say(words(chunk), alive, hostId, botId);
            if (!interrupted) this.tell({ phase: "thinking" });
          });
        }
      };
      let resume!: () => void;
      const skipped = new Promise<string>(resolve => { resume = () => resolve(""); });
      this.interrupt = () => { interrupted = true; resume(); };
      const off = stream ? chat.follow(check) : undefined;
      try {
        reply = await Promise.race([call.ask(said, key), skipped]);
        if (stream) check();
      } finally {
        off?.();
        await chain;
        this.interrupt = undefined;
        // The reply waits for the fade, so the two never overlap.
        await sound.working.stop();
      }
      if (!alive()) return;
      if (reply.startsWith("The message didn't reach the bot")) return this.finish(NOT_SENT);
      if (stream && key.clientMessageId) {
        const final = chat.read()?.messages.filter(m => run && m.runId === run && !m.interim && prose(m)) ?? [];
        reply = final.flatMap(m => ledger.take(m.text, true)).join(" ");
      }
      if (reply && !interrupted) {
        this.tell({ phase: "speaking" });
        await sound.say(words(reply), alive, hostId, botId);
      }
      if (usePhoneVoice.getState().tiny) await new Promise(resolve => setTimeout(resolve, 300));
      quietSince = Date.now();
    }
    if (alive()) this.finish();
  }

  /** Listens for one turn of speech. Resolves with what was said, or "" when nothing was. */
  private hearOnce(hostId: string, botId?: string): Promise<string> {
    return new Promise((resolve) => {
      const tiny = !!usePhoneVoice.getState().tiny;
      const onPhone = !tiny && sttProviderFor({ hostId }) === "device";
      const finals: string[] = [];
      let partial = "";
      let spoke = false;
      let lastLoud = 0;
      let done = false;
      let pause: ReturnType<typeof setTimeout> | null = null;
      const text = () => [...finals, partial].join(" ").replace(/\s+/g, " ").trim();
      const finish = () => {
        if (done) return;
        done = true;
        if (pause) clearTimeout(pause);
        this.updateCame = null;
        clearTimeout(nothing);
        clearTimeout(longest);
        this.session = null;
        resolve(tiny ? finals.join(" ").trim() : text());
      };
      const handlers: Handlers = {
        endpoint: () => this.session?.stop(),
        cancelled: () => done || !this.alive() || this.dropped,
        onText: (heard, final) => {
          if (final) {
            if (heard.trim()) finals.push(heard.trim());
            partial = "";
          } else partial = heard;
          if (done) return;
          spoke = true;
          this.tell({ heard: text() });
          // The phone's recognizer keeps listening; a pause in the words ends the turn.
          if (onPhone) {
            if (pause) clearTimeout(pause);
            pause = setTimeout(() => this.session?.stop(), PAUSE_MS);
          }
        },
        setLevel: (level) => {
          if (done) return;
          this.tell({ level });
          // A recording has no words yet: its loudness says when the person spoke and when they stopped.
          if (onPhone || tiny) return;
          const now = Date.now();
          if (level >= LOUD) {
            spoke = true;
            lastLoud = now;
          } else if (spoke && now - lastLoud > PAUSE_MS) this.session?.stop();
        },
        quiet: () => {
          if (!done) this.tell({ phase: "sending", level: 0 });
        },
        ended: finish,
        // The same plain words Live and dictation use, on the bar's second line.
        failed: (problem) => {
          if (!done) this.tell({ problem });
        },
      };
      const nothing = setTimeout(() => {
        if (!spoke) this.session?.cancel();
      }, NOTHING_MS);
      const longest = setTimeout(() => this.session?.stop(), LONGEST_MS);
      // The bot has something to say, and the person isn't speaking: it goes first, then the phone listens again.
      this.updateCame = () => {
        if (!spoke) this.session?.cancel();
      };
      void this.options.sound.listen(handlers, botId, hostId).then(
        (started) => {
          if (!started) return finish();
          if (done || !this.alive() || this.dropped) return started.cancel();
          this.session = started;
          if (this.updates.length) this.updateCame?.();
        },
        () => finish(),
      );
    });
  }
}

let current: Talk | null = null;

export const canTalk = (botId?: string) => canListen(botId);

/** Starts talking in a chat (ending a talk somewhere else). */
export function startTalk(chatId: string, botId?: string) {
  endTalk();
  const resolvedBotId = botId ?? useApp.getState().parts.chats?.find((chat) => chat.id === chatId)?.botId;
  const hostId = resolveVoiceHost({ chatId, botId: resolvedBotId });
  if (!hostId || !isVoiceHostActive(hostId)) {
    showToast(NOT_CONNECTED, "error");
    return;
  }
  if (!canListen(resolvedBotId, hostId)) {
    showToast("This needs the newest Botkins app.", "error");
    return;
  }
  current = new Talk({
    chatId,
    hostId,
    botId: resolvedBotId,
    sound: phoneSound,
    tell: (state) => useTalk.setState({ chatId, ...state }),
    // A failure keeps the bar, offline, with the problem on its second line until tapped.
    ended: (problem) => (problem ? useTalk.setState({ phase: "off", heard: "", level: 0, problem }) : endTalk()),
  });
  current.start();
}

/** Ends the talk: stops listening and stops what is being read. */
export function endTalk() {
  current?.end();
  current = null;
  useTalk.setState({ chatId: null, phase: "off", heard: "", level: 0, problem: "" });
}

/** Takes a failed talk's bar away. */
export function clearTalkProblem() {
  if (useTalk.getState().phase === "off") useTalk.setState({ chatId: null, problem: "" });
}

export function skipToListening() {
  current?.skip();
}

/** Reads `text` aloud and resolves when it is over (or was stopped). */
export function readAloud(text: string, alive: () => boolean, hostId: string, botId?: string, through?: CallPlayer): Promise<void> {
  return new Promise((resolve) => {
    const id = "talk:" + Date.now();
    let started = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      off();
      clearTimeout(never);
      clearTimeout(limit);
      resolve();
    };
    const check = () => {
      const now = useSpeakingNow.getState().id;
      if (now === id) started = true;
      else if (started || !alive()) finish();
    };
    const off = useSpeakingNow.subscribe(check);
    // A voice that never starts (no sound on this build) must not hold the talk.
    const never = setTimeout(() => {
      if (!started) finish();
    }, 6000);
    const limit = setTimeout(finish, 10 * 60_000);
    speakText(id, text, { quiet: true, botId, hostId, ...(through && { through }) });
    check();
  });
}
