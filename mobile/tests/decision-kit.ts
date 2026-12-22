import { createContext } from "react";
import { phoneModule } from "./render-phone";

export function requestPanel(imports: Record<string, unknown>) {
  const controls = {};
  const surface = phoneModule("../src/features/chat/A2uiSurface", {
    "./PlanReview": {},
    "./WalletPanel": {}, "@/ui/HtmlFrame": {}, "@/features/voice/native": {}, "expo-clipboard": {},
    "react-native-svg": {}, "@/state/hooks": { usePart: () => [], useBots: () => [] }, "@/ui/LinkHold": {}, "./navigate": {},
    ...imports, "./RequestPanel": controls,
    "react-native": { ...imports["react-native"] as object, useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }) },
  });
  const panel = phoneModule("../src/features/chat/RequestPanel", { ...imports, "./A2uiSurface": surface });
  Object.assign(controls, panel);
  return panel;
}

/** Exercise the actual sheet and accessibility fallback with native host elements. */
export function decisionKit(reduced = false, android = false, insets = { top: 24, bottom: 24, left: 0, right: 0 }) {
  return phoneModule("../src/ui/Decision", {
    "react-native": {
      I18nManager: { isRTL: false }, Platform: { OS: android ? "android" : "ios", Version: 34 }, Keyboard: { dismiss() {} },
      Modal: "Modal", KeyboardAvoidingView: "KeyboardAvoidingView", ScrollView: "ScrollView", View: "View",
      StyleSheet: { absoluteFill: { position: "absolute" }, hairlineWidth: 1 },
    },
    "react-native-safe-area-context": { useSafeAreaInsets: () => insets },
    "expo-blur": { BlurView: "BlurView", BlurTargetView: "BlurTargetView" },
    "lucide-react-native": { X: "X", CircleAlert: "CircleAlert", ChevronRight: "ChevronRight" }, "./Glass": { useReduceTransparency: () => reduced },
    "./Tap": { Tap: "Tap" }, "./Text": { T: "T" },
    "./theme": { radius: { xl: 24 }, space: { sm: 8, md: 12, lg: 16 }, useTheme: () => ({ colors: { raised: "#012345", accent: "#336699", onAccent: "#ffffff", warning: "#7a5200", canvas: "#ffffff" } }) },
  }, android ? "android" : "ios");
}

/** The real request panel and its overlay, answering through `respond`. */
export function requestViews(respond: (...args: unknown[]) => Promise<unknown>) {
  const native = { View: "View", Text: "Text", ScrollView: "ScrollView", Pressable: "Pressable", TextInput: "TextInput", AccessibilityInfo: { announceForAccessibility() {} },
    StyleSheet: { hairlineWidth: 1 }, useWindowDimensions: () => ({ fontScale: 1 }) };
  const ui = { ...decisionKit(), FullTextScale: createContext(false), FrostLayer: "FrostLayer", Button: "Button", T: "T", Badge: "Badge", Tap: "Tap", space: { xs: 4, sm: 8, md: 12, lg: 16 },
    radius: { md: 14 }, haptic: { success() {}, select() {} }, useTheme: () => ({ colors: {}, type: { mono: {}, callout: { lineHeight: 22 }, headline: { fontSize: 16 } }, control: { row: 44, field: 46 } }) };
  const icons = new Proxy({}, { get: (_, key) => String(key) });
  const parts = phoneModule("../src/features/chat/request/parts", {
    "react-native": native, "@/ui": ui, "lucide-react-native": icons,
    "react-native-reanimated": { createAnimatedComponent: (component: string) => component },
    "react-native-svg": { Circle: "Circle" }, "expo-web-browser": {}, "@/features/credentials/CredentialPicker": {},
  });
  const { RequestPanel } = requestPanel({
    "expo-crypto": { randomUUID: () => crypto.randomUUID() },
    "react-native": native, "@/ui": ui, "lucide-react-native": icons, "./request/parts": parts, "./request/SecureInput": {},
    "@/ui/shownText": { shownText: String }, "./request/focus": { useRequestFocus: () => 0 },
    "@/state/store": { useApp: (select: (s: object) => unknown) => select({}) },
    "@/state/link": { api: { respond }, attempt: (p: Promise<boolean>) => p },
  });
  const { RequestOverlay } = phoneModule("../src/features/chat/RequestOverlay", {
    "react-native": native, "@/ui": ui, "./RequestPanel": { RequestPanel },
  });
  return { RequestPanel, RequestOverlay };
}
