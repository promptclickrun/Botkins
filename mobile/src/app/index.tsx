import { Redirect } from "expo-router";
import { startPath, usePrefs } from "@/state/prefs";

// Only the bare root chooses a destination. A link or notification opens its own route.
export default function Start() {
  const href = usePrefs(startPath);
  return <Redirect href={href} />;
}
