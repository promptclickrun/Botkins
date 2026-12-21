import { useIsFocused } from "expo-router";
import { Zap } from "lucide-react-native";
import { type ComponentRef, useCallback, useEffect, useRef, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureStateManager, useCompetingGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useFrameCallback, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import type { Bot } from "@/link/types";
import { effortLabel } from "@/state/models";
import { usePrefs } from "@/state/prefs";
import { EDGE_SWIPE_ZONE, Glass, haptic, isInEdgeZone, space, T, Tap, useTheme } from "@/ui";
import { useLoopLedger, useMotion } from "@/ui/useMotion";
import { heatOf, isOff, scrub, shortEffort, sliderIndex, SLIDER, stopAt, stopLabels, stopX } from "./thinking";
import { IDLE_MS, sceneSpeed, type ThinkingStyle } from "./thinkingScene";
import { ThinkingArt, ThinkingFace } from "./ThinkingArt";

const SPRING = { damping: 30, stiffness: 385, mass: 0.9 };

/** The picker pins its slider in the sheet footer. The preview can scroll out of Appearance. */
export function useThinkingViewport() {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const { height } = useWindowDimensions();
  const [visible, setVisible] = useState(false);
  const measure = useCallback(() => {
    ref.current?.measureInWindow((_x, y, w, h) => setVisible(w > 0 && h > 0 && y < height && y + h > 0));
  }, [height]);
  useEffect(measure, [measure]);
  return { ref, measure, visible };
}

type SceneValues = { style: ThinkingStyle; effort: SharedValue<number>; phase: SharedValue<number> };

/** Mount only for visible motion. The UI thread publishes at most 20 idle scene updates per second. */
function Clock({ style, effort, phase }: SceneValues) {
  const last = useSharedValue(0);
  useFrameCallback(({ timestamp }) => {
    if (!last.value) last.value = timestamp;
    const elapsed = timestamp - last.value;
    if (elapsed < IDLE_MS) return;
    phase.value += Math.min(elapsed, 100) * 0.001 * sceneSpeed(style, effort.value);
    last.value = timestamp;
  });
  return null;
}

type ThinkingSliderProps = {
  levels: readonly string[];
  value: string;
  usual?: string;
  onChange: (level: string) => void;
  bot?: Pick<Bot, "id" | "look">;
  label?: string;
  viewport?: ReturnType<typeof useThinkingViewport>;
};

export function ThinkingSlider({ levels, value, usual, onChange, bot, label = "Thinking", viewport }: ThinkingSliderProps) {
  const { width: windowWidth } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const style = usePrefs((p) => p.thinkingStyle);
  const faces = usePrefs((p) => p.avatarAnimations);
  const count = levels.length;
  const index = sliderIndex(levels, value, usual);
  const focused = useIsFocused();
  const visible = focused && count > 0 && width > 0 && (viewport?.visible ?? true);
  const moving = useMotion(visible);
  useLoopLedger("ThinkingSlider", moving, "scene");
  const phase = useSharedValue(0);
  const effort = useSharedValue(heatOf(index, count));
  const selected = useSharedValue(index);
  const dragging = useSharedValue(false);
  const tilt = useSharedValue(0);
  const sparkle = useSharedValue(1);

  useEffect(() => {
    if (!moving) {
      tilt.value = 0;
      sparkle.value = 1;
      if (!visible) dragging.value = false;
    }
    if (dragging.value) return;
    const target = heatOf(index, count);
    if (moving && index !== selected.value) {
      sparkle.value = 0;
      sparkle.value = withTiming(1, { duration: 420 });
    }
    selected.value = index;
    effort.value = moving ? withSpring(target, SPRING) : target;
  }, [index, count, visible, moving, selected, dragging, effort, tilt, sparkle]);

  function commit(i: number) {
    haptic.select();
    onChange(levels[i]);
  }
  function pick(i: number) {
    if (i >= 0 && i < count && i !== index) commit(i);
  }
  function slide(x: number, velocity: number) {
    "worklet";
    if (width <= 0 || count < 2) return;
    dragging.value = true;
    effort.value = scrub(x, width);
    tilt.value = moving ? Math.max(-10, Math.min(10, velocity * 0.012)) : 0;
    const next = stopAt(x, count, width);
    if (next === selected.value) return;
    selected.value = next;
    if (moving) {
      sparkle.value = 0;
      sparkle.value = withTiming(1, { duration: 420 });
    }
    scheduleOnRN(commit, next);
  }
  const pan = usePanGesture({
    activeOffsetX: [-4, 4],
    failOffsetY: [-14, 14],
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (touch && isInEdgeZone(touch.absoluteX, windowWidth, EDGE_SWIPE_ZONE)) GestureStateManager.fail(event.handlerTag);
    },
    onActivate: (event) => {
      "worklet";
      slide(event.x, event.velocityX);
    },
    onUpdate: (event) => {
      "worklet";
      slide(event.x, event.velocityX);
    },
    onFinalize: (event) => {
      "worklet";
      if (!dragging.value) return;
      if (!event.canceled) slide(event.x, 0);
      dragging.value = false;
      const target = heatOf(selected.value, count);
      effort.value = moving ? withSpring(target, SPRING) : target;
      tilt.value = moving ? withSpring(0, SPRING) : 0;
    },
  });
  const tap = useTapGesture({ runOnJS: true, onActivate: (event) => pick(stopAt(event.x, count, width)) });
  const gesture = useCompetingGestures(pan, tap);
  const position = useAnimatedStyle(() => ({
    transform: [{ translateX: stopX(effort.value * (count - 1), count, width) - SLIDER.knob / 2 }, { rotate: `${tilt.value}deg` }],
  }));
  if (!count) return null;
  const level = levels[index];
  return (
    <View>
      {moving && <Clock style={style} effort={effort} phase={phase} />}
      <GestureDetector gesture={gesture}>
        <View ref={viewport?.ref} collapsable={false}
          onLayout={(event) => { setWidth(event.nativeEvent.layout.width); viewport?.measure(); }}
          accessible accessibilityRole="adjustable" accessibilityLabel={label}
          accessibilityValue={{ min: 0, max: count - 1, now: index, text: effortLabel(level) + (level === usual ? ", the model's default" : "") }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={({ nativeEvent: { actionName } }) => {
            if (actionName === "increment") pick(index + 1);
            if (actionName === "decrement") pick(index - 1);
          }}
          style={{ height: SLIDER.height, borderRadius: 14, overflow: "hidden" }}>
          {width > 0 && (
            <>
              <ThinkingArt style={style} width={width} effort={effort} phase={phase} count={count} sparkle={sparkle} />
              <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, top: SLIDER.height * 0.56 - SLIDER.knob / 2 }, position]}>
                <Glass style={{ width: SLIDER.knob, height: SLIDER.knob, borderRadius: SLIDER.knob / 2, overflow: "hidden", alignItems: "center", justifyContent: "center", backgroundColor: "rgba(255,255,255,0.68)", borderColor: "rgba(255,255,255,0.9)", borderWidth: 1 }}>
                  {faces && bot?.look && <ThinkingFace look={bot.look} effort={effort} sleeping={isOff(level)} />}
                </Glass>
              </Animated.View>
            </>
          )}
        </View>
      </GestureDetector>
      {width > 0 ? <StopCaptions width={width} levels={levels} index={index} pick={pick} /> : <View style={{ height: 44 }} />}
    </View>
  );
}

// The outer labels can use the surrounding padding without shortening the track.
const CAPTION_INSET = 8;

function StopCaptions({ width, levels, index, pick }: { width: number; levels: readonly string[]; index: number; pick: (i: number) => void }) {
  const { colors } = useTheme();
  const [sizes, setSizes] = useState(new Map<string, { width: number; height: number }>());
  const layout = stopLabels(width, levels.map(level => sizes.get(level) ?? { width: 0, height: 0 }));
  return (
    <View style={{ height: layout.height, marginHorizontal: -CAPTION_INSET }}>
      {levels.map((level, i) => {
        const frame = layout.labels[i];
        const x = stopX(i, levels.length, width);
        // Measure independently of the tap frame so changing rows cannot change the measurement.
        const textWidth = 2 * (Math.min(x, width - x) + CAPTION_INSET);
        const overhang = Math.max(0, ((sizes.get(level)?.width ?? 0) - frame.width) / 2);
        return (
          <Tap key={level} onPress={() => pick(i)} feel="none" sink={1} hitSlop={{ left: overhang, right: overhang }}
            accessibilityLabel={effortLabel(level)} accessibilityState={{ selected: index === i }}
            style={{ position: "absolute", ...frame, left: frame.left + CAPTION_INSET, zIndex: overhang > 0 ? 1 : 0, alignItems: "center", justifyContent: "center" }}>
            <View pointerEvents="none" style={{ position: "absolute", top: 0, width: 1, height: 6, backgroundColor: index === i ? colors.ink : colors.line }} />
            <View pointerEvents="none" style={{ width: textWidth, alignItems: "center" }}>
              <T variant="caption" color={index === i ? "ink" : "muted"} center weight="600"
                onLayout={({ nativeEvent: { layout: { width, height } } }) => setSizes(current => {
                  const prior = current.get(level);
                  return prior?.width === width && prior.height === height ? current : new Map(current).set(level, { width, height });
                })}>{shortEffort(level)}</T>
            </View>
          </Tap>
        );
      })}
    </View>
  );
}

/** Keep the full track available for the model's stops. */
export function FastSwitch({ on, onChange, disabled, name }: { on: boolean; onChange: (on: boolean) => void; disabled?: boolean; name: string }) {
  const { colors, control } = useTheme();
  const ink = on ? colors.canvas : colors.ink;
  return (
    <Tap onPress={() => onChange(!on)} feel="select" disabled={disabled} hitSlop={0}
      accessibilityRole="switch" accessibilityLabel="Fast mode" accessibilityState={{ checked: on, disabled: !!disabled }}
      accessibilityValue={{ text: on ? name : "Off" }} accessibilityHint={disabled ? "This model has no fast mode" : undefined}
      style={{ minHeight: 44, justifyContent: "center" }}>
      <Glass interactive style={{ minHeight: control.sheetButton, borderRadius: control.sheetButton / 2, overflow: "hidden" }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs, paddingHorizontal: space.md, minHeight: control.sheetButton, backgroundColor: on ? colors.ink : undefined }}>
          <Zap size={15} color={ink} fill={on ? ink : "transparent"} strokeWidth={2.2} />
          <T variant="caption" color={ink}>Fast</T>
          <T variant="caption" color={on ? ink : "muted"}>{on ? "On" : "Off"}</T>
        </View>
      </Glass>
    </Tap>
  );
}
