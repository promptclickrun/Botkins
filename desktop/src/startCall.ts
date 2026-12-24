// Whether a live voice call can start now, and with which provider. The composer, the chat's header
// and the dock all ask here first, so each says the same thing when something is missing.
import { effectiveLive } from "./botVoice";
import type { BotVoice, LiveProvider } from "./types";

const api = window.botkins;

/** An Azure resource's origin (https://name.openai.azure.com), or undefined. */
function azureOriginOf(endpoint: string | undefined) {
  try {
    return endpoint ? new URL(endpoint).origin : undefined;
  } catch {
    return undefined;
  }
}

/** What is missing. `settings`: Settings › Voice has the answer. */
export type CallNote = { text: string; settings?: boolean; error?: boolean };
export type CallPlan = { provider: LiveProvider; azureOrigin?: string } | { note: CallNote };

/** `hostId`: the computer that has the bot, where the window shows several at once. The call runs there, with its keys. */
export async function planCall(botVoice?: BotVoice, hostId?: string): Promise<CallPlan> {
  const settings = await api.voiceSettings(hostId ? { hostId } : undefined);
  const elsewhere = !!hostId && hostId !== "local";
  // This bot's own live voice, when it has one, over the shared choice (the main process applies it to the call).
  const provider = effectiveLive(settings.live, botVoice?.live).provider;
  const lack = (text: string): CallPlan => ({ note: { text, settings: true } });
  if (!provider) return lack("Choose a live voice in Settings › Voice.");
  if (!settings.ready) return { note: { text: settings.problem || "Voice isn't ready yet.", error: true } };
  // A Codex live call runs inside the computer that holds the chat; from another computer's window it can't reach this microphone.
  if (provider === "codex" && (elsewhere || (await api.remoteHosts()).using)) return lack("ChatGPT live voice works on the computer itself. Choose another live voice in Settings › Voice to talk from here.");
  if (provider === "codex" && !settings.providers.codex.signedIn) return lack("Sign in to ChatGPT in Settings › Model providers to use its live voice.");
  // A key that isn't there yet is asked for here, before a chat is made or the microphone opens.
  const named = { openai: "OpenAI", azure: "Azure", gemini: "Gemini", elevenlabs: "ElevenLabs" } as const;
  if (provider !== "codex" && !settings.providers[provider].hasKey) return lack("Live voice by " + named[provider] + " needs " + (provider === "gemini" ? "a " : "an ") + named[provider] + " key. Add it in Settings › Voice.");
  // Azure's live voice goes to the resource's own address, not a region.
  if (provider === "azure" && !settings.providers.azure.endpoint) return lack("Live voice by Azure needs your resource's endpoint. Add it in Settings › Voice.");
  // The Azure resource the call must reach, from the same settings that chose the provider (checked again in the main process).
  return { provider, ...(provider === "azure" && { azureOrigin: azureOriginOf(settings.providers.azure.endpoint) }) };
}
