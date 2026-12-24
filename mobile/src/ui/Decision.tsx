import { BlurTargetView, BlurView } from "expo-blur";
import { ChevronRight, CircleAlert, X } from "lucide-react-native";
import { createContext, type ReactNode, useContext, useLayoutEffect, useRef, useState } from "react";
import { AccessibilityInfo, I18nManager, Keyboard, KeyboardAvoidingView, type LayoutChangeEvent, Platform, ScrollView, StyleSheet, View, type ViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WindowRegion } from "./windowRegion";
import { useReduceTransparency } from "./Glass";
import { Modal } from "./Modal";
import { Tap } from "./Tap";
import { T } from "./Text";
import { radius, space, useTheme } from "./theme";

const androidBlur = Platform.OS === "android" && Number(Platform.Version) >= 31;
const Target = createContext<React.RefObject<ViewInstance | null> | undefined>(undefined);
const InsideDecision = createContext(false);
export const ChatDecisionDepth = createContext<React.Dispatch<React.SetStateAction<number>> | null>(null);

/** Only arrivals between two visible, synced snapshots may interrupt the chat. */
export function useLiveDecisions(chatId: string, visible: boolean, pending: readonly { id: string; expiresAt?: number; detached?: boolean; restored?: boolean }[], windowFocused = true) {
  const [depth, setDepth] = useState(0);
  const [active, show] = useState<string>();
  const queue = useRef({ chatId, visible: false, seen: new Set<string>(), waiting: [] as string[] });
  useLayoutEffect(() => {
    const state = queue.current;
    if (state.chatId !== chatId) {
      state.chatId = chatId;
      state.visible = false;
      state.seen.clear();
      state.waiting = [];
      show(undefined);
    }
    const now = Date.now();
    const live = new Set(pending.filter(item => item.expiresAt == null || item.expiresAt > now).map(item => item.id));
    // Android moves window focus into a native decision modal until it closes.
    const listening = visible && (windowFocused || depth > 0 || !!active?.startsWith("purchase:") || !!active?.startsWith("surface:") || !!active?.startsWith("connect:"));
    state.waiting = visible ? state.waiting.filter(id => live.has(id) && id !== active) : [];
    for (const { id, detached, restored } of pending) {
      if (!restored && !detached && live.has(id) && listening && state.visible && !state.seen.has(id) && id !== active) state.waiting.push(id);
      state.seen.add(id);
    }
    state.visible = listening;
    if (visible && active && live.has(active)) return;
    show(visible && windowFocused && !depth ? state.waiting.shift() : undefined);
  }, [chatId, visible, windowFocused, pending, active, depth]);
  return { active, show, setDepth, covered: depth > 0 || !!active };
}

/** Android needs an explicit source outside the native modal window. */
export function DecisionBackdrop({ children }: { children: ReactNode }) {
  const target = useRef<ViewInstance>(null);
  if (!androidBlur) return children;
  return <Target.Provider value={target}><BlurTargetView ref={target} style={{ flex: 1 }}>{children}</BlurTargetView></Target.Provider>;
}

/** How solid a sheet over a chat is. Its words must read over any words behind it, so only a hint shows through. */
export const SHEET_FILL = 0.95;

export function FrostLayer({ hidden, source }: { hidden?: boolean; source?: React.RefObject<ViewInstance | null> }) {
  const { colors, dark } = useTheme();
  const target = useContext(Target);
  const solid = useReduceTransparency() || (Platform.OS === "android" && (!androidBlur || !(source ?? target)));
  if (hidden) return null;
  return <View pointerEvents="none" style={StyleSheet.absoluteFill}>
    {!solid && <BlurView style={StyleSheet.absoluteFill} tint={dark ? "dark" : "light"} intensity={17}
      blurTarget={source ?? target} blurReductionFactor={1} blurMethod="dimezisBlurViewSdk31Plus" />}
    <View testID="frost-fill" style={[StyleSheet.absoluteFill, { backgroundColor: colors.raised, opacity: solid ? 1 : SHEET_FILL }]} />
  </View>;
}

/** Informational rows keep the theme wash without a live blur per feed cell. */
export function InlineCard({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  const solid = useReduceTransparency();
  return <View style={{ borderRadius: radius.xl, borderCurve: "continuous", overflow: "hidden", borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong, padding: space.lg, gap: space.md }}>
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: colors.raised, opacity: solid ? 1 : 0.52 }]} />
    {children}
  </View>;
}

/** Reopen the decision, never resolve it. A non-actionable owner wait uses the same signal. */
export function PendingResponse({ title, onPress, disabled, onLayout }: {
  title: string; onPress?: () => void; disabled?: boolean; onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const { colors } = useTheme();
  const style = { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 48,
    paddingHorizontal: space.sm, paddingVertical: space.sm, backgroundColor: colors.canvas } as const;
  const label = <>
    <CircleAlert size={17} color={colors.warning} />
    <T variant="subhead" weight="600" color="warning" style={{ flexShrink: 1 }}>{title}</T>
  </>;
  if (!onPress) return <View accessible accessibilityLabel={title} accessibilityLiveRegion="polite" style={style}>{label}</View>;
  return <Tap accessibilityRole="button" accessibilityLabel={`Respond: ${title}`} disabled={disabled}
    onPress={onPress} onLayout={onLayout} style={style}>
    {label}
    <ChevronRight size={15} color={colors.warning} style={{ transform: [{ scaleX: I18nManager.isRTL ? -1 : 1 }] }} />
  </Tap>;
}

type ReviewProps = { title: string; children: ReactNode; actions?: ReactNode; label?: string; framed?: boolean };

export function ReviewSheet({ title, children, actions, label = "Respond", framed, preview, choices, bodyHasTitle, dismissRef }: ReviewProps & {
  preview?: ReactNode; choices?: string[]; bodyHasTitle?: boolean; dismissRef?: React.RefObject<(() => void) | null>;
}) {
  const [open, setOpen] = useState(false);
  const launcher = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!open || !dismissRef) return;
    dismissRef.current = () => setOpen(false);
    return () => { dismissRef.current = null; };
  }, [open, dismissRef]);
  useLayoutEffect(() => {
    if (open || !launcher.current) return;
    AccessibilityInfo.setAccessibilityFocus(launcher.current);
    launcher.current = null;
  }, [open]);
  const respond = label === "Respond";
  const { colors } = useTheme();
  return <>
    <InlineCard>
      {respond ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <CircleAlert size={17} color={colors.warning} />
        <T variant="headline" weight="700" color="warning" style={{ flexShrink: 1 }}>{title}</T>
      </View> : <T variant="headline" weight="700">{title}</T>}
      {preview}
      {!!choices?.length && <T variant="footnote" color="ink2" center>{choices.join(", ")}</T>}
      <Tap accessibilityRole="button" accessibilityLabel={`${label}: ${title}`} accessibilityHint={choices?.join(", ")} onPress={event => { launcher.current = event?.nativeEvent.target ?? null; Keyboard.dismiss(); setOpen(true); }}
        style={{ minHeight: 48, justifyContent: "center", alignSelf: respond ? "flex-end" : "stretch", maxWidth: "100%" }}>
        <View style={{ minHeight: respond ? 34 : 48, alignItems: "center", justifyContent: "center", borderRadius: radius.lg,
          backgroundColor: respond ? colors.accent : colors.accentSoft, paddingHorizontal: space.lg, paddingVertical: respond ? space.xs : space.md }}>
          <T variant="subhead" weight="600" color={respond ? colors.onAccent : colors.accentText}>{label}</T>
        </View>
      </Tap>
    </InlineCard>
    {open && <DecisionModal title={bodyHasTitle ? "" : title} actions={actions} framed={framed} close={() => setOpen(false)}>{children}</DecisionModal>}
  </>;
}

export function DecisionModal({ title, children, actions, framed, close, closeLabel = "Close review" }: ReviewProps & { close: () => void; closeLabel?: string }) {
  const { colors } = useTheme();
  const regular = useSafeAreaInsets();
  const { viewport, ...region } = useContext(WindowRegion);
  const safe = viewport?.insets ?? regular;
  const nested = useContext(InsideDecision);
  const setDepth = useContext(ChatDecisionDepth);
  useLayoutEffect(() => {
    if (nested || !setDepth) return;
    setDepth(depth => depth + 1);
    return () => setDepth(depth => depth - 1);
  }, [nested, setDepth]);
  const heading = <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: nested ? 0 : space.lg, gap: space.sm }}>
    <View style={{ flex: 1 }}>{!!title && <T variant="headline" weight="700">{title}</T>}</View>
    <Tap accessibilityLabel={closeLabel} accessibilityRole="button" onPress={close} style={{ padding: 14, backgroundColor: colors.sunken, borderRadius: radius.xl }}><X size={20} color={colors.ink} /></Tap>
  </View>;
  // Catalog dialogs and staged pickers inside a mixed card share the parent's scroll.
  if (nested) return <View style={{ gap: space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }}>
    {heading}{children}{actions}
  </View>;
  return <Modal visible transparent animationType="none" onRequestClose={close} supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}>
    <InsideDecision.Provider value>
    <Tap style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} sink={1} hitSlop={0} feel="none"
      accessible={false} focusable={false} importantForAccessibility="no" onPress={close} />
    <KeyboardAvoidingView pointerEvents="box-none" behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={{ flex: 1, ...region, justifyContent: "flex-end", alignItems: "center", paddingTop: safe.top + space.sm }}>
      <View accessibilityViewIsModal onAccessibilityEscape={close} style={{ width: "100%", maxWidth: 560, maxHeight: "96%", flexShrink: 1,
        borderTopLeftRadius: 34, borderTopRightRadius: 34, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong,
        paddingBottom: Math.max(space.md, safe.bottom), paddingLeft: safe.left, paddingRight: safe.right }}>
        <FrostLayer />
        <View style={{ width: 46, height: 4, borderRadius: 2, backgroundColor: colors.lineStrong, alignSelf: "center", marginTop: space.sm }} />
        {framed ? heading : null}
        {framed ? children : <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets={false}
          contentContainerStyle={{ paddingVertical: space.md, gap: space.md }}>{heading}<View style={{ paddingHorizontal: space.lg, gap: space.md }}>{children}</View></ScrollView>}
        {!!actions && <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: "42%", flexGrow: 0, flexShrink: 0, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }}
          contentContainerStyle={{ paddingHorizontal: space.lg, paddingVertical: space.sm, gap: space.sm }}>{actions}</ScrollView>}
      </View>
    </KeyboardAvoidingView>
    </InsideDecision.Provider>
  </Modal>;
}
