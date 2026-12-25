// Bot Studio's native surroundings for Node: views are strings, and the window is a tall phone.
import { createElement as el, type ReactNode } from "react";
import * as duo from "../src/ui/duoLayout";
import * as pngAlpha from "../src/data/pngAlpha";

const icons = new Proxy({}, { get: (_, key) => String(key) });
const chain: unknown = new Proxy(() => chain, { get: () => chain, apply: () => chain });
export const ui = new Proxy({
  space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 }, radius: { md: 14, lg: 20, xl: 28 },
  useTheme: () => ({ colors: {}, dark: false, type: { callout: {}, mono: {} }, control: { button: { sm: 36 } } }),
  useBackLayer: () => {}, haptic: { select: () => {} },
  Sheet: ({ children, ...props }: { children: ReactNode }) => el("Sheet", props, children),
}, { get: (o, key) => key in o ? o[key as keyof typeof o] : String(key) });

export const native = (toasts: unknown[][] = []) => ({
  "react-native": {
    View: "View", ScrollView: "ScrollView", Pressable: "Pressable", TextInput: "TextInput",
    Platform: { OS: "ios" }, StyleSheet: { absoluteFill: {}, hairlineWidth: 1 },
    AccessibilityInfo: { announceForAccessibility: () => {}, sendAccessibilityEvent: () => {} },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  },
  "react-native-keyboard-controller": { useKeyboardState: () => false, useReanimatedKeyboardAnimation: () => ({ height: { value: 0 } }) },
  "react-native-gesture-handler": { GestureHandlerRootView: "GestureRoot", GestureDetector: ({ children }: { children: ReactNode }) => children, usePanGesture: () => ({}) },
  "react-native-reanimated": {
    __esModule: true, default: { View: "AnimatedView" }, FadeIn: chain, ReduceMotion: { System: "system" },
    useSharedValue: (value: number) => ({ value }), useAnimatedStyle: () => ({}), useReducedMotion: () => false, withTiming: (value: number) => value, withSequence: (value: number) => value,
  },
  "react-native-safe-area-context": { SafeAreaProvider: ({ children }: { children: ReactNode }) => children },
  "react-native-worklets": { scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
  "expo-linear-gradient": { LinearGradient: "LinearGradient" },
  "expo-image": { Image: "Image" },
  "lucide-react-native": icons,
  "@/ui": ui,
  "@/ui/Modal": { Modal: "Modal" },
  "@/ui/duoLayout": duo,
  "@/data/pngAlpha": pngAlpha,
  "@/features/face/layout/useFaceWindow": { useFaceWindow: () => ({ width: 390, height: 844, insets: { top: 47, bottom: 34, left: 0, right: 0 }, shape: {} }) },
  "@/state/hooks": { useBot: () => undefined, usePart: () => undefined },
  "@/state/link": { api: {}, attempt: async (work: unknown) => work },
  "@/state/store": { showToast: (...args: unknown[]) => toasts.push(args) },
  "expo-router": { router: {}, useLocalSearchParams: () => ({}), useNavigation: () => ({ isFocused: () => true }) },
  "./FaceMarket": { FaceMarket: "FaceMarket" },
});
