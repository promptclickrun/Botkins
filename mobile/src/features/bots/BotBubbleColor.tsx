// Bot profile › Message bubble: pick this agent's own bubble color, or reset back to Default.
import { router, useLocalSearchParams } from "expo-router";
import { Check } from "lucide-react-native";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { AGENT_BUBBLE_SWATCHES, contrastInk, isValidHexColor, resolveAgentBubble } from "@/features/chat/agentBubble";
import { useBot } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { BotAvatar, ColorPicker, EmptyState, Group, Loading, radius, Row, Sheet, space, T, Tap, useTheme } from "@/ui";

const SWATCH_HEXES = AGENT_BUBBLE_SWATCHES.map((swatch) => swatch.hex);

export default function BotBubbleColor() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const synced = useApp((state) => state.synced);
  const { colors } = useTheme();
  const defaultBubbleColor = usePrefs((prefs) => prefs.agentBubbleColor);
  const [draft, setDraft] = useState<string | null>(bot?.bubbleColor ?? null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    setDraft(bot?.bubbleColor ?? null);
  }, [bot?.id, bot?.bubbleColor]);

  if (!bot)
    return (
      <Sheet title="Message bubble">
        {synced ? <EmptyState title="This bot is gone" action="Go back" onAction={() => router.back()} /> : <Loading />}
      </Sheet>
    );

  const selected = isValidHexColor(draft) ? draft.toLowerCase() : null;
  const preview = resolveAgentBubble(selected, defaultBubbleColor, colors.surface, colors.ink);
  const pickerHex = selected ?? (isValidHexColor(defaultBubbleColor) ? defaultBubbleColor : SWATCH_HEXES[1]);

  const save = (next: string | null) => {
    const clean = next && isValidHexColor(next) ? next.toLowerCase() : null;
    setDraft(clean);
    const current = bot.bubbleColor?.toLowerCase() ?? null;
    if (clean === current) return;
    void attempt(api.updateBot(bot.id, { bubbleColor: clean ?? "" }));
  };

  return (
    <Sheet title="Message bubble" action="Done" onAction={() => router.back()} scroll={!dragging}>
      <View style={{ gap: space.lg }}>
        {/* Live bubble preview */}
        <View style={{ padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.canvas, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <BotAvatar bot={bot} size={24} badge={false} />
            <T variant="footnote" weight="700" color="ink2">
              {bot.name}
            </T>
          </View>
          <View
            style={{
              alignSelf: "flex-start",
              maxWidth: "88%",
              paddingHorizontal: 15,
              paddingVertical: 10,
              borderRadius: 20,
              borderTopLeftRadius: 6,
              backgroundColor: preview.backgroundColor,
              ...(!preview.isCustom ? { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line } : null),
            }}
          >
            <T variant="callout" style={{ color: preview.textColor }}>
              Your plan for today is ready.
            </T>
          </View>
        </View>

        <Group>
          <Row
            title="Default"
            subtitle="Uses your default agent bubble color from Appearance"
            trailing={!selected ? <Check size={18} color={colors.accentText} strokeWidth={2.6} /> : undefined}
            onPress={() => save(null)}
          />
        </Group>

        <View style={{ gap: space.sm }}>
          <T variant="footnote" weight="600" color="muted" style={{ paddingHorizontal: space.xs }}>
            QUICK SWATCHES
          </T>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            {AGENT_BUBBLE_SWATCHES.map((swatch) => {
              const on = selected === swatch.hex.toLowerCase();
              return (
                <Tap
                  key={swatch.hex}
                  onPress={() => save(swatch.hex)}
                  feel="select"
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={swatch.name}
                  style={{
                    width: 38,
                    height: 38,
                    borderRadius: 19,
                    backgroundColor: swatch.hex,
                    alignItems: "center",
                    justifyContent: "center",
                    borderWidth: on ? 2.5 : StyleSheet.hairlineWidth,
                    borderColor: on ? colors.ink : "rgba(0,0,0,0.16)",
                  }}
                >
                  {on && <Check size={17} color={contrastInk(swatch.hex)} strokeWidth={2.8} />}
                </Tap>
              );
            })}
          </View>
        </View>

        <ColorPicker
          label="Custom bubble color"
          value={pickerHex}
          swatches={SWATCH_HEXES}
          onDragging={setDragging}
          onChange={(next) => setDraft(next)}
          onCommit={(next) => save(next)}
        />
      </View>
    </Sheet>
  );
}
