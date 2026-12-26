import { type Href, router, useFocusEffect } from "expo-router";
import { useCallback } from "react";
import BotsPage from "@/features/bots/BotsPage";
import { FACE_HOME } from "@/features/face/navigation";
import { usePrefs } from "@/state/prefs";

/** With the list as Home, a link here goes to Home, so the list is never open over itself. */
export default function Bots() {
  const home = usePrefs((prefs) => prefs.homeScreen === "bots");
  useFocusEffect(useCallback(() => { if (home) router.dismissTo(FACE_HOME as Href); }, [home]));
  return home ? null : <BotsPage />;
}
