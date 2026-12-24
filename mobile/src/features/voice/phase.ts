// The voice phases and their two lines. The rules are shared with the desktop app; edit
// desktop/src/shared/voicePhase.ts. This file adds the phone's words for a failure.
import { problemLine, problemWords, type VoiceProblem } from "../../../../desktop/src/shared/voicePhase";

export * from "../../../../desktop/src/shared/voicePhase";

/** How a talk by turns fails when it isn't the sound. */
export const NOT_CONNECTED = "That computer is not connected.";
export const NOT_SENT = "That didn't reach your computer.";

const WHERE = { micSettings: "the phone's Settings" };

/** A failure on this phone, in plain words. Talk, Live and dictation all use it. */
export function phoneProblem(problem: VoiceProblem): string {
  return problemWords(problem, WHERE);
}

/** Any thrown error or native message, as the line the person reads (`problemLine`). */
export function phoneProblemOf(error: unknown, fallback: VoiceProblem = "start-failed"): string {
  return problemLine(error, WHERE, fallback);
}

/**
 * Why a live call has a problem. `sound` is what this phone's own microphone or speaker failed with; only that can
 * be about the microphone. Everything else was said by the computer, the provider or the connection.
 */
export function phoneCallProblem(error: unknown, sound?: unknown): string {
  if (sound) return phoneProblemOf(sound);
  const { name, message } = error instanceof Error ? error : { name: "", message: String(error ?? "") };
  return phoneProblemOf({ name, message, code: "remote" });
}
