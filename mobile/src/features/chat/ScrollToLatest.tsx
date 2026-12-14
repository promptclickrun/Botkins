// The round button that floats over the bottom of a chat when the newest message is out of view.
// A tap goes back to it. The chat's list rests at its end (ChatFeed.tsx), and "how far from the
// newest" is the distance from that end (scroll.ts has when it shows).
import { ArrowDown } from "lucide-react-native";
import { useEffect } from "react";
import { View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { Glass, space, Tap, useTheme } from "@/ui";

const SIZE = 32;
export const LATEST_TARGET = 44;

/** `bottom`: how far over the chat's bottom it floats, clear of the message box that floats there too. */
export function ScrollToLatest({ shown, onPress, bottom = 10 }: { shown: boolean; onPress: () => void; bottom?: number }) {
  const { colors } = useTheme();
  const there = useSharedValue(shown ? 1 : 0);
  useEffect(() => {
    there.value = withTiming(shown ? 1 : 0, { duration: shown ? 180 : 140 });
  }, [shown, there]);
  const style = useAnimatedStyle(() => ({ opacity: there.value, transform: [{ scale: 0.8 + there.value * 0.2 }] }));
  return (
    <Animated.View pointerEvents={shown ? "box-none" : "none"} style={[{ position: "absolute", right: space.sm, bottom }, style]} accessibilityElementsHidden={!shown} importantForAccessibility={shown ? "auto" : "no-hide-descendants"}>
      <Tap onPress={onPress} disabled={!shown} sink={0.92} style={{ width: LATEST_TARGET, height: LATEST_TARGET, alignItems: "center", justifyContent: "center" }} accessibilityLabel="Scroll to latest message">
        {/* The glass only draws: the press belongs to the button around it (glass that takes touches itself keeps them). */}
        <View pointerEvents="none">
          <Glass style={{ width: SIZE, height: SIZE, borderRadius: SIZE / 2, alignItems: "center", justifyContent: "center" }}>
            <ArrowDown size={16} color={colors.ink} strokeWidth={2.4} />
          </Glass>
        </View>
      </Tap>
    </Animated.View>
  );
}
