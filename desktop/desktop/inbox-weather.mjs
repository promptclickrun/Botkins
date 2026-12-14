import { readFileSync, writeFileSync } from "node:fs";

import stations from './weather-sites.json' with { type: 'json' };
export const WEATHER_URL = "https://api.brightsky.dev/weather";
export const NWS_ORIGIN = "https://api.weather.gov/";
const sites = new Set(stations.map(point => point.split(',').map(Number).join(',')));
const areas = new Set(('AK AL AR AS AZ CA CO CT DC DE FL GA GU HI IA ID IL IN KS KY LA MA MD ME MI MN MO MP MS MT ' +
  'NC ND NE NH NJ NM NV NY OH OK OR PA PR RI SC SD TN TX UT VA VI VT WA WI WV WY').split(' '));
const GRANT = "nws-brightsky-v1";
function approvedUrl(url) {
  if (url.startsWith(WEATHER_URL)) return stationQuery.test(url.slice(WEATHER_URL.length));
  if (!url.startsWith(NWS_ORIGIN)) return false;
  const path = url.slice(NWS_ORIGIN.length);
  if (path.startsWith('points/')) return sites.has(path.slice(7));
  if (/^gridpoints\/[A-Z]{3}\/\d{1,3},\d{1,3}$/.test(path)) return true;
  const region = /^alerts\/active\?area=([A-Z]{2}(?:,[A-Z]{2}){0,6})$/.exec(path);
  if (region) return region[1].split(',').every((code, i, list) => areas.has(code) && (!i || code > list[i - 1]));
  const zone = /^zones\/(?:forecast\/([A-Z]{2})Z|county\/([A-Z]{2})C)\d{3}$/.exec(path);
  return !!zone && areas.has(zone[1] ?? zone[2]);
}
const stationQuery = /^\?wmo_station_id=[A-Z0-9]{4,5}&date=\d{4}-\d\d-\d\dT\d\d:00Z&last_date=\d{4}-\d\d-\d\dT\d\d:00Z&units=dwd$/;

// Chromium 148 uses a hybrid provider on macOS. Don't let it fall back to Google's network
// location service. Linux Chromium only has that provider, regardless of the feature flag.
export function usePlatformLocation(commandLine) {
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  const current = commandLine.getSwitchValue("enable-features");
  const feature = "LocationProviderManager:LocationProviderManagerMode/PlatformOnly";
  commandLine.appendSwitch("enable-features", current ? `${current},${feature}` : feature);
}

// Only a permission word crosses this IPC boundary. Neither coordinates nor the forecast leave
// the renderer for the main process. A grant for this window never applies to its subframes.
export function inboxWeatherPermission({ main, htmlUrl, file, ask, platform = process.platform, portal }) {
  const linux = platform === "linux" && typeof portal === "function";
  const supported = linux || platform === "darwin" || platform === "win32";
  let lookup;
  let state = "idle";
  let revision = 0;
  try {
    if (supported && readFileSync(file, "utf8") === GRANT) state = "granted";
  } catch {} // First use or an unreadable permission: require explicit consent.

  function own(contents, revoking = false) {
    const win = main();
    return !!win && !win.isDestroyed() && (revoking || (win.isVisible() && !win.isMinimized())) &&
      contents === win.webContents && contents.getURL() === htmlUrl;
  }
  function document(contents, frame, revoking = false) {
    return own(contents, revoking) && frame === contents.mainFrame && frame?.url === htmlUrl;
  }
  async function permission(event, action) {
    // A withdrawal from our own document still counts if the window hid in transit.
    const revoking = action === "denied" || action === "disable";
    const here = () => document(event.sender, event.senderFrame, revoking);
    if (!here()) return "denied";
    if (!supported) return "unavailable";
    if (revoking) {
      revision++;
      lookup?.abort();
      state = action === "disable" ? "idle" : "denied";
      writeFileSync(file, "deny", { mode: 0o600 });
    } else if (action === "request" && state !== "granted") {
      const started = revision;
      const approved = await ask({
        message: "Use this computer’s location for Inbox weather?",
        detail: "While Inbox is visible, Botkins sends a public station’s coordinates to the US National Weather Service for forecasts and uses state codes and public zone IDs for warnings. Elsewhere or during an outage, Bright Sky receives a station ID. These requests reveal your approximate area. Your coordinates stay on this computer.",
        buttons: ["Allow", "Not now"], defaultId: 1, cancelId: 1,
      });
      if (!approved || !here() || started !== revision) return "denied";
      writeFileSync(file, GRANT, { mode: 0o600 });
      state = "granted";
    }
    return state;
  }
  return {
    permission,
    // Linux never falls through to Chromium's network-only geolocation provider.
    async area(event, cancel) {
      if (!linux || !document(event.sender, event.senderFrame, cancel === true)) return null;
      lookup?.abort();
      if (cancel || state !== "granted") return null;
      const controller = new AbortController();
      lookup = controller;
      try {
        const area = await portal({ signal: controller.signal, timeoutMs: 11000 });
        return !controller.signal.aborted && state === "granted" && document(event.sender, event.senderFrame) ? area : null;
      } finally {
        if (lookup === controller) lookup = undefined;
      }
    },
    allows: (contents, details) => !linux && state === "granted" && own(contents) && details?.isMainFrame === true && details.requestingUrl === htmlUrl,
    allowsForecast: (request) => state === "granted" && request.method === "GET" && request.resourceType === "xhr" &&
      approvedUrl(request.url) && document(request.webContents, request.frame),
  };
}
