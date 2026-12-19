import { CameraView, useCameraPermissions } from "expo-camera";
import { router } from "expo-router";
import { Camera, ChevronDown, ChevronUp, HelpCircle, Keyboard, X } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, ScrollView, useWindowDimensions, View } from "react-native";
import { useAppActive } from "@/state/useAppActive";
import { pairingLayout } from "@/ui/duoLayout";
import { useShape } from "@/ui/useShape";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { parseJoinUrl, parsePairingUrl } from "@/link/pairing";
import { showToast } from "@/state/store";
import { Button, EmptyState, haptic, IconButton, radius, shouldDismissSheetDown, space, T, Tap, useTheme } from "@/ui";
import { QR_HELP_STEPS, QR_HELP_TITLE } from "./onboarding";
import { usePairing } from "./usePairing";

/** The camera, looking for the pairing code a computer shows. */
export default function Scan() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [permission, request, refresh] = useCameraPermissions();
  const { busy, error, start, ready, leave, close: closeScan } = usePairing();
  const active = useAppActive();
  const requesting = useRef(false);
  const settings = useRef(false);
  useEffect(() => {
    if (active && settings.current && ready()) {
      settings.current = false;
      void refresh().catch(() => {});
    }
  }, [active, refresh, ready]);
  async function allowCamera() {
    if (requesting.current || !ready()) return;
    requesting.current = true;
    try {
      if (permission?.canAskAgain) await request();
      else {
        settings.current = true;
        await Linking.openSettings();
      }
    } catch {
      settings.current = false;
      if (ready()) showToast("Couldn't open the camera. Enter a code instead.", "error");
    } finally {
      requesting.current = false;
    }
  }
  function manual() {
    if (ready() && leave()) router.replace("/pair/manual");
  }
  const [helpOpen, setHelpOpen] = useState(false);
  const last = useRef({ data: "", time: 0 });
  const { width, height } = useWindowDimensions();
  const { first, second, frame } = pairingLayout({ width, height, insets, shape: useShape() });
  const controls = second ?? first;
  const helpHeight = second ? controls.height : Math.min(controls.height * 0.48, helpOpen ? 338 : 164);
  const top = first.y + 58;
  const available = Math.max(0, first.height - 58 - (second ? 0 : helpHeight));
  const size = Math.min(frame, Math.max(0, available - 66));
  const reduceMotion = !!useReducedMotion();
  const dragY = useSharedValue(0);
  const dismissPan = usePanGesture({
    activeOffsetY: 16,
    failOffsetY: -10,
    failOffsetX: [-16, 16],
    onUpdate: (event) => {
      "worklet";
      dragY.value = Math.max(0, event.translationY);
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldDismissSheetDown(event.translationY, event.velocityY)) {
        scheduleOnRN(closeScan);
      } else {
        dragY.value = reduceMotion
          ? withTiming(0, { duration: 120 })
          : withSpring(0, { damping: 24, stiffness: 320, mass: 0.7 });
      }
    },
    onFinalize: (event) => {
      "worklet";
      if (event.canceled) dragY.value = withTiming(0, { duration: 120 });
    },
  });
  const dismissStyle = useAnimatedStyle(() => {
    const fade = Math.max(0.25, 1 - dragY.value / Math.max(240, height * 0.6));
    if (reduceMotion) return { opacity: fade, transform: [{ translateY: 0 }] };
    return { opacity: fade, transform: [{ translateY: dragY.value }] };
  }, [height, reduceMotion]);

  function scanned(data: string) {
    if (!active || !ready()) return;
    // The camera reports the same code many times a second.
    const now = Date.now();
    if (data === last.current.data && now - last.current.time < 4000) {
      last.current.time = now;
      return;
    }
    last.current = { data, time: now };
    // A team invite's code (Settings › Team shows it): Join a team opens with it filled in.
    const invite = parseJoinUrl(data);
    if (invite) {
      leave();
      haptic.tap();
      // Back to the Join sheet the scan was opened from when there is one, else it opens.
      router.dismissTo({ pathname: "/join", params: { c: invite.code, k: invite.serverKey } });
      return;
    }
    const target = parsePairingUrl(data);
    if (!target) {
      haptic.warn();
      showToast("That isn't a Botkins code.", "error");
      return;
    }
    haptic.tap();
    void start(target).then(() => {
      // Don't immediately reopen a cancelled name prompt after a long pause.
      if (ready()) last.current.time = Date.now();
    });
  }

  const close = <IconButton icon={X} label="Close" variant="soft" onPress={closeScan} style={{ position: "absolute", top: first.y + space.sm, left: first.x + space.lg }} />;
  if (!permission?.granted)
    return (
      <View style={{ flex: 1, backgroundColor: colors.canvas }}>
        <ScrollView style={{ position: "absolute", top, left: first.x, width: first.width, height: Math.max(0, first.height - 58) }} contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center", paddingBottom: space.md }}>
        {permission ? <EmptyState
          icon={Camera}
          title="Allow the camera"
          text="Only to scan pairing and invite codes."
          action={permission.canAskAgain ? "Continue" : "Open Settings"}
          onAction={() => void allowCamera()}
        /> : <ActivityIndicator />}
        {!second && <Button title="Enter a code instead" icon={Keyboard} variant="ghost" style={{ alignSelf: "center" }} onPress={manual} />}
        </ScrollView>
        {second && <ScrollView style={{ position: "absolute", left: second.x, top: second.y, width: second.width, height: second.height }} contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: space.lg, gap: space.md }}>
          <T variant="headline" center>{QR_HELP_TITLE}</T>
          {QR_HELP_STEPS.map(item => <T key={item.step} variant="callout">{item.step + ". " + item.text}</T>)}
          <Button title="Enter a code instead" icon={Keyboard} variant="secondary" wide onPress={manual} />
        </ScrollView>}
        {close}
      </View>
    );

  return (
    <GestureDetector gesture={dismissPan}>
    <Animated.View
      onAccessibilityEscape={() => {
        closeScan();
        return true;
      }}
      style={[{ flex: 1, backgroundColor: "#000" }, dismissStyle]}
    >
      <CameraView style={{ position: "absolute", top: first.y, left: first.x, width: first.width, height: first.height }} active={active && !busy} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={busy || !active ? undefined : ({ data }) => scanned(data)} />
      <View style={{ position: "absolute", top, left: first.x, width: first.width, height: available, alignItems: "center", justifyContent: "center" }} pointerEvents="none">
        <View style={{ width: size, height: size, borderRadius: 36, borderWidth: 3, borderColor: error ? colors.danger : "#FFFFFF", alignItems: "center", justifyContent: "center", backgroundColor: busy ? "rgba(0,0,0,0.45)" : "transparent" }}>
          {busy && <ActivityIndicator color="#FFFFFF" size="large" />}
        </View>
        <View style={{ marginTop: space.sm, paddingHorizontal: space.lg, paddingVertical: 10, borderRadius: 24, backgroundColor: "rgba(0,0,0,0.55)", maxWidth: Math.min(320, first.width - 24) }}>
          <T variant="subhead" weight="600" color="#FFFFFF" center>
            {busy ? "Pairing…" : (error ?? "Point at a pairing code or a team invite")}
          </T>
        </View>
      </View>
      <IconButton icon={X} label="Close" onPress={closeScan} color="#FFFFFF" style={{ position: "absolute", top: first.y + space.sm, left: first.x + space.lg, backgroundColor: "rgba(0,0,0,0.45)" }} />
      <ScrollView style={{ position: "absolute", left: controls.x, width: controls.width, top: controls.y + controls.height - helpHeight, height: helpHeight }} contentContainerStyle={{ flexGrow: 1, paddingHorizontal: space.md, paddingBottom: space.md, justifyContent: second ? "center" : "flex-end", alignItems: "center", gap: space.md }}>
        <View style={{ width: "100%", maxWidth: 340, borderRadius: radius.lg, backgroundColor: "rgba(0,0,0,0.72)", overflow: "hidden" }}>
          <Tap
            sink={1}
            feel="select"
            onPress={() => setHelpOpen((openNow) => !openNow)}
            accessibilityRole="button"
            accessibilityState={{ expanded: helpOpen }}
            accessibilityLabel={QR_HELP_TITLE}
            style={{ minHeight: 44, paddingHorizontal: space.lg, paddingVertical: space.sm + 2, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1 }}>
              <HelpCircle size={16} color="#FFFFFF" strokeWidth={2.2} />
              <T variant="subhead" weight="600" color="#FFFFFF">
                {QR_HELP_TITLE}
              </T>
            </View>
            {helpOpen ? <ChevronDown size={16} color="#FFFFFF" strokeWidth={2.2} /> : <ChevronUp size={16} color="#FFFFFF" strokeWidth={2.2} />}
          </Tap>
          {helpOpen && (
            <View style={{ paddingHorizontal: space.lg, paddingBottom: space.md, gap: space.xs + 2 }}>
              {QR_HELP_STEPS.map((item) => (
                <View key={item.step} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
                  <T variant="footnote" weight="700" color="#FFFFFF" style={{ minWidth: 16 }}>
                    {item.step + "."}
                  </T>
                  <T variant="footnote" color="#FFFFFF" style={{ flex: 1, opacity: 0.92 }}>
                    {item.text}
                  </T>
                </View>
              ))}
            </View>
          )}
        </View>
        <Button title="Enter a code instead" icon={Keyboard} variant="secondary" style={{ alignSelf: "center" }} disabled={busy} onPress={manual} />
      </ScrollView>
    </Animated.View>
    </GestureDetector>
  );
}
