// React hooks over the phone's engines and run-location choices.
import { useApp } from "@/state/store";
import type { PhoneUse } from "./catalog";
import { phoneModelHere, usePhoneModels } from "./engine";
import { choiceFor, type RunWhere, useRunChoices } from "./runLocation";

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
export const usePhoneJob = (id: string) => usePhoneModels((state) => state.jobs[id]);
