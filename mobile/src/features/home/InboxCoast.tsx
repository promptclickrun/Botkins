import { type ComponentRef, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { cancelAnimation, type SharedValue, useAnimatedStyle, useFrameCallback, useSharedValue, withTiming } from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Path, RadialGradient, Stop } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { useLoopLedger, useMotion } from "@/ui/useMotion";
import { COAST_FADE, COAST_TICK, coastArt, coastPose, type CoastLayer, type CoastProps, lightTravel, sameCoast, type Shift } from "../../../../desktop/src/shared/inboxCoastArt";

// Mount only while visible. The shared clock survives a pause, but doesn't
// accumulate elapsed time while the screen is covered or the app is asleep.
function Clock({ time }: { time: SharedValue<number> }) {
  const last = useSharedValue(0);
  useFrameCallback(({ timestamp }) => {
    if (!last.value) last.value = timestamp;
    const elapsed = timestamp - last.value;
    if (elapsed < COAST_TICK) return;
    time.value += Math.min(elapsed, 100) / 1000;
    last.value = timestamp;
  });
  return null;
}

type LayerProps = { layer: CoastLayer; time: SharedValue<number>; progress: SharedValue<number>; shift?: Shift; outgoing?: boolean };
function Layer({ layer, time, progress, shift, outgoing }: LayerProps) {
  const { paths, motion, viewBox, left, top, width, height } = layer;
  const style = useAnimatedStyle(() => {
    const { x, y, opacity } = motion ? coastPose(motion, time.value) : { x: 0, y: 0, opacity: 1 };
    const t = !shift ? 0 : outgoing ? progress.value : 1 - progress.value;
    return { transform: [{ translateX: x + (shift?.x ?? 0) * t }, { translateY: y + (shift?.y ?? 0) * t }], opacity };
  });
  // Move the backing view, not the SVG nodes: the coastline is drawn only on
  // layout or sky changes. Gradient ids are local to each native SVG root.
  return (
    <Animated.View style={[{ position: "absolute", left, top, width, height }, style]}>
      <Svg width="100%" height="100%" viewBox={viewBox} preserveAspectRatio="none">
        <Defs>
          {paths.map(({ paint }, i) => {
            if (typeof paint === "string") return null;
            const stops = paint.stops.map(([offset, color, alpha], j) => <Stop key={j} offset={offset} stopColor={color} stopOpacity={alpha} />);
            return paint.axis === "radial" ? <RadialGradient key={i} id={`c${i}`}>{stops}</RadialGradient> :
              <LinearGradient key={i} id={`c${i}`} x2={paint.axis === "x" ? "100%" : "0%"} y2={paint.axis === "y" ? "100%" : "0%"}>{stops}</LinearGradient>;
          })}
        </Defs>
        {paths.map(({ d, paint, opacity, stroke }, i) => {
          const color = typeof paint === "string" ? paint : `url(#c${i})`;
          return <Path key={i} d={d} opacity={opacity} fill={stroke ? "none" : color} stroke={stroke ? color : undefined} strokeWidth={stroke} strokeLinecap="round" />;
        })}
      </Svg>
    </Animated.View>
  );
}

type PictureProps = {
  frame: CoastProps["frame"]; width: number; height: number; time: SharedValue<number>;
  progress: SharedValue<number>; other?: CoastProps["frame"]; outgoing?: boolean;
};
const Picture = memo(function Picture({ frame, width, height, time, progress, other, outgoing }: PictureProps) {
  const layers = useMemo(() => coastArt(frame, width, height), [frame, width, height]);
  const travel = useMemo(() => lightTravel(frame, other, width, height), [frame, other, width, height]);
  const incoming = !!other && !outgoing;
  const style = useAnimatedStyle(() => ({ opacity: incoming ? progress.value : 1 }));
  return (
    <Animated.View style={[StyleSheet.absoluteFill, style]}>
      {layers.map(layer => <Layer key={layer.name} layer={layer} time={time} progress={progress} shift={travel?.[layer.name]} outgoing={outgoing} />)}
    </Animated.View>
  );
});

export const InboxCoast = memo(function InboxCoast({ frame, active }: CoastProps) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [visible, setVisible] = useState(true);
  const [previous, setPrevious] = useState(frame);
  const moving = useMotion(active && visible && size.width > 0 && size.height > 0);
  useLoopLedger("InboxCoast", moving, "scene");
  const time = useSharedValue(0);
  const progress = useSharedValue(0);
  const from = JSON.stringify(previous), to = JSON.stringify(frame);
  const fade = moving && from !== to;
  useEffect(() => {
    // The parent supplies scroll visibility via active even on RN builds
    // without the optional native IntersectionObserver.
    if (typeof IntersectionObserver === "undefined" || !ref.current) return;
    const observer = new IntersectionObserver(entries => setVisible(entries[entries.length - 1].isIntersecting));
    observer.observe(ref.current as unknown as Element);
    return () => observer.disconnect();
  }, []);
  // Both pictures read one fraction. A superseded animation may already have
  // queued its completion on JS when the next sky arrives.
  useLayoutEffect(() => {
    progress.value = 0;
    if (!fade) { setPrevious(frame); return; }
    let current = true;
    const finish = () => { if (current) setPrevious(frame); };
    progress.value = withTiming(1, { duration: COAST_FADE }, finished => {
      if (finished) scheduleOnRN(finish);
    });
    return () => { current = false; cancelAnimation(progress); };
  }, [frame, fade, progress]);
  return (
    <View ref={ref} collapsable={false} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      onLayout={({ nativeEvent: { layout } }) => setSize({ width: layout.width, height: layout.height })}
      style={[StyleSheet.absoluteFill, { overflow: "hidden", backgroundColor: frame.sky[1] }]}>
      {moving && <Clock time={time} />}
      {fade && <Picture key={from} {...size} frame={previous} time={time} progress={progress} other={frame} outgoing />}
      <Picture key={to} {...size} frame={frame} time={time} progress={progress} other={fade ? previous : undefined} />
    </View>
  );
}, sameCoast);
