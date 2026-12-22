// The way back to Face Home, from any screen and however the app was opened.
import { type Href, router } from "expo-router";

/**
 * Back to the one Face Home. Everything over it closes. When a link or a notification opened the app
 * somewhere else, Home takes that path's place (src/state/screenNavigation.ts), so it never stacks.
 */
export function goFaceHome() {
  router.dismissTo("/face" as Href);
}
