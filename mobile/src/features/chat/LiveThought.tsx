// The bot's newest thought while a turn runs (LiveTurn.tsx), as the one headline LiveTurn takes
// of it: muted, with no height clamp, line limit, fade mask or ellipsis of its own.
import { View } from "react-native";
import { T } from "@/ui";
import { workWidth } from "./bits";

/** The live thought typography: 15/21, unclamped. */
export const LIVE_THOUGHT = { lineHeight: 21 } as const;

/** The thought's headline as it is given. Nothing moves but the text. */
export function LiveThought({ text }: { text: string }) {
  if (!text) return null;
  return (
    <View style={workWidth} accessible accessibilityLabel={"Thinking: " + text} accessibilityLiveRegion="polite">
      <T variant="subhead" color="muted" style={{ fontSize: 15, lineHeight: LIVE_THOUGHT.lineHeight }}>
        {text}
      </T>
    </View>
  );
}
