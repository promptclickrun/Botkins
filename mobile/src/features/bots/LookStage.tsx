// The big live preview of a look, bare on the page. A tap makes the bot act something out.
// `art` stands in for the bot while something else is on show there (a generated try).
import { type ComponentProps, type ReactNode, useState } from "react";
import { View } from "react-native";
import type { BotkinLook } from "@/data/botLook";
import { BotAvatar, space, Tap } from "@/ui";

const ACTS: NonNullable<ComponentProps<typeof BotAvatar>["state"]>[] = ["idle", "listening", "thinking", "coding", "completed", "laugh"];

export function LookStage({ look, size = 132, art, children }: { look: BotkinLook; size?: number; art?: ReactNode; children?: ReactNode }) {
  const [act, setAct] = useState(0);
  return (
    <View style={{ paddingTop: space.sm, alignItems: "center", gap: space.lg }}>
      {art ? (
        <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>{art}</View>
      ) : (
        <Tap onPress={() => setAct((act + 1) % ACTS.length)} feel="select" sink={0.95} accessibilityLabel="Preview" accessibilityHint="Plays the next mood">
          <BotAvatar look={look} state={ACTS[act]} size={size} animated />
        </Tap>
      )}
      {children}
    </View>
  );
}
