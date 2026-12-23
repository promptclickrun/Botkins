// The marks that show while a bot works: a live dot that breathes and a ring that turns, each in a
// few native steps and then a rest (workSteps.ts). React Native's Animated with the native driver: a
// step is one native property change, with no React render and no frame loop. They move only while
// useFaceMotion says so (Animations on, Reduce Motion off, in view, app in front); otherwise they are still.
import { CircleDashed } from "lucide-react-native";
import { useEffect, useRef } from "react";
import { Animated, useAnimatedValue, View, type ViewInstance } from "react-native";
import { useFaceMotion } from "./faceMotion";
import { useLoopLedger } from "./useMotion";
import { BREATH, startSteps, TURN } from "./workSteps";

/** A round dot that breathes while it moves, and sits at full strength when still. */
export function BreathDot({ color, size = 7 }: { color: string; size?: number }) {
  const frame = useRef<ViewInstance>(null);
  const moving = useFaceMotion(frame);
  useLoopLedger("BreathDot", moving, "steps");
  const opacity = useAnimatedValue(1, { useNativeDriver: true });
  useEffect(() => {
    opacity.setValue(1);
    if (!moving) return;
    return startSteps(opacity, BREATH);
  }, [moving, opacity]);
  return <Animated.View ref={frame} collapsable={false} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color, opacity }} />;
}

/** The todo under way: a dashed ring that turns in 45° jumps, then rests. */
export function TurningRing({ color, size = 20 }: { color: string; size?: number }) {
  const frame = useRef<ViewInstance>(null);
  const moving = useFaceMotion(frame);
  useLoopLedger("TurningRing", moving, "steps");
  const turn = useAnimatedValue(0, { useNativeDriver: true });
  useEffect(() => {
    turn.setValue(0);
    if (!moving) return;
    return startSteps(turn, TURN);
  }, [moving, turn]);
  const rotate = turn.interpolate({ inputRange: [0, 360], outputRange: ["0deg", "360deg"] });
  return (
    <View ref={frame} collapsable={false} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Animated.View style={{ transform: [{ rotate }] }}>
        <CircleDashed size={size} color={color} strokeWidth={2.2} />
      </Animated.View>
    </View>
  );
}
