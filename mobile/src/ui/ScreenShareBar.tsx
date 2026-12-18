// The in-app sign that the screen is being shared, with Pause, Resume and Stop. Shown only while
// a session runs (src/state/screenCapture.ts); the system's own recording indicator stays on too.
// It never appears for a session that hasn't started, and Stop ends it at once with its frames.
import { Pause, Play, X } from "lucide-react-native";
import { View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { screenCapture, useScreenCapture } from "@/state/screenCapture";
import { showToast } from "@/state/store";
import { Glass } from "./Glass";
import { IconButton } from "./Button";
import { T } from "./Text";
import { space, useTheme } from "./theme";

export function ScreenShareBar() {
  const view = useScreenCapture();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  if (view.status !== "live" && view.status !== "paused") return null;
  const session = screenCapture.session();
  const paused = view.status === "paused";
  const what = view.scope === "display" ? "Sharing your screen" : "Sharing Botkins";
  const label = paused ? (view.scope === "display" ? "Screen sharing paused" : "Sharing paused") : what;
  const fail = (text: string) => showToast(text, "error");
  return (
    <Animated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)} pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, bottom: insets.bottom + space.xl + 56, alignItems: "center", zIndex: 90 }}>
      <Glass interactive style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.lg, paddingRight: space.xs, paddingVertical: space.xs, borderRadius: 999, overflow: "hidden" }}>
        <View accessible accessibilityRole="text" accessibilityLabel={label} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: paused ? colors.muted : colors.danger }} />
          <T variant="subhead" weight="600" numberOfLines={1}>
            {label}
          </T>
        </View>
        <IconButton
          icon={paused ? Play : Pause}
          label={paused ? "Resume sharing" : "Pause sharing"}
          variant="soft"
          onPress={() => void (paused ? session?.resume() : session?.pause())?.catch(() => fail(paused ? "Sharing couldn't resume." : "Sharing couldn't pause."))}
        />
        <IconButton icon={X} label="Stop sharing" variant="soft" onPress={() => void session?.stop().catch(() => fail("Sharing couldn't stop."))} />
      </Glass>
    </Animated.View>
  );
}
