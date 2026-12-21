import type { ReactNode } from "react";
import { View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { LiquidSearchField } from "./liquid-glass/LiquidFields";
import { space } from "./theme";
import { useShape } from "./useShape";

type Props = {
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  accessibilityLabel?: string;
  trailing?: ReactNode;
  left?: number;
  right?: number;
  enabled?: boolean;
};

/** A footer outside the scroller. Its margin clears the tab bar, so the keyboard only
 * lifts it by the overlapping height. Split panes supply their own side gutters. */
export function SearchDock({ left, right, trailing, enabled, ...field }: Props) {
  const shape = useShape();
  return (
    <KeyboardAvoidingView
      behavior="padding"
      automaticOffset
      enabled={enabled}
      style={{ marginBottom: shape.tabRoom + shape.viewport.insets.bottom }}
    >
      <View style={{
        flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm,
        paddingLeft: left ?? space.xl + shape.left, paddingRight: right ?? space.xl + shape.right,
      }}>
        <LiquidSearchField {...field} style={{ flex: 1, minWidth: 0 }} />
        {trailing}
      </View>
    </KeyboardAvoidingView>
  );
}
