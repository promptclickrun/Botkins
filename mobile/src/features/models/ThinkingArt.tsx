import { StyleSheet } from "react-native";
import Animated, { type SharedValue, useAnimatedProps, useAnimatedStyle } from "react-native-reanimated";
import Svg, { Circle, Defs, Ellipse, G, LinearGradient, Path, RadialGradient, Rect, Stop } from "react-native-svg";
import { resolveLook } from "@/data/botLook";
import { keptLook } from "../../../link-host/botkin-heads.mjs";
import { useFaces } from "@/data/downloadedFaces";
import type { BotkinLook } from "@/link/types";
import { StillBotkin } from "@/ui/BotAvatar";
import { inset, SLIDER, stopX } from "./thinking";
import {
  beamPath, burst, cliffs, clouds, coastLight, far, gulls, lantern, moon, near, planetPosition, planets,
  reflection, ribbons, ripples, shore, sky, spark, stars, tower, trees, type ThinkingStyle,
} from "./thinkingScene";

const MovingPath = Animated.createAnimatedComponent(Path);
// Reanimated sends SVG's native affine matrix directly to the group (G.setNativeProps).
const Layer = Animated.createAnimatedComponent(G<{ matrix?: number[] }>);
const Orb = Animated.createAnimatedComponent(Circle);
type Scene = { phase: SharedValue<number>; effort: SharedValue<number>; width: number };

export function ThinkingFace({ look, effort, sleeping }: { look: BotkinLook; effort: SharedValue<number>; sleeping: boolean }) {
  useFaces();
  const resolved = resolveLook(look);
  const gaze = useAnimatedStyle(() => ({ transform: [{ translateX: sleeping ? 0 : (effort.value - 0.5) * 3.8 }] }));
  if (resolved.head.id !== keptLook(look).head) return null;
  return (
    <StillBotkin size={SLIDER.face} texture={{ look: resolved }} sleeping={sleeping}
      placeEyes={(eyes) => <Animated.View style={[StyleSheet.absoluteFill, gaze]}>{eyes}</Animated.View>} />
  );
}

function Gradient({ name, across }: { name: keyof typeof sky; across?: boolean }) {
  const colors = sky[name];
  return (
    <LinearGradient id={name} x1="0%" x2={across ? "100%" : "0%"} y1="0%" y2={across ? "0%" : "100%"}>
      {colors.map((color, i) => <Stop key={i} offset={i / (colors.length - 1)} stopColor={color} />)}
    </LinearGradient>
  );
}

function StarField({ phase }: Pick<Scene, "phase">) {
  const twinkle = useAnimatedProps(() => ({ opacity: 0.6 + 0.2 * Math.cos(phase.value * 1.4) }));
  return <MovingPath d={stars} stroke="white" strokeWidth={0.95} strokeLinecap="round" fill="none" animatedProps={twinkle} />;
}

function Coast({ effort, phase, width }: Scene) {
  const dusk = useAnimatedProps(() => ({ opacity: coastLight(effort.value).dusk }));
  const night = useAnimatedProps(() => ({ opacity: coastLight(effort.value).night }));
  const day = useAnimatedProps(() => ({ opacity: 1 - coastLight(effort.value).night }));
  const sun = useAnimatedProps(() => {
    const light = coastLight(effort.value);
    return { matrix: [320 / width, 0, 0, 1, light.sunX, light.sunY] };
  });
  const crescent = useAnimatedProps(() => {
    const light = coastLight(effort.value);
    return { matrix: [320 / width, 0, 0, 1, light.sunX, light.moonY] };
  });
  const water = useAnimatedProps(() => ({ opacity: effort.value }));
  const waves = useAnimatedProps(() => ({ matrix: [1, 0, 0, 1, 3 * Math.sin(phase.value), 0] }));
  const shimmer = useAnimatedProps(() => ({ matrix: [1, 0, 0, 1, coastLight(effort.value).sunX + 2 * Math.sin(phase.value * 1.8), 0] }));
  const beam = useAnimatedProps(() => ({ d: beamPath(phase.value), opacity: 0.53 + 0.42 * Math.sin(phase.value * 1.32) }));
  return (
    <>
      <Defs>
        <Gradient name="day" /><Gradient name="dusk" /><Gradient name="night" />
        <Gradient name="sea" /><Gradient name="deep" />
        <LinearGradient id="beam" x1="0%" x2="100%" y1="0%" y2="0%">
          <Stop offset="0" stopColor="#fff8bd" stopOpacity={0} /><Stop offset="1" stopColor="#fff8bd" />
        </LinearGradient>
      </Defs>
      <Rect width={320} height={44} fill="url(#day)" />
      <Layer animatedProps={dusk}><Rect width={320} height={44} fill="url(#dusk)" /></Layer>
      <Layer animatedProps={night}>
        <Rect width={320} height={44} fill="url(#night)" />
        <StarField phase={phase} />
        <Layer animatedProps={crescent}><Path d={moon} fill="#fff6dc" /></Layer>
      </Layer>
      <Layer animatedProps={day}>
        <Path d={clouds} stroke="#fff0dd" opacity={0.32} />
        <Path d={gulls} fill="none" stroke="#544357" />
        <Layer animatedProps={sun}>
          <Circle r={33} fill="url(#light)" /><Circle r={9} fill="#fff9d8" />
        </Layer>
      </Layer>
      <Path d={far} fill="#db876e" /><Path d={near} fill="#925369" />
      <Layer animatedProps={night}><Path d={far} fill="#7453a2" /><Path d={near} fill="#4d3b83" /></Layer>
      <Rect width={320} y={43} height={27} fill="url(#sea)" />
      <Layer animatedProps={water}><Rect width={320} y={43} height={27} fill="url(#deep)" /></Layer>
      <Layer animatedProps={waves}>
        <Path d={ripples} stroke="#bbf2ff" strokeWidth={0.7} opacity={0.33} />
        <Layer animatedProps={shimmer}><Path d={reflection} stroke="#fff5ad" opacity={0.74} /></Layer>
      </Layer>
      <Path d={trees} fill="#373952" /><Path d={cliffs} fill="#373952" />
      <Layer animatedProps={night}><Path d={trees} fill="#201d42" /><Path d={cliffs} fill="#201d42" /></Layer>
      <Path d={shore} fill="#13213a" />
      <Path d={tower} fill="#ffe8c8" /><Rect x={280} y={17} width={6} height={3} fill="#be5441" />
      <Path d={lantern} fill="#262138" /><Rect x={280} y={8} width={6} height={3} fill="#fff9aa" />
      <Circle cx={283} cy={10} r={14} fill="url(#light)" />
      <MovingPath animatedProps={beam} fill="url(#beam)" />
    </>
  );
}

function Current({ effort, phase }: Scene) {
  const fine = useAnimatedProps(() => ({ d: ribbons(effort.value, phase.value, true) }));
  const bright = useAnimatedProps(() => ({ d: ribbons(effort.value, phase.value, false) }));
  return (
    <>
      <Defs><Gradient name="current" /><Gradient name="ribbon" across /></Defs>
      <Rect width={320} height={70} fill="url(#current)" />
      <StarField phase={phase} />
      <G stroke="url(#ribbon)" fill="none">
        <MovingPath animatedProps={fine} strokeWidth={0.7} opacity={0.35} />
        <MovingPath animatedProps={bright} strokeWidth={5} opacity={0.24} />
        <MovingPath animatedProps={bright} strokeWidth={1.4} />
      </G>
    </>
  );
}

function Planet({ i, phase, effort, width }: Scene & { i: number }) {
  const { radius, size, color } = planets[i];
  const position = useAnimatedProps(() => {
    const { cx, cy } = planetPosition(i, phase.value, effort.value);
    return { matrix: [320 / width, 0, 0, 1, cx, cy] };
  });
  return (
    <>
      <Ellipse rx={radius} ry={radius / 4} stroke="#ffe1cc" strokeWidth={0.8} opacity={0.38} fill="none" />
      <Layer animatedProps={position}>
        <Circle r={10} fill="url(#light)" /><Circle r={size} fill={color} />
      </Layer>
    </>
  );
}

function Orbit(props: Scene) {
  return (
    <>
      <Defs><Gradient name="orbit" /></Defs>
      <Rect width={320} height={70} fill="url(#orbit)" />
      <StarField phase={props.phase} />
      <G transform="translate(102 38) rotate(-9)">
        {planets.map((_, i) => <Planet key={i} i={i} {...props} />)}
        <G transform={`scale(${320 / props.width} 1)`}>
          <Circle r={40} fill="url(#light)" /><Circle r={19} fill="url(#light)" /><Circle r={9} fill="#ffe6a9" />
        </G>
      </G>
    </>
  );
}

const y = SLIDER.height * 0.56;
function Tick({ i, count, width, effort }: Pick<Scene, "width" | "effort"> & { i: number; count: number }) {
  const x = stopX(i, count, width);
  const unfilled = useAnimatedProps(() => ({ opacity: i > effort.value * (count - 1) ? 1 : 0 }));
  return (
    <>
      <Circle cx={x} cy={y} r={5.25} fill="#121933" opacity={0.4} />
      <Circle cx={x} cy={y} r={3.7} fill="white" />
      <Orb cx={x} cy={y} r={2.1} fill="#50476b" animatedProps={unfilled} />
    </>
  );
}

export function ThinkingArt({ style, effort, phase, width, count, sparkle }: Scene & { style: ThinkingStyle; count: number; sparkle: SharedValue<number> }) {
  const SceneArt = style === "orbit" ? Orbit : style === "current" ? Current : Coast;
  const rail = `M${inset} ${y}H${width - inset}`;
  const filled = useAnimatedProps(() => ({ d: `M${inset} ${y}H${stopX(effort.value * (count - 1), count, width)}` }));
  const flash = useAnimatedProps(() => {
    const x = stopX(effort.value * (count - 1), count, width);
    return { opacity: 1 - sparkle.value, matrix: [1 + sparkle.value * 1.45, 0, 0, 1 + sparkle.value * 0.8, x, y] };
  });
  return (
    <Svg pointerEvents="none" width={width} height={SLIDER.height}>
      <Defs>
        <RadialGradient id="light" cx="50%" cy="50%" r="50%">
          <Stop offset="0" stopColor="#ffce71" stopOpacity={0.86} /><Stop offset="1" stopColor="#ffce71" stopOpacity={0} />
        </RadialGradient>
      </Defs>
      <G transform={`scale(${width / 320} 1)`}>
        <SceneArt width={width} phase={phase} effort={effort} />
      </G>
      <Path d={rail} stroke="#080d29" opacity={0.33} strokeWidth={4} />
      <Path d={rail} stroke="white" opacity={0.52} strokeWidth={1.4} />
      <MovingPath animatedProps={filled} stroke="#fffde7" strokeWidth={2.4} />
      {Array.from({ length: count }, (_, i) => <Tick key={i} i={i} count={count} width={width} effort={effort} />)}
      <Layer animatedProps={flash}>
        {burst.map((ray, i) => <Path key={i} d={spark} transform={`translate(${21 * ray.x} ${19 * ray.y}) scale(${ray.size})`} fill="#fff8c2" />)}
      </Layer>
    </Svg>
  );
}
