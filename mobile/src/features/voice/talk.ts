// Talking with a bot by turns, on the one voice button: the phone listens, what was said is sent to
// the chat as a normal message, the bot's reply is read aloud, and the phone listens again. It uses
// the dictation and the reading aloud chosen in Settings › Voice. Live voice, when it is on, takes
// the button instead (full duplex; see VoiceDock.tsx).
//
// One talk at a time, app-wide. It ends when the person ends it, when nothing is said twice in a
// row, when the bot needs an answer on the screen, or when the chat's screen closes.
import { create } from "zustand";
import { holdBackgroundLink } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { chatAccess } from "./chatAccess";
import { canListen, type Handlers, listen, type Session } from "./dictation";
import { askBot } from "./live/askBot";
import { LOOK_AT_PHONE, NO_REPLY, STILL_WORKING } from "./live/askBot";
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

let generation = 0;
let session: Session | null = null;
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
  while (alive()) {
    useTalk.setState({ phase: "listening", heard: "", level: 0, problem: "" });
    const said = await hearOnce(alive, hostId, botId);
    if (!alive()) return;
    const failed = useTalk.getState().problem;
    if (failed) return failTalk(failed);
    if (!said) {
      // Nothing was said: once more, then the talk ends by itself.
      if (++silent >= 2) break;
      continue;
    }
    silent = 0;
    useTalk.setState({ phase: "thinking", heard: said, level: 0 });
    // The bot works: a chime, then a quiet tick, unless the reply comes within the grace window.
    talkWorkingSound.start(phoneWorkingLevel(botId, undefined, undefined, hostId));
    let reply: string;
    try {
      reply = await askBot(said, chatAccess(chatId, hostId));
    } finally {
      // The reply waits for the fade, so the two never overlap.
      await talkWorkingSound.stop();
    }
    if (!alive()) return;
    if (reply.startsWith("The message didn't reach the bot")) return failTalk("That didn't reach your computer.");
    useTalk.setState({ phase: "speaking" });
    if (reply === LOOK_AT_PHONE) {
      // The bot asked for an approval or an answer: it is on the screen, and the talk stops for it.
      await say("I need your answer on the screen.", alive, hostId, botId);
      break;
    }
    await say(reply === NO_REPLY ? "Done." : reply === STILL_WORKING ? "I'm still working on it. The answer will be in the chat." : reply, alive, hostId, botId);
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
    void listen(handlers, botId, hostId).then(
      (started) => {
        if (!started) return finish();
        if (done || !alive()) return started.cancel();
        session = started;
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
