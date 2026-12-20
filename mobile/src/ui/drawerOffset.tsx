import { createContext, useContext, type ReactNode } from "react";
import Animated, { type SharedValue, useAnimatedStyle, useSharedValue } from "react-native-reanimated";

// The transparent menu and its underlying app share a UI-thread translation, not JS frame events.
const Offset = createContext<SharedValue<number> | null>(null);
export function DrawerMotion({ children }: { children: ReactNode }) {
  const offset = useSharedValue(0);
  return <Offset.Provider value={offset}>{children}</Offset.Provider>;
}
export const useDrawerOffset = () => useContext(Offset);
export function DrawerCanvas({ children }: { children: ReactNode }) {
  const offset = useDrawerOffset();
  const style = useAnimatedStyle(() => {
    const x = offset?.value ?? 0;
    return { transform: [{ translateX: x }], borderRadius: Math.min(32, Math.abs(x) / 5) };
  });
  return <Animated.View style={[{ flex: 1, overflow: "hidden" }, style]}>{children}</Animated.View>;
}
