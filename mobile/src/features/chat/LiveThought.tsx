// The bot's newest thought while a turn runs (LiveTurn.tsx), as the one headline LiveTurn takes
// of it: muted, with no height clamp, line limit, fade mask or ellipsis of its own.
import { View } from "react-native";
import { T } from "@/ui";
import { Shimmer } from "@/ui/Shimmer";
import { workWidth } from "./bits";

/** The live thought typography: 15/21, unclamped. */
export const LIVE_THOUGHT = { lineHeight: 21 } as const;

/** Keep the headline's natural height and a single accessibility label. */
export function LiveThought({ text, active = true }: { text: string; active?: boolean }) {
  if (!text) return null;
  const line = (color: "muted" | "ink") => <T variant="subhead" color={color} style={{ fontSize: 15, lineHeight: LIVE_THOUGHT.lineHeight }}>{text}</T>;
  return (
    <View style={workWidth} accessible accessibilityLabel={"Thinking: " + text} accessibilityLiveRegion="polite">
      <Shimmer on={active} smooth lit={line("ink")}>{line("muted")}</Shimmer>
    </View>
  );
}
