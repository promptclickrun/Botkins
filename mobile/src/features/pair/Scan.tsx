import { CameraView, useCameraPermissions } from "expo-camera";
import { router } from "expo-router";
import { Camera, ChevronDown, ChevronUp, HelpCircle, Keyboard, X } from "lucide-react-native";
import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, Linking, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { parseJoinUrl, parsePairingUrl } from "@/link/pairing";
import { showToast } from "@/state/store";
import { Button, EmptyState, haptic, IconButton, radius, shouldDismissSheetDown, space, T, Tap, useTheme } from "@/ui";
import { QR_HELP_STEPS, QR_HELP_TITLE } from "./onboarding";
import { usePairing } from "./usePairing";

const FRAME = 248;

/** The camera, looking for the pairing code a computer shows. */
export default function Scan() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [permission, request] = useCameraPermissions();
  const { busy, error, start, clear } = usePairing();
  const [helpOpen, setHelpOpen] = useState(false);
  const last = useRef({ data: "", time: 0 });
  const { height } = useWindowDimensions();
  const reduceMotion = !!useReducedMotion();
  const dragY = useSharedValue(0);
  const closeScan = useCallback(() => {
    if (router.canGoBack()) router.back();
  }, []);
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
    if (busy) return;
    // The camera reports the same code many times a second.
    const now = Date.now();
    if (data === last.current.data && now - last.current.time < 4000) return;
    last.current = { data, time: now };
    // A team invite's code (Settings › Team shows it): Join a team opens with it filled in.
    const invite = parseJoinUrl(data);
    if (invite) {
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
    clear();
    void start(target);
  }

  const close = <IconButton icon={X} label="Close" variant="soft" onPress={() => router.back()} style={{ position: "absolute", top: insets.top + space.sm, left: space.lg }} />;
  if (!permission) return <View style={{ flex: 1, backgroundColor: colors.canvas }} />;
  if (!permission.granted)
    return (
      <View style={{ flex: 1, backgroundColor: colors.canvas, justifyContent: "center" }}>
        <EmptyState
          icon={Camera}
          title="Allow the camera"
          text="Only to scan pairing and invite codes."
          action={permission.canAskAgain ? "Continue" : "Open Settings"}
          onAction={() => (permission.canAskAgain ? void request() : void Linking.openSettings())}
        />
        <Button title="Enter a code instead" icon={Keyboard} variant="ghost" style={{ alignSelf: "center" }} onPress={() => router.replace("/pair/manual")} />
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
      <CameraView style={StyleSheet.absoluteFill} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={({ data }) => scanned(data)} />
      <View style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }]} pointerEvents="none">
        <View style={{ width: FRAME, height: FRAME, borderRadius: 36, borderWidth: 3, borderColor: error ? colors.danger : "#FFFFFF", alignItems: "center", justifyContent: "center", backgroundColor: busy ? "rgba(0,0,0,0.45)" : "transparent" }}>
          {busy && <ActivityIndicator color="#FFFFFF" size="large" />}
        </View>
        <View style={{ marginTop: space.xl, paddingHorizontal: space.lg, paddingVertical: 10, borderRadius: 999, backgroundColor: "rgba(0,0,0,0.55)", maxWidth: 320 }}>
          <T variant="subhead" weight="600" color="#FFFFFF" center>
            {busy ? "Pairing…" : (error ?? "Point at a pairing code or a team invite")}
          </T>
        </View>
      </View>
      <IconButton icon={X} label="Close" onPress={() => router.back()} color="#FFFFFF" style={{ position: "absolute", top: insets.top + space.sm, left: space.lg, backgroundColor: "rgba(0,0,0,0.45)" }} />
      <View style={{ position: "absolute", left: space.lg, right: space.lg, bottom: insets.bottom + space.xl, alignItems: "center", gap: space.md }}>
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
        <Button title="Enter a code instead" icon={Keyboard} variant="secondary" style={{ alignSelf: "center" }} onPress={() => router.replace("/pair/manual")} />
      </View>
    </Animated.View>
    </GestureDetector>
  );
}
