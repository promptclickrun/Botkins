import { useSyncExternalStore } from "react";
import { createInboxWeather, inactiveWeather } from "./shared/inboxWeather";

export { INBOX_WEATHER_CREDIT, type InboxWeather } from "./shared/inboxWeather";

const source = createInboxWeather({
  visible: () => window.top === window && !document.hidden && document.hasFocus(),
  listen(wake) {
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("blur", wake);
    let listening = true;
    let permission: PermissionStatus | undefined;
    void navigator.permissions?.query({ name: "geolocation" }).then((status) => {
      if (!listening) return;
      permission = status;
      status.addEventListener("change", wake);
    }).catch(() => {});
    return () => {
      listening = false;
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("blur", wake);
      permission?.removeEventListener("change", wake);
    };
  },
  async permission(ask) {
    if (!window.botkins?.inboxWeatherPermission || (!navigator.geolocation && !navigator.platform.startsWith("Linux"))) return "unavailable";
    // Electron's default permission answer isn't consent. Only the app window's native dialog is.
    return window.botkins.inboxWeatherPermission(ask && navigator.userActivation.isActive ? "request" : "check");
  },
  disable: async () => window.botkins.inboxWeatherPermission("disable"),
  watch(report) {
    if (navigator.platform.startsWith("Linux")) {
      let done = false;
      void window.botkins.inboxWeatherArea().then(area => {
        if (!done) { done = true; report(area); }
      }).catch(() => { if (!done) report(null); });
      return () => {
        if (!done) void window.botkins.inboxWeatherArea(true).catch(() => {});
        done = true;
      };
    }
    const id = navigator.geolocation.watchPosition(
      ({ coords }) => report(coords),
      (error) => {
        if (error.code !== error.PERMISSION_DENIED) return report(null);
        void window.botkins.inboxWeatherPermission("denied").catch(() => {});
        report("denied");
      },
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 60_000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  },
  controller: () => new AbortController(),
  fetch: (url, options) => fetch(url, options),
});

// Inbox owns the subscription until it unmounts. The source handles window focus and visibility.
export function useInboxWeather() {
  const view = useSyncExternalStore(source.subscribe, source.getSnapshot, inactiveWeather.getSnapshot);
  return { ...view, enable: source.enable, refresh: source.refresh, disable: source.disable };
}
