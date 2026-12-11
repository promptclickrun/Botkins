import { AlertCircle, Check, X } from "lucide-react-native";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { Glass, radius, space, T, Tap, tint, useTheme } from "@/ui";
import { dismissCompaction, useCompactionPill } from "./compactionStore";

export function CompactionPill({ chatId }: { chatId: string }) {
  const pill = useCompactionPill(chatId);
  const { colors } = useTheme();
  if (!pill) return null;

  const isPositive = pill.tone === "positive";
  const isDanger = pill.tone === "danger";
  const textColor = isPositive ? colors.success : isDanger ? colors.danger : colors.ink2;

  const content = (
    <View
      style={styles.row}
      accessibilityRole="text"
      accessibilityLiveRegion={isDanger ? "assertive" : "polite"}
      accessibilityLabel={pill.spoken}
    >
      {pill.status === "compacting" ? (
        <ActivityIndicator size="small" color={colors.info} style={styles.spinner} />
      ) : pill.status === "compacted" ? (
        <Check size={14} color={colors.success} strokeWidth={2.4} />
      ) : (
        <AlertCircle size={14} color={colors.danger} strokeWidth={2.2} />
      )}
      <T variant="footnote" weight="600" numberOfLines={1} style={[styles.label, { color: textColor }]}>
        {pill.label}
      </T>
      {pill.dismissible && (
        <Tap
          onPress={() => dismissCompaction(chatId, pill.key)}
          hitSlop={{ top: 12, bottom: 12, left: 10, right: 12 }}
          accessibilityRole="button"
          accessibilityLabel="Dismiss compaction status"
          style={styles.dismiss}
        >
          <X size={14} color={colors.danger} strokeWidth={2.2} />
        </Tap>
      )}
    </View>
  );

  return (
    <View style={styles.wrap} pointerEvents="box-none">
      {isPositive || isDanger ? (
        <View
          style={[
            styles.pill,
            styles.tinted,
            {
              backgroundColor: isPositive ? colors.successSoft : colors.dangerSoft,
              borderColor: tint(isPositive ? colors.success : colors.danger, 0.35),
            },
          ]}
        >
          {content}
        </View>
      ) : (
        <Glass style={[styles.pill, styles.glass]}>{content}</Glass>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    alignItems: "center",
    paddingHorizontal: space.md,
  },
  pill: {
    borderRadius: radius.pill,
    overflow: "hidden",
    maxWidth: "100%",
  },
  glass: {
    paddingHorizontal: space.md,
    paddingVertical: 6,
  },
  tinted: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: space.md,
    paddingVertical: 6,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  spinner: {
    transform: [{ scale: 0.78 }],
  },
  label: {
    flexShrink: 1,
  },
  dismiss: {
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
    marginRight: -4,
  },
});
