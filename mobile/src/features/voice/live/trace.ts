// What happened in the last live voice calls, step by step and without content: event names, times and
// numbers only, never words, sound, ids or addresses. Kept in memory for Settings › About › Diagnostics,
// so a call that went quiet can be followed from the bot's answer to the speaker. Pure, for the tests.

export type VoiceTraceEntry = { at: number; event: string; value?: number };

const MAX_ENTRIES = 400;
const entries: VoiceTraceEntry[] = [];
const NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** `event` is a fixed name from the code (lower case, digits and dashes). Anything else is refused, so no text can get in. `ageMs`: how long ago it was. */
export function traceVoice(event: string, value?: number, ageMs = 0): void {
  if (!NAME.test(event)) return;
  entries.push({ at: Date.now() - Math.max(0, ageMs), event, ...(typeof value === "number" && Number.isFinite(value) && { value: Math.round(value) }) });
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
}

export const voiceTrace = (): VoiceTraceEntry[] => entries.map((entry) => ({ ...entry }));

export function clearVoiceTrace(): void {
  entries.length = 0;
}
