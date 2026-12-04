// The Model row in Settings › Voice › Reading aloud and Dictation when the provider is Local models:
// every model installed on the computer or on this phone, each saying where it runs. Picking a
// phone model saves the phone's run choice (runLocation.ts) and needs nothing on the computer;
// picking a computer model saves the computer's choice and runs it there. Pure, for the tests.
import type { LocalVoiceModel } from "@/link/types";
import type { PhoneModel, PhoneUse } from "./catalog";
import type { RunChoice } from "./runRules";

export type LocalPick = { value: string; label: string; subtitle?: string };

const PHONE = "phone:";
const HOST = "host:";

/** Installed models for one use: this phone's first, then the computer's. Blank when neither has one. */
export function localPicks(use: PhoneUse, host: { name: string; models: LocalVoiceModel[] }, phone: { models: PhoneModel[]; installed: (id: string) => boolean }): LocalPick[] {
  const kind = use === "reading" ? "tts" : "stt";
  const onPhone = phone.models.filter((model) => model.use === use && phone.installed(model.id)).map((model) => ({ value: PHONE + model.id, label: model.name, subtitle: "This phone" }));
  const onHost = host.models.filter((model) => model.kind === kind && model.installed).map((model) => ({ value: HOST + model.id, label: model.name, subtitle: host.name }));
  return [...onPhone, ...onHost];
}

/** The row's value now: this phone's choice when it runs a model here, else the computer's chosen model, else its first installed one. */
export function pickedLocal(choice: RunChoice | undefined, phoneInstalled: (id: string) => boolean, hostModel: string | undefined, picks: LocalPick[]): string {
  if (choice?.where === "phone" && phoneInstalled(choice.model)) return PHONE + choice.model;
  if (hostModel && picks.some((pick) => pick.value === HOST + hostModel)) return HOST + hostModel;
  return picks.find((pick) => pick.value.startsWith(HOST))?.value ?? picks[0]?.value ?? "";
}

/** What picking `value` changes: this phone's run choice for every bot, and the computer's model (undefined leaves it as it is). */
export function applyPick(value: string): { run: RunChoice | null; hostModel?: string } {
  if (value.startsWith(PHONE)) return { run: { where: "phone", model: value.slice(PHONE.length) } };
  return { run: null, hostModel: value.slice(HOST.length) };
}

/**
 * A bot's own pick on its Voice page: "" (Same as Settings) unless this phone has a choice for the
 * bot. A phone choice whose model is gone, or a computer choice, shows the computer model the bot
 * keeps (`hostModel`, its own tts.model), else the computer named on its own (`hostOnly`).
 */
export function pickedForBot(own: RunChoice | undefined, phoneInstalled: (id: string) => boolean, hostModel: string | undefined, picks: LocalPick[]): string {
  if (own?.where === "phone" && phoneInstalled(own.model)) return PHONE + own.model;
  if (hostModel && picks.some((pick) => pick.value === HOST + hostModel)) return HOST + hostModel;
  if (own?.where === "host") return HOST_ONLY;
  return "";
}

/** The computer, with the model Settings chose there: dictation has no model of a bot's own. */
export const HOST_ONLY = "host:";

/** What a bot's pick changes: this phone's choice for the bot (null follows Settings) and the bot's own computer model ("" clears it). */
export function applyBotPick(value: string): { run: RunChoice | null; hostModel: string } {
  if (!value) return { run: null, hostModel: "" };
  if (value.startsWith(PHONE)) return { run: { where: "phone", model: value.slice(PHONE.length) }, hostModel: "" };
  return { run: { where: "host", model: "" }, hostModel: value.slice(HOST.length) };
}

/** A Local models provider still needs a model when neither the computer nor this phone has one installed. */
export const localReady = (picks: LocalPick[]) => picks.length > 0;
