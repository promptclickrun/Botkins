// The models and voices a provider offers, asked of the computer once per provider and settings.
import { useEffect, useState } from "react";
import type { VoiceOptions, VoiceSettings } from "@/link/types";
import { callHost } from "@/state/link";
import { resolveVoiceHost, type VoiceHostTarget } from "./state";

const kept = new Map<string, Promise<VoiceOptions>>();
const EMPTY: VoiceOptions = { models: [], voices: [] };

/** Changes to a provider's key or connection ask again. */
function revisionOf(voice: VoiceSettings | undefined, provider: string) {
  const providers = voice?.providers as Record<string, unknown> | undefined;
  return providers?.[provider] ?? null;
}

/**
 * undefined while loading; an empty list when the provider has none or the computer couldn't say.
 * Without a `target` the computer is the one Settings shows; a bot's own page names its bot.
 */
export function useVoiceOptions(kind: "stt" | "tts" | "live", provider: string | null | undefined, voice: VoiceSettings | undefined, model?: string, target?: VoiceHostTarget): VoiceOptions | undefined {
  // Azure's voices belong to a model ("" is the standard ones), so the list is asked again when the model changes.
  const wanted = provider === "azure" && (kind === "tts" || kind === "live") ? (model ?? "") : undefined;
  const host = resolveVoiceHost(target);
  const key = provider && voice && host && provider !== "device" ? JSON.stringify([host, kind, provider, wanted, revisionOf(voice, provider)]) : null;
  const [loaded, setLoaded] = useState<{ key: string; options: VoiceOptions } | null>(null);
  useEffect(() => {
    if (!key || !provider || !host) return;
    let live = true;
    let asked = kept.get(key);
    if (!asked) {
      asked = callHost<VoiceOptions>(host, "link.voice.options", kind, provider, ...(wanted === undefined ? [] : [wanted])).catch(() => EMPTY);
      kept.set(key, asked);
      // Asked again after a while, so a list the provider changed shows up.
      setTimeout(() => kept.delete(key), 5 * 60_000);
    }
    void asked.then((options) => {
      if (live) setLoaded({ key, options: options ?? EMPTY });
    });
    return () => {
      live = false;
    };
  }, [key, kind, provider, wanted, host]);
  if (!key) return EMPTY;
  return loaded?.key === key ? loaded.options : undefined;
}
