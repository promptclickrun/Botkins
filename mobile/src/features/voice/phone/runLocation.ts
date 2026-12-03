// The phone's run-location choices, kept in the keychain like its other voice choices (prefs.ts).
// The rules are in runRules.ts.
import { create } from "zustand";
import { keep, readKept } from "@/state/keep";
import type { PhoneUse } from "./catalog";
import { type RunChoice, type RunChoices, withChoice } from "./runRules";

export * from "./runRules";

const KEY = "botkins.voiceRunLocation.v1";

export const useRunChoices = create<RunChoices>(() => ({}));

let loading: Promise<void> | null = null;
export function loadRunChoices(): Promise<void> {
  loading ??= (async () => {
    try {
      const saved = await readKept(KEY);
      if (saved) useRunChoices.setState(JSON.parse(saved) as RunChoices, true);
    } catch {
      // None kept: the computer runs every model.
    }
  })();
  return loading;
}

export function setRunChoice(host: string, botId: string, use: PhoneUse, choice: RunChoice | null) {
  void loadRunChoices().then(() => {
    useRunChoices.setState(withChoice(useRunChoices.getState(), host, botId, use, choice), true);
    return keep(KEY, JSON.stringify(useRunChoices.getState())).catch(() => {});
  });
}

void loadRunChoices();
