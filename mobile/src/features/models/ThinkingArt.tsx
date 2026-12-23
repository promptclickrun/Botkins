// Draws a thinking scene (desktop/src/shared/thinkingScene.ts) with React Native views. The loops and
// the travel to a new level are Reanimated's CSS animations and transitions, which run natively: no
// JavaScript works per frame. Without `moving` it is a still drawing of the level.
import { Image } from "expo-image";
import { useId } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { css, cubicBezier } from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { resolveLook } from "@/data/botLook";
import { type Loop, type Paint, type Pose, SCENE_EASE, SCENE_EASE_MS, type SceneNode, type Shape } from "./thinkingScene";

/** The colors the scene takes from the page it is on. */
export type SceneColors = { track: string; line: string; dot: string; ball: string };

const settle = { transitionProperty: ["transform", "opacity"] as ["transform", "opacity"], transitionDuration: SCENE_EASE_MS, transitionTimingFunction: cubicBezier(...SCENE_EASE) };
const transforms = (p: Pose) => [{ translateX: p.x ?? 0 }, { translateY: p.y ?? 0 }, { rotate: `${p.r ?? 0}deg` }, { scaleX: p.sx ?? 1 }, { scaleY: p.sy ?? 1 }];

/** One rule for each curve, so a loop that didn't change carries on through a new render. */
const rules = new Map<string, ReturnType<typeof css.keyframes>>();
function playing(loop: Loop) {
  const key = JSON.stringify(loop.frames);
  let rule = rules.get(key);
  if (!rule) {
    rule = css.keyframes(Object.fromEntries(loop.frames.map((frame) => [`${Math.round(frame.at * 10000) / 100}%`, { transform: transforms(frame), opacity: frame.o }])));
    rules.set(key, rule);
    if (rules.size > 400) rules.delete(rules.keys().next().value!);
  }
  return { animationName: rule, animationDuration: loop.ms, animationDelay: loop.delay, animationIterationCount: "infinite" as const, animationTimingFunction: "linear" as const };
}

function Art({ shape, w, h, radius, colors }: { shape: Shape; w: number; h: number; radius?: number; colors: SceneColors }) {
  const id = "melt" + useId().replace(/\W/g, "");
  const paint = (color: Paint) => (color.startsWith("$") ? colors[color.slice(1) as keyof SceneColors] : color);
  if (shape.kind === "face") return <Image source={resolveLook({ head: shape.head, palette: shape.palette }).image} style={StyleSheet.absoluteFill} contentFit="contain" />;
  if (shape.kind === "path") return (
    <Svg width={w} height={h} style={StyleSheet.absoluteFill}>
      <Path d={shape.d} fill={shape.fill ? paint(shape.fill) : "none"} stroke={shape.stroke && paint(shape.stroke)} strokeWidth={shape.width} strokeLinecap="round" />
    </Svg>
  );
  if (shape.kind === "gradient") return (
    <Svg width={w} height={h} style={StyleSheet.absoluteFill}>
      <Defs>
        <LinearGradient id={id} x1="0" y1="0" x2="1" y2="0">
          {shape.stops.map((color, i) => <Stop key={i} offset={i / (shape.stops.length - 1)} stopColor={paint(color)} />)}
        </LinearGradient>
      </Defs>
      <Rect width={w} height={h} fill={`url(#${id})`} />
    </Svg>
  );
  if (shape.kind === "box") return <View style={[StyleSheet.absoluteFill, { backgroundColor: paint(shape.fill), borderRadius: radius }]} />;
  // An oval is a circle stretched: a corner radius alone would draw a pill.
  return <View style={{ position: "absolute", left: 0, top: (h - w) / 2, width: w, height: w, borderRadius: w / 2, backgroundColor: paint(shape.fill), transform: [{ scaleY: w ? h / w : 1 }] }} />;
}

function Box({ node, moving, colors }: { node: SceneNode; moving: boolean; colors: SceneColors }) {
  return (
    <Animated.View style={[{ position: "absolute", left: node.x, top: node.y, width: node.w, height: node.h },
      node.pose && { transform: transforms(node.pose), opacity: node.pose.o ?? 1 }, moving && settle]}>
      <Animated.View style={[{ width: node.w, height: node.h, borderRadius: node.radius }, node.clip && { overflow: "hidden" }, moving && node.loop ? playing(node.loop) : null]}>
        {node.shape && <Art shape={node.shape} w={node.w} h={node.h} radius={node.radius} colors={colors} />}
        {node.children?.map((child) => <Box key={child.key} node={child} moving={moving} colors={colors} />)}
      </Animated.View>
    </Animated.View>
  );
}

export function ThinkingArt({ scene, moving, colors }: { scene: SceneNode[]; moving: boolean; colors: SceneColors }) {
  return (
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
      {scene.map((node) => <Box key={node.key} node={node} moving={moving} colors={colors} />)}
    </View>
  );
}
