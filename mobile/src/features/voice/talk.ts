// Talking with a bot by turns, on the one voice button: the phone listens, what was said is sent to
// the chat as a normal message, the bot's reply is read aloud, and the phone listens again. It uses
// the dictation and the reading aloud chosen in Settings › Voice. Live voice, when it is on, takes
// the button instead (full duplex; see VoiceDock.tsx).
//
// The bot may be working when the talk starts, and may go on for longer than one turn of it. A reply
// that takes long is told of and said when it comes, between the person's turns, never over them; so
// is what the bot needs on the screen (link-host/voice-call.mjs). Ending the talk never stops the bot.
//
// One talk at a time, app-wide. It ends when the person ends it, when nothing is said twice in a
// row while the bot has nothing under way, or when the chat's screen closes.
import { create } from "zustand";
import { holdBackgroundLink } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { chatAccess } from "./chatAccess";
import { canListen, type Handlers, listen, type Session } from "./dictation";
import { type ChatCall, followChat } from "./live/askBot";
import { isVoiceHostActive, resolveVoiceHost, sttProviderFor } from "./state";
import { speakText, stopSpeech, useSpeakingNow } from "./tts";
import { phoneWorkingLevel, talkWorkingSound } from "./workingSound";
import type { TalkPhase } from "./phase";

export type { TalkPhase } from "./phase";
/** `problem` is the last failure in plain words (line 2 of the bar), cleared when the next turn starts. */
export const useTalk = create<{ chatId: string | null; phase: TalkPhase; heard: string; level: number; problem: string }>(() => ({ chatId: null, phase: "off", heard: "", level: 0, problem: "" }));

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

let generation = 0;
let session: Session | null = null;
let work: ChatCall | null = null;
/** What the bot has to say between the person's turns, and how listening is told of it. */
type Update = { text: string; wanted(): boolean; said(done: boolean): void };
let updates: Update[] = [];
let updateCame: (() => void) | null = null;
let releaseBackgroundHold: (() => void) | null = null;
let releaseHostWatch: (() => void) | null = null;

export const canTalk = (botId?: string) => canListen(botId);

/** Starts talking in a chat (ending a talk somewhere else). */
export function startTalk(chatId: string, botId?: string) {
  endTalk();
  const resolvedBotId = botId ?? useApp.getState().parts.chats?.find((chat) => chat.id === chatId)?.botId;
  const hostId = resolveVoiceHost({ chatId, botId: resolvedBotId });
  if (!hostId || !isVoiceHostActive(hostId)) {
    showToast("That computer is not connected.", "error");
    return;
  }
  if (!canListen(resolvedBotId, hostId)) {
    showToast("This needs the newest Botkins app.", "error");
    return;
  }
  const mine = ++generation;
  releaseBackgroundHold ??= holdBackgroundLink("voice");
  releaseHostWatch = useApp.subscribe(() => {
    if (generation === mine && !isVoiceHostActive(hostId)) failTalk("That computer is not connected.");
  });
  useTalk.setState({ chatId, phase: "listening", heard: "", level: 0, problem: "" });
  void loop(chatId, hostId, resolvedBotId, () => generation === mine && isVoiceHostActive(hostId));
}

/** Ends the talk: stops listening and stops what is being read. */
export function endTalk() {
  stopTalk();
  useTalk.setState({ chatId: null, phase: "off", heard: "", level: 0, problem: "" });
}

/** Ends the talk with a failure: the bar stays, offline, with the problem on its second line until tapped. */
function failTalk(problem: string) {
  const chatId = useTalk.getState().chatId;
  stopTalk();
  useTalk.setState({ chatId, phase: "off", heard: "", level: 0, problem });
}

/** Takes a failed talk's bar away. */
export function clearTalkProblem() {
  if (useTalk.getState().phase === "off") useTalk.setState({ chatId: null, problem: "" });
}

function stopTalk() {
  generation++;
  releaseHostWatch?.();
  releaseHostWatch = null;
  releaseBackgroundHold?.();
  releaseBackgroundHold = null;
  session?.cancel();
  session = null;
  work?.end();
  work = null;
  for (const update of updates.splice(0)) update.said(false);
  void talkWorkingSound.stop();
  if (useTalk.getState().phase !== "off") stopSpeech();
}

/** While the reply is read: stop reading and listen again. */
export function skipToListening() {
  if (useTalk.getState().phase === "speaking") stopSpeech();
}

async function loop(chatId: string, hostId: string, initialBotId: string | undefined, alive: () => boolean) {
  // The bot reads in its own voice when it has one.
  const botId = initialBotId ?? useApp.getState().parts.chats?.find((chat) => chat.id === chatId)?.botId;
  let silent = 0;
  let quietSince = Date.now();
  const chat = chatAccess(chatId, hostId);
  const { work: call } = (work = followChat(chat, {
    aloud: true,
    waitMs: REPLY_MS,
    tell: (text, { wanted }) =>
      new Promise((said) => {
        updates.push({ text, wanted, said });
        updateCame?.();
      }),
  }));
  while (alive()) {
    const update = updates.shift();
    if (update) {
      const wanted = update.wanted();
      update.said(wanted);
      if (!wanted) continue;
      useTalk.setState({ phase: "speaking", problem: "" });
      await say(update.text, alive, hostId, botId);
      silent = 0;
      quietSince = Date.now();
      continue;
    }
    useTalk.setState({ phase: "listening", heard: "", level: 0, problem: "" });
    const said = await hearOnce(alive, hostId, botId);
    if (!alive()) return;
    const failed = useTalk.getState().problem;
    if (failed) return failTalk(failed);
    if (!said) {
      if (updates.length) continue;
      // Nothing was said: once more, then the talk ends by itself. While the bot works, its answer is still to come.
      if (chat.read()?.busy && Date.now() - quietSince < QUIET_WORK_MS) silent = 0;
      else if (++silent >= 2) break;
      continue;
    }
    silent = 0;
    quietSince = Date.now();
    useTalk.setState({ phase: "thinking", heard: said, level: 0 });
    // The bot works: a chime, then a quiet tick, unless the reply comes within the grace window.
    talkWorkingSound.start(phoneWorkingLevel(botId, undefined, undefined, hostId));
    let reply: string;
    try {
      reply = await call.ask(said, chat.tag);
    } finally {
      // The reply waits for the fade, so the two never overlap.
      await talkWorkingSound.stop();
    }
    if (!alive()) return;
    if (reply.startsWith("The message didn't reach the bot")) return failTalk("That didn't reach your computer.");
    useTalk.setState({ phase: "speaking" });
    await say(reply, alive, hostId, botId);
    quietSince = Date.now();
  }
  if (alive()) endTalk();
}

/** Listens for one turn of speech. Resolves with what was said, or "" when nothing was. */
function hearOnce(alive: () => boolean, hostId: string, botId?: string): Promise<string> {
  return new Promise((resolve) => {
    const onPhone = sttProviderFor({ hostId }) === "device";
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
      updateCame = null;
      clearTimeout(nothing);
      clearTimeout(longest);
      session = null;
      resolve(text());
    };
    const handlers: Handlers = {
      onText: (heard, final) => {
        if (final) {
          if (heard.trim()) finals.push(heard.trim());
          partial = "";
        } else partial = heard;
        if (done) return;
        spoke = true;
        useTalk.setState({ heard: text() });
        // The phone's recognizer keeps listening; a pause in the words ends the turn.
        if (onPhone) {
          if (pause) clearTimeout(pause);
          pause = setTimeout(() => session?.stop(), PAUSE_MS);
        }
      },
      setLevel: (level) => {
        if (done) return;
        useTalk.setState({ level });
        // A recording has no words yet: its loudness says when the person spoke and when they stopped.
        if (onPhone) return;
        const now = Date.now();
        if (level >= LOUD) {
          spoke = true;
          lastLoud = now;
        } else if (spoke && now - lastLoud > PAUSE_MS) session?.stop();
      },
      quiet: () => {
        if (!done) useTalk.setState({ phase: "sending", level: 0 });
      },
      ended: finish,
      // The same plain words Live and dictation use, on the bar's second line.
      failed: (problem) => {
        if (!done) useTalk.setState({ problem });
      },
    };
    const nothing = setTimeout(() => {
      if (!spoke) session?.cancel();
    }, NOTHING_MS);
    const longest = setTimeout(() => session?.stop(), LONGEST_MS);
    // The bot has something to say, and the person isn't speaking: it goes first, then the phone listens again.
    updateCame = () => {
      if (!spoke) session?.cancel();
    };
    void listen(handlers, botId, hostId).then(
      (started) => {
        if (!started) return finish();
        if (done || !alive()) return started.cancel();
        session = started;
        if (updates.length) updateCame?.();
      },
      () => finish(),
    );
  });
}

/** Reads `text` aloud and resolves when it is over (or was stopped). */
function say(text: string, alive: () => boolean, hostId: string, botId?: string): Promise<void> {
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
    speakText(id, text, { quiet: true, botId, hostId });
    check();
  });
}
