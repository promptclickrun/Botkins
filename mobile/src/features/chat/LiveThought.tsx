// The bot's newest thought while a turn runs (LiveTurn.tsx), as the one headline LiveTurn takes
// of it: muted, up to two lines.
import { View } from "react-native";
import { T } from "@/ui";
import { Shimmer } from "@/ui/Shimmer";
import { workWidth } from "./bits";

/** The live thought typography: 15/21. */
export const LIVE_THOUGHT = { lineHeight: 21 } as const;

/** Keep the complete headline in one accessibility label. */
export function LiveThought({ text, active = true }: { text: string; active?: boolean }) {
  if (!text) return null;
  const line = (color: "muted" | "ink") => <T variant="subhead" color={color} numberOfLines={2} style={{ fontSize: 15, lineHeight: LIVE_THOUGHT.lineHeight }}>{text}</T>;
  return (
    <View style={workWidth} accessible accessibilityLabel={"Thinking: " + text} accessibilityLiveRegion="polite">
      <Shimmer on={active} lit={line("ink")}>{line("muted")}</Shimmer>
    </View>
  );
}
