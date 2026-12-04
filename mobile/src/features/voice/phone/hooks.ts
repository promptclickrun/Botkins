// React hooks over the phone's engines and run-location choices.
import type { LocalVoiceModel } from "@/link/types";
import { useApp } from "@/state/store";
import type { PhoneUse } from "./catalog";
import { phoneModelHere, phoneModelsHere, usePhoneModels } from "./engine";
import { applyPick, localPicks, pickedLocal } from "./pick";
import { choiceFor, type RunWhere, setRunChoice, useRunChoices } from "./runLocation";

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
export const usePhoneJob = (id: string) => usePhoneModels((state) => state.jobs[id]);
