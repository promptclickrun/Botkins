import { Play, Square } from "lucide-react-native";
import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { Button, Chip, Divider, Field, Group, IconButton, space, T, useTheme } from "@/ui";
import { InUse } from "./settings/shared";
import { suggestVoicesByVibe, VIBE_PRESETS, type TtsProvider, type VoiceOptionLike, type VoiceVibeSuggestion } from "./engines";

export type VibeShortlistProps = {
  provider: TtsProvider | "codex";
  voices: readonly VoiceOptionLike[];
  selectedVoice?: string;
  onSelect: (voiceId: string) => void;
  onPreview: (item: VoiceVibeSuggestion) => void;
  previewingId?: string | null;
  disabled?: boolean;
};

/** Voices that fit a described tone, under the row that opens them (VoiceSettings.tsx). */
export function VibeShortlist({
  provider,
  voices,
  selectedVoice,
  onSelect,
  onPreview,
  previewingId,
  disabled,
}: VibeShortlistProps) {
  const { colors } = useTheme();
  const [query, setQuery] = useState("");

  const suggestions = useMemo(
    () => suggestVoicesByVibe(query, voices, provider, 5),
    [query, voices, provider],
  );

  return (
    <View style={{ gap: space.sm }}>
      <Field
        value={query}
        onChangeText={setQuery}
        placeholder="Warm and calm, crisp studio…"
        accessibilityLabel="Describe a voice"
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
                      <T variant="callout" weight="500" numberOfLines={1}>
                        {item.name}
                      </T>
                      <T variant="footnote" color="muted" numberOfLines={2}>
                        {item.vibe}
                      </T>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                      <IconButton icon={playing ? Square : Play} label={(playing ? "Stop " : "Preview ") + item.name} size={36} color={colors.ink2} disabled={disabled} onPress={() => onPreview(item)} />
                      {active ? <InUse /> : <Button title="Use" accessibilityLabel={"Use " + item.name} variant="secondary" size="sm" disabled={disabled} onPress={() => onSelect(item.id)} />}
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
