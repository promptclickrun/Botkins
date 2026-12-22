import { Redirect } from "expo-router";

// The tab bar is gone. An older link opens the nearest settings.
export default function OldTabs() {
  return <Redirect href="/settings/appearance" />;
}
