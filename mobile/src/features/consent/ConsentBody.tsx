// The AI sharing choice in Face's style: what can be sent, what it covers, where to change it, and
// two buttons of one size side by side. The first launch (LaunchConsent) and Settings (AISharing) show it.
import { Files, type LucideIcon, Mic, Wrench } from "lucide-react-native";
import { useState } from "react";
import { ActivityIndicator, Linking, StyleSheet, View } from "react-native";
import { FACE_TOUCH, useFaceRoles, useFaceType } from "@/features/face/tokens";
import { chooseAI } from "@/state/aiChoice";
import { space, T, Tap } from "@/ui";
import { AI_CONSENT_ALLOW, AI_CONSENT_CHANGE, AI_CONSENT_DENY, AI_CONSENT_ITEMS, AI_CONSENT_LEAD, AI_CONSENT_SCOPE, AI_CONSENT_UNSAVED, type AIChoice, PRIVACY_POLICY_URL } from "../../../../desktop/src/shared/aiConsent";
import { faceColors } from "../../../../desktop/src/shared/face";
import { FACE_RADIUS, type FaceRoles } from "../../../../desktop/src/shared/faceTokens";

/** Clover's wash, as Welcome has: the pages before a bot share it. */
const PAGE = faceColors({ head: "clover", palette: "original" }, "");
export const useConsentRoles = () => useFaceRoles(PAGE);
const ICONS: Record<(typeof AI_CONSENT_ITEMS)[number]["id"], LucideIcon> = { messages: Files, tools: Wrench, live: Mic };

/** `chosen`: the person is on the page where it is changed, so the line saying where is left out. */
export function ConsentText({ roles, chosen }: { roles: FaceRoles; chosen?: boolean }) {
  const type = useFaceType();
  const label = [type.label, { fontSize: 17, lineHeight: 24, color: roles.ink }];
  return (
    <View style={{ gap: space.lg }}>
      <T style={label}>{AI_CONSENT_LEAD}</T>
      <View style={{ borderRadius: FACE_RADIUS.card, borderWidth: StyleSheet.hairlineWidth, borderColor: roles.hairline, backgroundColor: roles.surface, paddingHorizontal: space.lg }}>
        {AI_CONSENT_ITEMS.map(({ id, text }, i) => {
          const Icon = ICONS[id];
          return (
            <View key={id} style={{ flexDirection: "row", alignItems: "center", gap: space.lg, minHeight: 60, paddingVertical: space.md, borderTopWidth: i ? StyleSheet.hairlineWidth : 0, borderTopColor: roles.hairline }}>
              <Icon size={22} color={roles.accentText} strokeWidth={2.2} />
              <T style={[label, { flex: 1, lineHeight: 22 }]}>{text}</T>
            </View>
          );
        })}
      </View>
      <T variant="callout" color={roles.muted}>{chosen ? AI_CONSENT_SCOPE : AI_CONSENT_SCOPE + " " + AI_CONSENT_CHANGE}</T>
      <Tap accessibilityRole="link" accessibilityLabel="Privacy policy" onPress={() => void Linking.openURL(PRIVACY_POLICY_URL).catch(() => {})}
        style={{ minHeight: FACE_TOUCH, alignSelf: "flex-start", justifyContent: "center" }}>
        <T style={[type.label, { fontSize: 17, lineHeight: 22, color: roles.accentText, textDecorationLine: "underline" }]}>Privacy policy</T>
      </Tap>
    </View>
  );
}

/** Both answers, the same size. They stack when large text needs the room. A failed save stays here. */
export function ConsentButtons({ roles, current = "allow", onDone }: { roles: FaceRoles; /** The answer in use, drawn filled. Allow until there is one. */ current?: AIChoice; onDone?: (choice: AIChoice) => void }) {
  const type = useFaceType();
  const [busy, setBusy] = useState<AIChoice | null>(null);
  const [failed, setFailed] = useState(false);
  const answer = async (choice: AIChoice) => {
    if (busy) return;
    setBusy(choice);
    setFailed(false);
    try {
      await chooseAI(choice);
    } catch {
      setBusy(null);
      setFailed(true);
      return;
    }
    setBusy(null);
    onDone?.(choice);
  };
  return (
    <View style={{ gap: space.md }}>
      {failed && <T variant="callout" color="danger" center accessibilityRole="alert">{AI_CONSENT_UNSAVED}</T>}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
        {(["deny", "allow"] as const).map((choice) => {
          const filled = choice === current;
          const title = choice === "allow" ? AI_CONSENT_ALLOW : AI_CONSENT_DENY;
          return (
            <Tap key={choice} accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ disabled: !!busy, busy: busy === choice }} disabled={!!busy} onPress={() => void answer(choice)}
              style={{ flexGrow: 1, flexBasis: 140, minHeight: 56, paddingHorizontal: space.lg, paddingVertical: space.md, borderRadius: FACE_RADIUS.pill, borderWidth: 1.5, alignItems: "center", justifyContent: "center",
                borderColor: filled ? roles.solid : roles.boundary, backgroundColor: filled ? roles.solid : roles.surface }}>
              {busy === choice ? <ActivityIndicator color={filled ? roles.inverse : roles.ink} />
                : <T style={[type.label, { fontSize: 18, lineHeight: 24, color: filled ? roles.inverse : roles.ink }]} center>{title}</T>}
            </Tap>
          );
        })}
      </View>
    </View>
  );
}
