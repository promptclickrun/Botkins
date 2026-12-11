// The bot's newest thought paragraph while a turn runs (LiveTurn.tsx): muted, whole active
// paragraph with no height clamp, line limit, fade mask, or truncation ellipsis.
import { View } from "react-native";
import { T } from "@/ui";
import { latestThoughtParagraph } from "../../../../desktop/src/shared/workStory";
import { workWidth } from "./bits";

/** The live thought typography: 15/21, unclamped. */
export const LIVE_THOUGHT = { lineHeight: 21 } as const;

/** The newest thought paragraph as it streams in full. Nothing moves but the text. */
export function LiveThought({ text }: { text: string }) {
  const paragraph = latestThoughtParagraph(text);
  if (!paragraph) return null;
  return (
    <View style={workWidth} accessible accessibilityLabel={"Thinking: " + paragraph} accessibilityLiveRegion="polite">
      <T variant="subhead" color="muted" style={{ fontSize: 15, lineHeight: LIVE_THOUGHT.lineHeight }}>
        {paragraph}
      </T>
    </View>
  );
}

