// Your computer's window › Your messages › Bubble color: the color of the person's own messages in
// the app on the computer. It is sent when a color is settled on (the finger lifts, a swatch, a hex).
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { AGENT_BUBBLE_SWATCHES } from "@/features/chat/agentBubble";
import { useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { ColorPicker, Loading, Sheet, space, THEMES, useTheme } from "@/ui";
import { computerColors, isHexColor } from "./computer";

// The themes' own bubbles, light and dark, as swatches.
const SWATCHES = [...new Set(THEMES.flatMap((theme) => [theme.light.bubble, theme.dark.bubble]))];
const AGENT_SWATCHES = AGENT_BUBBLE_SWATCHES.map((swatch) => swatch.hex);

export default function BubbleColor() {
  const { target } = useLocalSearchParams<{ target?: string }>();
  const isAgent = target === "agent";
  const appearance = useSettings()?.appearance;
  const { dark } = useTheme();
  const bubble = isAgent ? appearance?.agentBubble : appearance?.bubble;
  const [hex, setHex] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const title = isAgent ? "Default bubble color" : "Bubble color";
  if (!appearance || bubble === undefined)
    return (
      <Sheet title={title}>
        <Loading />
      </Sheet>
    );
  const swatches = isAgent ? AGENT_SWATCHES : SWATCHES;
  // "theme" is not a color: show the one the computer draws, your bubble or a bot's plain surface.
  const theme = computerColors(appearance, dark);
  const shown = hex ?? (isHexColor(bubble) ? bubble : isAgent ? theme.surface : theme.bubble);
  return (
    <Sheet title={title} action="Done" onAction={() => router.back()} scrollEnabled={!dragging}>
      <View style={{ gap: space.lg }}>
        <ColorPicker
          label={title}
          value={shown}
          swatches={swatches}
          swatchLimit={swatches.length}
          onDragging={setDragging}
          onChange={setHex}
          onCommit={(next) =>
            next.toLowerCase() !== bubble.toLowerCase() &&
            void attempt(api.setPreferences({ appearance: isAgent ? { agentBubble: next } : { bubble: next } }))
          }
        />
      </View>
    </Sheet>
  );
}
