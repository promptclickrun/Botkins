// CarPlay: the pure rules for what the car shows and when a tap may start a call. No React Native
// imports, so tests/car.test.ts runs them.
//
// The car never shows a message, a project, an approval or an answer. It shows bots, one face, and one
// of five short states. A request waits on the phone. No line here tells anyone to pick the iPhone up;
// the one that needs it (`permission`) waits for the car to be parked.
import type { LiveStatus } from "@/features/voice/live/types";
import type { TalkPhase } from "@/features/voice/phase";

/** CPGridTemplateMaximumItems in the iOS 27.1 SDK. CarPlay itself would cut a longer team. */
export const CAR_ROSTER_MAX = 8;

/** One bot as the car offers it. `id` and `host` route the call; with several computers `id` names its own. */
export type CarBot = {
  id: string;
  host: string;
  name: string;
  /** For the team, longest first (CPGridButton picks the longest that fits). The computer follows a name two bots share. */
  titles: string[];
};
type Listed = { id: string; name: string; host: string; computer: string };

/** The team: the first bots of the person's own order. Two with the same name say which computer they are on. */
export function carTeam(bots: readonly Listed[]): CarBot[] {
  const shown = bots.slice(0, CAR_ROSTER_MAX);
  const count = new Map<string, number>();
  for (const bot of shown) count.set(fold(bot.name), (count.get(fold(bot.name)) ?? 0) + 1);
  return shown.map(({ id, host, name: given, computer }) => {
    const name = given.trim() || "Botkin";
    const shared = (count.get(fold(given)) ?? 0) > 1;
    const long = shared ? `${name} · ${computer.trim() || "Computer"}` : name;
    const short = shared ? `${shorten(name, 12)} · ${shorten(computer.trim() || "Computer", 8)}` : shorten(name, 12);
    return { id, host, name, titles: [...new Set([long, short])] };
  });
}

const fold = (name: string) => name.trim().toLocaleLowerCase();

/** A long name cut on a word where it can be, with an ellipsis. Never cuts inside a surrogate pair. */
export function shorten(text: string, max: number): string {
  const chars = [...text.trim()];
  if (chars.length <= max) return chars.join("");
  const cut = chars.slice(0, max - 1).join("");
  const space = cut.lastIndexOf(" ");
  return (space >= Math.floor(max / 2) ? cut.slice(0, space) : cut).trimEnd() + "…";
}

/** The CPVoiceControlTemplate states. The SDK allows five, so a computer that can't be reached is an alert. */
export const CAR_STATES = ["connecting", "listening", "working", "speaking", "muted"] as const;
export type CarState = (typeof CAR_STATES)[number];

/**
 * The state the car shows. `working`: the bot is still busy in its thread after the voice went back to
 * listening. A muted microphone is said before anything else, so nobody talks to a bot that can't hear.
 */
export function carState({ status, muted, working }: { status: LiveStatus; muted: boolean; working: boolean }): CarState {
  if (status === "starting") return "connecting";
  if (muted) return "muted";
  if (status === "speaking") return "speaking";
  return status === "thinking" || working ? "working" : "listening";
}

/** A talk by turns in a live call's words, which the car's states are made of. */
export const turnStatus = (phase: TalkPhase): LiveStatus => (phase === "off" ? "ended" : phase === "sending" ? "thinking" : phase);

/** A state's title, longest first. */
export function carStateTitles(state: CarState, name: string): string[] {
  if (state === "muted") return ["Muted"];
  if (state === "connecting") return ["Connecting"];
  return [...new Set([`${name} is ${state}`, `${shorten(name, 14)} is ${state}`, state[0]!.toUpperCase() + state.slice(1)])];
}

/** Why there is no team to show. */
export type CarEmpty = "loading" | "locked" | "pair" | "revoked" | "offline" | "voice" | "none";
export const EMPTY_WORDS: Record<CarEmpty, { title: string; subtitle: string }> = {
  loading: { title: "Connecting", subtitle: "" },
  locked: { title: "Your bots aren't available yet", subtitle: "This iPhone hasn't been unlocked since it restarted." },
  pair: { title: "No computer yet", subtitle: "Botkins isn't paired with a computer." },
  revoked: { title: "This iPhone was removed", subtitle: "Your computer no longer accepts it." },
  offline: { title: "Your computer can't be reached", subtitle: "Your team shows up when it's back." },
  voice: { title: "Voice isn't available", subtitle: "You can't talk with your bots from this iPhone." },
  none: { title: "No bots yet", subtitle: "Your computer has no bots to talk to." },
};

/** A failure with a line of its own for the car. */
export class CarProblem extends Error {
  constructor(readonly reason: CarReason) {
    super(CAR_REASONS[reason]);
  }
}
export type CarReason = "locked" | "pair" | "revoked" | "offline" | "voice" | "gone" | "microphone" | "permission" | "unheard" | "ai" | "failed";
export const CAR_REASONS: Record<CarReason, string> = {
  locked: "This iPhone hasn't been unlocked yet.",
  pair: "Botkins isn't paired with a computer.",
  revoked: "Your computer no longer accepts this iPhone.",
  offline: "Your computer can't be reached.",
  voice: "You can't talk with this bot from here.",
  gone: "That bot isn't available now.",
  microphone: "Botkins can't use the microphone.",
  permission: "When you're parked, open Botkins on your iPhone to allow the microphone.",
  unheard: "Botkins couldn't make out any words.",
  ai: "AI sharing is off.",
  failed: "The call couldn't go on.",
};

/**
 * What went wrong, as one of the car's own lines. The computer's or the provider's words never reach the
 * car: they can be long, technical, or tell a driver to open a setting.
 */
export function carProblemLine(problem: unknown): string {
  if (problem instanceof CarProblem) return problem.message;
  const text = (problem instanceof Error ? problem.message : typeof problem === "string" ? problem : "").toLowerCase();
  if (/ai sharing|permission withdrawn|sharing with ai/.test(text)) return CAR_REASONS.ai;
  if (/microphone/.test(text)) return CAR_REASONS.microphone;
  if (/couldn't hear that/.test(text)) return CAR_REASONS.unheard;
  if (/revoked|removed this|pair (again|with this)/.test(text)) return CAR_REASONS.revoked;
  if (/not connected|no longer connected|can't be reached|didn't reach|reply was lost|offline|network|connection|timed out/.test(text)) return CAR_REASONS.offline;
  return CAR_REASONS.failed;
}

/**
 * The voice's words about a request, for someone who is driving. voice-call.mjs says where the person
 * answers it, which is a screen. In the car it only waits.
 */
export function carWords(text: string): string {
  const waits = "It can wait in the chat until the drive is over. Nothing is approved by voice.";
  // The second is what a talk by turns says, in the bot's own voice.
  return text.replaceAll("It is on screen in the chat, where you can answer it. I can't answer it for you.", waits).replaceAll("It is on screen in the chat.", waits);
}

/** How long a phone call or Siri may hold the sound before the talk ends instead of coming back by itself. */
export const INTERRUPTION_MS = 30_000;
