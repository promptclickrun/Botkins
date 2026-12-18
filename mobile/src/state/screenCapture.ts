// The app's one screen capture (iOS 27; modules/botkins-screen). The rules are in screenCaptureLogic.ts.
// A session belongs to the computer it was started for: it pauses while the link is down, and ends
// when the phone is revoked, another computer is chosen or the computer is forgotten.
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { NativeScreen } from "../../modules/botkins-screen";
import { createScreenCapture, type ScreenView } from "./screenCaptureLogic";
import { onComputerChange, useApp } from "./store";

export * from "./screenCaptureLogic";

export const screenCapture = createScreenCapture({
  native: NativeScreen,
  appActive: () => AppState.currentState === "active",
});

if (NativeScreen) {
  onComputerChange(() => void screenCapture.invalidate("mismatch"));
  // The link rests while Botkins is in the background (backgroundRelay.ts), which is not a lost
  // connection: a full-display session keeps running in other apps. Offline counts in front.
  const offlineInFront = () => useApp.getState().link === "offline" && AppState.currentState === "active";
  useApp.subscribe((state, before) => {
    if (state.link === before.link) return;
    if (state.link === "revoked") void screenCapture.invalidate("revoked");
    else if (offlineInFront()) void screenCapture.suspend();
  });
  AppState.addEventListener("change", () => {
    if (offlineInFront()) void screenCapture.suspend();
  });
}

/** What the screen capture is doing now, for the visible indicator and its Pause and Stop controls. */
export function useScreenCapture(): ScreenView {
  return useSyncExternalStore(screenCapture.subscribe, screenCapture.view);
}
