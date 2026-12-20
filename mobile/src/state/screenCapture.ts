// The app's one screen capture (iOS 27; modules/botkins-screen). The rules are in screenCaptureLogic.ts.
// A session belongs to the computer it was started for: it pauses while the link is down, and ends
// when the phone is revoked, another computer is chosen or the computer is forgotten.
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { NativeScreen } from "../../modules/botkins-screen";
import { captureLink, createScreenCapture, type ScreenView } from "./screenCaptureLogic";
import { onComputerChange, useApp } from "./store";

export * from "./screenCaptureLogic";

export const screenCapture = createScreenCapture({
  native: NativeScreen,
  appActive: () => AppState.currentState === "active",
  ownerLink: (host) => captureLink(useApp.getState(), host),
});

if (NativeScreen) {
  onComputerChange(() => void screenCapture.invalidate("mismatch"));
  // LinkClient.rest() parks the follow without changing link state. An explicit disconnect or
  // revocation is different, including while another computer keeps the aggregate link online.
  useApp.subscribe((state, before) => {
    if (state.link !== before.link || state.unifiedHosts !== before.unifiedHosts || state.unified !== before.unified ||
        state.pairing?.serverId !== before.pairing?.serverId) void screenCapture.checkOwnerLink();
  });
  AppState.addEventListener("change", () => void screenCapture.phaseChanged());
}

/** What the screen capture is doing now, for the visible indicator and its Pause and Stop controls. */
export function useScreenCapture(): ScreenView {
  return useSyncExternalStore(screenCapture.subscribe, screenCapture.view);
}
