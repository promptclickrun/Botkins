import { useMemo, useState } from "react";
import { Check, Play, Sparkles, Square } from "lucide-react";
import type { DeskVoiceSettings, LiveProvider, TtsProvider } from "./types";
import { VIBE_PRESETS, suggestVoicesByVibe, type VoiceVibeSuggestion } from "./shared/voiceEngines";
import { canPreviewLiveProvider, playClip, previewLiveVoice, previewSystemVoice, readAloud, stopReading, useReading } from "./voice";
import { providerLack } from "./botVoice";

const api = window.botkins;

type Props = {
  provider: TtsProvider | LiveProvider | null | undefined;
  activeVoice?: string;
  availableVoices?: { id: string; name: string }[];
  settings: DeskVoiceSettings;
  sampleHostId?: string;
  onPick: (suggestion: VoiceVibeSuggestion) => void;
  title?: string;
  compact?: boolean;
};

const PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  gemini: "Gemini",
  elevenlabs: "ElevenLabs",
  azure: "Azure",
  local: "Local",
  device: "On device",
  codex: "ChatGPT",
};

function asLiveProvider(provider: TtsProvider | "codex"): LiveProvider | null {
  if (
    provider === "openai" ||
    provider === "gemini" ||
    provider === "elevenlabs" ||
    provider === "azure" ||
    provider === "codex"
  ) {
    return provider;
  }
  return null;
}

export default function VibeShortlist({
  provider,
  activeVoice,
  availableVoices,
  settings,
  sampleHostId,
  onPick,
  title = "Pick by vibe",
  compact = false,
}: Props) {
  const [query, setQuery] = useState("");
  const [selectedPreset, setSelectedPreset] = useState("");
  const reading = useReading();

  const effectiveProvider: TtsProvider | "codex" = provider ?? "device";

  const suggestions = useMemo(
    () => suggestVoicesByVibe(query, availableVoices ?? [], effectiveProvider, 4),
    [query, availableVoices, effectiveProvider],
  );

  const canPreviewSuggestion = (item: VoiceVibeSuggestion): boolean => {
    if (item.provider === "device") return true;
    if (item.provider === "local") {
      return settings.providers.local.models.some((m) => m.kind === "tts" && (m.preview || m.installed));
    }
    const live = asLiveProvider(item.provider);
    if (live && canPreviewLiveProvider(live) && !providerLack("live", live, settings)) {
      return true;
    }
    return item.provider === settings.tts.provider && !providerLack("tts", item.provider, settings);
  };

  const previewSuggestion = (item: VoiceVibeSuggestion) => {
    const key = `vibe-preview-${item.provider}-${item.id}`;
    if (reading.key === key) {
      stopReading();
      return;
    }
    if (item.provider === "device") {
      previewSystemVoice(key, item.sampleLine, item.id);
      return;
    }
    if (item.provider === "local") {
      const ttsModel =
        settings.providers.local.models.find((m) => m.kind === "tts" && m.installed) ??
        settings.providers.local.models.find((m) => m.kind === "tts" && m.preview);
      if (ttsModel) {
        void playClip(key, () =>
          api.previewLocalVoiceModel(ttsModel.id, ttsModel.installed ? { voice: item.id } : undefined),
        );
      }
      return;
    }
    const live = asLiveProvider(item.provider);
    if (live && canPreviewLiveProvider(live) && !providerLack("live", live, settings)) {
      void previewLiveVoice(key, { provider: live, voice: item.id });
      return;
    }
    void readAloud(key, item.sampleLine, sampleHostId ? { hostId: sampleHostId, settings } : undefined);
  };

  return (
    <div className={"vibe-shortlist" + (compact ? " compact" : "")}>
      <div className="vibe-head">
        <span className="vibe-title">
          <Sparkles size={14} aria-hidden="true" />
          {title}
        </span>
        <small>Describe the tone you want to narrow down a shortlist.</small>
      </div>
      <input
        type="search"
        className="vibe-input"
        value={query}
        placeholder="Describe a vibe, like warm and calm or crisp studio"
        aria-label="Describe a voice vibe"
        onChange={(e) => {
          setQuery(e.target.value);
          setSelectedPreset("");
        }}
      />
      <div className="vibe-chips" role="list" aria-label="Vibe presets">
        {VIBE_PRESETS.map((preset) => {
          const active = selectedPreset === preset;
          return (
            <button
              key={preset}
              type="button"
              className={"vibe-chip" + (active ? " active" : "")}
              aria-pressed={active}
              onClick={() => {
                if (active) {
                  setSelectedPreset("");
                  setQuery("");
                } else {
                  setSelectedPreset(preset);
                  setQuery(preset);
                }
              }}
            >
              {preset}
            </button>
          );
        })}
      </div>
      {suggestions.length === 0 ? (
        <p className="set-status">No voices listed for this provider yet.</p>
      ) : (
        <div className="vibe-list" role="list" aria-label="Suggested voices">
          {suggestions.map((item) => {
            const previewKey = `vibe-preview-${item.provider}-${item.id}`;
            const playing = reading.key === previewKey;
            const selected = !!activeVoice && activeVoice.toLowerCase() === item.id.toLowerCase();
            const previewable = canPreviewSuggestion(item);
            return (
              <div key={`${item.provider}:${item.id}`} className={"vibe-item" + (selected ? " selected" : "")} role="listitem">
                <div className="vibe-item-copy">
                  <div className="vibe-item-name">
                    <strong>{item.name}</strong>
                    <span className="vibe-provider-tag">{PROVIDER_LABELS[item.provider] ?? item.provider}</span>
                  </div>
                  <small>{item.vibe}</small>
                </div>
                <div className="vibe-item-actions">
                  {previewable && (
                    <button
                      type="button"
                      className="set-button"
                      aria-label={playing ? `Stop preview of ${item.name}` : `Preview ${item.name}`}
                      onClick={() => previewSuggestion(item)}
                    >
                      {playing ? <Square size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
                      {playing ? "Stop" : "Preview"}
                    </button>
                  )}
                  <button
                    type="button"
                    className={"set-button" + (selected ? " primary" : "")}
                    aria-pressed={selected}
                    onClick={() => onPick(item)}
                  >
                    {selected && <Check size={12} aria-hidden="true" />}
                    {selected ? "Selected" : "Use"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {reading.error && reading.errorKey?.startsWith("vibe-preview-") && (
        <p className="set-status error-text voice-inline" role="alert">
          {reading.error}
        </p>
      )}
    </div>
  );
}
