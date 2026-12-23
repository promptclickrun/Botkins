// The thinking slider: one of the five scenes (desktop/src/shared/thinkingScene.ts) on every control
// that sets a thinking level. A drag or a tap picks a level with a light tap under the finger, and
// VoiceOver adjusts it by name. It moves only while it can be seen.
import { Zap } from "lucide-react-native";
import { type ComponentRef, useEffect, useMemo, useRef, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureStateManager, useCompetingGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import { useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { effortLabel } from "@/state/models";
import { usePrefs } from "@/state/prefs";
import { EDGE_SWIPE_ZONE, Glass, haptic, isInEdgeZone, space, T, Tap, useTheme } from "@/ui";
import { useFaceMotion } from "@/ui/faceMotion";
import { useLoopLedger } from "@/ui/useMotion";
import { mix } from "../../../../desktop/src/shared/face";
import { isOff, sliderIndex } from "./thinking";
import { SCENE_HEIGHT, sceneStopAt, thinkingScene, type ThinkingStyle } from "./thinkingScene";
import { type SceneColors, ThinkingArt } from "./ThinkingArt";

type ThinkingSliderProps = {
  levels: readonly string[];
  value: string;
  usual?: string;
  onChange: (level: string) => void;
  label?: string;
  disabled?: boolean;
  /** A style other than the saved one, for Appearance. */
  preview?: ThinkingStyle;
  /** Write the level's name over the track, with this beside it. Left out, the caller names the level itself. */
  note?: string;
  /** What to call a value that is no level, instead of the level the thumb rests on. */
  unset?: string;
  /** The page's own colors; left out, the theme's. */
  colors?: SceneColors;
};

export function ThinkingSlider({ levels, value, usual, onChange, label = "Thinking", disabled = false, preview, note, unset, colors }: ThinkingSliderProps) {
  const { width: windowWidth } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const saved = usePrefs((p) => p.thinkingStyle);
  const style = preview ?? saved;
  const theme = useTheme();
  const palette = useMemo((): SceneColors => colors ?? {
    track: mix(theme.colors.canvas, theme.colors.ink, 0.08), line: mix(theme.colors.canvas, theme.colors.ink, 0.17),
    dot: mix(theme.colors.canvas, theme.colors.ink, 0.25), ball: theme.dark ? "#ffffff" : "#66756f",
  }, [colors, theme.colors, theme.dark]);
  const count = levels.length;
  const index = sliderIndex(levels, value, usual);
  const level = levels[index];
  const ref = useRef<ComponentRef<typeof View>>(null);
  // Rests off screen, under another page, sheet or modal, in the background and with Reduce Motion.
  const moving = useFaceMotion(ref, count > 0 && width > 0);
  useLoopLedger("ThinkingSlider", moving, "scene");
  const selected = useSharedValue(index);
  const off = isOff(level);
  const scene = useMemo(() => thinkingScene(style, { width, count, index, off }), [style, width, count, index, off]);
  useEffect(() => {
    selected.value = index;
  }, [index, selected]);

  function commit(i: number) {
    haptic.select();
    onChange(levels[i]);
  }
  function pick(i: number) {
    if (!disabled && i >= 0 && i < count && levels[i] !== value) commit(i);
  }
  function slide(x: number) {
    "worklet";
    if (disabled || width <= 0 || count < 2) return;
    const next = sceneStopAt(style, x, count, width);
    if (next === selected.value) return;
    selected.value = next;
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
      slide(event.x);
    },
    onUpdate: (event) => {
      "worklet";
      slide(event.x);
    },
  });
  const tap = useTapGesture({ runOnJS: true, onActivate: (event) => pick(sceneStopAt(style, event.x, count, width)) });
  const gesture = useCompetingGestures(pan, tap);
  if (!count) return null;
  return (
    <View style={{ gap: 6, opacity: disabled ? 0.55 : 1 }}>
      {note !== undefined && (
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: space.sm }}>
          <T variant="callout" weight="600">{effortLabel(level)}</T>
          {!!note && <T variant="footnote" color="muted">{note}</T>}
        </View>
      )}
      <GestureDetector gesture={gesture}>
        <View ref={ref} collapsable={false}
          onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
          accessible accessibilityRole="adjustable" accessibilityLabel={label} accessibilityState={{ disabled }}
          accessibilityValue={{ min: 0, max: count - 1, now: index, text: unset && !value ? unset : effortLabel(level) + (level === usual ? ", the model's default" : "") }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={({ nativeEvent: { actionName } }) => {
            if (actionName === "increment") pick(index + 1);
            if (actionName === "decrement") pick(index - 1);
          }}
          style={{ height: SCENE_HEIGHT }}>
          <ThinkingArt scene={scene} moving={moving} colors={palette} />
        </View>
      </GestureDetector>
    </View>
  );
}

/** A level that may be left unset, as a settings row: its name, the level or what unset is called, and the slider. */
export function ThinkingField({ title, subtitle, unset, levels, value, usual, disabled = false, onChange }: {
  title: string; subtitle?: string; /** What no level is called here. */ unset: string; levels: readonly string[]; value: string; usual?: string; disabled?: boolean; onChange: (level: string) => void;
}) {
  return (
    <View style={{ gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.md }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="callout">{title}</T>
          {!!subtitle && <T variant="footnote" color="muted">{subtitle}</T>}
        </View>
        <T variant="callout" weight="600">{value ? effortLabel(value) : unset}</T>
        {!!value && (
          <Tap onPress={() => onChange("")} disabled={disabled} feel="select" accessibilityRole="button" accessibilityLabel={title + ": " + unset} style={{ minHeight: 44, justifyContent: "center" }}>
            <T variant="callout" color="accentText">{unset}</T>
          </Tap>
        )}
      </View>
      <ThinkingSlider label={title} unset={unset} levels={levels} value={value} usual={usual} disabled={disabled} onChange={onChange} />
    </View>
  );
}

/** The Fast switch beside the thinking level. */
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
