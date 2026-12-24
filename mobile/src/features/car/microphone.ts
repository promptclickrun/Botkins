// The microphone and speech recognition, when the car needs them and the person hasn't allowed them. The
// question can only be answered on the iPhone, so the car says so (model.ts, `permission`) and it is asked
// there: at once when Botkins is in front on it, else the next time it is.
import { Alert, Linking } from "react-native";
import { askMicAccess, micAccess } from "@/features/voice/callSound";
import type { VoiceHostTarget } from "@/features/voice/state";
import { Car } from "../../../modules/botkins-car";

let needed: VoiceHostTarget | null = null;

export function needMicrophone(target: VoiceHostTarget) {
  needed = target;
  void Car?.phoneInFront().then((here) => { if (here) return phoneCameToFront(); }).catch(() => {});
}

/** Botkins is in front on the iPhone. Asks once for what the car missed. */
export async function phoneCameToFront() {
  const target = needed;
  needed = null;
  if (!target) return;
  const access = await micAccess(target).catch(() => "granted" as const);
  if (access === "ask") return askMicAccess(target).catch(() => {});
  if (access === "refused")
    Alert.alert("Botkins can't hear you in the car", "Allow the microphone and speech recognition for Botkins in Settings.", [
      { text: "Not now", style: "cancel" },
      { text: "Settings", onPress: () => void Linking.openSettings() },
    ]);
}
