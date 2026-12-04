// React hooks over the phone's engines and run-location choices.
import type { LocalVoiceModel } from "@/link/types";
import { useApp } from "@/state/store";
import type { PhoneUse } from "./catalog";
import { phoneModelHere, phoneModelsHere, usePhoneModels } from "./engine";
import { applyBotPick, applyPick, HOST_ONLY, localPicks, pickedForBot, pickedLocal } from "./pick";
import { choiceFor, choiceKey, type RunWhere, setRunChoice, useRunChoices } from "./runLocation";

/** The computer in use: its id scopes the choices, and its name is what a row says. */
export function useHost(): { id: string | null; name: string } {
  const id = useApp((state) => state.pairing?.serverId ?? null);
  const paired = useApp((state) => state.pairing?.name);
  const meta = useApp((state) => state.parts.meta?.name);
  return { id, name: paired || meta || "Your computer" };
}

/** Where a catalog model runs for `botId` ("" for every bot), as chosen on this phone. */
export function useRunsOn(modelId: string, use: PhoneUse, botId = ""): RunWhere {
  const host = useHost();
  const choice = useRunChoices((choices) => choiceFor(choices, host.id, botId || undefined, use));
  return choice?.where === "phone" && choice.model === modelId && !!phoneModelHere(modelId) ? "phone" : "host";
}

export const usePhoneInstalled = (id: string) => usePhoneModels((state) => !!state.installed[id]);

/** The Model row for Local models: every installed model for `use`, on this phone and on the computer, and the one in use. */
export function useLocalPicks(use: PhoneUse, hostModels: LocalVoiceModel[] | undefined, hostModel: string | undefined) {
  const host = useHost();
  const installed = usePhoneModels((state) => state.installed);
  const choice = useRunChoices((choices) => choiceFor(choices, host.id, undefined, use));
  const isInstalled = (id: string) => !!installed[id] && !!phoneModelHere(id);
  const picks = localPicks(use, { name: host.name, models: hostModels ?? [] }, { models: phoneModelsHere(), installed: isInstalled });
  const value = pickedLocal(choice, isInstalled, hostModel, picks);
  const pick = (next: string) => {
    const change = applyPick(next);
    if (host.id) setRunChoice(host.id, "", use, change.run);
    return change.hostModel;
  };
  return { picks, value, pick };
}

/**
 * A bot's own Model row for Local models. Reading lists every installed model; dictation lists this
 * phone's and the computer as one row, because a bot keeps no dictation model of its own there.
 * `pick` saves this phone's choice for the bot and returns the bot's own computer model ("" clears it).
 */
export function useBotLocalPicks(botId: string, use: PhoneUse, hostModels: LocalVoiceModel[] | undefined, ownHostModel: string | undefined) {
  const host = useHost();
  const installed = usePhoneModels((state) => state.installed);
  const own = useRunChoices((choices) => (host.id ? choices[choiceKey(host.id, botId, use)] : undefined));
  const isInstalled = (id: string) => !!installed[id] && !!phoneModelHere(id);
  const all = localPicks(use, { name: host.name, models: hostModels ?? [] }, { models: phoneModelsHere(), installed: isInstalled });
  const picks = use === "reading" ? all : [...all.filter((item) => item.value.startsWith("phone:")), { value: HOST_ONLY, label: host.name, subtitle: "The model in Settings" }];
  const value = pickedForBot(own, isInstalled, use === "reading" ? ownHostModel : undefined, picks);
  const pick = (next: string) => {
    const change = applyBotPick(next);
    if (host.id) setRunChoice(host.id, botId, use, change.run);
    return change.hostModel;
  };
  /** The voice of the phone model this bot runs here, kept with this phone's choice for the bot. */
  const setVoice = (voice: string | undefined) => {
    if (host.id && own?.where === "phone") setRunChoice(host.id, botId, use, { where: "phone", model: own.model, ...(voice && { voice }) });
  };
  return { picks, value, pick, voice: own?.where === "phone" ? own.voice : undefined, setVoice };
}
export const usePhoneJob = (id: string) => usePhoneModels((state) => state.jobs[id]);
