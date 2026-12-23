// The AI sharing choice, changed later: from Settings › Device access, or from the line in a chat.
import { router } from "expo-router";
import { View } from "react-native";
import { useAIChoice } from "@/state/aiChoice";
import { Sheet, space, T } from "@/ui";
import { ConsentButtons, ConsentText, useConsentRoles } from "./ConsentBody";

export default function AISharing() {
  const roles = useConsentRoles();
  const on = useAIChoice((state) => state.status === "allow");
  const close = () => { if (router.canGoBack()) router.back(); };
  return (
    <Sheet title="AI sharing" onClose={close}>
      <View style={{ gap: space.lg }}>
        <T variant="headline">{on ? "Allowed on this phone" : "Off on this phone"}</T>
        <ConsentText roles={roles} chosen />
        <ConsentButtons roles={roles} current={on ? "allow" : "deny"} onDone={close} />
      </View>
    </Sheet>
  );
}
