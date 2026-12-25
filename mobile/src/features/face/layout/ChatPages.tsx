// One chat and the page beside it, in every window (Face spec pages 11 to 17 and 23). The chat and each
// open page keep one place in the tree: folding, opening and turning the device change where they are
// drawn and never make them again. So the draft and its selection, a recording, the scroll position, an
// open log and a zoomed proof are simply still there. What can't be seen says so to everything in it
// (Unseen), so nothing moves or polls there.
import { type ReactNode, useLayoutEffect } from "react";
import { I18nManager, Pressable, StyleSheet, View, type ViewStyle } from "react-native";
import Animated, { cancelAnimation, Easing, FadeIn, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useBackLayer, useMotion, useTheme } from "@/ui";
import { Unseen } from "@/ui/cover";
import { menuBounds, type WindowBox } from "@/ui/duoLayout";
import { WorkPage } from "@/ui/Screen";
import { SwipeAway } from "@/ui/SwipeAway";
import { FACE_MOTION } from "../../../../../desktop/src/shared/face";
import { type FaceLayout, place } from "./geometry";

export type OpenPage = {
  key: string; node: ReactNode; close: () => void;
  /** An HTML file: out to the edges, over the chat's face too, and no swipe closes it. It keeps its own safe room. */
  full?: boolean;
};

const FILL: ViewStyle = StyleSheet.absoluteFill as ViewStyle;

export function ChatPages({ box, layout, typing, inside, active, hidden, pages, resting, restingFill, chat }: {
  box: WindowBox;
  /** Asked for with the purpose of the page in front, so `work` says whether there is a pane for it. */
  layout: FaceLayout;
  /** Tabletop with the keyboard up for this chat: the chat takes the whole window and the page beside it is parked. */
  typing: boolean;
  /** The chat has only part of the window (a sheet, or beside the Threads list): pages go over that part. */
  inside?: boolean;
  /** The chat is in front, so Back closes its page first. */
  active: boolean;
  /** Something else is over the chat (a request, its options): an overlay steps aside, and stays as it is. */
  hidden: boolean;
  /** What is open, the newest last. Those under it keep their state for when it closes. */
  pages: OpenPage[];
  /** What a folded screen's second page shows with nothing open. */
  resting?: ReactNode;
  /** The color under that page, out to the edge of the screen. */
  restingFill?: string;
  chat: ReactNode;
}) {
  const { colors } = useTheme();
  const { work: pane, kind, fold } = layout;
  const front = pages.at(-1);
  const over = !!front && !pane;
  const full = !!front?.full;
  const parked = kind === "table" && typing;
  const shown = !!front && !parked && !(over && hidden);
  useBackLayer("pane", () => front?.close(), active && shown);

  // The chat's own container already starts after the safe area's sides.
  const origin = box.insets.left;
  const width = Math.max(0, box.width - box.insets.left - box.insets.right);
  const rtl = I18nManager.isRTL;
  const at = (x: number, w: number): ViewStyle => {
    const { left } = place({ x: x - origin, y: 0, width: w, height: 0 }, width, rtl);
    return { position: "absolute", left, width: w };
  };
  const chatStyle: ViewStyle = !pane || parked ? FILL : { ...at(layout.chat.x, layout.chat.width), top: kind === "table" ? layout.chat.y : 0, bottom: 0 };
  // A page over the chat starts under its face, which keeps saying who this is. A short window has no height for that.
  const face = box.height >= 500 ? 72 : 48;
  const safe = menuBounds(box);
  const bounds = inside ? { paddingLeft: 8, paddingRight: 8, paddingTop: face, paddingBottom: 8 } : { ...safe, paddingTop: Math.max(safe.paddingTop, box.insets.top + face) };
  const workStyle: ViewStyle = pane
    ? { ...at(pane.x, pane.width), top: 0, ...(kind === "table" ? { height: pane.y + pane.height } : { bottom: 0 }), paddingTop: full ? 0 : pane.y,
      paddingBottom: kind === "table" || full ? 0 : box.insets.bottom, backgroundColor: (!front && restingFill) || colors.canvas }
    : full ? FILL
    : { ...FILL, ...bounds, ...(!inside && { paddingLeft: bounds.paddingLeft - origin, paddingRight: bounds.paddingRight - box.insets.right }) };

  // Only the second page fades as it moves. The chat's text is laid out again, never stretched.
  const motion = useMotion(!!pane || over, { movesWhenCovered: "a one-off fade, which would play again when a sheet closes" });
  const settled = useSharedValue(1);
  useLayoutEffect(() => {
    if (!motion) return;
    settled.value = Math.min(settled.value, 0.15);
    settled.value = withTiming(1, { duration: FACE_MOTION.fold, easing: Easing.bezier(0.2, 0.8, 0.22, 1) });
    return () => {
      cancelAnimation(settled);
      settled.value = 1;
    };
  }, [kind, fold?.x, fold?.y, motion, settled]);
  const fade = useAnimatedStyle(() => ({ opacity: settled.value }));

  return (
    <View style={{ flex: 1 }}>
      <View style={chatStyle} accessibilityElementsHidden={over && shown} importantForAccessibility={over && shown ? "no-hide-descendants" : "auto"}>
        <Unseen covered={over && shown}>{chat}</Unseen>
      </View>
      {(!!front || (!!fold && !!resting)) && (
        <View style={[workStyle, !shown && !!front && { opacity: 0 }, parked && { opacity: 0 }]} pointerEvents={(front ? shown : !parked) ? "auto" : "none"} accessibilityViewIsModal={over && shown}
          accessibilityElementsHidden={front ? !shown : parked} importantForAccessibility={(front ? shown : !parked) ? "auto" : "no-hide-descendants"} onAccessibilityEscape={front?.close}>
          {over && !full && <Pressable style={[FILL, { backgroundColor: colors.scrim }]} onPress={front.close} accessibilityRole="button" accessibilityLabel="Dismiss chat work" />}
          <Animated.View style={[{ flex: 1, minWidth: 0, minHeight: 0 }, fade]}>
            {!front && <Unseen hidden={parked}>{resting}</Unseen>}
            {pages.map((page) => {
              const top = page === front;
              return (
                <Animated.View key={page.key} entering={motion ? FadeIn.duration(FACE_MOTION.bubble) : undefined} pointerEvents={top ? "auto" : "none"} accessibilityElementsHidden={!top}
                  importantForAccessibility={top ? "auto" : "no-hide-descendants"} style={[FILL, !top && { opacity: 0 }]}>
                  <Unseen hidden={!shown || !top}><WorkPage.Provider value={page.close}>
                    {page.full ? page.node : <SwipeAway close={page.close} leaves style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
                      <View style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: colors.canvas, overflow: "hidden", borderRadius: over ? 24 : 0 }}>{page.node}</View>
                    </SwipeAway>}
                  </WorkPage.Provider></Unseen>
                </Animated.View>
              );
            })}
          </Animated.View>
        </View>
      )}
    </View>
  );
}
