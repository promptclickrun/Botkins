import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useRef, useState } from "react";
import { type DimensionValue, type StyleProp, StyleSheet, View, type ViewInstance, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { T } from "../Text";
import { type Colors, tint, useTheme } from "../theme";
import {
  LIQUID_LOADER_DELAY_MS,
  LIQUID_SPRING,
  clampProgress,
  type LiquidOrbLoaderProps,
  type LiquidProgressBarProps,
  type LiquidPulseDotsProps,
  type LiquidSkeletonProps,
  type LiquidTone,
} from "./types";
import { useFaceMotion } from "../faceMotion";
import { useLoopLedger } from "../useMotion";

function useDelayedVisibility(delay: number): boolean {
  const [shown, setShown] = useState(delay <= 0);
  useEffect(() => {
    if (delay <= 0) {
      setShown(true);
      return;
    }
    setShown(false);
    const timer = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);
  return shown;
}

function resolveToneColor(colors: Colors, tone: LiquidTone): string {
  switch (tone) {
    case "accent":
      return colors.accent;
    case "success":
      return colors.success;
    case "warning":
      return colors.warning;
    case "danger":
      return colors.danger;
    default:
      return colors.ink;
  }
}

export type NativeLiquidOrbLoaderProps = LiquidOrbLoaderProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidOrbLoader({
  delay = LIQUID_LOADER_DELAY_MS,
  size = "md",
  tone = "accent",
  label = "Loading",
  caption,
  testID,
  style,
}: NativeLiquidOrbLoaderProps) {
  const shown = useDelayedVisibility(delay);
  const { colors, dark } = useTheme();
  // Still while hidden or out of view, with the app in the back, with Reduce Motion or with Animations off.
  const frame = useRef<ViewInstance>(null);
  const reduced = !useFaceMotion(frame, shown);
  useLoopLedger("LiquidOrbLoader", !reduced);
  const spin = useSharedValue(0);
  const pulse = useSharedValue(0);

  useEffect(() => {
    if (!shown || reduced) {
      cancelAnimation(spin);
      cancelAnimation(pulse);
      spin.value = 0;
      pulse.value = 0;
      return;
    }
    spin.value = 0;
    spin.value = withRepeat(withTiming(360, { duration: 1050, easing: Easing.linear }), -1, false);
    pulse.value = 0;
    pulse.value = withRepeat(withTiming(1, { duration: 1100, easing: Easing.inOut(Easing.sin) }), -1, true);
    return () => {
      cancelAnimation(spin);
      cancelAnimation(pulse);
    };
  }, [shown, reduced, spin, pulse]);

  const orbSize = size === "sm" ? 18 : size === "lg" ? 42 : 28;
  const ringWidth = size === "sm" ? 2 : size === "lg" ? 3 : 2.5;
  const accent = resolveToneColor(colors, tone);

  const orbStyle = useAnimatedStyle(() => ({
    transform: [{ scale: 1 + pulse.value * 0.06 }],
  }));

  const ringStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${spin.value}deg` }],
  }));

  const coreStyle = useAnimatedStyle(() => ({
    opacity: 0.65 + pulse.value * 0.3,
    transform: [{ scale: 0.86 + pulse.value * 0.18 }],
  }));

  if (!shown) return null;

  return (
    <View
      ref={frame}
      collapsable={false}
      testID={testID}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      style={[{ alignItems: "center", justifyContent: "center", gap: 8 }, style]}
    >
      <Animated.View
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          {
            width: orbSize,
            height: orbSize,
            borderRadius: orbSize / 2,
            backgroundColor: tint(accent, dark ? 0.22 : 0.16),
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: tint(accent, 0.45),
            alignItems: "center",
            justifyContent: "center",
          },
          orbStyle,
        ]}
      >
        <Animated.View
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: orbSize / 2,
              borderWidth: ringWidth,
              borderColor: "transparent",
              borderTopColor: accent,
              borderRightColor: tint(accent, 0.42),
            },
            ringStyle,
          ]}
        />
        <Animated.View
          style={[
            {
              width: orbSize * 0.44,
              height: orbSize * 0.44,
              borderRadius: orbSize,
              backgroundColor: accent,
            },
            coreStyle,
          ]}
        />
      </Animated.View>
      {!!caption && (
        <T variant="footnote" color="muted">
          {caption}
        </T>
      )}
    </View>
  );
}

export type NativeLiquidPulseDotsProps = LiquidPulseDotsProps & {
  color?: string;
  style?: StyleProp<ViewStyle>;
};

function PulseDot({
  clock,
  phase,
  size,
  color,
  reduced,
}: {
  clock: { value: number };
  phase: number;
  size: number;
  color: string;
  reduced: boolean;
}) {
  const anim = useAnimatedStyle(() => {
    "worklet";
    if (reduced) return { opacity: 0.75, transform: [{ translateY: 0 }, { scale: 1 }] };
    const t = (clock.value + phase) % 1;
    const wave = t < 0.7 ? Math.sin((t / 0.7) * Math.PI) : 0;
    return {
      opacity: 0.36 + wave * 0.64,
      transform: [{ translateY: -3 * wave }, { scale: 0.88 + wave * 0.3 }],
    };
  }, [phase, reduced]);

  return (
    <Animated.View
      style={[
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: color,
        },
        anim,
      ]}
    />
  );
}

export function LiquidPulseDots({
  delay = 0,
  size = "md",
  tone = "default",
  label = "Loading",
  testID,
  color,
  style,
}: NativeLiquidPulseDotsProps) {
  const shown = useDelayedVisibility(delay);
  const { colors } = useTheme();
  const frame = useRef<ViewInstance>(null);
  const reduced = !useFaceMotion(frame, shown);
  useLoopLedger("LiquidPulseDots", !reduced);
  const clock = useSharedValue(0);

  useEffect(() => {
    if (!shown || reduced) {
      cancelAnimation(clock);
      clock.value = 0;
      return;
    }
    clock.value = 0;
    clock.value = withRepeat(withTiming(1, { duration: 1150, easing: Easing.linear }), -1, false);
    return () => cancelAnimation(clock);
  }, [shown, reduced, clock]);

  if (!shown) return null;

  const dotSize = size === "sm" ? 5 : size === "lg" ? 8 : 6;
  const gap = size === "sm" ? 4 : size === "lg" ? 7 : 5;
  const dotColor = color ?? resolveToneColor(colors, tone);

  return (
    <View
      ref={frame}
      collapsable={false}
      testID={testID}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      style={[{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap }, style]}
    >
      <PulseDot clock={clock} phase={0} size={dotSize} color={dotColor} reduced={reduced} />
      <PulseDot clock={clock} phase={0.18} size={dotSize} color={dotColor} reduced={reduced} />
      <PulseDot clock={clock} phase={0.36} size={dotSize} color={dotColor} reduced={reduced} />
    </View>
  );
}

export type NativeLiquidProgressBarProps = LiquidProgressBarProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidProgressBar({
  value = 0,
  indeterminate = false,
  size = "md",
  tone = "accent",
  label = "Progress",
  showValue = false,
  testID,
  style,
}: NativeLiquidProgressBarProps) {
  const { colors, dark } = useTheme();
  const frame = useRef<ViewInstance>(null);
  const reduced = !useFaceMotion(frame);
  useLoopLedger("LiquidProgressBar", !reduced);
  const pct = clampProgress(value);
  const [trackWidth, setTrackWidth] = useState(0);
  const fillProgress = useSharedValue(pct / 100);
  const sweep = useSharedValue(0);

  useEffect(() => {
    fillProgress.value = reduced ? pct / 100 : withSpring(pct / 100, LIQUID_SPRING.glide);
  }, [pct, reduced, fillProgress]);

  useEffect(() => {
    if (reduced) {
      cancelAnimation(sweep);
      sweep.value = 0;
      return;
    }
    sweep.value = 0;
    sweep.value = withRepeat(
      withTiming(1, { duration: indeterminate ? 1450 : 2100, easing: Easing.inOut(Easing.ease) }),
      -1,
      false,
    );
    return () => cancelAnimation(sweep);
  }, [indeterminate, reduced, sweep]);

  const height = size === "sm" ? 5 : size === "lg" ? 11 : 8;
  const fillColor = resolveToneColor(colors, tone);

  const fillStyle = useAnimatedStyle(() => ({
    width: Math.max(0, fillProgress.value * trackWidth),
  }), [trackWidth]);

  const indeterminateStyle = useAnimatedStyle(() => {
    const barW = trackWidth * 0.42;
    const tx = -barW + sweep.value * (trackWidth + barW);
    return {
      width: barW,
      transform: [{ translateX: tx }],
    };
  }, [trackWidth]);

  const glintStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: -80 + sweep.value * (trackWidth + 160) }],
  }), [trackWidth]);

  return (
    <View ref={frame} collapsable={false} testID={testID} style={[{ width: "100%", gap: 6 }, style]}>
      {showValue && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <T variant="caption" color="muted">
            {label}
          </T>
          <T variant="caption" color="muted">
            {indeterminate ? "…" : `${Math.round(pct)}%`}
          </T>
        </View>
      )}
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={label}
        accessibilityValue={indeterminate ? undefined : { min: 0, max: 100, now: Math.round(pct) }}
        onLayout={(event) => setTrackWidth(event.nativeEvent.layout.width)}
        style={{
          width: "100%",
          height,
          borderRadius: height / 2,
          overflow: "hidden",
          backgroundColor: dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)",
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.08)",
        }}
      >
        {indeterminate ? (
          <Animated.View
            style={[
              {
                position: "absolute",
                top: 0,
                bottom: 0,
                borderRadius: height / 2,
                backgroundColor: fillColor,
              },
              indeterminateStyle,
            ]}
          />
        ) : (
          <Animated.View
            style={[
              {
                height: "100%",
                borderRadius: height / 2,
                backgroundColor: fillColor,
                overflow: "hidden",
              },
              fillStyle,
            ]}
          >
            {!reduced && (
              <Animated.View style={[{ position: "absolute", top: 0, bottom: 0, width: 80 }, glintStyle]}>
                <LinearGradient
                  colors={["rgba(255,255,255,0)", "rgba(255,255,255,0.45)", "rgba(255,255,255,0)"]}
                  start={{ x: 0, y: 0.5 }}
                  end={{ x: 1, y: 0.5 }}
                  style={StyleSheet.absoluteFill}
                />
              </Animated.View>
            )}
          </Animated.View>
        )}
      </View>
    </View>
  );
}

export type NativeLiquidSkeletonProps = LiquidSkeletonProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidSkeleton({
  variant = "text",
  width,
  height,
  lines = 1,
  label,
  testID,
  style,
}: NativeLiquidSkeletonProps) {
  const { dark } = useTheme();
  const frame = useRef<ViewInstance>(null);
  const reduced = !useFaceMotion(frame);
  useLoopLedger("LiquidSkeleton", !reduced);
  const [boxWidth, setBoxWidth] = useState(240);
  const sweep = useSharedValue(0);

  useEffect(() => {
    if (reduced) {
      cancelAnimation(sweep);
      sweep.value = 0;
      return;
    }
    sweep.value = 0;
    sweep.value = withRepeat(withTiming(1, { duration: 1850, easing: Easing.inOut(Easing.ease) }), -1, false);
    return () => cancelAnimation(sweep);
  }, [reduced, sweep]);

  const count = variant === "text" ? Math.max(1, Math.round(lines)) : 1;
  const resolvedHeight =
    height ?? (variant === "circle" ? 40 : variant === "card" ? 88 : variant === "pill" ? 32 : 13);
  const resolvedRadius =
    variant === "circle" || variant === "pill" ? 999 : variant === "card" ? 18 : 7;

  const glintStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: -120 + sweep.value * (boxWidth + 240) }],
  }), [boxWidth]);

  const baseBg = dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)";
  const borderCol = dark ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.5)";

  return (
    <View
      ref={frame}
      collapsable={false}
      testID={testID}
      accessible={!!label}
      accessibilityRole={label ? "progressbar" : undefined}
      accessibilityLabel={label}
      accessibilityElementsHidden={!label}
      onLayout={(event) => {
        if (event.nativeEvent.layout.width > 0) setBoxWidth(event.nativeEvent.layout.width);
      }}
      style={[{ width: "100%", gap: 8 }, style]}
    >
      {Array.from({ length: count }, (_, idx) => {
        const resolvedWidth = (width ??
          (variant === "circle"
            ? resolvedHeight
            : variant === "text" && count > 1 && idx === count - 1
              ? "68%"
              : "100%")) as DimensionValue;
        return (
          <View
            key={idx}
            style={{
              width: resolvedWidth,
              height: resolvedHeight,
              borderRadius: resolvedRadius,
              backgroundColor: baseBg,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: borderCol,
              overflow: "hidden",
            }}
          >
            {!reduced && (
              <Animated.View style={[{ position: "absolute", top: 0, bottom: 0, width: 120 }, glintStyle]}>
                <LinearGradient
                  colors={
                    dark
                      ? ["rgba(255,255,255,0)", "rgba(255,255,255,0.18)", "rgba(255,255,255,0)"]
                      : ["rgba(255,255,255,0)", "rgba(255,255,255,0.62)", "rgba(255,255,255,0)"]
                  }
                  start={{ x: 0, y: 0.3 }}
                  end={{ x: 1, y: 0.7 }}
                  style={StyleSheet.absoluteFill}
                />
              </Animated.View>
            )}
          </View>
        );
      })}
    </View>
  );
}
