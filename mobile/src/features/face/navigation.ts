// The way back to Face Home, from any screen and however the app was opened. The header in @/ui
// uses this, so nothing here may run @/ui code while loading.
import { type Href, router } from "expo-router";
import { flyHome } from "./FaceFlight";

/** Where the app starts, and the one place every path leads back to. */
export const FACE_HOME = "/face";

/**
 * Back to the one Face Home. Everything over it closes. When a link or a notification opened the app
 * somewhere else, Home takes that path's place (src/state/screenNavigation.ts), so it never stacks.
 * From a bot's Main chat the face goes back to its band.
 */
export function goFaceHome() {
  void flyHome(() => router.dismissTo(FACE_HOME as Href));
}

/** To the page before, or to Home when this is the first page of the path. */
export function leaveFacePage() {
  if (router.canGoBack()) router.back();
  else goFaceHome();
}
