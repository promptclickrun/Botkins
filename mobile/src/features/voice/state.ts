// What voice knows about the computer: whether it speaks voice-v1, and the shared settings.
// Every lookup accepts an optional host/bot/chat target so Unified mode reads the target
// computer's own capabilities and voice settings without falling back across computers.
import type { Bot, BotVoice, LiveProvider, SttProvider, TtsProvider, VoiceSettings } from "@/link/types";
import { hostView } from "@/state/link";
import { type AppState, type PhoneParts, useApp } from "@/state/store";
import { BOT_VOICE_CAPABILITY, effectiveLive } from "./botVoice";
import { isVoiceHostAlive, resolveVoiceTarget, selectVoiceHostParts, type VoiceHostSnapshot, type VoiceHostTarget } from "./host";

export type { VoiceHostTarget } from "./host";

export const VOICE_CAPABILITY = "voice-v1";
export const LIVE_VOICE_PREVIEW_CAPABILITY = "live-voice-preview-v1";
export const UPDATE_COMPUTER = "Update Botkins on your computer";

function snapshotOf(state: AppState): VoiceHostSnapshot<Partial<PhoneParts>> {
  return {
    unified: state.unified,
    primaryId: state.pairing?.serverId ?? null,
    settingsHostId: state.settingsHostId,
    unifiedHosts: state.unifiedHosts,
    parts: state.parts,
    link: state.link,
  };
}

/** Resolves the computer id for a voice target (or the active Settings host when omitted). */
export function resolveVoiceHost(target?: VoiceHostTarget): string | null {
  const state = useApp.getState();
  return resolveVoiceTarget(target, state.pairing?.serverId ?? null, {
    unified: state.unified,
    settingsHostId: state.settingsHostId,
  });
}

/** Whether `hostId` is currently connected/included and not revoked. Never falls back to another computer. */
export function isVoiceHostActive(hostId: string | null | undefined): boolean {
  if (!hostId) return false;
  const state = useApp.getState();
  const snap = snapshotOf(state);
  const viewLink = state.unified ? hostView(hostId).link : state.link;
  return isVoiceHostAlive(hostId, snap, viewLink);
}

/** Imperative parts lookup pinned to `target`'s computer (or Settings host when omitted). */
export function voicePartsFor(target?: VoiceHostTarget): Partial<PhoneParts> {
  return selectVoiceHostParts(snapshotOf(useApp.getState()), target, (id) => {
    const view = hostView(id);
    return { link: view.link, parts: view.parts as Partial<PhoneParts> };
  });
}

function useVoiceHostParts(target?: VoiceHostTarget): Partial<PhoneParts> {
  const unified = useApp((state) => state.unified);
  const primaryId = useApp((state) => state.pairing?.serverId ?? null);
  const settingsHostId = useApp((state) => state.settingsHostId);
  const unifiedHosts = useApp((state) => state.unifiedHosts);
  const parts = useApp((state) => state.parts);
  const link = useApp((state) => state.link);
  return selectVoiceHostParts(
    { unified, primaryId, settingsHostId, unifiedHosts, parts, link },
    target,
    (id) => {
      const view = hostView(id);
      return { link: view.link, parts: view.parts as Partial<PhoneParts> };
    },
  );
}

/** Whether the target computer advertises `capability`. */
export const voiceCapability = (capability: string, target?: VoiceHostTarget): boolean =>
  !!voicePartsFor(target).meta?.capabilities?.includes(capability);

/** Reactive version of `voiceCapability` pinned to `target`'s computer (or Settings host when omitted). */
export function useVoiceCapability(capability: string, target?: VoiceHostTarget): boolean {
  return !!useVoiceHostParts(target).meta?.capabilities?.includes(capability);
}

export const voiceSupported = (target?: VoiceHostTarget) => voiceCapability(VOICE_CAPABILITY, target);
export const useVoiceSupported = (target?: VoiceHostTarget) => useVoiceCapability(VOICE_CAPABILITY, target);
export const liveVoicePreviewSupported = (target?: VoiceHostTarget) => voiceCapability(LIVE_VOICE_PREVIEW_CAPABILITY, target);
export const useLiveVoicePreviewSupported = (target?: VoiceHostTarget) => useVoiceCapability(LIVE_VOICE_PREVIEW_CAPABILITY, target);

/** The shared settings for the target computer, or undefined when it has no voice-v1 (or they haven't arrived). */
export function voiceSettings(target?: VoiceHostTarget): VoiceSettings | undefined {
  const parts = voicePartsFor(target);
  return parts.meta?.capabilities?.includes(VOICE_CAPABILITY) ? parts.voice : undefined;
}

export function useVoiceSettings(target?: VoiceHostTarget): VoiceSettings | undefined {
  const parts = useVoiceHostParts(target);
  return parts.meta?.capabilities?.includes(VOICE_CAPABILITY) ? parts.voice : undefined;
}

/** The person said on the target computer that AI providers get nothing more from it. */
export const sharingOff = (target?: VoiceHostTarget): boolean => voicePartsFor(target).settings?.aiSharing === "deny";

/** Who turns speech into text right now. Without voice-v1 it is always the phone. */
export const sttProvider = (voice = voiceSettings()): SttProvider => voice?.stt.provider ?? "device";
export const ttsProvider = (voice = voiceSettings()): TtsProvider => voice?.tts.provider ?? "device";

export const sttProviderFor = (target?: VoiceHostTarget): SttProvider => sttProvider(voiceSettings(target));
export const ttsProviderFor = (target?: VoiceHostTarget): TtsProvider => ttsProvider(voiceSettings(target));

export const useSttProvider = (target?: VoiceHostTarget): SttProvider => useVoiceSettings(target)?.stt.provider ?? "device";
export const useTtsProvider = (target?: VoiceHostTarget): TtsProvider => useVoiceSettings(target)?.tts.provider ?? "device";

// ---- A voice of a bot's own ("bot-voice-v1")
export const botVoiceSupported = (target?: VoiceHostTarget) => voiceCapability(BOT_VOICE_CAPABILITY, target);
export const useBotVoiceSupported = (target?: VoiceHostTarget) => useVoiceCapability(BOT_VOICE_CAPABILITY, target);

/** The target computer's bots list, scoped as stored on that host. */
export const voiceBotsFor = (target?: VoiceHostTarget): Bot[] | undefined => voicePartsFor(target).bots;

/** The bot's own voice, or undefined when it has none or its computer doesn't keep one. */
export function botVoiceOf(botId: string | undefined): BotVoice | undefined {
  if (!botId) return undefined;
  const parts = voicePartsFor({ botId });
  if (!parts.meta?.capabilities?.includes(BOT_VOICE_CAPABILITY)) return undefined;
  return parts.bots?.find((bot) => bot.id === botId)?.voice;
}

/** Reactive bot voice for `botId`, read strictly from `botId`'s own computer. */
export function useBotVoice(botId: string | undefined): BotVoice | undefined {
  const parts = useVoiceHostParts(botId ? { botId } : undefined);
  if (!botId || !parts.meta?.capabilities?.includes(BOT_VOICE_CAPABILITY)) return undefined;
  return parts.bots?.find((bot) => bot.id === botId)?.voice;
}

/** The live provider a call with this bot uses on its own computer: its own, else its computer's shared one. */
export function liveProviderFor(botId: string | undefined, voice?: VoiceSettings): LiveProvider | null {
  const resolved = voice !== undefined ? voice : voiceSettings(botId ? { botId } : undefined);
  return resolved ? effectiveLive(resolved.live, botVoiceOf(botId)?.live).provider : null;
}
