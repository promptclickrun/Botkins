import type { StyleProp, ViewStyle } from "react-native";
import { View } from "react-native";
import { Glass } from "../Glass";
import { tint, useTheme } from "../theme";
import { LIQUID_RADIUS, type LiquidSurfaceProps } from "./types";

export type NativeLiquidSurfaceProps = LiquidSurfaceProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidSurface({
  children,
  material = "regular",
  radius = "lg",
  interactive = false,
  tintColor,
  rim = true,
  opaque = false,
  padding,
  accessibilityLabel,
  testID,
  style,
}: NativeLiquidSurfaceProps) {
  const { colors, dark } = useTheme();
  const corner = LIQUID_RADIUS[radius];
  const glassEffectStyle = material === "clear" ? "clear" : "regular";
  const resolvedTint =
    tintColor ??
    (material === "elevated"
      ? tint(colors.raised, dark ? 0.36 : 0.62)
      : undefined);

  const elevationStyle: ViewStyle | undefined =
    material === "elevated"
      ? {
          shadowColor: "#000",
          shadowOpacity: dark ? 0.36 : 0.12,
          shadowRadius: 14,
          shadowOffset: { width: 0, height: 6 },
          elevation: 5,
        }
      : {
          shadowColor: "#000",
          shadowOpacity: dark ? 0.22 : 0.07,
          shadowRadius: 8,
          shadowOffset: { width: 0, height: 2 },
          elevation: 2,
        };

  return (
    <View
      testID={testID}
      accessibilityLabel={accessibilityLabel}
      style={[elevationStyle, { borderRadius: corner }, style]}
    >
      <Glass
        interactive={interactive}
        glassEffectStyle={glassEffectStyle}
        tintColor={resolvedTint}
        rim={rim}
        opaque={opaque}
        style={{
          borderRadius: corner,
          overflow: "hidden",
          ...(padding !== undefined ? { padding } : {}),
        }}
      >
        {children}
      </Glass>
    </View>
  );
}
