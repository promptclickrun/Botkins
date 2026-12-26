import { LinearGradient } from "expo-linear-gradient";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { Glass } from "../Glass";
import { Tap } from "../Tap";
import { T } from "../Text";
import { radius, slopFor, tint, useTheme } from "../theme";
import { LiquidOrbLoader, LiquidPulseDots } from "./LiquidLoaders";
import type { LiquidButtonProps, LiquidChipProps, LiquidIconButtonProps } from "./types";

export type NativeLiquidButtonProps = LiquidButtonProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidButton({
  title,
  onPress,
  variant = "glass",
  size = "md",
  icon,
  trailingIcon,
  loading = false,
  disabled = false,
  wide = false,
  accessibilityLabel,
  testID,
  style,
}: NativeLiquidButtonProps) {
  const { colors, dark, control } = useTheme();
  const height = control.button[size];
  const padX = size === "sm" ? 14 : size === "lg" ? 24 : 18;
  const textVariant = size === "sm" ? "subhead" : "headline";
  const inactive = disabled || loading;

  const fg =
    variant === "primary"
      ? colors.onPrimary
      : variant === "accent"
        ? colors.onAccent
        : variant === "danger"
          ? colors.danger
          : colors.ink;

  const inner = (
    <>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 7,
          opacity: loading ? 0 : 1,
        }}
      >
        {icon}
        <T variant={textVariant} weight="600" color={fg} center style={{ flexShrink: 1 }}>
          {title}
        </T>
        {trailingIcon}
      </View>
      {loading && (
        <View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }]}
        >
          <LiquidPulseDots delay={0} size={size === "lg" ? "md" : "sm"} color={fg} label={title} />
        </View>
      )}
    </>
  );

  const isGlassShell = variant === "glass" || variant === "subtle" || variant === "danger";
  if (isGlassShell) {
    const tintColor =
      variant === "danger"
        ? tint(colors.danger, dark ? 0.22 : 0.14)
        : undefined;
    return (
      <Tap
        testID={testID}
        onPress={onPress}
        disabled={inactive}
        accessibilityLabel={accessibilityLabel ?? title}
        accessibilityState={{ disabled: !!disabled, busy: !!loading }}
        hitSlop={slopFor(height)}
        sink={0.965}
        style={[wide ? { alignSelf: "stretch" } : { alignSelf: "flex-start" }, style]}
      >
        <Glass
          interactive
          glassEffectStyle={variant === "subtle" ? "clear" : "regular"}
          tintColor={tintColor}
          style={{
            minHeight: height,
            paddingHorizontal: padX,
            borderRadius: radius.pill,
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
          }}
        >
          {inner}
        </Glass>
      </Tap>
    );
  }

  const bg = variant === "accent" ? colors.accent : colors.primary;
  return (
    <Tap
      testID={testID}
      onPress={onPress}
      disabled={inactive}
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled: !!disabled, busy: !!loading }}
      hitSlop={slopFor(height)}
      sink={0.965}
      style={[
        {
          minHeight: height,
          paddingHorizontal: padX,
          borderRadius: radius.pill,
          backgroundColor: bg,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: dark ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.34)",
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
        },
        wide ? { alignSelf: "stretch" } : { alignSelf: "flex-start" },
        style,
      ]}
    >
      <LinearGradient
        pointerEvents="none"
        colors={["rgba(255,255,255,0.24)", "rgba(255,255,255,0)"]}
        start={{ x: 0.5, y: 0 }}
        end={{ x: 0.5, y: 1 }}
        style={{ position: "absolute", top: 0, left: 0, right: 0, height: "54%" }}
      />
      {inner}
    </Tap>
  );
}

export type NativeLiquidIconButtonProps = LiquidIconButtonProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidIconButton({
  icon,
  onPress,
  label,
  variant = "glass",
  size = "md",
  loading = false,
  disabled = false,
  badge = false,
  testID,
  style,
}: NativeLiquidIconButtonProps) {
  const { colors } = useTheme();
  const diameter = size === "sm" ? 32 : size === "lg" ? 48 : 40;
  const inactive = disabled || loading;

  const content = (
    <>
      {loading ? <LiquidOrbLoader delay={0} size="sm" label={label} /> : icon}
      {badge && !loading && (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 6,
            right: 6,
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: colors.accent,
            borderWidth: 1.5,
            borderColor: colors.canvas,
          }}
        />
      )}
    </>
  );

  if (variant === "glass" || variant === "subtle") {
    return (
      <Tap
        testID={testID}
        onPress={onPress}
        disabled={inactive}
        accessibilityLabel={label}
        accessibilityState={{ disabled: !!disabled, busy: !!loading }}
        hitSlop={slopFor(diameter)}
        sink={0.91}
        style={style}
      >
        <Glass
          interactive
          glassEffectStyle={variant === "subtle" ? "clear" : "regular"}
          style={{
            width: diameter,
            height: diameter,
            borderRadius: diameter / 2,
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
          }}
        >
          {content}
        </Glass>
      </Tap>
    );
  }

  const bg = variant === "accent" ? colors.accent : colors.primary;
  return (
    <Tap
      testID={testID}
      onPress={onPress}
      disabled={inactive}
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled, busy: !!loading }}
      hitSlop={slopFor(diameter)}
      sink={0.91}
      style={[
        {
          width: diameter,
          height: diameter,
          borderRadius: diameter / 2,
          backgroundColor: bg,
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
        },
        style,
      ]}
    >
      {content}
    </Tap>
  );
}

export type NativeLiquidChipProps = LiquidChipProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidChip({
  label,
  selected = false,
  onPress,
  icon,
  count,
  disabled = false,
  accessibilityLabel,
  testID,
  style,
}: NativeLiquidChipProps) {
  const { colors, dark, control } = useTheme();
  const fg = selected ? colors.onAccent : colors.ink;

  const body = (
    <>
      {icon}
      <T variant="subhead" weight="600" color={fg} style={{ flexShrink: 1 }}>
        {label}
      </T>
      {typeof count === "number" && (
        <View
          style={{
            minWidth: 18,
            minHeight: 18,
            paddingHorizontal: 5,
            borderRadius: 999,
            backgroundColor: selected ? "rgba(255,255,255,0.22)" : tint(colors.ink, 0.1),
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <T variant="caption" weight="700" color={fg}>
            {String(count)}
          </T>
        </View>
      )}
    </>
  );

  if (!selected) {
    return (
      <Tap
        testID={testID}
        onPress={onPress}
        disabled={disabled}
        feel="select"
        sink={0.95}
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityState={{ selected: false, disabled: !!disabled }}
        hitSlop={slopFor(control.chip)}
        style={[{ alignSelf: "flex-start" }, style]}
      >
        <Glass
          interactive
          glassEffectStyle="clear"
          style={{
            minHeight: control.chip,
            paddingHorizontal: 14,
            borderRadius: radius.pill,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            overflow: "hidden",
          }}
        >
          {body}
        </Glass>
      </Tap>
    );
  }

  return (
    <Tap
      testID={testID}
      onPress={onPress}
      disabled={disabled}
      feel="select"
      sink={0.95}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected: true, disabled: !!disabled }}
      hitSlop={slopFor(control.chip)}
      style={[
        {
          alignSelf: "flex-start",
          minHeight: control.chip,
          paddingHorizontal: 14,
          borderRadius: radius.pill,
          backgroundColor: colors.accent,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: dark ? "rgba(255,255,255,0.28)" : "rgba(255,255,255,0.36)",
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        style,
      ]}
    >
      {body}
    </Tap>
  );
}
