import { fetch } from "expo/fetch";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { locationModule } from "@/device/native";
import { loadDevicePrefs, setSourceLevel, useDevicePrefs } from "@/state/devicePrefs";
import { useOnShow } from "@/ui/useOnShow";
import { createInboxWeather, inactiveWeather } from "../../../../desktop/src/shared/inboxWeather";

export { INBOX_WEATHER_CREDIT, type InboxWeather } from "../../../../desktop/src/shared/inboxWeather";

// A legacy weather-only grant must never authorize bots. All foreground consumers
// share Device access; OS permission alone is not an app-level grant.
let revision = 0;
// While open (read) and Always (interact) both include weather.
const enabled = () => !!useDevicePrefs.getState().sources.location;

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
    await loadDevicePrefs();
    if (!enabled() && !ask) return 'idle';
    let access = await Location.getForegroundPermissionsAsync();
    if (!access.granted && !access.canAskAgain) return "denied";
    if (started !== revision) return "idle";
    // Capture the tap before presenting the OS dialog. iOS can still report
    // inactive when the decision arrives. Never read a fix until foreground.
    const requested = ask && visible();
    if (!access.granted && requested) access = await Location.requestForegroundPermissionsAsync();
    if (!access.granted) return access.canAskAgain || access.status === 'undetermined' ? 'idle' : 'denied';
    if (started !== revision) return "idle";
    if (!enabled() && requested) {
      try { await setSourceLevel('location', 'read'); }
      catch { return 'idle'; } // Show Allow location again, never re-grant via Try again.
    }
    if (!enabled() || started !== revision) return 'idle';
    if (!visible()) return 'granted';
    const available = await Location.hasServicesEnabledAsync();
    return !enabled() || started !== revision ? 'idle' : available ? 'granted' : 'unavailable';
  },
  async disable() {
    revision++;
    await setSourceLevel('location', 'off');
  },
  async watch(report) {
    const Location = locationModule()!;
    const subscription = await Location.watchPositionAsync(
      // A three-kilometre fix can put the device outside a narrow warning polygon.
      { accuracy: Location.Accuracy.Balanced, mayShowUserSettingsDialog: false },
      ({ coords, timestamp }) => { if (Math.abs(Date.now() - timestamp) <= 60_000) report(coords); },
      () => report(null),
    );
    return () => subscription.remove();
  },
  controller: () => new AbortController(),
  // Expo's native fetch supports abort and redirect control, but not RequestInit.cache.
  fetch: (url, options) => fetch(url, { ...options, headers: {
    'Cache-Control': 'no-store', 'User-Agent': 'Botkins/1.0 (https://github.com/promptclickrun/Botkins)',
  } }),
});

// Invalidate even while another tab is visible. Reopening Inbox must not reuse
// a reading cached before a revocation or miss a grant made in Device access.
useDevicePrefs.subscribe((state, previous) => {
  if (state.sources.location === previous.sources.location) return;
  if (!enabled()) revision++;
  source.permissionChanged(enabled());
});

export function useInboxWeather(active: boolean, visible = true) {
  const onScreen = useOnShow(active);
  const store = onScreen ? source : inactiveWeather;
  const view = useSyncExternalStore(store.observe, store.getSnapshot, inactiveWeather.getSnapshot);
  useEffect(() => {
    if (onScreen && visible) return source.start();
  }, [onScreen, visible]);
  return { ...view, enable: store.enable, refresh: store.refresh, disable: source.disable };
}
