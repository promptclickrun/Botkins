// The reasoning levels of one model, as the catalog lists them, and nothing else. No level reads as chosen
// when the one in force isn't among them, so an old level is never quietly swapped for another.
import { useWindowDimensions, View } from "react-native";
import { effortLabel } from "@/state/models";
import { T, Tap } from "@/ui";
import { FACE_TOUCH, useFaceType } from "@/features/face/tokens";
import type { FaceRoles } from "../../../../desktop/src/shared/faceTokens";

export function ReasoningChoice({ levels, value, defaultEffort, label = "Reasoning", roles, disabled, onChange }: {
  levels: readonly string[]; value: string; defaultEffort?: string; label?: string; roles: FaceRoles; disabled?: boolean; onChange: (level: string) => void;
}) {
  const type = useFaceType();
  const { fontScale } = useWindowDimensions();
  const current = value || defaultEffort;
  // Up to four side by side; more wrap in rows of three, and large text gives each more room.
  const across = Math.max(1, Math.floor((levels.length > 4 ? 3 : levels.length) / (fontScale > 1.35 ? 2 : 1)));
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: "row", flexWrap: "wrap", padding: 4, borderRadius: FACE_TOUCH / 2 + 4, backgroundColor: roles.selection }}>
      {levels.map((level) => {
        const chosen = level === current;
        return (
          <Tap key={level} onPress={() => { if (!chosen || !value) onChange(level); }} feel="select" sink={0.98} hitSlop={0} disabled={disabled}
            accessibilityRole="radio" accessibilityLabel={effortLabel(level)} accessibilityState={{ checked: chosen, disabled: !!disabled }}
            style={{ width: `${100 / across}%`, minHeight: FACE_TOUCH, paddingHorizontal: 6, paddingVertical: 6, alignItems: "center", justifyContent: "center", borderRadius: FACE_TOUCH / 2,
              borderWidth: 1, borderColor: chosen ? roles.boundary : "transparent", backgroundColor: chosen ? roles.surface : "transparent" }}>
            <T center style={[type.label, { color: chosen ? roles.ink : roles.onSelection }]}>{effortLabel(level)}</T>
          </Tap>
        );
      })}
    </View>
  );
}
