// The bot's newest thought while a turn runs (LiveTurn.tsx): muted, its last four lines, the ones
// above fading out at the top. The fade is a mask, not a colour, so it reads on any backdrop
// (Mesh too). Nothing moves but the text.
import MaskedViewClass from "@react-native-masked-view/masked-view";
import { type ComponentType, type ReactElement, useId, useState } from "react";
import { View, type ViewProps } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { T, useTheme } from "@/ui";
import { workWidth } from "./bits";

// The package's types build its class from React Native's old mixin (see Shimmer.tsx).
const MaskedView = MaskedViewClass as unknown as ComponentType<ViewProps & { maskElement: ReactElement }>;

/** The live thought: 15/21, at most four lines, the top 22 points faded once it is cut. */
export const LIVE_THOUGHT = { lineHeight: 21, maxHeight: 84, fade: 22 } as const;

/** The newest thought as it streams: its last four lines, the ones above fading out at the top. Nothing moves but the text. */
export function LiveThought({ text }: { text: string }) {
  const { colors } = useTheme();
  const [tall, setTall] = useState(false);
  const id = "fade-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const words = (
    <T variant="subhead" color="muted" style={{ fontSize: 15, lineHeight: LIVE_THOUGHT.lineHeight }} onLayout={(event) => setTall(event.nativeEvent.layout.height > LIVE_THOUGHT.maxHeight)}>
      {text}
    </T>
  );
  // Laid out from its end, so the newest words show and the oldest leave at the top.
  const box = <View style={{ maxHeight: LIVE_THOUGHT.maxHeight, overflow: "hidden", justifyContent: "flex-end" }}>{words}</View>;
  return (
    <View style={workWidth} accessible accessibilityLabel={"Thinking: " + text} accessibilityLiveRegion="polite">
      {tall ? (
        <MaskedView
          maskElement={
            <Svg width="100%" height="100%">
              <Defs>
                <LinearGradient id={id} x1="0" y1="0" x2="0" y2={String(LIVE_THOUGHT.fade / LIVE_THOUGHT.maxHeight)}>
                  <Stop offset="0" stopColor={colors.ink} stopOpacity={0} />
                  <Stop offset="1" stopColor={colors.ink} stopOpacity={1} />
                </LinearGradient>
              </Defs>
              <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${id})`} />
            </Svg>
          }
        >
          {box}
        </MaskedView>
      ) : (
        box
      )}
    </View>
  );
}

