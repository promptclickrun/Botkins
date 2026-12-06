// The splash screen carried on past the native one, for a launch with nothing cached to draw
// (src/state/launch.ts). It looks exactly like the native splash (app.config.ts), so the hand-over
// can't be seen, says quietly what it waits for, and leaves with one short fade: none under Reduce
// Motion. Nothing on it loops.
import { useEffect, useRef, useState } from "react";
import { Animated, Image, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { LAUNCH_FADE_MS, SPLASH_BACKGROUND, SPLASH_IMAGE_WIDTH } from "@/state/launch";
import { useReducedMotion } from "./BotAvatar";
import { T } from "./Text";
import { space } from "./theme";

const splash = require("../../assets/images/splash.png");

export function LaunchCover({ holding, status, onLayout, onGone }: {
  /** False once the app can be shown: the cover fades and then calls `onGone`. */
  holding: boolean;
  /** The quiet line near the bottom, or nothing. */
  status?: string;
  /** The cover is on screen: the native splash may go. */
  onLayout?: () => void;
  onGone: () => void;
}) {
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const opacity = useRef(new Animated.Value(1)).current;
  const words = useRef(new Animated.Value(0)).current;
  const [line, setLine] = useState(status);
  // The status line fades in once and changes in place: no shimmer, no spinner.
  useEffect(() => {
    if (status) setLine(status);
    const run = Animated.timing(words, { toValue: status ? 1 : 0, duration: reduced ? 0 : 240, useNativeDriver: true });
    run.start();
    return () => run.stop();
  }, [status, reduced, words]);
  useEffect(() => {
    if (holding) return;
    const run = Animated.timing(opacity, { toValue: 0, duration: reduced ? 0 : LAUNCH_FADE_MS, useNativeDriver: true });
    run.start(({ finished }) => finished && onGone());
    return () => run.stop();
  }, [holding, reduced, opacity, onGone]);
  return (
    <Animated.View
      pointerEvents={holding ? "auto" : "none"}
      onLayout={onLayout}
      accessibilityLabel={line ?? "Botkins"}
      accessibilityLiveRegion="polite"
      style={[StyleSheet.absoluteFill, { backgroundColor: SPLASH_BACKGROUND, alignItems: "center", justifyContent: "center", opacity, zIndex: 100 }]}
    >
      <Image source={splash} style={{ width: SPLASH_IMAGE_WIDTH, height: SPLASH_IMAGE_WIDTH }} resizeMode="contain" accessibilityIgnoresInvertColors />
      <View style={{ position: "absolute", left: space.xl, right: space.xl, bottom: insets.bottom + space.xxl, alignItems: "center" }}>
        <Animated.View style={{ opacity: words.interpolate({ inputRange: [0, 1], outputRange: [0, 0.7] }) }}>
          <T variant="footnote" center numberOfLines={1} style={{ color: "#FFFFFF" }}>
            {line ?? " "}
          </T>
        </Animated.View>
      </View>
    </Animated.View>
  );
}
