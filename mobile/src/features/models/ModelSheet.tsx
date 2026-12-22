// The frame of the model and reasoning sheet (Face spec page 29): what it changes named at the top, the
// choices, and one button at the bottom that says where they go. It wears its bot's colors.
import { router } from "expo-router";
import { X } from "lucide-react-native";
import { type ReactNode, useContext } from "react";
import { ActivityIndicator, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FACE_TOUCH, useFaceType } from "@/features/face/tokens";
import { T, Tap, WorkPage } from "@/ui";
import type { FaceRoles } from "../../../../desktop/src/shared/faceTokens";

export function ModelSheet({ title, roles, children, footer, apply, onApply, disabled, busy }: {
  title: string; roles: FaceRoles; children: ReactNode; /** Stays in view above the button. */ footer?: ReactNode;
  apply: string; onApply: () => void; disabled: boolean; busy: boolean;
}) {
  const type = useFaceType();
  const insets = useSafeAreaInsets();
  const page = useContext(WorkPage);
  const close = page ?? (() => router.canGoBack() ? router.back() : router.replace("/"));
  return (
    <View collapsable={false} style={{ flex: 1, backgroundColor: roles.base }} onAccessibilityEscape={() => { close(); return true; }}>
      <View collapsable={false} style={{ flexDirection: "row", alignItems: "center", minHeight: 60, paddingHorizontal: 12 }}>
        <View style={{ width: FACE_TOUCH }} />
        <T center accessibilityRole="header" numberOfLines={2} style={[type.label, { flex: 1, color: roles.ink }]}>{title}</T>
        <Tap onPress={close} feel="select" hitSlop={0} accessibilityRole="button" accessibilityLabel="Close" style={{ width: FACE_TOUCH, height: FACE_TOUCH, alignItems: "center", justifyContent: "center" }}>
          <X size={22} color={roles.ink} strokeWidth={2.2} />
        </Tap>
      </View>
      <KeyboardAwareScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 20, gap: 12 }}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" showsVerticalScrollIndicator={false} bottomOffset={24}>
        {children}
      </KeyboardAwareScrollView>
      <View style={{ paddingHorizontal: 20, paddingTop: 12, paddingBottom: page ? 12 : insets.bottom + 12, gap: 10, borderTopWidth: 1, borderTopColor: roles.hairline }}>
        {footer}
        <Tap onPress={onApply} disabled={disabled} feel="select" hitSlop={0} testID="model-apply" accessibilityRole="button" accessibilityLabel={apply} accessibilityState={{ disabled, busy }}
          style={{ minHeight: 52, paddingHorizontal: 20, paddingVertical: 10, borderRadius: 26, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: disabled ? roles.hairline : roles.solid, backgroundColor: disabled ? "transparent" : roles.solid }}>
          {busy ? <ActivityIndicator color={roles.inverse} /> : <T center style={[type.label, { color: disabled ? roles.muted : roles.inverse }]}>{apply}</T>}
        </Tap>
      </View>
    </View>
  );
}
