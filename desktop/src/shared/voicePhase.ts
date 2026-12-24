// One set of words for every voice surface on both apps: talking by turns (Talk), Live voice and
// dictation, on the phone and on the computer. Shared with the phone (`mobile/src/features/voice/phase.ts`
// re-exports it), so both say the same thing for the same state. Plain logic only.

/** What a voice surface is doing. `offline` is the terminal label: the session is over or never started. */
export type VoicePhase = "starting" | "listening" | "sending" | "thinking" | "speaking" | "offline";

export const VOICE_PHASES: readonly VoicePhase[] = ["starting", "listening", "sending", "thinking", "speaking", "offline"];

/** Talking by turns on the phone (`talk.ts`). `off` shows as offline. */
export type TalkPhase = "off" | "listening" | "sending" | "thinking" | "speaking";

export function talkPhase(phase: TalkPhase): VoicePhase {
  return phase === "off" ? "offline" : phase;
}

/** A live call on the phone (`live/types.ts`). `ended` is the terminal label; it shows as offline. */
export type LiveStatus = "starting" | "listening" | "thinking" | "speaking" | "ended";

export function livePhase(status: LiveStatus): VoicePhase {
  return status === "ended" ? "offline" : status;
}

/** The computer's live call (`desktop/src/voice.ts`, `LiveState`), reduced to what decides the phase and lines. */
export type DesktopLive = {
  status: "starting" | "live" | "ended" | "error";
  speaking: "you" | "bot" | null;
  working: boolean;
  botName?: string;
  error?: string;
  captions?: readonly VoiceCaption[];
};

export function desktopLivePhase(state: DesktopLive | null | undefined): VoicePhase {
  if (!state || state.status === "ended" || state.status === "error") return "offline";
  if (state.status === "starting") return "starting";
  if (state.speaking === "bot") return "speaking";
  if (state.working) return "thinking";
  return "listening";
}

/** The bot name and two lines for desktop LiveVoice, using the call's own bot when the call belongs to another chat. */
export function desktopLiveLines(state: DesktopLive, chatBot: string, options: { asking?: boolean; elsewhere?: boolean } = {}) {
  const name = (options.elsewhere ? state.botName : chatBot)?.trim() || "Your bot";
  const phase = desktopLivePhase(state);
  const failed = state.status === "error";
  const second =
    options.elsewhere && !failed
      ? "Live voice is on in another chat"
      : secondLine({ phase, bot: name, error: failed ? state.error || null : null, asking: !options.elsewhere && !!options.asking, captions: state.captions });
  return { name, phase, first: phaseLine(phase, name), second };
}

/** Dictation into the message box on the computer (`ComposerVoice.tsx`). */
export type DictationState = { recording: boolean; busy: boolean; starting?: boolean };

export function dictationPhase(state: DictationState): VoicePhase {
  if (state.starting) return "starting";
  if (state.recording) return "listening";
  if (state.busy) return "sending";
  return "offline";
}

/** Line 1 on every voice surface: what the bot is doing, from the phase alone. */
export function phaseLine(phase: VoicePhase, bot: string): string {
  const name = bot.trim() || "Your bot";
  if (phase === "sending") return "Sending to " + name;
  return name + " is " + phase;
}

/** One line a person or the bot said. */
export type VoiceCaption = { role: "user" | "assistant"; text: string };

/**
 * Line 2: the first of these that applies. The error in plain words, then "{Bot} needs you" while an ask
 * is open, then the newest caption (the person while listening, the bot while speaking), then nothing.
 */
export function secondLine(input: { phase: VoicePhase; bot: string; error?: string | null; asking?: boolean; captions?: readonly VoiceCaption[] }): string {
  const error = input.error?.trim();
  if (error) return error;
  if (input.asking) return (input.bot.trim() || "Your bot") + " needs you";
  return liveCaption(input.phase, input.captions ?? []);
}

/** The newest caption for the phase: what the person says while listening, what the bot says while speaking. */
export function liveCaption(phase: VoicePhase, captions: readonly VoiceCaption[]): string {
  const role = phase === "listening" ? "user" : phase === "speaking" ? "assistant" : null;
  if (!role) return "";
  for (let i = captions.length - 1; i >= 0; i--) {
    const caption = captions[i];
    if (caption.role === role && caption.text.trim()) return caption.text.trim();
  }
  return "";
}

/** The five ways a voice surface fails, in the person's words. */
export type VoiceProblem = "mic-blocked" | "no-mic" | "mic-unavailable" | "start-failed" | "transcribe-failed";

export const VOICE_PROBLEMS: readonly VoiceProblem[] = ["mic-blocked", "no-mic", "mic-unavailable", "start-failed", "transcribe-failed"];

/** Where to unblock the microphone differs by platform, so each app passes its own words for that one. */
export function problemWords(problem: VoiceProblem, where: { micSettings: string }): string {
  switch (problem) {
    case "mic-blocked": return "Microphone is blocked. Allow it in " + where.micSettings + ".";
    case "no-mic": return "No microphone found.";
    case "mic-unavailable": return "Microphone isn't available right now.";
    case "start-failed": return "Couldn't start voice. Try again.";
    case "transcribe-failed": return "Couldn't hear that. Try again.";
  }
}

function errorText(error: unknown) {
  const field = (key: string) => (typeof error === "object" && error && key in error ? String((error as Record<string, unknown>)[key] ?? "") : "");
  const message = typeof error === "string" ? error : field("message");
  return { name: field("name"), code: field("code"), message };
}

/**
 * Whether the computer (`code: "remote"`) or a provider said it. They name permissions, blocks and things that
 * aren't available of their own ("is not allowed by config"), which say nothing of the microphone here.
 */
const said = (code: string, message: string) => code === "remote" || /^(?:OpenAI|Azure|Gemini|ElevenLabs)\b/.test(message.trim());

function classifyProblem(error: unknown): VoiceProblem | null {
  const { name, code, message } = errorText(error);
  const text = (name + " " + code + " " + message).toLowerCase();
  if (said(code, message)) return /transcri|recogni|no-speech|didn't catch|couldn't hear|couldn't read that/.test(text) ? "transcribe-failed" : null;
  if (/notallowed|not-allowed|not allowed|securityerror|permission|denied|blocked|e_microphone|access is off|can't use the microphone/.test(text)) return "mic-blocked";
  if (/notfound|no microphone|no input device|devicesnotfound|no audio input|requested device not found/.test(text)) return "no-mic";
  if (/notreadable|trackstart|could not start audio source|audio-capture|e_audio|in use|busy|isn't available|not available|unavailable|couldn't be opened|could not be started|couldn't start the microphone|microphone couldn't start/.test(text)) return "mic-unavailable";
  if (/transcri|recogni|no-speech|didn't catch|couldn't hear|couldn't read that/.test(text)) return "transcribe-failed";
  return null;
}

/**
 * Which of the five a failure is. It reads the error's name, code and text (a browser DOMException,
 * Electron's "Error invoking remote method …", a native module's code) so none of those reach the
 * screen; anything it can't place is `fallback`. The five sentences map back to themselves.
 */
export function voiceProblem(error: unknown, fallback: VoiceProblem = "start-failed"): VoiceProblem {
  return classifyProblem(error) ?? fallback;
}

/**
 * A failure, as one line the person reads. A known microphone or transcription failure is always one of the
 * five sentences. Anything else uses `fallback`, unless it already is a plain sentence written for a person
 * (a setup step from the computer, such as a missing key or a provider change): that one is kept, because it
 * says what to do. Technical text (Electron's IPC prefix, a DOMException or other `…Error` name, a stack) never is.
 */
export function problemLine(error: unknown, where: { micSettings: string }, fallback: VoiceProblem = "start-failed"): string {
  const { name, message } = errorText(error);
  const plain = message.trim();
  const named = !!name && name !== "Error";
  const technical = /error invoking|domexception|\bat \S+:\d|[{}<>\r\n]/i.test(plain);
  // Provider permissions are unrelated to microphone access. A deployment name can itself
  // contain words such as "failed" or "NotFound". Keep the host's bounded, plain refusal.
  const providerRefusal = /^(?:(?:OpenAI|Azure|Gemini|ElevenLabs) (?:returned [45]\d\d|refused the call|ended the call): |Azure (?:couldn't find the|can't use) deployment )/.test(plain);
  if (!named && fallback === "start-failed" && providerRefusal) {
    const exception = /\b[A-Za-z]+Error(?:\s|:|$)/i.test(plain);
    return technical || exception || plain.length > 260 ? problemWords(fallback, where) : plain;
  }
  const matched = classifyProblem(error);
  if (matched) return problemWords(matched, where);
  if (fallback !== "start-failed" && fallback !== "transcribe-failed") return problemWords(fallback, where);
  // A DOMException or other named error is the platform's, never a sentence for the person.
  const generic = /\b[A-Za-z]*Error\b|^\w+:|couldn't start|could not start|failed/i.test(plain);
  return named || technical || generic || plain.length > 160 || !/^[A-Z]/.test(plain) ? problemWords(fallback, where) : plain;
}

/**
 * The Watch app and the PiP window compare the older words (`connecting`, `talking`, `ended`). They are
 * translated here, at the boundary, so neither native app needs a new build.
 */
export type WireStatus = "idle" | "connecting" | "listening" | "thinking" | "talking" | "ended" | "error";

export function wireStatus(phase: VoicePhase, state: { error?: boolean; idle?: boolean } = {}): WireStatus {
  if (state.error) return "error";
  switch (phase) {
    case "starting": return "connecting";
    case "speaking": return "talking";
    case "offline": return state.idle ? "idle" : "ended";
    case "sending": return "thinking";
    default: return phase;
  }
}

/** The Watch's and the PiP's word for a phone live status. */
export function liveWireStatus(status: LiveStatus): WireStatus {
  return wireStatus(livePhase(status));
}
