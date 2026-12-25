// A color in three horizontal sliders: Color, Strength and Brightness. A drag runs on the UI
// thread: the thumb follows the finger every frame, and `onChange` hears about it at most every
// CHANGE_MS (and once more when the finger lifts), so the big bot's repaint never slows the drag.
// A touch on a slider is the slider's until it lifts.
import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { type Hsv, hexToHsv, hsvToHex } from "@/data/lookTemplates";
import { T, useTheme } from "@/ui";

const CHANGE_MS = 50;
const THUMB = 36;
const TRACK = 28;
const HUES = ["#ff0000", "#ffff00", "#00ff00", "#00ffff", "#0000ff", "#ff00ff", "#ff0000"] as const;
const ROWS = [
  { key: "h", name: "Color", step: 10 / 360 },
  { key: "s", name: "Strength", step: 0.05 },
  { key: "v", name: "Brightness", step: 0.05 },
] as const;

type Change = (hex: string) => void;

export function ColorSliders({ value, onStart, onChange, onEnd, label, short }: {
  value: string;
  /** A drag began: what shows now is where its undo step starts. */
  onStart: () => void;
  onChange: Change;
  /** The color is settled: the finger lifted, or a screen reader stepped it. */
  onEnd: Change;
  /** The part being colored, for screen readers. */
  label: string;
  short?: boolean;
}) {
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(value));
  // The last color these sliders gave out. A `value` that differs came from a swatch, the color
  // code or Undo and moves the thumbs; one that matches is our own echo, so hue survives gray.
  const said = useRef(value);
  const h = useSharedValue(hsv.h);
  const s = useSharedValue(hsv.s);
  const v = useSharedValue(hsv.v);
  useEffect(() => {
    if (value === said.current) return;
    said.current = value;
    const next = hexToHsv(value, { h: h.value, s: s.value });
    h.value = next.h;
    s.value = next.s;
    v.value = next.v;
    setHsv(next);
  }, [value, h, s, v]);

  const handlers = useRef({ onStart, onChange, onEnd });
  useLayoutEffect(() => {
    handlers.current = { onStart, onChange, onEnd };
  });
  const emit = (next: Hsv, done: boolean) => {
    const hex = hsvToHex(next);
    said.current = hex;
    setHsv(next);
    handlers.current.onChange(hex);
    if (done) handlers.current.onEnd(hex);
  };
  const start = () => handlers.current.onStart();
  const shared = { h, s, v };

  const me = hsvToHex(hsv);
  const gradients = [HUES, [hsvToHex({ h: hsv.h, s: 0, v: hsv.v }), hsvToHex({ h: hsv.h, s: 1, v: hsv.v })], ["#000000", hsvToHex({ h: hsv.h, s: hsv.s, v: 1 })]] as const;

  return (
    <View>
      {ROWS.map((row, index) => (
        <Row
          key={row.key}
          part={row.key}
          name={row.name}
          label={label}
          step={row.step}
          shared={shared}
          at={row.key === "h" ? hsv.h / 360 : hsv[row.key]}
          thumb={row.key === "h" ? hsvToHex({ h: hsv.h, s: 1, v: 1 }) : me}
          colors={gradients[index]}
          height={short ? 42 : 50}
          emit={emit}
          start={start}
        />
      ))}
    </View>
  );
}

function Row({ part, name, label, step, shared, at, thumb, colors, height, emit, start }: {
  part: keyof Hsv;
  name: string;
  label: string;
  step: number;
  shared: Record<keyof Hsv, { value: number }>;
  at: number;
  thumb: string;
  colors: readonly [string, string, ...string[]];
  height: number;
  emit: (next: Hsv, done: boolean) => void;
  start: () => void;
}) {
  const theme = useTheme();
  const width = useSharedValue(0);
  const last = useSharedValue(0);
  const { h, s, v } = shared;
  const own = shared[part];

  const put = (x: number, done: boolean) => {
    "worklet";
    const unit = Math.min(1, Math.max(0, (x - THUMB / 2) / Math.max(1, width.value - THUMB)));
    own.value = part === "h" ? Math.min(359.9, unit * 360) : unit;
    const now = Date.now();
    if (!done && now - last.value < CHANGE_MS) return;
    last.value = now;
    scheduleOnRN(emit, { h: h.value, s: s.value, v: v.value }, done);
  };
  const pan = usePanGesture({
    minDistance: 0,
    onBegin: (event) => {
      "worklet";
      scheduleOnRN(start);
      put(event.x, false);
    },
    onUpdate: (event) => {
      "worklet";
      put(event.x, false);
    },
    onFinalize: () => {
      "worklet";
      scheduleOnRN(emit, { h: h.value, s: s.value, v: v.value }, true);
    },
  });
  const knob = useAnimatedStyle(() => ({
    transform: [{ translateX: (part === "h" ? own.value / 360 : own.value) * Math.max(0, width.value - THUMB) }],
  }));
  const nudge = (by: number) => {
    start();
    const next = { h: h.value, s: s.value, v: v.value };
    if (part === "h") next.h = (next.h + by * 360 + 360) % 360;
    else next[part] = Math.min(1, Math.max(0, next[part] + by));
    own.value = next[part];
    emit(next, true);
  };
  const percent = Math.round(at * 100);

  return (
    <View style={{ flexDirection: "row", alignItems: "center", height, gap: 12, paddingHorizontal: 16 }}>
      <T variant="footnote" weight="600" color="muted" numberOfLines={1} adjustsFontSizeToFit maxFontSizeMultiplier={1.2} style={{ width: 76 }} accessible={false}>
        {name}
      </T>
      <GestureDetector gesture={pan}>
        <View
          onLayout={(event) => {
            width.value = event.nativeEvent.layout.width;
          }}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={label + " " + name.toLowerCase()}
          accessibilityValue={{ min: 0, max: 100, now: percent, text: percent + "%" }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(event) => nudge(event.nativeEvent.actionName === "increment" ? step : -step)}
          style={{ flex: 1, height, justifyContent: "center" }}
        >
          <LinearGradient colors={colors} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={{ height: TRACK, borderRadius: TRACK / 2, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.lineStrong }} />
          <Animated.View
            pointerEvents="none"
            style={[{ position: "absolute", left: 0, top: (height - THUMB) / 2, width: THUMB, height: THUMB, borderRadius: THUMB / 2, borderWidth: 4, borderColor: "#ffffff", backgroundColor: thumb, shadowColor: "#000000", shadowOpacity: 0.35, shadowRadius: 3, shadowOffset: { width: 0, height: 1 }, elevation: 3 }, knob]}
          />
        </View>
      </GestureDetector>
    </View>
  );
}
