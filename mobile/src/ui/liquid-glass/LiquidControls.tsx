import { useCallback, useEffect, useRef, useState } from "react";
import { type LayoutChangeEvent, type StyleProp, StyleSheet, useWindowDimensions, View, type ViewStyle } from "react-native";
import { GestureDetector, GestureStateManager, useCompetingGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { EDGE_SWIPE_ZONE, isInEdgeZone } from "../edgeSwipe";
import { Glass, hasGlass } from "../Glass";
import { haptic } from "../haptics";
import { Tap } from "../Tap";
import { T } from "../Text";
import { radius, slopFor, useTheme } from "../theme";
import {
  LIQUID_SPRING,
  clampSliderValue,
  type LiquidSegmentedProps,
  type LiquidSliderProps,
  type LiquidToggleProps,
} from "./types";
import { useReducedMotion } from "./useReducedMotion";

export type NativeLiquidToggleProps = LiquidToggleProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidToggle({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  size = "md",
  accessibilityLabel,
  testID,
  style,
}: NativeLiquidToggleProps) {
  const { colors, dark } = useTheme();
  const reduced = useReducedMotion();
  const trackW = size === "sm" ? 46 : 54;
  const trackH = size === "sm" ? 26 : 31;
  const pad = 3;
  const knobW = size === "sm" ? 24 : 29;
  const knobH = trackH - pad * 2;
  const travel = trackW - knobW - pad * 2;

  const progress = useSharedValue(checked ? 1 : 0);
  const stretch = useSharedValue(1);

  useEffect(() => {
    progress.value = reduced ? (checked ? 1 : 0) : withSpring(checked ? 1 : 0, LIQUID_SPRING.glide);
  }, [checked, reduced, progress]);

  const thumbStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: progress.value * travel },
      { scaleX: stretch.value },
      { scaleY: 1 - (stretch.value - 1) * 0.25 },
    ],
  }), [travel]);

  const toggleControl = (
    <Tap
      testID={label ? undefined : testID}
      disabled={disabled}
      feel="none"
      sink={1}
      accessibilityRole="switch"
      accessibilityLabel={label ?? accessibilityLabel ?? "Toggle"}
      accessibilityState={{ checked, disabled: !!disabled }}
      hitSlop={slopFor(trackH)}
      onPressIn={() => {
        if (!reduced) stretch.value = withSpring(1.16, LIQUID_SPRING.elastic);
      }}
      onPressOut={() => {
        if (!reduced) stretch.value = withSpring(1, LIQUID_SPRING.elastic);
      }}
      onPress={() => {
        if (disabled) return;
        haptic.select();
        onChange(!checked);
      }}
      style={{
        width: trackW,
        height: trackH,
        borderRadius: trackH / 2,
        padding: pad,
        backgroundColor: checked
          ? colors.success
          : dark
            ? "rgba(255,255,255,0.16)"
            : "rgba(0,0,0,0.12)",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: checked
          ? "rgba(255,255,255,0.34)"
          : dark
            ? "rgba(255,255,255,0.2)"
            : "rgba(0,0,0,0.1)",
        justifyContent: "center",
      }}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          {
            width: knobW,
            height: knobH,
            borderRadius: knobH / 2,
            backgroundColor: dark ? "rgba(255,255,255,0.92)" : "#FFFFFF",
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: "rgba(255,255,255,0.95)",
            shadowColor: "#000",
            shadowOpacity: dark ? 0.34 : 0.2,
            shadowRadius: 5,
            shadowOffset: { width: 0, height: 2 },
            elevation: 3,
          },
          thumbStyle,
        ]}
      />
    </Tap>
  );

  if (!label && !description) {
    return <View style={style}>{toggleControl}</View>;
  }

  return (
    <View
      testID={testID}
      style={[
        { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
        style,
      ]}
    >
      <View style={{ flex: 1, gap: 2 }}>
        {!!label && (
          <T variant="callout" weight="500">
            {label}
          </T>
        )}
        {!!description && (
          <T variant="footnote" color="muted">
            {description}
          </T>
        )}
      </View>
      {toggleControl}
    </View>
  );
}

export type NativeLiquidSegmentedProps<V extends string = string> = LiquidSegmentedProps<V> & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidSegmented<V extends string = string>({
  options,
  value,
  onChange,
  size = "md",
  fullWidth = false,
  disabled = false,
  accessibilityLabel,
  accessibilityHint,
  testID,
  style,
}: NativeLiquidSegmentedProps<V>) {
  const { colors, dark, control } = useTheme();
  const reduced = useReducedMotion();
  const minHeight =
    size === "sm"
      ? Math.max(34, control.segmented - 6)
      : size === "lg"
        ? Math.max(44, control.segmented + 4)
        : control.segmented;
  const inset = size === "lg" ? 4 : 3;
  const padH = size === "sm" ? 12 : size === "lg" ? 18 : 16;
  const textVariant = size === "lg" ? "headline" : "subhead";
  const slop = slopFor(minHeight);
  const count = Math.max(1, options.length);
  const activeIndex = Math.max(
    0,
    options.findIndex((item) => item.value === value),
  );

  const segments = useRef<Array<{ x: number; width: number } | undefined>>([]);
  if (segments.current.length !== options.length) {
    segments.current.length = options.length;
  }

  const trackWidth = useSharedValue(0);
  const position = useSharedValue(activeIndex);
  const lensX = useSharedValue(-1);
  const lensW = useSharedValue(0);
  const lift = useSharedValue(1);

  useEffect(() => {
    position.value = reduced ? activeIndex : withSpring(activeIndex, LIQUID_SPRING.glide);
    const seg = segments.current[activeIndex];
    if (!seg) return;
    const nextX = seg.x + inset;
    const nextW = Math.max(0, seg.width - inset * 2);
    if (reduced || lensX.value < 0) {
      lensX.value = nextX;
      lensW.value = nextW;
    } else {
      lensX.value = withSpring(nextX, LIQUID_SPRING.glide);
      lensW.value = withSpring(nextW, LIQUID_SPRING.glide);
    }
  }, [activeIndex, reduced, inset, position, lensX, lensW]);

  const lensStyle = useAnimatedStyle(() => {
    const hasMeasured = lensX.value >= 0 && lensW.value > 0;
    return {
      width: hasMeasured ? lensW.value : Math.max(0, trackWidth.value / count - inset * 2),
      transform: [
        { translateX: hasMeasured ? lensX.value : position.value * (trackWidth.value / count) + inset },
        { scale: lift.value },
      ],
    };
  }, [count, inset]);

  return (
    <Glass
      style={[
        {
          minHeight,
          borderRadius: radius.pill,
          overflow: "hidden",
          alignSelf: fullWidth ? "stretch" : "flex-start",
          opacity: disabled ? 0.48 : 1,
        },
        style,
      ]}
    >
      <View
        testID={testID}
        accessibilityRole="tablist"
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        onLayout={(event) => {
          trackWidth.value = event.nativeEvent.layout.width;
        }}
        style={{ minHeight, flexDirection: "row", alignItems: "center" }}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: "absolute",
              top: inset,
              bottom: inset,
              borderRadius: radius.pill,
              backgroundColor: dark ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.92)",
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: dark ? "rgba(255,255,255,0.34)" : "rgba(15,23,42,0.06)",
              shadowColor: "#000",
              shadowOpacity: dark ? 0.24 : 0.12,
              shadowRadius: 6,
              shadowOffset: { width: 0, height: 2 },
              elevation: 2,
            },
            lensStyle,
          ]}
        />
        {options.map((option, index) => {
          const selected = option.value === value;
          return (
            <Tap
              key={option.value}
              disabled={disabled}
              feel="select"
              sink={1}
              hitSlop={{ top: slop, bottom: slop }}
              accessibilityRole="tab"
              accessibilityHint={accessibilityHint}
              accessibilityState={{ selected, disabled: !!disabled }}
              onLayout={(event) => {
                const { x, width } = event.nativeEvent.layout;
                segments.current[index] = { x, width };
                if (index === activeIndex) {
                  lensX.value = x + inset;
                  lensW.value = Math.max(0, width - inset * 2);
                }
              }}
              onPressIn={() => {
                if (!reduced) lift.value = withSpring(1.04, LIQUID_SPRING.tactile);
              }}
              onPressOut={() => {
                if (!reduced) lift.value = withSpring(1, LIQUID_SPRING.tactile);
              }}
              onPress={() => {
                if (!disabled) onChange(option.value);
              }}
              style={{
                flex: fullWidth ? 1 : undefined,
                flexShrink: fullWidth ? undefined : 1,
                alignSelf: "stretch",
                minWidth: fullWidth ? undefined : 76,
                paddingHorizontal: padH,
                paddingVertical: 6,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
              }}
            >
              {option.icon}
              <T variant={textVariant} weight="600" color={selected ? "ink" : "muted"} center style={{ flexShrink: 1 }}>
                {option.label}
              </T>
              {typeof option.badge === "number" && option.badge > 0 && (
                <View
                  style={{
                    minWidth: 17,
                    minHeight: 17,
                    paddingHorizontal: 5,
                    borderRadius: 999,
                    backgroundColor: colors.accent,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <T variant="caption" weight="700" color={colors.onAccent}>
                    {String(option.badge)}
                  </T>
                </View>
              )}
            </Tap>
          );
        })}
      </View>
    </Glass>
  );
}

const THUMB_W = 34;
const THUMB_H = 24;

export type NativeLiquidSliderProps = LiquidSliderProps & {
  style?: StyleProp<ViewStyle>;
};

export function LiquidSlider({
  value,
  min,
  max,
  step = 1,
  onChange,
  onChangeEnd,
  label,
  showValueBubble = true,
  formatValue = (v) => String(v),
  disabled = false,
  testID,
  style,
}: NativeLiquidSliderProps) {
  const { colors, dark } = useTheme();
  const { width: windowWidth } = useWindowDimensions();
  const reduced = useReducedMotion();
  const [width, setWidth] = useState(0);
  const clamped = clampSliderValue(value, min, max, step);
  const last = useRef(clamped);
  const span = Math.max(0.0001, max - min);
  const ratio = Math.max(0, Math.min(1, (clamped - min) / span));

  const thumbScale = useSharedValue(1);
  const bubblePop = useSharedValue(0);

  const thumbAnim = useAnimatedStyle(() => ({
    transform: [{ scale: thumbScale.value }],
  }));

  const bubbleAnim = useAnimatedStyle(() => ({
    opacity: bubblePop.value,
    transform: [{ translateY: (1 - bubblePop.value) * 8 }, { scale: 0.88 + bubblePop.value * 0.12 }],
  }));

  const pick = useCallback(
    (x: number) => {
      if (disabled || width <= 0) return;
      const at = Math.max(0, Math.min(1, (x - THUMB_W / 2) / Math.max(1, width - THUMB_W)));
      const next = clampSliderValue(min + at * (max - min), min, max, step);
      last.current = next;
      if (next !== clamped) {
        haptic.select();
        onChange(next);
      }
    },
    [disabled, width, min, max, step, clamped, onChange],
  );
  const startPick = useCallback(
    (x: number) => {
      last.current = clamped;
      pick(x);
    },
    [clamped, pick],
  );
  const endPick = useCallback(() => {
    onChangeEnd?.(last.current);
  }, [onChangeEnd]);

  const pan = usePanGesture({
    enabled: !disabled,
    activeOffsetX: [-6, 6],
    failOffsetY: [-12, 12],
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (touch && isInEdgeZone(touch.absoluteX, windowWidth, EDGE_SWIPE_ZONE)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onActivate: (event) => {
      "worklet";
      if (reduced) {
        thumbScale.value = 1.1;
        bubblePop.value = 1;
      } else {
        thumbScale.value = withSpring(1.16, LIQUID_SPRING.tactile);
        bubblePop.value = withSpring(1, LIQUID_SPRING.elastic);
      }
      scheduleOnRN(startPick, event.x);
    },
    onUpdate: (event) => {
      "worklet";
      scheduleOnRN(pick, event.x);
    },
    onDeactivate: () => {
      "worklet";
      if (reduced) {
        thumbScale.value = 1;
        bubblePop.value = 0;
      } else {
        thumbScale.value = withSpring(1, LIQUID_SPRING.tactile);
        bubblePop.value = withTiming(0, { duration: 140 });
      }
      scheduleOnRN(endPick);
    },
    onFinalize: () => {
      "worklet";
      if (reduced) {
        thumbScale.value = 1;
        bubblePop.value = 0;
      } else {
        thumbScale.value = withSpring(1, LIQUID_SPRING.tactile);
        bubblePop.value = withTiming(0, { duration: 140 });
      }
    },
  });

  const tap = useTapGesture({
    runOnJS: true,
    enabled: !disabled,
    onActivate: (event) => {
      last.current = clamped;
      pick(event.x);
      onChangeEnd?.(last.current);
    },
  });

  const gesture = useCompetingGestures(pan, tap);

  const nudge = (dir: number) => {
    if (disabled) return;
    const next = clampSliderValue(clamped + dir * step, min, max, step);
    if (next !== clamped) {
      onChange(next);
      onChangeEnd?.(next);
    }
  };

  const useGlassThumb = hasGlass();

  return (
    <GestureDetector gesture={gesture}>
      <View
        testID={testID}
        onLayout={(event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width)}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={label}
        accessibilityState={{ disabled: !!disabled }}
        accessibilityValue={{ min, max, now: clamped, text: formatValue(clamped) }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(event) =>
          nudge(event.nativeEvent.actionName === "increment" ? 1 : -1)
        }
        style={[{ width: "100%", height: 44, justifyContent: "center", opacity: disabled ? 0.45 : 1 }, style]}
      >
        <View
          style={{
            height: 6,
            marginHorizontal: THUMB_W / 2,
            borderRadius: 3,
            backgroundColor: dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.12)",
            overflow: "hidden",
          }}
        >
          <View style={{ width: `${ratio * 100}%`, height: 6, borderRadius: 3, backgroundColor: colors.accent }} />
        </View>

        {showValueBubble && (
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: "absolute",
                bottom: 42,
                left: `${ratio * 100}%`,
                marginLeft: -ratio * THUMB_W - 6,
                minWidth: 46,
                alignItems: "center",
              },
              bubbleAnim,
            ]}
          >
            <Glass
              style={{
                paddingHorizontal: 9,
                paddingVertical: 3,
                borderRadius: radius.pill,
                overflow: "hidden",
              }}
            >
              <T variant="caption" weight="700">
                {formatValue(clamped)}
              </T>
            </Glass>
          </Animated.View>
        )}

        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: "absolute",
              left: `${ratio * 100}%`,
              marginLeft: -ratio * THUMB_W,
              width: THUMB_W,
              height: THUMB_H,
              borderRadius: THUMB_H / 2,
              shadowColor: "#000",
              shadowOpacity: dark ? 0.34 : 0.2,
              shadowRadius: 6,
              shadowOffset: { width: 0, height: 2 },
              elevation: 3,
            },
            thumbAnim,
          ]}
        >
          {useGlassThumb ? (
            <Glass
              glassEffectStyle="clear"
              tintColor={dark ? "rgba(255,255,255,0.28)" : "rgba(255,255,255,0.88)"}
              style={{ width: THUMB_W, height: THUMB_H, borderRadius: THUMB_H / 2, overflow: "hidden" }}
            />
          ) : (
            <View
              style={{
                width: THUMB_W,
                height: THUMB_H,
                borderRadius: THUMB_H / 2,
                backgroundColor: dark ? "rgba(255,255,255,0.9)" : "#FFFFFF",
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.lineStrong,
              }}
            />
          )}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}
