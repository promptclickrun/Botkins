// The box that asks a bot to make or change a flow. The bot's own tools do the work, so what it makes
// is in the same list, under the same ID, as one made by hand.
import { Send } from "lucide-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import type { Bot } from "@/link/types";
import { attempt } from "@/state/link";
import { IconButton, radius, space, T, Tap, useTheme } from "@/ui";
import { FACE_TOUCH } from "@/features/face/tokens";
import { askBot } from "./flowKit";

export function AskBot({ bot, placeholder, ideas, message }: { bot: Bot; placeholder: string; ideas?: string[]; message: (text: string) => string }) {
  const { colors, dark, type } = useTheme();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    if (await attempt(askBot(bot.id, message(text)).then(() => true))) setText("");
    setBusy(false);
  };
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space.sm, paddingLeft: space.xl, paddingRight: 6, paddingVertical: 6, borderRadius: 28, backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.lineStrong }}>
        <TextInput value={text} onChangeText={setText} placeholder={placeholder} accessibilityLabel={placeholder} multiline maxLength={4000}
          placeholderTextColor={colors.muted} selectionColor={colors.accent} keyboardAppearance={dark ? "dark" : "light"}
          style={[type.body, { flex: 1, minHeight: FACE_TOUCH, maxHeight: 180, paddingTop: 11, paddingBottom: 11, color: colors.ink }]} />
        <IconButton icon={Send} label={"Send to " + bot.name} variant="primary" size={FACE_TOUCH} disabled={busy || !text.trim()} onPress={() => void send()} />
      </View>
      {!!ideas && !text && ideas.map((idea) => (
        <Tap key={idea} onPress={() => setText(idea)} accessibilityRole="button" accessibilityHint="Puts this in the box" style={{ minHeight: FACE_TOUCH, justifyContent: "center", paddingHorizontal: space.lg, borderRadius: radius.md }}>
          <T variant="subhead" color="muted">{idea}</T>
        </Tap>
      ))}
    </View>
  );
}
