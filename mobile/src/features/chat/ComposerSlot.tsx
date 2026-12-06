// The one slot over the message box: a bot's request, a side answer, the queue and the helpers out
// working share one card, with one part open and the others as a line each in its foot (the rule is
// composerStack.ts, shared with the desktop app). It used to be up to four banners, one over another.
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { Chip, space } from "@/ui";
import { composerStack, type StackInput, type StackPart, stackLine } from "./composerStack";

export function ComposerSlot({ counts, parts }: {
  counts: Omit<StackInput, "picked">;
  /** What each part draws when open. `workers` is always one line, so it is drawn in the foot. */
  parts: { request?: ReactNode; side?: ReactNode; queue?: ReactNode; workers?: ReactNode };
}) {
  const [picked, setPicked] = useState<StackPart>();
  const input: StackInput = { ...counts, picked };
  const { open, folded } = composerStack(input);
  if (!open && !folded.length) return null;
  const foot = folded.filter((part) => part !== "workers");
  return (
    <View style={{ gap: space.xs }}>
      {open === "request" && parts.request}
      {open === "side" && parts.side}
      {open === "queue" && parts.queue}
      {foot.length > 0 && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingHorizontal: space.lg }}>
          {foot.map((part) => (
            <Chip
              key={part}
              label={stackLine(part, input, open)}
              // A request can't be put away for something else: an answer is owed. The rest open on a tap.
              onPress={part === "request" ? undefined : () => setPicked(part)}
              accessibilityLabel={stackLine(part, input, open) + (part === "request" ? "" : ", show")}
            />
          ))}
        </View>
      )}
      {folded.includes("workers") && parts.workers}
    </View>
  );
}
