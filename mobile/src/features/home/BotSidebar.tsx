// The same mounted chat has either a list beside it or a drawer in front. Changing posture
// never replaces the composer or transcript. The system rail stays outside both of them.
import { router, useIsFocused } from "expo-router";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { I18nManager, Keyboard, Pressable, StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { usePrimary } from "@/features/bots/primary";
import { place } from "@/features/face/layout/geometry";
import { useFaceWindow } from "@/features/face/layout/useFaceWindow";
import { FACE_TOUCH } from "@/features/face/tokens";
import { goFaceHome } from "@/features/face/navigation";
import type { Bot } from "@/link/types";
import { setPrefs, usePrefs } from "@/state/prefs";
import { useBackLayer, useEdgePaneRegistration, useTheme } from "@/ui";
import { Unseen } from "@/ui/cover";
import { commitsDrawer, EDGE_SWIPE, leadingDirection } from "@/ui/edgeSwipe";
import { BotSidebarContext } from "./BotSidebarContext";
import { BotSidebarList } from "./BotSidebarList";
import type { SidebarFolds } from "./useSidebarSections";
import { sidebarLayout } from "./sidebarLayout";

type Props = {
  bots: Bot[];
  primary?: string;
  current: string;
  landing: boolean;
  children: (beside: boolean, covered: boolean, onWork: (id: string | null) => void) => ReactNode;
};

type Drawer = "closed" | "drag" | "open" | "closing";

export function BotSidebar({ bots, primary, current, landing, children }: Props) {
  const box = useFaceWindow();
  const rtl = I18nManager.isRTL;
  // Work temporarily gets the second slot. The sidebar can still open over it as a drawer.
  const [workFor, setWorkFor] = useState<string | null>(null);
  const { panel, pad, width, initial, dockable, push } = sidebarLayout(box, rtl, !!workFor, FACE_TOUCH);
  const { colors, dark } = useTheme();
  const focused = useIsFocused();
  const { status } = usePrimary();
  // While Home offers a replacement, a tap on the next bot still opens that bot's chat.
  const primaryHome = usePrefs(prefs => prefs.homeScreen === "primary") && status?.kind === "ok";
  const [docked, setDocked] = useState<boolean>();
  // Keep folds across dismissals without keeping the hidden list subscribed.
  const [folds, setFolds] = useState<SidebarFolds>({});
  const [drawer, setDrawer] = useState<Drawer>("closed");
  const beside = dockable && (docked ?? initial);
  const covered = !dockable && drawer !== "closed";
  const shown = beside || covered;
  const progress = useSharedValue(0);
  const reduced = !!useReducedMotion();
  const direction = leadingDirection(rtl);
  const travel = panel.width;
  const screen = box.width;

  const close = useCallback(() => setDrawer(state => state === "closed" ? state : "closing"), []);
  const finish = useCallback(() => setDrawer(state => state === "closing" ? "closed" : state), []);
  const toggle = useCallback(() => {
    if (dockable) setDocked(!beside);
    else if (covered) close();
    else { Keyboard.dismiss(); setDrawer("open"); }
  }, [dockable, beside, covered, close]);

  useEffect(() => {
    if (dockable || !focused || drawer === "closed") {
      progress.value = 0;
      if (drawer !== "closed") setDrawer("closed");
    } else if (drawer !== "drag") {
      const closing = drawer === "closing";
      progress.value = withTiming(closing ? 0 : 1, { duration: reduced ? 0 : 210 }, done => {
        if (closing && done) scheduleOnRN(finish);
      });
    }
  }, [drawer, dockable, focused, reduced, progress, finish]);

  useBackLayer("pane", close, focused && covered && drawer !== "drag");
  // EdgeSwipeHost leaves the system Back edge alone when a link or /main is above Home.
  useEdgePaneRegistration({
    active: focused && !beside && (drawer === "closed" || drawer === "drag"),
    leading: {
      label: "Menu", open: toggle,
      drag: dockable || reduced ? undefined : {
        progress, travel,
        begin: () => { Keyboard.dismiss(); setDrawer("drag"); },
        end: opens => setDrawer(opens ? "open" : "closing"),
      },
    },
  });
  const pan = usePanGesture({
    enabled: covered && drawer === "open",
    maxPointers: 1,
    activeOffsetX: -direction * EDGE_SWIPE.ACTIVATE_X,
    failOffsetX: direction * EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onUpdate: event => {
      "worklet";
      if (!reduced) progress.value = Math.min(1, Math.max(0, 1 + event.translationX * direction / travel));
    },
    onDeactivate: event => {
      "worklet";
      if (!event.canceled && commitsDrawer(event.translationX, event.velocityX, direction > 0 ? -1 : 1, screen)) scheduleOnRN(close);
      else progress.value = withTiming(1, { duration: reduced ? 0 : 160 });
    },
  });
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: dockable ? 0 : (progress.value - 1) * direction * travel }] }));
  const dim = useAnimatedStyle(() => ({ opacity: progress.value }));
  const shift = useAnimatedStyle(() => ({ transform: [{ translateX: progress.value * direction * push }] }));

  const select = useCallback((id: string) => {
    close();
    if (id === current) return;
    if (!landing && primaryHome && id === primary) return goFaceHome();
    setPrefs({ homeBot: id });
    if (landing) router.push("/main");
  }, [close, current, landing, primaryHome, primary]);
  const context = useMemo(() => ({ shown, beside, toggle, select }), [shown, beside, toggle, select]);

  return (
    <BotSidebarContext.Provider value={context}>
      <GestureDetector gesture={pan}>
        <View style={{ flex: 1, backgroundColor: covered ? (dark ? colors.surface : colors.sunken) : colors.canvas }} onAccessibilityEscape={covered ? close : undefined}>
          <View style={{ flex: 1, marginStart: (rtl ? box.insets.right : box.insets.left) + (beside ? width : 0),
            marginEnd: rtl ? box.insets.left : box.insets.right, overflow: covered ? "hidden" : "visible" }}>
            <Animated.View pointerEvents={covered ? "none" : "auto"} accessibilityElementsHidden={covered}
              importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
              style={[{ flex: 1 }, covered && !!push && { borderTopStartRadius: 26, borderBottomStartRadius: 26, overflow: "hidden" }, shift]}>
              <Unseen covered={covered}>{children(beside, covered, setWorkFor)}</Unseen>
            </Animated.View>
          </View>
          {covered && <Pressable style={StyleSheet.absoluteFill} accessibilityLabel="Close menu" accessibilityRole="button" onPress={close}>
            <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }, dim]} />
          </Pressable>}
          {shown && (
            <Animated.View style={[place(panel, box.width, rtl), slide]}>
              <BotSidebarList bots={bots} primary={primary} current={current} landing={landing} pad={pad}
                beside={beside} toggle={toggle} select={select} close={close} folds={folds} setFolds={setFolds} />
            </Animated.View>
          )}
        </View>
      </GestureDetector>
    </BotSidebarContext.Provider>
  );
}
