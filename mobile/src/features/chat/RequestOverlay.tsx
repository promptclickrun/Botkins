import { type ComponentProps, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { space, useTheme } from "@/ui";
import { Unseen } from "@/ui/cover";
import { RequestPanel } from "./RequestPanel";

type Props = Omit<ComponentProps<typeof RequestPanel>, "maxHeight"> & {
  folded: boolean;
  fallbackHeight: number;
  topInset: number;
};

// The keyboard spacer resizes this overlay. Keep those updates local and keep
// the panel mounted while minimized so an unfinished answer survives.
export function RequestOverlay({ folded, fallbackHeight, topInset, ...panel }: Props) {
  const { colors } = useTheme();
  const [height, setHeight] = useState(0);
  return (
    <View accessibilityViewIsModal={!folded} onAccessibilityEscape={panel.onFold}
      onLayout={folded ? undefined : event => setHeight(Math.floor(event.nativeEvent.layout.height))}
      style={[StyleSheet.absoluteFill, { display: folded ? "none" : "flex", justifyContent: "flex-end", alignItems: "center" }]}>
      <Pressable accessible={false} focusable={false} importantForAccessibility="no" onPress={panel.onFold}
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} />
      <View style={{ width: "100%", maxWidth: 560, flexShrink: 1 }}>
        <Unseen covered={folded}>
          <RequestPanel {...panel} folded={folded} maxHeight={Math.max(120, (height || fallbackHeight) - topInset - 2 * space.sm)} />
        </Unseen>
      </View>
    </View>
  );
}
