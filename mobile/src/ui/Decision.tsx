import { BlurTargetView, BlurView } from "expo-blur";
import { X } from "lucide-react-native";
import { createContext, type ReactNode, useContext, useRef, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, View, type ViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useReduceTransparency } from "./Glass";
import { Tap } from "./Tap";
import { T } from "./Text";
import { radius, space, useTheme } from "./theme";

const androidBlur = Platform.OS === "android" && Number(Platform.Version) >= 31;
const Target = createContext<React.RefObject<ViewInstance | null> | undefined>(undefined);
const InsideDecision = createContext(false);

/** Android needs an explicit source outside the native modal window. */
export function DecisionBackdrop({ children }: { children: ReactNode }) {
  const target = useRef<ViewInstance>(null);
  if (!androidBlur) return children;
  return <Target.Provider value={target}><BlurTargetView ref={target} style={{ flex: 1 }}>{children}</BlurTargetView></Target.Provider>;
}

export function FrostLayer({ hidden, source }: { hidden?: boolean; source?: React.RefObject<ViewInstance | null> }) {
  const { colors, dark } = useTheme();
  const target = useContext(Target);
  const solid = useReduceTransparency() || (Platform.OS === "android" && (!androidBlur || !(source ?? target)));
  if (hidden) return null;
  return <View pointerEvents="none" style={StyleSheet.absoluteFill}>
    {!solid && <BlurView style={StyleSheet.absoluteFill} tint={dark ? "dark" : "light"} intensity={17}
      blurTarget={source ?? target} blurReductionFactor={1} blurMethod="dimezisBlurViewSdk31Plus" />}
    <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.raised, opacity: solid ? 1 : 0.52 }]} />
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

type ReviewProps = { title: string; children: ReactNode; actions?: ReactNode; label?: string; framed?: boolean };

export function ReviewSheet({ title, children, actions, label = "Review", framed, preview, choices, bodyHasTitle }: ReviewProps & {
  preview?: ReactNode; choices?: string[]; bodyHasTitle?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { colors } = useTheme();
  return <>
    <InlineCard>
      <T variant="headline" weight="700">{title}</T>
      {preview}
      <Tap accessibilityRole="button" accessibilityLabel={`${label}: ${title}`} accessibilityHint={choices?.join(", ")} onPress={() => { Keyboard.dismiss(); setOpen(true); }}
        style={{ minHeight: 44, justifyContent: "center", alignItems: "center", borderRadius: radius.lg, backgroundColor: colors.accentSoft, padding: space.md, gap: space.xs }}>
        <T variant="subhead" weight="600" color="accentText">{label === "Review" ? "Respond" : label}</T>
        {!!choices?.length && <T variant="footnote" color="ink2" center>{choices.join(", ")}</T>}
      </Tap>
    </InlineCard>
    {open && <DecisionModal title={bodyHasTitle ? "" : title} actions={actions} framed={framed} close={() => setOpen(false)}>{children}</DecisionModal>}
  </>;
}

export function DecisionModal({ title, children, actions, framed, close, closeLabel = "Close review" }: ReviewProps & { close: () => void; closeLabel?: string }) {
  const { colors } = useTheme();
  const safe = useSafeAreaInsets();
  const nested = useContext(InsideDecision);
  const heading = <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: nested ? 0 : space.lg, gap: space.sm }}>
    <View style={{ flex: 1 }}>{!!title && <T variant="headline" weight="700">{title}</T>}</View>
    <Tap accessibilityLabel={closeLabel} accessibilityRole="button" onPress={close} style={{ padding: 12, backgroundColor: colors.sunken, borderRadius: radius.xl }}><X size={20} color={colors.ink} /></Tap>
  </View>;
  // Catalog dialogs and staged pickers inside a mixed card share the parent's scroll.
  if (nested) return <View style={{ gap: space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }}>
    {heading}{children}{actions}
  </View>;
  return <Modal visible transparent animationType="none" onRequestClose={close}>
    <InsideDecision.Provider value>
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={{ flex: 1, justifyContent: "flex-end", alignItems: "center", paddingTop: safe.top + space.sm, backgroundColor: colors.scrim }}>
      <Tap style={StyleSheet.absoluteFill} accessibilityLabel={closeLabel} onPress={close} />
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
