// The second page of a folded screen while nothing is open on it: the bot itself, as on Home. A tap opens
// its profile there. The face holds still.
import { useState } from "react";
import { View } from "react-native";
import type { Bot } from "@/link/types";
import { BotAvatar, T, Tap } from "@/ui";
import { useFaceState } from "../FaceHome";
import { useFaceType } from "../tokens";
import { openFaceProfile } from "./beside";

export function RestingFace({ bot }: { bot: Bot }) {
  const { status, pose, colors } = useFaceState(bot);
  const type = useFaceType();
  const [size, setSize] = useState({ width: 0, height: 0 });
  const face = Math.round(Math.min(size.width * 0.86, size.height * 0.62, 460));
  const name = Math.max(30, Math.round(Math.min(size.width * 0.15, size.height * 0.16, 84)));
  return (
    <Tap onPress={() => openFaceProfile(bot.id)} feel="select" sink={1} accessibilityLabel={bot.name + ", " + status.label} accessibilityHint="Opens the bot profile"
      onLayout={({ nativeEvent: { layout } }) => setSize({ width: layout.width, height: layout.height })}
      style={{ flex: 1, overflow: "hidden", backgroundColor: colors.fill }}>
      {face > 0 && <View pointerEvents="none" style={{ position: "absolute", top: size.height * 0.4 - face / 2, left: (size.width - face) / 2, width: face, height: face }}>
        <BotAvatar bot={bot} size={face} state={pose} still />
      </View>}
      <View pointerEvents="none" style={{ position: "absolute", left: 24, right: 24, bottom: 24 }}>
        <T numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} maxFontSizeMultiplier={1.3}
          style={{ ...type.display, color: colors.ink, fontSize: name, lineHeight: name * 1.06, letterSpacing: -name * 0.045 }}>{bot.name}</T>
        <T variant="footnote" numberOfLines={1} style={{ color: colors.ink, opacity: 0.86 }}>{status.label}</T>
      </View>
    </Tap>
  );
}
