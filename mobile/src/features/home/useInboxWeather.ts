import { fetch } from "expo/fetch";
import { File, Paths } from "expo-file-system";
import { useSyncExternalStore } from "react";
import { Alert, AppState } from "react-native";
import { locationModule } from "@/device/native";
import { forget, keep, readKept } from "@/state/keep";
import { useOnShow } from "@/ui/useOnShow";
import { createInboxWeather, inactiveWeather } from "../../../../desktop/src/shared/inboxWeather";

export { INBOX_WEATHER_CREDIT, type InboxWeather } from "../../../../desktop/src/shared/inboxWeather";

// Permission for Device access or Places isn't permission to share a point with a weather service.
// Only the decision is kept on this phone. This never changes what a bot can read.
const CONSENT = "botkins.inboxWeather.brightsky.v1";
// An independent, non-backed-up marker makes a stale keychain grant insufficient after restart.
// It contains only "allow". If the OS clears the cache, weather needs fresh consent.
const consentMarker = () => new File(Paths.cache, CONSENT);
let revision = 0;
let writing = Promise.resolve();
let withdrawn = false;

// The caller sees the error from its own operation. Later operations only wait for it to settle.
function persist(action: () => Promise<void>) {
  const operation = writing.then(action);
  writing = operation.catch(() => {});
  return operation;
}

function confirmWeather() {
  return new Promise<boolean>((resolve) => {
    Alert.alert("Use this device’s location for Inbox weather?",
      "While Inbox is visible, Botkins sends Bright Sky the ID of a nearby weather station. This reveals your approximate area. Your coordinates stay on this device.", [
        { text: "Not now", style: "cancel", onPress: () => resolve(false) },
        { text: "Allow", onPress: () => resolve(true) },
      ], { cancelable: true, onDismiss: () => resolve(false) });
  });
}

const source = createInboxWeather({
  visible: () => AppState.currentState === "active",
  listen(wake) {
    const subscription = AppState.addEventListener("change", wake);
    return () => subscription.remove();
  },
  async permission(ask, visible) {
    const started = revision;
    const Location = locationModule();
    if (!Location) return "unavailable";
    await writing;
    const marker = consentMarker();
    const optedIn = await readKept(CONSENT) === "allow" && !withdrawn && marker.exists && marker.textSync() === "allow";
    if (!optedIn && !ask) return "idle";
    let access = await Location.getForegroundPermissionsAsync();
    if (!access.granted && !access.canAskAgain) return "denied";
    if (!optedIn && (!visible() || started !== revision || !await confirmWeather())) return "idle";
    if (started !== revision) return "idle";
    if (!access.granted && ask && visible()) access = await Location.requestForegroundPermissionsAsync();
    if (!access.granted) return access.status === "undetermined" ? "idle" : "denied";
    if (started !== revision) return "idle";
    if (!optedIn) {
      withdrawn = true;
      await persist(() => keep(CONSENT, "allow"));
      if (started !== revision) return "idle";
      if (!marker.exists) marker.create();
      marker.writeSync("allow");
      withdrawn = false;
    }
    return await Location.hasServicesEnabledAsync() ? "granted" : "unavailable";
  },
  async disable() {
    revision++;
    withdrawn = true;
    // Remove the marker before yielding, even if a keychain write is still pending. Always
    // attempt keychain revocation too, including when the filesystem is unavailable.
    try {
      const marker = consentMarker();
      if (marker.exists) marker.delete();
    } finally {
      await persist(async () => {
        try {
          await forget(CONSENT);
        } catch (error) {
          await keep(CONSENT, "deny").catch(() => {});
          throw error;
        }
      });
    }
  },
  async watch(report) {
    const Location = locationModule()!;
    const subscription = await Location.watchPositionAsync(
      { accuracy: Location.Accuracy.Lowest, mayShowUserSettingsDialog: false },
      ({ coords, timestamp }) => { if (Math.abs(Date.now() - timestamp) <= 5 * 60_000) report(coords); },
      () => report(null),
    );
    return () => subscription.remove();
  },
  controller: () => new AbortController(),
  // Expo's native fetch supports abort and redirect control, but not RequestInit.cache.
  fetch: (url, options) => fetch(url, { ...options, headers: { "Cache-Control": "no-store" } }),
});

export function useInboxWeather(active: boolean) {
  const store = useOnShow(active) ? source : inactiveWeather;
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, inactiveWeather.getSnapshot);
  return { ...view, enable: store.enable, disable: source.disable };
}
