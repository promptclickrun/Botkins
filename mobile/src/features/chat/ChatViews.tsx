import { ScrollView, StyleSheet, View } from "react-native";
import { space, T, Tap, useTheme } from "@/ui";

type Props = {
  onClose: () => void;
  onPlan?: () => void;
  onFiles?: () => void;
  onActivity?: () => void;
};

/** This row lives in the measured banner slot so it never covers the thread or remounts the feed. */
export function ChatViews({ onClose, onPlan, onFiles, onActivity }: Props) {
  const { colors, control } = useTheme();
  const entries = [["Thread", onClose], ["Plan", onPlan], ["Files", onFiles], ["Activity", onActivity]] as const;
  return (
    <View onAccessibilityEscape={onClose} style={{ backgroundColor: colors.canvas, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always"
        contentContainerStyle={{ flexGrow: 1, justifyContent: "space-around", paddingHorizontal: space.sm }}>
        {entries.map(([label, action]) => {
          if (!action) return null;
          const current = label === "Thread";
          return (
            <Tap key={label} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: current }}
              onPress={current ? onClose : () => { onClose(); action(); }} feel="select" hitSlop={0}
              style={{ minHeight: Math.max(44, control.icon), minWidth: 44, justifyContent: "center", alignItems: "center", paddingHorizontal: space.sm, borderBottomWidth: 2, borderBottomColor: current ? colors.accent : "transparent" }}>
              <T variant="subhead" weight={current ? "700" : "500"} color={current ? "accentText" : "muted"}>{label}</T>
            </Tap>
          );
        })}
      </ScrollView>
    </View>
  );
}
