import { Play, Sparkles, Square } from "lucide-react-native";
import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { Button, Chip, Divider, Field, Group, space, T, useTheme } from "@/ui";
import { suggestVoicesByVibe, VIBE_PRESETS, type TtsProvider, type VoiceOptionLike, type VoiceVibeSuggestion } from "./engines";

export type VibeShortlistProps = {
  provider: TtsProvider | "codex";
  voices: readonly VoiceOptionLike[];
  selectedVoice?: string;
  onSelect: (voiceId: string) => void;
  onPreview: (item: VoiceVibeSuggestion) => void;
  previewingId?: string | null;
  disabled?: boolean;
  /** Compact mode starts collapsed behind a toggle row until tapped. */
  defaultOpen?: boolean;
};

export function VibeShortlist({
  provider,
  voices,
  selectedVoice,
  onSelect,
  onPreview,
  previewingId,
  disabled,
  defaultOpen = false,
}: VibeShortlistProps) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState("");

  const suggestions = useMemo(
    () => suggestVoicesByVibe(query, voices, provider, 5),
    [query, voices, provider],
  );

  if (!open) {
    return (
      <View style={{ alignItems: "flex-start" }}>
        <Button
          title="Pick by vibe"
          icon={Sparkles}
          variant="secondary"
          size="sm"
          disabled={disabled}
          onPress={() => setOpen(true)}
        />
      </View>
    );
  }

  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.xs }}>
        <T variant="label" color="muted">
          Pick by vibe
        </T>
        {!defaultOpen && (
          <Button title="Hide" variant="ghost" size="sm" onPress={() => setOpen(false)} />
        )}
      </View>

      <Field
        value={query}
        onChangeText={setQuery}
        placeholder="Describe a vibe, like warm narrator or calm coach"
        editable={!disabled}
        returnKeyType="search"
        clearButtonMode="while-editing"
      />

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: space.xs, paddingHorizontal: space.xs }}
      >
        {VIBE_PRESETS.map((preset) => (
          <Chip
            key={preset}
            label={preset}
            selected={query.trim().toLowerCase() === preset.toLowerCase()}
            onPress={() => setQuery(preset)}
          />
        ))}
      </ScrollView>

      {suggestions.length > 0 ? (
        <Group>
          {suggestions.map((item, idx) => {
            const active = selectedVoice === item.id;
            const playing = previewingId === item.id;
            return (
              <View key={`${item.provider}:${item.id}`}>
                {idx > 0 && <Divider inset={space.lg} />}
                <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <T variant="body" weight="600" numberOfLines={1}>
                        {item.name}
                      </T>
                      <T variant="footnote" color="muted" numberOfLines={2}>
                        {item.vibe}
                      </T>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                      <Button
                        title={playing ? "Stop" : "Hear"}
                        icon={playing ? Square : Play}
                        variant="secondary"
                        size="sm"
                        disabled={disabled}
                        onPress={() => onPreview(item)}
                      />
                      <Button
                        title={active ? "Using" : "Use"}
                        variant={active ? "primary" : "secondary"}
                        size="sm"
                        disabled={disabled || active}
                        onPress={() => onSelect(item.id)}
                      />
                    </View>
                  </View>
                  {item.fallback && (
                    <T variant="caption" color={colors.muted}>
                      Closest match in this provider's voices
                    </T>
                  )}
                </View>
              </View>
            );
          })}
        </Group>
      ) : (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          No matching voices are loaded for this provider yet.
        </T>
      )}
    </View>
  );
}
