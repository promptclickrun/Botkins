// A bot, drawn as its Botkin and acting out what it is doing.
// The head is a picture from the design kit (one per character and palette). A look in colors of
// its own is drawn as the head's layers instead: three masks tinted with the shell, accent and
// faceplate colors, then the shading and the grain (scripts/build-botkins.mjs explains why that is
// exactly what the kit draws). Eyes, mouth, and motion are drawn here from the kit's motion spec
// (src/data/botkinMotion.ts) and the shared avatarEngine: the head layer moves through the state's
// poses around its pivot, open eyes blink, and working states show animated typing dots underneath.
// The bot's own eye style takes the place of the kit's open "oval" eyes; a state with an expression
// of its own (curious, smiling, sleepy) keeps it.
import { Image, type ImageRef } from "expo-image";
import { memo, type ReactNode, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { AccessibilityInfo, Animated, Easing, type StyleProp, useAnimatedValue, View, type ViewStyle } from "react-native";
import { trackResource } from "@/state/ledger";
import { useAppActive } from "@/state/useAppActive";
import Svg, { Circle, Ellipse, G, Path, Text as SvgText } from "react-native-svg";
import { type BotkinClip, type BotkinState, CLIPS, MOUTHS } from "@/data/botkinMotion";
import { useFaces, type FaceImage } from "@/data/downloadedFaces";
import { lookOf, type ResolvedLook, resolveLook } from "@/data/botLook";
import type { BotkinLook } from "@/link/types";
import type { AvatarState } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { type AvatarFrame, isWorkingState, sampleAvatarFrame, seedFromName, STATE_META, typingDotSize } from "./avatarEngine";
import { useAvatarMotion } from "./avatarMotion";
import { faceBlinks, faceMove, firstMove } from "../../../desktop/src/shared/faceMoves";
import { avatarBeat, avatarCanMove, avatarMotion, schedulePasses, scheduleRestPasses } from "./avatarRest";
import { useOnShow } from "./useOnShow";

const CLIP_FOR: Record<AvatarState, BotkinState> = {
  idle: "idle",
  listening: "listening",
  thinking: "thinking",
  planning: "planning",
  browsing: "browsing",
  coding: "coding",
  working: "working",
  "needs-input": "needs-input",
  retrying: "retrying",
  completed: "completed",
  error: "error",
  like: "like",
  love: "love",
  laugh: "laugh",
  sad: "sad",
  waiting: "needs-input",
  pending: "waiting",
  talking: "listening",
  happy: "completed",
  sleeping: "waiting",
  wave: "like",
};

const fill = { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 } as const;
const BOX = "0 0 256 256";
const nativeTiming = { useNativeDriver: true, isInteraction: false };
const ease = Easing.inOut(Easing.ease);
const POSE_STEPS = 16;
const DOT_STEPS = 16;
const DOT_DELAYS = [0, 0.14, 0.28] as const;
const DOT_INPUT_RANGE = Array.from({ length: DOT_STEPS + 1 }, (_, i) => i / DOT_STEPS);

const ORBITAL_STATES = new Set<AvatarState>(["thinking", "planning", "browsing", "working", "retrying", "pending", "listening", "talking", "coding"]);
const BURST_STATES = new Set<AvatarState>(["completed", "happy", "like", "laugh", "wave"]);

function fxBackSvg(state: AvatarState, primary: string, secondary: string): ReactNode {
  if (state === "sleeping" || state === "love" || state === "sad") {
    return (
      <Circle cx={128} cy={130} r={96} fill={state === "love" ? secondary : primary} opacity={0.22} />
    );
  }
  if (state === "needs-input" || state === "waiting" || state === "error" || BURST_STATES.has(state)) {
    return (
      <Circle cx={128} cy={130} r={96} fill="none" stroke={primary} strokeWidth={5.5} opacity={0.78} />
    );
  }
  if (ORBITAL_STATES.has(state)) {
    const tilt = state === "browsing" ? 16 : state === "working" ? -24 : -18;
    return (
      <G transform={`rotate(${tilt} 128 134)`}>
        <Path
          d="M 18 134 A 110 34 0 0 1 238 134"
          fill="none"
          stroke={primary}
          strokeWidth={5}
          strokeLinecap="round"
          strokeDasharray={state === "planning" ? "8 8" : undefined}
          opacity={0.54}
        />
        {(state === "thinking" || state === "working" || state === "browsing") && (
          <Path
            d="M 24 132 A 104 32 0 0 1 232 132"
            fill="none"
            stroke={secondary}
            strokeWidth={4}
            strokeLinecap="round"
            transform="rotate(36 128 132)"
            opacity={0.44}
          />
        )}
      </G>
    );
  }
  return <Circle cx={62} cy={78} r={4} fill={secondary} opacity={0.45} />;
}

function fxFrontSvg(state: AvatarState, primary: string, secondary: string, spark: string): ReactNode {
  if (state === "sleeping") {
    return (
      <G>
        <SvgText x={184} y={84} fill={secondary} fontSize={20} fontWeight="800" textAnchor="middle">z</SvgText>
        <SvgText x={208} y={54} fill={primary} fontSize={28} fontWeight="800" textAnchor="middle">Z</SvgText>
      </G>
    );
  }
  if (state === "needs-input") {
    return (
      <SvgText x={204} y={56} fill={primary} fontSize={36} fontWeight="800" textAnchor="middle">?</SvgText>
    );
  }
  if (state === "waiting") {
    return (
      <G>
        <Circle cx={108} cy={30} r={5} fill={primary} />
        <Circle cx={128} cy={26} r={5.5} fill={secondary} />
        <Circle cx={148} cy={30} r={5} fill={primary} />
      </G>
    );
  }
  if (state === "coding") {
    return (
      <G>
        <SvgText x={54} y={62} fill={primary} fontSize={22} fontWeight="800" textAnchor="middle">{"<"}</SvgText>
        <SvgText x={204} y={58} fill={secondary} fontSize={22} fontWeight="800" textAnchor="middle">{"/>"}</SvgText>
        <Path d="M 22 146 A 106 28 0 0 0 234 146" fill="none" stroke={primary} strokeWidth={4.5} strokeLinecap="round" opacity={0.86} />
      </G>
    );
  }
  if (state === "talking") {
    return (
      <G>
        <Path d="M 204 58 L 204 78 M 214 50 L 214 86 M 224 56 L 224 80 M 234 62 L 234 74" stroke={primary} strokeWidth={4.5} strokeLinecap="round" fill="none" />
        <Path d="M 22 144 A 106 30 0 0 0 234 144" fill="none" stroke={secondary} strokeWidth={4.5} strokeLinecap="round" opacity={0.82} />
      </G>
    );
  }
  if (state === "listening") {
    return (
      <G>
        <Path d="M 46 98 Q 28 128 46 158" fill="none" stroke={primary} strokeWidth={4.5} strokeLinecap="round" opacity={0.88} />
        <Path d="M 28 84 Q 8 128 28 172" fill="none" stroke={secondary} strokeWidth={3.5} strokeLinecap="round" opacity={0.72} />
        <Path d="M 210 98 Q 228 128 210 158" fill="none" stroke={secondary} strokeWidth={4.5} strokeLinecap="round" opacity={0.82} />
      </G>
    );
  }
  if (state === "love") {
    const heart = (cx: number, cy: number, s: number, fill: string) => (
      <Path
        key={`${cx}-${cy}`}
        d={`M${cx} ${cy + s * 0.6}C${cx - s} ${cy} ${cx - s} ${cy - s * 0.9} ${cx} ${cy - s * 0.25}C${cx + s} ${cy - s * 0.9} ${cx + s} ${cy} ${cx} ${cy + s * 0.6}Z`}
        fill={fill}
        stroke={spark}
        strokeWidth={1.2}
      />
    );
    return (
      <G>
        {heart(56, 72, 10, primary)}
        {heart(204, 62, 12, secondary)}
        {heart(178, 34, 8, primary)}
      </G>
    );
  }
  if (state === "error") {
    return (
      <G>
        <Path d="M56 62 L42 46 L52 40 L34 24" stroke={primary} strokeWidth={4.5} strokeLinecap="round" fill="none" />
        <Path d="M202 58 L216 44 L206 36 L224 22" stroke={secondary} strokeWidth={4.5} strokeLinecap="round" fill="none" />
      </G>
    );
  }
  if (state === "sad") {
    return (
      <G>
        <Path d="M76 112 C82 120 82 126 76 128 C70 126 70 120 76 112 Z" fill={secondary} stroke={spark} strokeWidth={1.2} />
        <Path d="M184 106 C190 114 190 120 184 122 C178 120 178 114 184 106 Z" fill={primary} stroke={spark} strokeWidth={1.2} />
      </G>
    );
  }
  if (state === "wave") {
    return (
      <G>
        <Path d="M196 54 Q216 78 200 106" fill="none" stroke={primary} strokeWidth={5} strokeLinecap="round" opacity={0.92} />
        <Path d="M208 60 Q228 84 212 110" fill="none" stroke={secondary} strokeWidth={4.2} strokeLinecap="round" opacity={0.78} />
        <Path d="M220 68 Q236 88 222 112" fill="none" stroke={primary} strokeWidth={3.4} strokeLinecap="round" opacity={0.62} />
        <Circle cx={58} cy={64} r={5.5} fill={spark} />
        <Circle cx={128} cy={28} r={5} fill={primary} />
      </G>
    );
  }
  if (BURST_STATES.has(state)) {
    const star = (cx: number, cy: number, r: number, fill: string) => (
      <Path
        key={`${cx}-${cy}`}
        d={`M${cx} ${cy - r}L${cx + r * 0.34} ${cy - r * 0.34}L${cx + r} ${cy}L${cx + r * 0.34} ${cy + r * 0.34}L${cx} ${cy + r}L${cx - r * 0.34} ${cy + r * 0.34}L${cx - r} ${cy}L${cx - r * 0.34} ${cy - r * 0.34}Z`}
        fill={fill}
      />
    );
    return (
      <G>
        {star(52, 62, 10, primary)}
        {star(206, 56, 11, secondary)}
        {star(128, 28, 9, spark)}
        <Circle cx={42} cy={112} r={5} fill={secondary} />
        <Circle cx={216} cy={108} r={5} fill={primary} />
      </G>
    );
  }
  if (ORBITAL_STATES.has(state)) {
    const tilt = state === "browsing" ? 16 : state === "working" ? -24 : -18;
    return (
      <G transform={`rotate(${tilt} 128 134)`}>
        <Path d="M 18 134 A 110 34 0 0 0 238 134" fill="none" stroke={primary} strokeWidth={5.2} strokeLinecap="round" opacity={0.94} />
        <Circle cx={226} cy={146} r={6} fill={spark} stroke={primary} strokeWidth={2} />
        {(state === "thinking" || state === "working" || state === "browsing") && (
          <Path d="M 24 132 A 104 32 0 0 0 232 132" fill="none" stroke={secondary} strokeWidth={4.2} strokeLinecap="round" transform="rotate(36 128 132)" opacity={0.82} />
        )}
      </G>
    );
  }
  return null;
}

/** Shared Reduce Motion subscription: one native listener across every mounted avatar and indicator. */
let reducedMotionValue = true;
let reducedMotionSub: { remove(): void } | null = null;
let reducedMotionPending = false;
const reducedMotionListeners = new Set<() => void>();

function notifyReducedMotion(value: boolean) {
  if (reducedMotionValue === value) return;
  reducedMotionValue = value;
  for (const listener of reducedMotionListeners) listener();
}

function subscribeReducedMotion(listener: () => void) {
  reducedMotionListeners.add(listener);
  if (!reducedMotionSub) {
    let acceptInitial = true;
    reducedMotionSub = AccessibilityInfo.addEventListener("reduceMotionChanged", (value) => {
      acceptInitial = false;
      notifyReducedMotion(value);
    });
    if (!reducedMotionPending) {
      reducedMotionPending = true;
      void AccessibilityInfo.isReduceMotionEnabled().then(
        (value) => {
          reducedMotionPending = false;
          if (acceptInitial && reducedMotionListeners.size > 0) notifyReducedMotion(value);
        },
        () => {
          reducedMotionPending = false;
        },
      );
    }
  }
  return () => {
    reducedMotionListeners.delete(listener);
    if (reducedMotionListeners.size === 0 && reducedMotionSub) {
      reducedMotionSub.remove();
      reducedMotionSub = null;
    }
  };
}

/** Hold still until the phone answers, and follow changes while any avatar or dot is mounted. */
export function useReducedMotion() {
  return useSyncExternalStore(subscribeReducedMotion, () => reducedMotionValue, () => true);
}

export type BotAvatarProps = {
  /** A bot (its saved look, or its default character), or a look by itself. */
  bot?: { id?: string; look?: BotkinLook };
  look?: BotkinLook;
  state?: AvatarState;
  size?: number;
  /** Kept so older callers compile. Avatars are always drawn bare, with nothing behind them. */
  tile?: boolean;
  /**
   * Left out, an avatar moves only inside an `AvatarMotion` screen (a bot's page). In a chat the
   * header face, the working capsule's face and the live voice dock pass true; nothing else does
   * (avatarMotion.tsx). The phone-wide setting and Reduce Motion still them all, and an avatar whose
   * screen can't be seen, or whose app isn't active, holds still by itself.
   */
  animated?: boolean;
  /** Hold the whole portrait still even if the screen or caller asks it to move. */
  still?: boolean;
  /**
   * Face Home's quiet way to move (desktop/src/shared/faceMoves.ts): a blink, and one small movement
   * for what the bot is doing, with no effects and no dots. True while the face may move, which the
   * caller knows from `useFaceMotion`.
   */
  calm?: boolean;
  /** Kept so older callers compile; corner badges have been removed. */
  badge?: boolean;
  style?: StyleProp<ViewStyle>;
};

/** The head without eyes: the kit's picture for a palette, or the tinted layers for custom colors. */
function Head({ look, size, decoded }: { look: ResolvedLook; size: number; decoded?: ReadonlyMap<FaceImage, ImageRef> }) {
  const box = { width: size, height: size };
  if (!look.custom) return <Image source={decoded?.get(look.image) ?? look.image} cachePolicy={typeof look.image === "number" ? undefined : "none"} style={box} contentFit="contain" />;
  const { layers, colors } = look.custom;
  const stack: [FaceImage | null, string | undefined][] = [
    [layers.shell, colors[0]],
    [layers.accent, colors[1]],
    [layers.paper, colors[2]],
    [layers.shade, undefined],
    [layers.rest, undefined],
  ];
  return (
    <View style={box}>
      {stack.map(([source, color], index) => (source == null ? null : <Image key={index} source={decoded?.get(source) ?? source} cachePolicy={typeof source === "number" ? undefined : "none"} tintColor={color ?? null} style={[fill, box]} contentFit="contain" transition={null} />))}
    </View>
  );
}

function eyeMarks({ head, ink }: ResolvedLook, eyes: BotkinClip["eyes"]) {
  const { left, right, y } = head;
  const open: ReactNode[] = [];
  const drawn: ReactNode[] = [];
  [left, right].forEach((x, index) => {
    const arc = eyes === "smile" || eyes === "sleepy" || (eyes === "wink" && index === 1);
    if (arc) drawn.push(<Path key={"lid" + index} d={`M${x - 9} ${y + 3}q9 ${eyes === "sleepy" ? 7 : -11} 18 0`} stroke={ink} strokeWidth={5.5} strokeLinecap="round" fill="none" />);
    else open.push(<Ellipse key={"eye" + index} cx={x} cy={eyes === "curious" && index === 0 ? y - 3 : y} rx={8.5} ry={eyes === "button" ? 8.5 : eyes === "curious" && index === 1 ? 12 : 17} fill={ink} />);
  });
  return { open, drawn, place: `translate(${head.tx} ${head.ty}) scale(${head.scale})` };
}

/** Still artwork for the voice transition and the slider, without avatar motion subscriptions. */
export type BotkinTexture = { look: ResolvedLook; decoded: ReadonlyMap<FaceImage, ImageRef> };

export function StillBotkin({ texture, size, sleeping, placeEyes }: {
  texture: { look: ResolvedLook; decoded?: BotkinTexture["decoded"] };
  size: number;
  sleeping?: boolean;
  placeEyes?: (eyes: ReactNode) => ReactNode;
}) {
  const { look, decoded } = texture;
  const { open, drawn, place } = eyeMarks(look, sleeping ? "sleepy" : look.eyes);
  const eyes = (
    <Svg width={size} height={size} viewBox={BOX} style={fill}>
      <G transform={place}>{drawn}{open}</G>
    </Svg>
  );
  return (
    <View style={{ width: size, height: size }}>
      <Head look={look} size={size} decoded={decoded} />
      {placeEyes ? placeEyes(eyes) : eyes}
    </View>
  );
}

type AvatarRenderProps = {
  look: ResolvedLook;
  clip: BotkinClip;
  eyes: BotkinClip["eyes"];
  state: AvatarState;
  inner: number;
  dots: ReturnType<typeof typingDotSize> | null;
  style?: StyleProp<ViewStyle>;
};

/** Fast path for non-moving avatars (list rows, chips, cards): zero Animated values, keyframes, or visibility hooks. */
function StillAvatar({ look, clip, eyes, state, inner, dots, style }: AvatarRenderProps) {
  const { head, ink } = look;
  const { left, right, y } = head;
  const { open, drawn, place } = eyeMarks(look, eyes);
  if (clip.mouth) drawn.push(<Path key="mouth" transform={`translate(${(left + right) / 2} ${y + 17})`} d={MOUTHS[clip.mouth]} fill={clip.mouth === "laugh" ? ink : "none"} stroke={ink} strokeWidth={3} strokeLinecap="round" />);
  const meta = STATE_META[state] ?? STATE_META.idle;
  return (
    <View style={style}>
      <View style={{ width: inner, height: inner }}>
        <Head look={look} size={inner} />
        {(drawn.length > 0 || open.length > 0) && (
          <Svg width={inner} height={inner} viewBox={BOX} style={fill} pointerEvents="none">
            <G transform={place}>
              {drawn}
              {open}
            </G>
          </Svg>
        )}
        {dots && (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: inner - 1,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: dots.gap,
            }}
          >
            {DOT_DELAYS.map((_, i) => (
              <View
                key={i}
                style={{
                  width: dots.dot,
                  height: dots.dot,
                  borderRadius: dots.dot / 2,
                  backgroundColor: meta.fxPrimary,
                  opacity: 0.72,
                }}
              />
            ))}
          </View>
        )}
      </View>
    </View>
  );
}

function AnimatedAvatar({
  look,
  clip,
  eyes,
  state,
  inner,
  dots,
  style,
}: AvatarRenderProps) {
  const { head, ink } = look;
  const unit = inner / 256;
  // Under another page, or in a tab that isn't selected, the head holds the pose it has: nothing
  // jumps while the next screen slides over it, and it starts its clip again when it is seen.
  const visible = useOnShow(true);
  const seen = useAppActive(visible);
  const dotsMove = !!dots;

  const phase = useAnimatedValue(0);
  const lids = useAnimatedValue(1);
  const dotClock = useAnimatedValue(0);
  const motion = avatarMotion[state];
  const { blinkMs, firstBlinkMs } = avatarBeat(head.name);
  const seed = useMemo(() => seedFromName(head.name), [head.name]);
  const accent = look.custom?.colors[0];
  const meta = STATE_META[state] ?? STATE_META.idle;

  // Pre-sample the pure cross-platform animation engine into native-driver keyframes (0 React re-renders/sec).
  const sampled = useMemo(() => {
    const frames: AvatarFrame[] = [];
    for (let i = 0; i <= POSE_STEPS; i++) {
      const ms = (i / POSE_STEPS) * meta.durationMs;
      frames.push(sampleAvatarFrame(state, ms, { accent, seed }));
    }
    return frames;
  }, [state, meta.durationMs, accent, seed]);

  useLayoutEffect(() => {
    if (!seen) return;
    phase.setValue(0);
    const pass = Animated.timing(phase, {
      ...nativeTiming,
      duration: meta.durationMs,
      toValue: POSE_STEPS,
      easing: Easing.linear,
    });
    if (motion === "rest") {
      const entry = trackResource("animation", "BotAvatar:rest", state);
      const stop = scheduleRestPasses(head.name, () => {
        entry.bump();
        phase.setValue(0);
        pass.start();
      });
      return () => {
        stop();
        pass.stop();
        entry.release();
      };
    }
    const entry = trackResource("animation", "BotAvatar:" + motion, state);
    const animation = motion === "loop" ? Animated.loop(pass) : pass;
    animation.start();
    return () => {
      animation.stop();
      entry.release();
    };
  }, [meta.durationMs, motion, seen, phase, head.name, state]);

  const blinks = eyes !== "smile" && eyes !== "sleepy";
  useLayoutEffect(() => {
    lids.setValue(1);
    if (!seen || !blinks) return;
    const entry = trackResource("animation", "BotAvatar:blink", state);
    const blink = Animated.sequence([
      Animated.timing(lids, { ...nativeTiming, toValue: 0.09, duration: blinkMs * 0.02, easing: ease }),
      Animated.timing(lids, { ...nativeTiming, toValue: 0.09, duration: blinkMs * 0.006 }),
      Animated.timing(lids, { ...nativeTiming, toValue: 1, duration: blinkMs * 0.024, easing: ease }),
    ]);
    const stop = schedulePasses(firstBlinkMs, blinkMs, () => {
      entry.bump();
      blink.start();
    });
    return () => {
      stop();
      blink.stop();
      entry.release();
    };
  }, [seen, blinks, blinkMs, firstBlinkMs, lids, state]);

  const inputRange = useMemo(() => sampled.map((_, i) => i), [sampled]);

  const headTransform = useMemo(() => {
    return {
      transform: [
        { translateX: phase.interpolate({ inputRange, outputRange: sampled.map((f) => f.pose.tx * unit) }) },
        { translateY: phase.interpolate({ inputRange, outputRange: sampled.map((f) => f.pose.ty * unit) }) },
        { rotate: phase.interpolate({ inputRange, outputRange: sampled.map((f) => `${f.pose.rot}deg`) }) },
        { scaleX: phase.interpolate({ inputRange, outputRange: sampled.map((f) => f.pose.scaleX) }) },
        { scaleY: phase.interpolate({ inputRange, outputRange: sampled.map((f) => f.pose.scaleY) }) },
      ],
    };
  }, [phase, inputRange, sampled, unit]);

  const eyeGazeStyle = useMemo(() => {
    return {
      transform: [
        { translateX: phase.interpolate({ inputRange, outputRange: sampled.map((f) => f.pose.eyeX * unit) }) },
        { translateY: phase.interpolate({ inputRange, outputRange: sampled.map((f) => f.pose.eyeY * unit) }) },
        { scaleX: phase.interpolate({ inputRange, outputRange: sampled.map((f) => f.pose.eyeScaleX) }) },
        { scaleY: phase.interpolate({ inputRange, outputRange: sampled.map((f) => f.pose.eyeScaleY) }) },
      ],
    };
  }, [phase, inputRange, sampled, unit]);

  useLayoutEffect(() => {
    if (!dotsMove) dotClock.setValue(0);
    if (!dotsMove || !seen) return;
    dotClock.setValue(0);
    const entry = trackResource("animation", "BotAvatar:dots", state);
    const loop = Animated.loop(
      Animated.timing(dotClock, { ...nativeTiming, duration: 1150, toValue: 1, easing: Easing.linear }),
    );
    loop.start();
    return () => {
      loop.stop();
      entry.release();
    };
  }, [dotsMove, seen, dotClock, state]);

  const blushOpacity = useMemo(
    () => phase.interpolate({ inputRange, outputRange: sampled.map((f) => f.pose.blush) }),
    [phase, inputRange, sampled],
  );

  const dotStyles = useMemo(() => {
    if (!dotsMove) return DOT_DELAYS.map(() => ({ opacity: 0.72 }));
    return DOT_DELAYS.map((delay) => {
      const waves = DOT_INPUT_RANGE.map((u) => {
        const t = (u - delay + 1) % 1;
        return t < 0.7 ? Math.sin((t / 0.7) * Math.PI) : 0;
      });
      return {
        opacity: dotClock.interpolate({ inputRange: DOT_INPUT_RANGE, outputRange: waves.map((w) => 0.36 + w * 0.64) }),
        transform: [
          { translateY: dotClock.interpolate({ inputRange: DOT_INPUT_RANGE, outputRange: waves.map((w) => -3 * w) }) },
          { scale: dotClock.interpolate({ inputRange: DOT_INPUT_RANGE, outputRange: waves.map((w) => 0.88 + w * 0.3) }) },
        ],
      };
    });
  }, [dotsMove, dotClock]);

  const fxStyle = useMemo(() => {
    const fxOpacity = phase.interpolate({
      inputRange,
      outputRange: sampled.map((f, i) => {
        if (meta.mode === "once") {
          const t = i / POSE_STEPS;
          return t <= 0.05 ? t / 0.05 : t >= 0.85 ? Math.max(0, (1 - t) / 0.15) : 1;
        }
        return f.back.length + f.front.length > 0 ? 1 : 0;
      }),
    });
    const fxScale = phase.interpolate({
      inputRange: [0, POSE_STEPS * 0.5, POSE_STEPS],
      outputRange: BURST_STATES.has(state) || state === "error" ? [0.72, 1.08, 1.14] : [0.94, 1.04, 0.94],
    });
    const fxTranslateY = phase.interpolate({
      inputRange: [0, POSE_STEPS * 0.5, POSE_STEPS],
      outputRange: state === "sleeping" || state === "love" ? [8 * unit, -10 * unit, -18 * unit] : state === "sad" ? [-6 * unit, 6 * unit, 16 * unit] : [0, -3 * unit, 0],
    });
    const fxRotate = phase.interpolate({
      inputRange: [0, POSE_STEPS],
      outputRange: state === "retrying" ? ["0deg", "360deg"] : ORBITAL_STATES.has(state) ? ["-10deg", "10deg"] : ["0deg", "0deg"],
    });
    return {
      opacity: fxOpacity,
      transform: [{ translateY: fxTranslateY }, { scale: fxScale }, { rotate: fxRotate }],
    };
  }, [phase, inputRange, sampled, meta.mode, state, unit]);

  const blink = { transform: [{ scaleY: lids }] };

  const { left, right, y } = head;
  const { open, drawn, place } = eyeMarks(look, eyes);
  if (clip.mouth) drawn.push(<Path key="mouth" transform={`translate(${(left + right) / 2} ${y + 17})`} d={MOUTHS[clip.mouth]} fill={clip.mouth === "laugh" ? ink : "none"} stroke={ink} strokeWidth={3} strokeLinecap="round" />);
  const eyeLine = ((head.ty + head.scale * y) / 256) * 100;

  const backFx = useMemo(() => fxBackSvg(state, meta.fxPrimary, meta.fxSecondary), [state, meta.fxPrimary, meta.fxSecondary]);
  const frontFx = useMemo(() => fxFrontSvg(state, meta.fxPrimary, meta.fxSecondary, meta.fxSpark), [state, meta.fxPrimary, meta.fxSecondary, meta.fxSpark]);

  const figure = (
    <View style={{ width: inner, height: inner }}>
      {backFx && (
        <Animated.View style={[fill, fxStyle]} pointerEvents="none">
          <Svg width={inner} height={inner} viewBox={BOX} style={fill}>
            {backFx}
          </Svg>
        </Animated.View>
      )}
      <Animated.View style={[fill, { transformOrigin: "50% 67.19%" }, headTransform]}>
        <Head look={look} size={inner} />
        <Animated.View style={[fill, { opacity: blushOpacity }]} pointerEvents="none">
          <Svg width={inner} height={inner} viewBox={BOX} style={fill}>
            <G transform={place}>
              <Ellipse cx={left - 13} cy={y + 18} rx={12} ry={7.5} fill="#F2728C" />
              <Ellipse cx={right + 13} cy={y + 18} rx={12} ry={7.5} fill="#F2728C" />
            </G>
          </Svg>
        </Animated.View>
        {drawn.length > 0 && (
          <Animated.View style={[fill, eyeGazeStyle]} pointerEvents="none">
            <Svg width={inner} height={inner} viewBox={BOX} style={fill}>
              <G transform={place}>{drawn}</G>
            </Svg>
          </Animated.View>
        )}
        {open.length > 0 && (
          <Animated.View style={[fill, eyeGazeStyle]} pointerEvents="none">
            <Animated.View style={[fill, { transformOrigin: `50% ${eyeLine}%` }, blink]}>
              <Svg width={inner} height={inner} viewBox={BOX}>
                <G transform={place}>{open}</G>
              </Svg>
            </Animated.View>
          </Animated.View>
        )}
      </Animated.View>
      {frontFx && (
        <Animated.View style={[fill, fxStyle]} pointerEvents="none">
          <Svg width={inner} height={inner} viewBox={BOX} style={fill}>
            {frontFx}
          </Svg>
        </Animated.View>
      )}
      {dots && (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: inner - 1,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: dots.gap,
          }}
        >
          {dotStyles.map((dotAnim, i) => (
            <Animated.View
              key={i}
              style={[
                {
                  width: dots.dot,
                  height: dots.dot,
                  borderRadius: dots.dot / 2,
                  backgroundColor: meta.fxPrimary,
                },
                dotAnim,
              ]}
            />
          ))}
        </View>
      )}
    </View>
  );
  return <View style={style}>{figure}</View>;
}

/** A face that blinks and now and then moves a little. Each pass is one short native animation. */
function CalmAvatar({ look, clip, eyes, state, inner, style, on }: AvatarRenderProps & { on: boolean }) {
  const { head, ink } = look;
  const { left, right, y } = head;
  const unit = inner / 256;
  const lids = useAnimatedValue(1);
  const phase = useAnimatedValue(0);
  const move = faceMove(state);
  const { blinkMs, firstBlinkMs } = avatarBeat(head.name);
  const blinks = faceBlinks(state) && eyes !== "smile" && eyes !== "sleepy";
  useLayoutEffect(() => {
    if (!on || (!blinks && !move)) return;
    const entry = trackResource("animation", "BotAvatar:calm", state);
    const stops: (() => void)[] = [];
    const pass = (value: Animated.Value, first: number, every: number, animation: Animated.CompositeAnimation, rest: number) => {
      const stop = schedulePasses(first, every, () => {
        entry.bump();
        value.setValue(rest);
        animation.start();
      });
      stops.push(() => {
        stop();
        animation.stop();
        value.setValue(rest);
      });
    };
    if (blinks) pass(lids, firstBlinkMs, blinkMs, Animated.sequence([
      Animated.timing(lids, { ...nativeTiming, toValue: 0.09, duration: blinkMs * 0.02, easing: ease }),
      Animated.timing(lids, { ...nativeTiming, toValue: 0.09, duration: blinkMs * 0.006 }),
      Animated.timing(lids, { ...nativeTiming, toValue: 1, duration: blinkMs * 0.024, easing: ease }),
    ]), 1);
    if (move) pass(phase, firstMove(move, seedFromName(head.name)), move.every, Animated.timing(phase, { ...nativeTiming, toValue: 1, duration: move.duration, easing: Easing.linear }), 0);
    return () => {
      for (const stop of stops) stop();
      entry.release();
    };
  }, [on, blinks, move, blinkMs, firstBlinkMs, lids, phase, head.name, state]);

  const moving = useMemo(() => {
    if (!move) return null;
    const track = <P extends readonly number[]>(points: readonly P[], value: (point: P) => number | string) =>
      phase.interpolate({ inputRange: points.map(([at]) => at), outputRange: points.map(value) as number[] });
    return {
      head: { transform: [{ translateY: track(move.head, ([, dy]) => dy! * unit) }, { rotate: track(move.head, ([, , turn]) => `${turn}deg`) }] },
      eyes: { transform: [{ translateX: track(move.eyes, ([, dx]) => dx! * unit) }, { translateY: track(move.eyes, ([, , dy]) => dy! * unit) }, { scaleY: track(move.eyes, ([, , , open]) => open!) }] },
    };
  }, [move, phase, unit]);

  const { open, drawn, place } = eyeMarks(look, eyes);
  if (clip.mouth) drawn.push(<Path key="mouth" transform={`translate(${(left + right) / 2} ${y + 17})`} d={MOUTHS[clip.mouth]} fill={clip.mouth === "laugh" ? ink : "none"} stroke={ink} strokeWidth={3} strokeLinecap="round" />);
  const eyeLine = { transformOrigin: `50% ${((head.ty + head.scale * y) / 256) * 100}%` };
  const marks = (what: ReactNode[]) => <Svg width={inner} height={inner} viewBox={BOX} style={fill}><G transform={place}>{what}</G></Svg>;
  return (
    <View style={style}>
      <Animated.View style={[{ width: inner, height: inner, transformOrigin: "50% 67.19%" }, moving?.head]}>
        <Head look={look} size={inner} />
        <Animated.View style={[fill, eyeLine, moving?.eyes]} pointerEvents="none">
          {drawn.length > 0 && marks(drawn)}
          {open.length > 0 && <Animated.View style={[fill, eyeLine, { transform: [{ scaleY: lids }] }]}>{marks(open)}</Animated.View>}
        </Animated.View>
      </Animated.View>
    </View>
  );
}

export const BotAvatar = memo(function BotAvatar({ bot, look: given, state = "idle", size = 52, animated: asked, still, calm, style }: BotAvatarProps) {
  const screenMoves = useAvatarMotion();
  const animations = usePrefs((prefs) => prefs.avatarAnimations);
  const installed = useFaces();
  const spec = given ?? lookOf(bot ?? {});
  const colorKey = spec.colors?.join(",");
  const look = useMemo(() => resolveLook(spec), [spec.head, spec.palette, spec.eyes, colorKey, installed]);
  const clip: BotkinClip = CLIPS[CLIP_FOR[state] ?? "idle"];
  const eyes = clip.eyes === "oval" ? look.eyes : clip.eyes;
  const reducedMotion = useReducedMotion();
  // A sleeping face is still wherever it is drawn.
  const moves = !still && avatarMotion[state] !== "still" && avatarCanMove(animations, reducedMotion, asked ?? screenMoves);
  const working = isWorkingState(state);
  const dots = working ? typingDotSize(size) : null;

  if (calm !== undefined) return <CalmAvatar look={look} clip={clip} eyes={eyes} state={state} inner={size} dots={null} style={style} on={calm} />;
  const Portrait = moves ? AnimatedAvatar : StillAvatar;
  return <Portrait look={look} clip={clip} eyes={eyes} state={state} inner={size} dots={dots} style={style} />;
});
