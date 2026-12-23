// The frame of the model picker (Face spec page 29): what it changes, a low card with the model and its
// slider, the provider filters, the list and search. Only the list scrolls. On a wide window the card
// and search take one side and the list the other, clear of a fold. It wears its bot's colors.
import { router } from "expo-router";
import { RefreshCw, X } from "lucide-react-native";
import { type ReactNode, useContext, useState } from "react";
import { ActivityIndicator, I18nManager, ScrollView, useWindowDimensions, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { faceLayout, right } from "@/features/face/layout/geometry";
import { useFaceWindow } from "@/features/face/layout/useFaceWindow";
import { FACE_TOUCH, useFaceType } from "@/features/face/tokens";
import { T, Tap, WorkPage } from "@/ui";
import { FaceViewport } from "@/ui/faceMotion";
import type { FaceRoles } from "../../../../desktop/src/shared/faceTokens";

/** From this width the list sits beside the card instead of under it. */
export const COLUMNS_FROM = 520;

export function ModelSheet({ title, note, roles, refresh, card, filters, children, search, listKey, apply, onApply, dirty, disabled, busy }: {
  title: string; /** A line beside the title: an unsaved change, the computer. */ note?: string; roles: FaceRoles;
  refresh?: { busy: boolean; disabled: boolean; run: () => void };
  card?: ReactNode; filters?: ReactNode; /** The list. */ children: ReactNode; search?: ReactNode;
  /** A change of list starts at its top. */ listKey?: string;
  /** The button that saves the change, under search while there is one. */
  apply: string; onApply: () => void; dirty: boolean; disabled: boolean; busy: boolean;
}) {
  const type = useFaceType();
  const insets = useSafeAreaInsets();
  const page = useContext(WorkPage);
  const close = page ?? (() => router.canGoBack() ? router.back() : router.replace("/"));
  const { fontScale, height } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const box = useFaceWindow();
  const layout = faceLayout(box, undefined, I18nManager.isRTL);
  const wide = width >= COLUMNS_FROM;
  // A sheet that spans a folded window splits where the fold is.
  const fold = wide && layout.kind === "book" && layout.fold && Math.abs(width - layout.usable.width) < 2 ? layout.fold : undefined;
  const side = fold ? (I18nManager.isRTL ? right(layout.usable) - right(fold) : fold.x - layout.usable.x) : Math.round(width * 0.46);
  // The card and filters stay while the list scrolls. A short window or large text scrolls them with it.
  const docked = wide || (height >= 560 && fontScale <= 1.35);
  // A slider scrolled out of view rests (FaceViewport).
  const list = (
    <FaceViewport key={listKey} style={{ flex: 1, minHeight: 0 }}>{(seen) => (
      <ScrollView {...seen} style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 12 }}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" showsVerticalScrollIndicator={false}>
        {!docked && <>{!!card && <View style={{ paddingHorizontal: 14, paddingBottom: 6 }}>{card}</View>}{filters}</>}
        {children}
      </ScrollView>
    )}</FaceViewport>
  );
  const bottom = (
    <>
      {!!search && <View style={{ paddingHorizontal: 14, paddingTop: 8 }}>{search}</View>}
      {(dirty || busy) && (
        <View style={{ paddingHorizontal: 14, paddingTop: 8 }}>
          <Tap onPress={onApply} disabled={disabled} feel="select" hitSlop={0} testID="model-apply" accessibilityRole="button" accessibilityLabel={apply} accessibilityState={{ disabled, busy }}
            style={{ minHeight: 48, paddingHorizontal: 20, paddingVertical: 10, borderRadius: 24, alignItems: "center", justifyContent: "center", backgroundColor: disabled ? roles.surface : roles.solid }}>
            {busy ? <ActivityIndicator color={roles.inverse} /> : <T center style={[type.label, { color: disabled ? roles.muted : roles.inverse }]}>{apply}</T>}
          </Tap>
        </View>
      )}
    </>
  );
  return (
    <View collapsable={false} style={{ flex: 1, backgroundColor: roles.base }} onAccessibilityEscape={() => { close(); return true; }}
      onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}>
      <View collapsable={false} style={{ flexDirection: "row", alignItems: "center", minHeight: 56, paddingLeft: 18, paddingRight: 8 }}>
        <View style={{ flex: 1, minWidth: 0, paddingVertical: 4 }} accessibilityLiveRegion="polite">
          <T accessibilityRole="header" numberOfLines={2} style={[type.label, { color: roles.muted }]}>{title}</T>
          {!!note && <T variant="caption" color={roles.muted} numberOfLines={2}>{note}</T>}
        </View>
        {refresh && (
          <Tap onPress={refresh.run} disabled={refresh.disabled} feel="select" hitSlop={0} accessibilityRole="button" accessibilityLabel={refresh.busy ? "Refreshing models" : "Refresh models"}
            style={{ width: FACE_TOUCH, height: FACE_TOUCH, alignItems: "center", justifyContent: "center" }}>
            {refresh.busy ? <ActivityIndicator color={roles.muted} /> : <RefreshCw size={18} color={roles.muted} strokeWidth={2.2} />}
          </Tap>
        )}
        <Tap onPress={close} feel="select" hitSlop={0} accessibilityRole="button" accessibilityLabel="Close" style={{ width: FACE_TOUCH, height: FACE_TOUCH, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: roles.surface, alignItems: "center", justifyContent: "center" }}>
            <X size={18} color={roles.ink} strokeWidth={2.4} />
          </View>
        </Tap>
      </View>
      <KeyboardAvoidingView behavior="padding" automaticOffset style={{ flex: 1, minHeight: 0, marginBottom: page ? 0 : insets.bottom }}>
        {wide ? (
          <View style={{ flex: 1, minHeight: 0, flexDirection: "row", paddingBottom: 10 }}>
            <View style={{ width: side }}>
              <FaceViewport style={{ flex: 1 }}>{(seen) => (
                <ScrollView {...seen} style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 14 }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">{card}</ScrollView>
              )}</FaceViewport>
              {bottom}
            </View>
            <View style={{ width: fold?.width ?? 0 }} />
            <View style={{ flex: 1, minWidth: 0 }}>{filters}{list}</View>
          </View>
        ) : (
          <View style={{ flex: 1, minHeight: 0, paddingBottom: 10 }}>
            {docked && !!card && <View style={{ paddingHorizontal: 14 }}>{card}</View>}
            {docked && filters}
            {list}
            {bottom}
          </View>
        )}
      </KeyboardAvoidingView>
    </View>
  );
}
