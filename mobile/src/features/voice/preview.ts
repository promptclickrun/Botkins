import type { LiveProvider, TtsProvider } from "@/link/types";
import type { CuratedVoiceEngine, VoiceVibeSuggestion } from "./engines";

export type EnginePreviewPlan =
  | { kind: "device"; text: string; voice?: string; speed: number }
  | { kind: "local"; modelId: string }
  | { kind: "setup"; keyProvider?: "openai" | "gemini" | "elevenlabs" | "azure" }
  | { kind: "live"; provider: LiveProvider; voice?: string; text: string }
  | { kind: "speak"; text: string; voice?: string }
  | { kind: "notice"; message: string };

/**
 * Decides how mobile Settings > Voice should preview a curated engine card.
 * Cloud engines that support link.voice.previewLive use it so unselected providers preview
 * with the chosen provider and voice instead of falling back to the saved host TTS provider.
 */
export function planEnginePreview(input: {
  engine: CuratedVoiceEngine;
  ready: boolean;
  activeTtsProvider: TtsProvider | undefined;
  phoneVoice?: string;
  speed: number;
  localInstalledTtsId?: string;
  livePreviewSupported: boolean;
  canPreviewLive: (provider: LiveProvider) => boolean;
}): EnginePreviewPlan {
  const { engine, ready, activeTtsProvider, phoneVoice, speed, localInstalledTtsId, livePreviewSupported, canPreviewLive } = input;
  if (engine.id === "device") {
    return { kind: "device", text: engine.sampleLine, voice: phoneVoice, speed };
  }
  if (engine.id === "local") {
    return { kind: "local", modelId: localInstalledTtsId ?? engine.localPreviewModelId ?? "phonon-31m-en" };
  }
  if (!ready) {
    return { kind: "setup", keyProvider: engine.keyProvider };
  }
  if (engine.tts === "openai" || engine.tts === "gemini" || engine.tts === "elevenlabs") {
    if (livePreviewSupported && canPreviewLive(engine.tts)) {
      return { kind: "live", provider: engine.tts, voice: engine.defaultPreviewVoice, text: engine.sampleLine };
    }
    if (activeTtsProvider === engine.tts) {
      return { kind: "speak", text: engine.sampleLine, voice: engine.defaultPreviewVoice };
    }
    return { kind: "notice", message: `Select ${engine.name} first to hear a preview.` };
  }
  if (engine.tts === "azure") {
    if (activeTtsProvider === "azure") {
      return { kind: "speak", text: engine.sampleLine };
    }
    return { kind: "notice", message: "Select Azure first, then tap Preview to hear your Azure voice." };
  }
  return { kind: "speak", text: engine.sampleLine, voice: engine.defaultPreviewVoice };
}

export type BotVibePreviewPlan =
  | { kind: "device"; text: string; voice: string; speed: number }
  | { kind: "local"; modelId: string; voice: string }
  | { kind: "live"; provider: LiveProvider; voice: string; botId: string; text: string }
  | { kind: "speak"; text: string; voice: string; botId: string; speed?: number };

/**
 * Decides how per-bot Voice settings should preview a vibe suggestion.
 * Preserves the bot's overridden provider via previewLiveVoice or botId-scoped speakText.
 */
export function planBotVibePreview(input: {
  item: VoiceVibeSuggestion;
  botId: string;
  provider: TtsProvider;
  onPhone: boolean;
  phonePick: string | null;
  speed: number;
  hasSpeed: boolean;
  livePreviewSupported: boolean;
  canPreviewLive: (provider: LiveProvider) => boolean;
}): BotVibePreviewPlan {
  const { item, botId, provider, onPhone, phonePick, speed, hasSpeed, livePreviewSupported, canPreviewLive } = input;
  if (onPhone) {
    return { kind: "device", text: item.sampleLine, voice: item.id, speed };
  }
  if (phonePick) {
    return { kind: "local", modelId: phonePick, voice: item.id };
  }
  if ((provider === "openai" || provider === "gemini" || provider === "elevenlabs") && livePreviewSupported && canPreviewLive(provider)) {
    return { kind: "live", provider, voice: item.id, botId, text: item.sampleLine };
  }
  return {
    kind: "speak",
    text: item.sampleLine,
    voice: item.id,
    botId,
    speed: hasSpeed ? speed : undefined,
  };
}
