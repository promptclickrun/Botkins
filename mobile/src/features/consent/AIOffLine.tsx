// The quiet line where a message would be sent while AI sharing is off. It never asks by itself.
import { type Href, router } from "expo-router";
import { View } from "react-native";
import { useAIChoice } from "@/state/aiChoice";
import { useApp } from "@/state/store";
import { Button, space, T } from "@/ui";
import { AI_OFF_ACTION, AI_OFF_LINE } from "../../../../desktop/src/shared/aiConsent";

export function AIOffLine() {
  const off = useAIChoice((state) => state.status !== "allow");
  const demo = useApp((state) => state.hostedDemo);
  if (!off || demo) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm }}>
      <T variant="footnote" color="muted" style={{ flex: 1 }}>{AI_OFF_LINE}</T>
      <Button title={AI_OFF_ACTION} accessibilityLabel="Review AI sharing" size="sm" variant="secondary" wrapLabel onPress={() => router.push("/ai-sharing" as Href)} />
    </View>
  );
}
