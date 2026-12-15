import { phoneModule } from "./render-phone";
import type { ReactNode } from "react";

export function stagedSurface({ surface, stagedDecision }: { surface: { components: { id: string; component: string }[] }; stagedDecision: (id: string) => ReactNode }) {
  return surface.components.filter(c => c.component === "QuestionCard" || c.component === "ApprovalCard").map(c => stagedDecision(c.id));
}

/** Exercise the actual sheet and accessibility fallback with native host elements. */
export function decisionKit(reduced = false, android = false) {
  return phoneModule("../src/ui/Decision", {
    "react-native": {
      Platform: { OS: android ? "android" : "ios", Version: 34 }, Keyboard: { dismiss() {} },
      Modal: "Modal", KeyboardAvoidingView: "KeyboardAvoidingView", ScrollView: "ScrollView", View: "View",
      StyleSheet: { absoluteFill: { position: "absolute" }, hairlineWidth: 1 },
    },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 24, bottom: 24 }) },
    "expo-blur": { BlurView: "BlurView", BlurTargetView: "BlurTargetView" },
    "lucide-react-native": { X: "X" }, "./Glass": { useReduceTransparency: () => reduced },
    "./Tap": { Tap: "Tap" }, "./Text": { T: "T" },
    "./theme": { radius: { xl: 24 }, space: { sm: 8, md: 12, lg: 16 }, useTheme: () => ({ colors: { raised: "#012345", accent: "#336699", onAccent: "#ffffff" } }) },
  }, android ? "android" : "ios");
}
