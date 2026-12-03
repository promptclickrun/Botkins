// Where a local speech model runs for one bot: "This phone" or the computer it is paired with. The
// choice is this phone's own, kept on the phone and never sent to the computer, scoped by
// computer, bot and use (reading aloud or dictation), the way Bighelp's OnDeviceVoiceChoices keeps
// a voice per computer and agent. The bot "" is the default for every bot on that computer.
//
// The rules, pure for the tests. runLocation.ts keeps the choices in the keychain like the phone's
// other voice choices (prefs.ts).
import type { PhoneUse } from "./catalog";

export type RunWhere = "phone" | "host";
export type RunChoice = { where: RunWhere; model: string; voice?: string };
export type RunChoices = Record<string, RunChoice>;

/** A bound far above real use; past it the oldest-named entry makes room. */
export const MAX_CHOICES = 64;

/** One entry per computer, bot and use. The computer's id is length-prefixed so no two scopes can read the same. */
export const choiceKey = (host: string, botId: string, use: PhoneUse) => host.length + ":" + host + "|" + botId + "|" + use;

/** The choice for this bot, else the computer's default for the use, else none (the computer runs it). */
export function choiceFor(choices: RunChoices, host: string | null | undefined, botId: string | undefined, use: PhoneUse): RunChoice | undefined {
  if (!host) return undefined;
  return (botId ? choices[choiceKey(host, botId, use)] : undefined) ?? choices[choiceKey(host, "", use)];
}

/** The choices with one set (or cleared with null), bounded. */
export function withChoice(choices: RunChoices, host: string, botId: string, use: PhoneUse, choice: RunChoice | null): RunChoices {
  const next = { ...choices };
  const key = choiceKey(host, botId, use);
  delete next[key];
  if (choice) {
    const keys = Object.keys(next).sort();
    while (keys.length >= MAX_CHOICES) delete next[keys.shift()!];
    next[key] = choice;
  }
  return next;
}

export type RunPlan =
  /** Run on this phone with this model. */
  | { where: "phone"; model: string; voice?: string }
  /** Run on the computer. `fallback` says why when the phone was chosen and can't (shown to the person). */
  | { where: "host"; fallback?: string };

/**
 * Where a local model runs now. Only a choice of "This phone" with the model installed on a phone
 * that can run it runs here; anything else runs on the computer, and says why when the phone was
 * chosen. The computer is the only fallback: never a cloud provider.
 */
export function resolveRun(choice: RunChoice | undefined, phone: { available: boolean; installed: (model: string) => boolean; name: (model: string) => string }, hostName: string): RunPlan {
  if (!choice || choice.where !== "phone") return { where: "host" };
  if (!phone.available) return { where: "host", fallback: "This phone can't run local models. Using " + hostName + "." };
  if (!phone.installed(choice.model)) return { where: "host", fallback: phone.name(choice.model) + " isn't on this phone yet. Using " + hostName + "." };
  return { where: "phone", model: choice.model, ...(choice.voice && { voice: choice.voice }) };
}

/** What a model's row says about where it runs. */
export const runLabel = (where: RunWhere, hostName: string) => (where === "phone" ? "This phone" : hostName);

