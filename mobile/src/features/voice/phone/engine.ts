// The phone's speech engines, for the rest of voice: which models are on this phone, installing
// and removing them, reading a part aloud with Phonon and reading a recording with Parakeet, and
// where a bot's local model runs right now (`planFor`). Without the native module (Android, or an
// older iPhone build) nothing runs here and every plan is the computer.
import { create } from "zustand";
import { PhoneSpeech } from "../../../../modules/botkins-speech";
import { hostView } from "@/state/link";
import { useApp } from "@/state/store";
import { unscopeId } from "@/state/unified";
import { setPhoneHasLocal } from "../choices";
import { resolveVoiceHost } from "../state";
import { fitsPhone, installPlan, PHONE_MODELS, type PhoneModel, phoneModel, type PhoneUse } from "./catalog";
import { choiceFor, resolveRun, type RunPlan, useRunChoices } from "./runLocation";

import type { PhoneJob } from "./view";
type Installed = Record<string, boolean>;

export const phoneSpeechAvailable = () => !!PhoneSpeech;
export const phoneMemoryMB = (): number | null => PhoneSpeech?.memoryMB ?? null;

/** The models this phone could run: the module is there and it has the memory. A model it can't hold is not shown. */
export const phoneModelsHere = (): PhoneModel[] => (PhoneSpeech ? PHONE_MODELS.filter((model) => fitsPhone(model, PhoneSpeech!.memoryMB)) : []);
export const phoneModelHere = (id: string | undefined): PhoneModel | null => (id ? (phoneModelsHere().find((model) => model.id === id) ?? null) : null);

/** What is installed on this phone, by catalog id, and downloads under way. */
export const usePhoneModels = create<{ installed: Installed; jobs: Record<string, PhoneJob> }>(() => ({ installed: readInstalled(), jobs: {} }));

function readInstalled(): Installed {
  if (!PhoneSpeech) return {};
  try {
    const found = PhoneSpeech.status(PHONE_MODELS.map((model) => model.storeId));
    return Object.fromEntries(PHONE_MODELS.map((model) => [model.id, !!found[model.storeId]?.installed]));
  } catch {
    return {};
  }
}

export const refreshPhoneModels = () => usePhoneModels.setState({ installed: readInstalled() });
export const phoneInstalled = (id: string) => !!usePhoneModels.getState().installed[id];

setPhoneHasLocal((kind) => phoneModelsHere().some((model) => model.kind === kind && phoneInstalled(model.id)));

PhoneSpeech?.addListener("progress", ({ id, received, total }) => {
  const model = PHONE_MODELS.find((item) => item.storeId === id);
  if (!model) return;
  usePhoneModels.setState((state) => ({ jobs: { ...state.jobs, [model.id]: { state: "downloading", received, total } } }));
});

/** Downloads and checks a model on this phone. Resolves when it is in place or the download stopped (the job says why). */
export async function installOnPhone(id: string): Promise<void> {
  const model = phoneModelHere(id);
  if (!PhoneSpeech || !model) return;
  usePhoneModels.setState((state) => ({ jobs: { ...state.jobs, [id]: { state: "downloading", received: 0, total: 1 } } }));
  try {
    await PhoneSpeech.install(installPlan(model));
    usePhoneModels.setState((state) => ({ installed: { ...state.installed, [id]: true }, jobs: without(state.jobs, id) }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    usePhoneModels.setState((state) => ({ jobs: /canceled/.test(message) ? without(state.jobs, id) : { ...state.jobs, [id]: { state: "failed", received: 0, total: 1, error: message || "The model couldn't be downloaded. Try again." } } }));
  }
}

export function cancelOnPhone(id: string) {
  const model = phoneModel(id);
  if (model) PhoneSpeech?.cancel(model.storeId);
}

export function removeFromPhone(id: string): boolean {
  const model = phoneModel(id);
  if (!PhoneSpeech || !model) return false;
  const removed = PhoneSpeech.remove(model.storeId);
  refreshPhoneModels();
  return removed;
}

const without = <T,>(jobs: Record<string, T>, id: string) => {
  const next = { ...jobs };
  delete next[id];
  return next;
};

/** A specific computer (or the active Settings host when omitted): its id scopes choices and its name is shown in fallbacks. */
export function hostInfo(hostId?: string | null): { id: string | null; name: string } {
  const id = hostId !== undefined ? hostId : resolveVoiceHost();
  const state = useApp.getState();
  if (!id) return { id: null, name: state.pairing?.name || state.parts.meta?.name || "Your computer" };
  if (state.unified) {
    const view = hostView(id);
    const name = view.pairing?.name || view.parts.meta?.name || state.pairings.find((p) => p.serverId === id)?.name || "Your computer";
    return { id, name };
  }
  const paired = state.pairing?.serverId === id ? state.pairing : state.pairings.find((p) => p.serverId === id);
  const metaName = state.pairing?.serverId === id ? state.parts.meta?.name : undefined;
  return { id, name: paired?.name || metaName || "Your computer" };
}

/** The computer this phone is using: its id scopes the choices, its name is what a row says. */
export function currentHost(): { id: string | null; name: string } {
  return hostInfo();
}

/** Where `use` runs for this bot now. Not a local model on the computer's side: the caller asks only when the provider is local. */
export function planFor(botId: string | undefined, use: PhoneUse, hostId?: string | null): RunPlan & { modelName?: string } {
  const targetHost = resolveVoiceHost(hostId !== undefined || botId ? { ...(hostId !== undefined && { hostId }), ...(botId && { botId }) } : undefined);
  const host = hostInfo(targetHost);
  const choices = useRunChoices.getState();
  const rawBotId = botId ? unscopeId(botId) : undefined;
  const choice = choiceFor(choices, host.id, botId, use) ?? (rawBotId && rawBotId !== botId ? choiceFor(choices, host.id, rawBotId, use) : undefined);
  const plan = resolveRun(
    choice,
    {
      available: !!PhoneSpeech && (!choice || !!phoneModelHere(choice.model)),
      installed: (id) => phoneInstalled(id),
      name: (id) => phoneModel(id)?.name ?? "That model",
    },
    host.name,
  );
  return plan.where === "phone" ? { ...plan, modelName: phoneModel(plan.model)?.name } : plan;
}

/** Phonon reads `text` into a WAV at the file URL `output`. Rejects with a plain sentence. */
export async function speakOnPhoneModel(modelId: string, text: string, voice: string | undefined, output: string): Promise<void> {
  const model = phoneModel(modelId);
  if (!PhoneSpeech || !model) throw new Error("That voice isn't on this phone.");
  await PhoneSpeech.speak({ model: model.storeId, text, ...(voice && { voice }), defaultVoice: model.defaultVoice ?? "default", output });
}

/** The voices an installed Phonon has on this phone, its default first. */
export async function phoneModelVoices(modelId: string): Promise<string[]> {
  const model = phoneModel(modelId);
  if (!PhoneSpeech || !model || !phoneInstalled(modelId)) return [];
  try {
    return await PhoneSpeech.voices({ model: model.storeId, defaultVoice: model.defaultVoice ?? "default" });
  } catch {
    return [];
  }
}

/** Parakeet reads the recording at the file URL `file`. Rejects with a plain sentence. */
export async function transcribeOnPhone(modelId: string, file: string, language?: string): Promise<string> {
  const model = phoneModel(modelId);
  if (!PhoneSpeech || !model) throw new Error("That dictation model isn't on this phone.");
  return PhoneSpeech.transcribe({ model: model.storeId, file, ...(language && { language }) });
}
