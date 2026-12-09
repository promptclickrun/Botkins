// The island collapsed: the chip (the owner's ThinkingLoader "clean" look, mock `.chip` in
// mocks/tool-folder/video-match.html). A small white chip, 32 tall with a hairline shadow: a thin
// 8-ray spinner in the accent blue and the step the bot is on, muted, with the shared shimmer band
// across it. When the words change, the old ones roll up and fade and the new ones roll in from below,
// and the chip glides to the new width. Waiting on the person: an amber tint, an amber dot and
// "<Bot> needs you". Done: the spinner scales out, a check scales in and the words read
// "Worked 42s · 9 steps" in ink. A turn that ended without finishing shows how instead: an amber dash
// for stopped, interrupted or timed out, a red cross for failed ("Stopped after 42s · 9 steps"). A
// chip finished at mount (history) is drawn still, unmeasured.
//
// Motion, compositor only (mobile AGENTS.md rule 9): the spinner turns smoothly on the native driver
// (Animated.loop + Animated.timing), gated by useMotion. The roll,
// the width glide and the check are one-shot Reanimated transitions on transform and opacity: the
// chip's width is never animated. Its back is three parts (two rounded ends and a middle scaled on X),
// so the chip's outline glides while the text's row is laid out at its final width once. With Reduce
// Motion each change is instant.
import { Check, Minus, X } from "lucide-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Animated as NativeAnimated, Easing as NativeEasing, type LayoutChangeEvent, StyleSheet, useAnimatedValue, View } from "react-native";
import Animated, { Easing, ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import Svg, { Line } from "react-native-svg";
import { T, Tap, tint, useTheme } from "@/ui";
import { useReducedMotion } from "@/ui/BotAvatar";
import { Shimmer } from "@/ui/Shimmer";
import { useLoopLedger, useMotion } from "@/ui/useMotion";

export const CHIP_HEIGHT = 32;
const RADIUS = 8;
const ICON = 16;
const ease = Easing.bezier(0.22, 1, 0.36, 1);
const ROLL = 460;
const GLIDE = 460;
const SWAP = 380;

export type ChipState = "run" | "wait" | "done" | "stopped" | "failed";

/** Eight rays at stepped strengths (1 to 0.2), so turning the view one ray at a time reads as a spinner. */
function Rays({ color }: { color: string }) {
  return (
    <Svg width={ICON} height={ICON} viewBox="0 0 16 16">
      {Array.from({ length: 8 }, (_, i) => (
        <Line key={i} x1={8} y1={1.75} x2={8} y2={4.75} stroke={color} strokeWidth={1.3} strokeLinecap="round" opacity={1 - (i * 0.8) / 7} transform={`rotate(${-i * 45} 8 8)`} />
      ))}
    </Svg>
  );
}

/** The spinner: still when motion is off, else a smooth continuous linear spin on the native driver. */
export function Spinner({ color, on }: { color: string; on: boolean }) {
  const moving = useMotion(on);
  useLoopLedger("IslandSpinner", moving, "loop");
  const turn = useAnimatedValue(0, { useNativeDriver: true });
  useEffect(() => {
    turn.setValue(0);
    if (!moving) return;
    const loop = NativeAnimated.loop(
      NativeAnimated.timing(turn, {
        toValue: 360,
        duration: 850,
        easing: NativeEasing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [moving, turn]);
  const rotate = turn.interpolate({ inputRange: [0, 360], outputRange: ["0deg", "360deg"] });
  return (
    <NativeAnimated.View style={{ width: ICON, height: ICON, transform: [{ rotate }] }}>
      <Rays color={color} />
    </NativeAnimated.View>
  );
}

/** One-shot transition settings: none with Reduce Motion. */
const timing = (duration: number, still: boolean) => ({ duration: still ? 0 : duration, easing: ease, reduceMotion: ReduceMotion.System });

/** The icon slot: the spinner, the amber dot or the check, crossfading by scale and opacity. */
function ChipIcon({ state, moving, still, colors }: { state: ChipState; moving: boolean; still: boolean; colors: { accent: string; warning: string; danger: string; ink: string } }) {
  const ended = state === "done" || state === "stopped" || state === "failed";
  const run = useSharedValue(state === "run" ? 1 : 0);
  const wait = useSharedValue(state === "wait" ? 1 : 0);
  const done = useSharedValue(ended ? 1 : 0);
  useEffect(() => {
    run.value = withTiming(state === "run" ? 1 : 0, timing(SWAP, still));
    wait.value = withTiming(state === "wait" ? 1 : 0, timing(SWAP, still));
    done.value = withTiming(ended ? 1 : 0, timing(SWAP, still));
  }, [state, ended, still, run, wait, done]);
  const runStyle = useAnimatedStyle(() => ({ opacity: run.value, transform: [{ scale: 0.6 + 0.4 * run.value }, { rotate: (1 - run.value) * -45 + "deg" }] }));
  const waitStyle = useAnimatedStyle(() => ({ opacity: wait.value, transform: [{ scale: 0.4 + 0.6 * wait.value }] }));
  const doneStyle = useAnimatedStyle(() => ({ opacity: done.value, transform: [{ scale: 0.6 + 0.4 * done.value }] }));
  return (
    <View style={{ width: ICON, height: ICON }}>
      <Animated.View style={[StyleSheet.absoluteFill, runStyle]}>
        <Spinner color={colors.accent} on={moving} />
      </Animated.View>
      <Animated.View style={[StyleSheet.absoluteFill, { padding: 4 }, waitStyle]}>
        <View style={{ flex: 1, borderRadius: 4, backgroundColor: colors.warning }} />
      </Animated.View>
      <Animated.View style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }, doneStyle]}>
        {state === "failed" ? (
          <X size={14} color={colors.danger} strokeWidth={2.4} />
        ) : state === "stopped" ? (
          <Minus size={14} color={colors.warning} strokeWidth={2.6} />
        ) : (
          <Check size={14} color={colors.accent} strokeWidth={2.2} />
        )}
      </Animated.View>
    </View>
  );
}

type Shown = { id: number; text: string };

/** The words: the new ones roll in from below, the old ones roll up and fade, both by transform and opacity only. */
function Roll({ shown, leaving, color, shimmer }: { shown: Shown; leaving?: Shown; color: string; shimmer: boolean }) {
  return (
    <View style={{ height: 20, overflow: "hidden", flexShrink: 1, minWidth: 0 }}>
      {leaving && <RollLine key={"out" + leaving.id} text={leaving.text} color={color} way="out" />}
      <RollLine key={"in" + shown.id} text={shown.text} color={color} way={shown.id === 0 ? "still" : "in"} shimmer={shimmer} />
    </View>
  );
}

function RollLine({ text, color, way, shimmer = false }: { text: string; color: string; way: "in" | "out" | "still"; shimmer?: boolean }) {
  const still = useReducedMotion();
  const at = useSharedValue(way === "in" ? 0 : 1);
  useEffect(() => {
    if (way === "in") at.value = withTiming(1, timing(ROLL, still));
    if (way === "out") at.value = withTiming(0, timing(320, still));
  }, [way, still, at]);
  const style = useAnimatedStyle(() => ({
    opacity: at.value,
    transform: [{ translateY: (1 - at.value) * (way === "out" ? -14 : 14) }],
  }));
  const words = (tone: string) => (
    <T variant="footnote" weight="500" color={tone} numberOfLines={1} style={{ lineHeight: 20 }}>
      {text}
    </T>
  );
  return (
    <Animated.View
      style={[way === "out" ? { position: "absolute", left: 0, top: 0, right: 0 } : { maxWidth: "100%" }, style]}
      importantForAccessibility={way === "out" ? "no-hide-descendants" : "auto"}
    >
      <Shimmer on={shimmer} lit={words("ink")}>
        {words(color)}
      </Shimmer>
    </Animated.View>
  );
}

/**
 * The chip. `label`: its words now. `meta`: the clock on its right while it runs. `fresh`: it began
 * this session, so its changes animate; a chip first drawn finished (history) is drawn still.
 */
export function IslandChip({ state, label, meta, fresh, inView = false, onPress, hint, spoken }: { state: ChipState; label: string; inView?: boolean; meta?: ReactNode; fresh: boolean; onPress: () => void; hint: string; /** What a screen reader hears, when it isn't the label (the outcome first). */ spoken?: string }) {
  const { colors, dark } = useTheme();
  const reduced = useReducedMotion();
  const still = reduced || !fresh;
  const moving = state === "run" && inView;
  const amber = state === "wait";
  const labelColor = state === "done" ? colors.ink : state === "failed" ? colors.danger : amber || state === "stopped" ? colors.warning : colors.muted;
  // The words and the ones on their way out. A new label gets a new id, so its line mounts and rolls in.
  const [shown, setShown] = useState<Shown>({ id: 0, text: label });
  const [leaving, setLeaving] = useState<Shown>();
  const next = useRef(1);
  useEffect(() => {
    if (label === shown.text) return;
    if (still) {
      setLeaving(undefined);
      return setShown({ id: 0, text: label });
    }
    setLeaving(shown);
    setShown({ id: next.current++, text: label });
    const timer = setTimeout(() => setLeaving(undefined), 340);
    return () => clearTimeout(timer);
  }, [label, still, shown]);

  // The back's outline glides: its middle is scaled on X from the old width to the new, by transform.
  const [box, setBox] = useState(0);
  const from = useRef(0);
  const scale = useSharedValue(1);
  const onBox = (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (Math.abs(width - box) < 1) return;
    const was = from.current;
    from.current = width;
    setBox(width);
    if (still || !was || width <= 2 * RADIUS) return;
    scale.value = Math.max(0, (was - 2 * RADIUS) / (width - 2 * RADIUS));
    scale.value = withTiming(1, timing(GLIDE, still));
  };
  const middle = useAnimatedStyle(() => ({ transform: [{ scaleX: scale.value }] }));
  const rightEnd = useAnimatedStyle(() => ({ transform: [{ translateX: -(1 - scale.value) * Math.max(0, box - 2 * RADIUS) }] }));

  const fill = amber ? (dark ? tint(colors.warning, 0.16) : colors.warningSoft) : colors.raised;
  const edge = { borderColor: dark ? colors.line : tint(colors.ink, 0.08), borderWidth: StyleSheet.hairlineWidth };
  const shadow = dark ? null : { shadowColor: colors.shadow, shadowOpacity: 0.08, shadowRadius: 2, shadowOffset: { width: 0, height: 1 } };
  const piece = { position: "absolute" as const, top: 0, height: CHIP_HEIGHT, backgroundColor: fill, ...edge };

  return (
    <Tap onPress={onPress} feel="select" sink={0.97} accessibilityLabel={spoken ?? label} accessibilityHint={hint} accessibilityState={{ expanded: false }} style={{ alignSelf: "flex-start", maxWidth: "100%", minHeight: 44, justifyContent: "center" }}>
      <View onLayout={onBox} style={{ height: CHIP_HEIGHT, maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 8, paddingRight: 10 }}>
        {box > 0 && (
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, shadow]}>
            {/* Two rounded ends and a square middle, so the outline can glide by transform alone. */}
            <Animated.View style={[piece, { left: RADIUS, width: Math.max(0, box - 2 * RADIUS), borderLeftWidth: 0, borderRightWidth: 0, transformOrigin: "left" }, middle]} />
            <View style={[piece, { left: 0, width: RADIUS * 2, borderTopRightRadius: 0, borderBottomRightRadius: 0, borderRightWidth: 0, borderRadius: RADIUS }]} />
            <Animated.View style={[piece, { left: box - 2 * RADIUS, width: RADIUS * 2, borderTopLeftRadius: 0, borderBottomLeftRadius: 0, borderLeftWidth: 0, borderRadius: RADIUS }, rightEnd]} />
          </View>
        )}
        <ChipIcon state={state} moving={moving} still={still} colors={colors} />
        <Roll shown={shown} leaving={leaving} color={labelColor} shimmer={moving} />
        {!!meta && <View style={{ marginLeft: 2 }}>{meta}</View>}
      </View>
    </Tap>
  );
}
