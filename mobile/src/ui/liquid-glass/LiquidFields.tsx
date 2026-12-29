import { Search, X } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { type StyleProp, StyleSheet, TextInput, View, type ViewStyle } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { Glass } from "../Glass";
import { Tap } from "../Tap";
import { T } from "../Text";
import { radius, space, tint, useTheme } from "../theme";
import { LiquidOrbLoader } from "./LiquidLoaders";
import { LIQUID_SPRING, type LiquidFieldProps, type LiquidSearchFieldProps } from "./types";
import { useReducedMotion } from "./useReducedMotion";

export type NativeLiquidFieldProps = LiquidFieldProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidField({
  label,
  value,
  onChangeText,
  placeholder,
  error,
  hint,
  leadingIcon,
  trailingAction,
  clearable = false,
  multiline = false,
  disabled = false,
  secureTextEntry = false,
  maxLength,
  onSubmitEditing,
  onFocus,
  onBlur,
  accessibilityLabel,
  testID,
  style,
}: NativeLiquidFieldProps) {
  const { colors, dark, type, control } = useTheme();
  const reduced = useReducedMotion();
  const [focused, setFocused] = useState(false);
  const prevError = useRef<string | undefined>(error);

  const floated = focused || value.length > 0;
  const floatProg = useSharedValue(floated ? 1 : 0);
  const shakeX = useSharedValue(0);

  useEffect(() => {
    floatProg.value = reduced ? (floated ? 1 : 0) : withSpring(floated ? 1 : 0, LIQUID_SPRING.glide);
  }, [floated, reduced, floatProg]);

  useEffect(() => {
    if (error && error !== prevError.current && !reduced) {
      shakeX.value = withSequence(
        withTiming(-5, { duration: 50 }),
        withTiming(4, { duration: 60 }),
        withTiming(-3, { duration: 55 }),
        withTiming(2, { duration: 50 }),
        withTiming(0, { duration: 45 }),
      );
    }
    prevError.current = error;
  }, [error, reduced, shakeX]);

  const shakeStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: shakeX.value }],
  }));

  const labelStyle = useAnimatedStyle(() => ({
    transform: [
      { translateY: (1 - floatProg.value) * (multiline ? 12 : 10) },
      { scale: 1 - floatProg.value * 0.2 },
    ],
  }), [multiline]);

  const showClear = clearable && value.length > 0 && !disabled;
  const borderColor = error
    ? colors.danger
    : focused
      ? colors.accent
      : dark
        ? "rgba(255,255,255,0.18)"
        : colors.lineStrong;

  return (
    <View testID={testID} style={[{ width: "100%", gap: 5 }, style]}>
      <Animated.View style={shakeStyle}>
        <Glass
          tintColor={tint(colors.surface, focused ? (dark ? 0.42 : 0.65) : dark ? 0.26 : 0.42)}
          style={{
            borderRadius: radius.md,
            borderWidth: focused || error ? 1.5 : StyleSheet.hairlineWidth,
            borderColor,
            overflow: "hidden",
            opacity: disabled ? 0.52 : 1,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: multiline ? "flex-start" : "center",
              gap: 8,
              paddingHorizontal: space.md,
              paddingVertical: multiline ? space.sm : 0,
              minHeight: multiline ? 104 : Math.max(50, control.field),
            }}
          >
            {leadingIcon && <View style={{ marginTop: multiline ? 6 : 0 }}>{leadingIcon}</View>}
            <View style={{ flex: 1, justifyContent: "center" }}>
              {!!label && (
                <Animated.View
                  pointerEvents="none"
                  style={[
                    {
                      position: "absolute",
                      top: 5,
                      left: 0,
                      transformOrigin: "left center",
                    },
                    labelStyle,
                  ]}
                >
                  <T
                    variant="subhead"
                    weight={floated ? "600" : "400"}
                    color={error ? "danger" : focused ? "accentText" : "muted"}
                    numberOfLines={1}
                  >
                    {label}
                  </T>
                </Animated.View>
              )}
              <TextInput
                value={value}
                onChangeText={onChangeText}
                placeholder={label && !floated ? undefined : placeholder}
                placeholderTextColor={colors.faint}
                editable={!disabled}
                multiline={multiline}
                secureTextEntry={secureTextEntry}
                maxLength={maxLength}
                keyboardAppearance={dark ? "dark" : "light"}
                selectionColor={colors.accent}
                textAlignVertical={multiline ? "top" : "center"}
                accessibilityLabel={accessibilityLabel ?? label ?? placeholder}
                onSubmitEditing={onSubmitEditing}
                onFocus={() => {
                  setFocused(true);
                  onFocus?.();
                }}
                onBlur={() => {
                  setFocused(false);
                  onBlur?.();
                }}
                style={[
                  type.callout,
                  {
                    color: colors.ink,
                    paddingTop: label ? 18 : 10,
                    paddingBottom: label ? 6 : 10,
                    minHeight: multiline ? 82 : 44,
                  },
                ]}
              />
            </View>
            {showClear && (
              <Tap
                onPress={() => onChangeText("")}
                accessibilityLabel="Clear text"
                sink={0.86}
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 11,
                  backgroundColor: tint(colors.ink, 0.12),
                  alignItems: "center",
                  justifyContent: "center",
                  marginTop: multiline ? 6 : 0,
                }}
              >
                <X size={12} color={colors.muted} strokeWidth={2.5} />
              </Tap>
            )}
            {trailingAction}
          </View>
        </Glass>
      </Animated.View>
      {!!(error || hint) && (
        <T variant="footnote" color={error ? "danger" : "muted"} style={{ paddingHorizontal: space.xs }}>
          {error || hint}
        </T>
      )}
    </View>
  );
}

export type NativeLiquidSearchFieldProps = LiquidSearchFieldProps & {
  style?: StyleProp<ViewStyle>;
  autoFocus?: boolean;
};

export function LiquidSearchField({
  value,
  autoFocus,
  onChangeText,
  placeholder = "Search",
  loading = false,
  disabled = false,
  onSubmit,
  onClear,
  accessibilityLabel,
  testID,
  style,
}: NativeLiquidSearchFieldProps) {
  const { colors, dark, type, control } = useTheme();
  const [focused, setFocused] = useState(false);

  return (
    <Glass
      interactive
      tintColor={tint(colors.surface, focused ? (dark ? 0.4 : 0.62) : dark ? 0.25 : 0.42)}
      style={[
        {
          borderRadius: radius.pill,
          borderWidth: 1,
          borderColor: focused ? colors.accent : dark ? "rgba(255,255,255,0.18)" : colors.lineStrong,
          overflow: "hidden",
          opacity: disabled ? 0.52 : 1,
        },
        style,
      ]}
    >
      <View
        testID={testID}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingStart: space.lg,
          paddingEnd: space.xs,
          minHeight: control.field,
        }}
      >
        {loading ? (
          <LiquidOrbLoader delay={0} size="sm" label="Searching" />
        ) : (
          <Search size={18} color={colors.muted} strokeWidth={2.2} />
        )}
        <TextInput
          value={value}
          autoFocus={autoFocus}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={colors.muted}
          autoCorrect={false}
          autoCapitalize="none"
          editable={!disabled}
          returnKeyType="search"
          keyboardAppearance={dark ? "dark" : "light"}
          selectionColor={colors.accent}
          accessibilityLabel={accessibilityLabel ?? placeholder}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onSubmitEditing={onSubmit}
          style={[type.callout, { flex: 1, color: colors.ink, paddingVertical: space.sm, minHeight: control.field }]}
        />
        {value.length > 0 && !disabled && (
          <Tap
            onPress={() => {
              onChangeText("");
              onClear?.();
            }}
            accessibilityLabel="Clear search"
            sink={0.92}
            hitSlop={0}
            style={{
              width: 44,
              height: 44,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <View style={{ padding: space.xs, borderRadius: radius.pill, backgroundColor: tint(colors.ink, 0.12) }}>
              <X size={12} color={colors.muted} strokeWidth={2.5} />
            </View>
          </Tap>
        )}
      </View>
    </Glass>
  );
}
