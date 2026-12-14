// The viewing device owns this data. Nothing here belongs in a snapshot, log or Link call.
import catalog from "./inboxWeatherStations.json" with { type: "json" };
import { brightSky, HOUR, within, type ForecastDay } from "./weatherHours.ts";
import { gridFor, nwsForecast, usStation } from "./nwsForecast.ts";

export type InboxWeather = {
  observedAt: number;
  tempC: number;
  highC: number;
  lowC: number;
  code: number;
  windKmh: number;
  gustKmh: number;
  windDegrees: number;
  cloudPct: number;
  precipMm: number;
  precipChance: number | null;
  sunrise: number | null;
  sunset: number | null;
  zone: string;
  provider: 'nws' | 'brightSky';
  days: ForecastDay[];
};

export const INBOX_WEATHER_CREDIT = {
  short: "DWD via Bright Sky · CC BY 4.0",
  label: "Adapted from Deutscher Wetterdienst via Bright Sky (CC BY 4.0)",
  url: catalog.license,
};
export const weatherCredit = (weather: InboxWeather | null) => weather?.provider === 'nws' ? {
  short: 'National Weather Service · NOAA',
  label: 'Forecast from the National Weather Service, NOAA', url: 'https://www.weather.gov/',
} : INBOX_WEATHER_CREDIT;
type Coordinates = { latitude: number; longitude: number };
type Station = { id: string; lat: number; lon: number; zone: string };
const MINUTE = 60_000;
const MAX_AGE = 90 * MINUTE;
const RAD = Math.PI / 180;

// Search the public station index locally. Never send a device fix, even rounded, in a URL.
// The catalog groups (WMO station ID, latitude minutes, longitude minutes) by IANA time zone.
function nearestStation(lat: number, lon: number) {
  let nearest: Station | null = null;
  let best = Math.sin(80 / (2 * 6371)) ** 2; // Don't show conditions from beyond 80 km.
  const cos = Math.cos(lat * RAD);
  for (const line of catalog.lines) {
    const cells = line.split(" ");
    for (let i = 1; i < cells.length; i += 3) {
      const y = Number(cells[i + 1]) / 60;
      if (Math.abs(y - lat) > 1) continue;
      const x = Number(cells[i + 2]) / 60;
      const distance = Math.sin((y - lat) * RAD / 2) ** 2 + cos * Math.cos(y * RAD) * Math.sin((x - lon) * RAD / 2) ** 2;
      if (distance < best) {
        nearest = { id: cells[i], lat: y, lon: x, zone: cells[0] };
        best = distance;
      }
    }
  }
  return nearest;
}

export function weatherRequest({ latitude, longitude }: Coordinates, now = Date.now()) {
  if (!within(latitude, -90, 90) || !within(longitude, -180, 180)) return null;
  const station = nearestStation(Number(latitude.toFixed(1)), Number(longitude.toFixed(1)));
  const us = usStation(latitude, longitude);
  if (!station && !us) return null;
  const hour = (offset: number) => new Date(now + offset * HOUR).toISOString().slice(0, 13) + ':00Z';
  const fallback = station ? `https://api.brightsky.dev/weather?wmo_station_id=${station.id}&date=${hour(-25)}&last_date=${hour(169)}&units=dwd` : null;
  return {
    station, us, fallback,
    url: us ? `https://api.weather.gov/points/${us.point}` : fallback!,
    options: {
      method: "GET",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      cache: "no-store",
    },
  } as const;
}

// Approximate sunrise and sunset at the station, on its local date. The equation of time
// and solar declination use NOAA's fractional-year approximation. No second location service.
function daylight({ lat, lon, zone }: Station, now: number) {
  const missing = { sunrise: null, sunset: null };
  try {
    const calendar = new Intl.DateTimeFormat("en", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" });
    const localDate = (at: number) => {
      const parts = calendar.formatToParts(at);
      const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, Number(value)]));
      return Date.UTC(year, month - 1, day);
    };
    const start = localDate(now);
    const year = new Date(start).getUTCFullYear();
    const jan = Date.UTC(year, 0, 1);
    const angle = 2 * Math.PI * (start - jan) / (Date.UTC(year + 1, 0, 1) - jan);
    const { cos, sin } = Math;
    const equation = 229.18 * (0.000075 + 0.001868 * cos(angle) - 0.032077 * sin(angle) - 0.014615 * cos(2 * angle) - 0.040849 * sin(2 * angle));
    const declination = 0.006918 - 0.399912 * cos(angle) + 0.070257 * sin(angle) - 0.006758 * cos(2 * angle) +
      0.000907 * sin(2 * angle) - 0.002697 * cos(3 * angle) + 0.00148 * sin(3 * angle);
    const halfDay = Math.acos((cos(90.833 * RAD) - sin(lat * RAD) * sin(declination)) / (cos(lat * RAD) * cos(declination))) / RAD * 4 * MINUTE;
    if (!Number.isFinite(halfDay)) return missing; // Polar night or midnight sun.
    const transit = start + (720 - 4 * lon - equation) * MINUTE;
    // Civil dates can be a day ahead of longitude on the far side of the date line.
    const noon = transit + (start - localDate(transit));
    return { sunrise: Math.round(noon - halfDay), sunset: Math.round(noon + halfDay) };
  } catch {
    return missing;
  }
}

export function readWeather(value: unknown, now: number, { station }: Request): InboxWeather | null {
  if (!station) return null;
  const data = brightSky(value, now, station);
  return data && { ...data, ...daylight(station, now), zone: station.zone };
}

export type WeatherAccess = "idle" | "granted" | "denied" | "unavailable";
type View = { weather: InboxWeather | null; status: Exclude<WeatherAccess, "granted"> | "loading" | "ready" | "stale" };
type Request = NonNullable<ReturnType<typeof weatherRequest>>;
type Stop = () => void;
type Device = {
  visible(): boolean;
  listen(wake: () => void): Stop;
  permission(ask: boolean, visible: () => boolean): Promise<WeatherAccess>;
  disable(): Promise<unknown>;
  watch(report: (fix: Coordinates | "denied" | null) => void): Stop | Promise<Stop>;
  controller(): AbortController;
  fetch(url: string, options: Request["options"] & { signal: AbortSignal }): Promise<{
    ok: boolean; status: number; headers?: { get(key: string): string | null }; json(): Promise<unknown>;
  }>;
};

// A one-shot watch can be cancelled, unlike getCurrentPosition. Expo can deliver the first
// reading or the screen can close before its asynchronous subscription is returned.
function firstFix(device: Device, signal: AbortSignal) {
  return new Promise<Request | "denied" | null>((resolve) => {
    let stop: Stop | undefined;
    let finished = false;
    function finish(result: Request | "denied" | null) {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", cancel);
      stop?.();
      resolve(result);
    }
    const cancel = () => finish(null);
    signal.addEventListener("abort", cancel);
    Promise.resolve(device.watch((fix) => finish(fix && fix !== "denied" ? weatherRequest(fix) : fix))).then((remove) => {
      if (finished) remove();
      else stop = remove;
    }, cancel);
  });
}

const idle: View = { weather: null, status: "idle" };
export const inactiveWeather = { subscribe: () => () => {}, getSnapshot: () => idle, enable: () => {} };

/** One foreground source per viewing app. Keep only normalized conditions in memory between visits. */
export function createInboxWeather(device: Device) {
  const listeners = new Set<() => void>();
  let unlisten: Stop | undefined;
  let view = idle;
  let cached: InboxWeather | null = null;
  let retryAt = 0;
  let manualAt = 0;
  let disabled = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let run: AbortController | undefined;
  let prompt: Promise<WeatherAccess> | undefined;
  let mapping: { point: string; grid: NonNullable<ReturnType<typeof gridFor>>; expires: number } | undefined;

  function publish(next: View) {
    view = next;
    for (const notify of listeners) notify();
  }

  const visible = () => listeners.size > 0 && device.visible();
  function stop() {
    clearTimeout(timer);
    run?.abort();
    run = undefined;
  }

  function blocked(status: Exclude<WeatherAccess, "granted">) {
    stop();
    cached = null;
    mapping = undefined;
    retryAt = manualAt = failures = 0;
    publish({ status, weather: null });
  }

  function showCache() {
    stop();
    if (!visible()) return publish(idle);
    const now = Date.now();
    if (cached && now - cached.observedAt >= MAX_AGE) cached = null;
    const age = cached ? now - cached.observedAt : 0;
    const stale = failures > 0 || age >= 60 * MINUTE;
    const expires = cached ? (stale ? MAX_AGE : 60 * MINUTE) - age : Infinity;
    timer = setTimeout(wake, Math.min(retryAt - now, expires));
    publish({ weather: cached, status: cached ? (stale ? "stale" : "ready") : "unavailable" });
  }

  function failed(throttled = false) {
    retryAt = Date.now() + Math.min(60, 5 * 2 ** failures++) * MINUTE;
    if (throttled) manualAt = retryAt;
    showCache();
  }

  async function refresh(ask: boolean) {
    const { signal } = run = device.controller();
    const live = () => !signal.aborted && visible();
    async function allowed() {
      const access = await device.permission(false, visible).catch(() => "unavailable" as const);
      if (!live()) return false;
      if (access === "granted") return true;
      blocked(access);
      return false;
    }
    try {
      // A system permission sheet can temporarily make the app inactive. On return, join that
      // decision instead of opening a second prompt or assuming the old permission is still good.
      if (ask && !prompt) prompt = device.permission(true, visible).finally(() => { prompt = undefined; });
      if (prompt) {
        const answer = await prompt.catch(() => "unavailable" as const);
        if (!live()) return;
        if (answer !== "granted") return blocked(answer);
      }
      timer = setTimeout(() => blocked("unavailable"), 10_000);
      if (!await allowed()) return;
      if (Date.now() < retryAt) return showCache();
      if (cached && Date.now() - cached.observedAt >= MAX_AGE) cached = null;
      publish({ weather: cached, status: cached ? "stale" : "loading" });
      clearTimeout(timer);
      timer = setTimeout(failed, 12_000);
      const request = await firstFix(device, signal);
      if (!live()) return;
      if (request === "denied") return blocked("denied");
      if (!await allowed()) return;
      if (!request) return failed();
      clearTimeout(timer);
      timer = setTimeout(failed, request.us ? 23_000 : 12_000);
      retryAt = Date.now() + MINUTE; // Bound interrupted requests across rapid tab switches.
      let throttled = false;
      let expires = 0;
      const load = async (url: string, timeout: number) => {
        const child = device.controller();
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const stopped = new Promise<null>(resolve => {
          child.signal.addEventListener('abort', () => resolve(null), { once: true });
        });
        const cancel = () => child.abort();
        signal.addEventListener('abort', cancel);
        try {
          deadline = setTimeout(cancel, timeout);
          const read = async () => {
            const response = await device.fetch(url, { ...request.options, signal: child.signal });
            if (!live() || child.signal.aborted) return null;
            if (response.status === 429) throttled = true;
            if (!response.ok) return null;
            expires = Date.parse(response.headers?.get('Expires') ?? '') || 0;
            return response.json();
          };
          return await Promise.race([read(), stopped]);
        } catch { return null; }
        finally { clearTimeout(deadline); signal.removeEventListener('abort', cancel); }
      };
      let result: InboxWeather | null = null;
      if (request.us) {
        const { point, lat, lon } = request.us;
        const grid = mapping?.point === point && mapping.expires > Date.now() ? mapping.grid : gridFor(await load(request.url, 4000));
        if (!live() || !await allowed()) return;
        if (grid) {
          if (grid !== mapping?.grid) mapping = { point, grid, expires: Date.now() + 24 * HOUR };
          const raw = await load(grid.url, 5000);
          if (!live()) return;
          const now = Date.now();
          const reading = nwsForecast(raw, now, grid);
          if (reading) result = { ...reading, ...daylight({ lat, lon, id: point, zone: grid.zone }, now) };
          else mapping = undefined;
        }
      }
      if (!result && request.fallback) {
        if (request.us && (!live() || !await allowed())) return;
        const raw = await load(request.fallback, 10000);
        if (!live()) return;
        result = readWeather(raw, Date.now(), request);
      }
      if (!live() || !await allowed()) return;
      if (!result) return failed(throttled);
      cached = result;
      manualAt = failures = 0;
      retryAt = Math.max(Date.now() + 15 * MINUTE, Math.min(result.observedAt + HOUR, expires));
      showCache();
    } catch {
      // Native and network errors may contain location data. Never pass one to UI or telemetry.
      if (live() && await allowed()) failed();
    } finally {
      // Visibility can change before its event is delivered. Don't abandon an armed timeout.
      if (run?.signal === signal) {
        stop();
        if (!visible()) publish(idle);
      }
    }
  }

  function wake() {
    stop();
    if (!disabled && visible()) void refresh(false);
    else publish(idle);
  }

  function subscribe(notify: () => void) {
    listeners.add(notify);
    if (listeners.size === 1) {
      unlisten = device.listen(wake);
      wake();
    }
    return () => {
      if (!listeners.delete(notify) || listeners.size) return;
      unlisten?.();
      stop();
      view = idle;
    };
  }

  function enable() {
    // A focus event can begin a passive permission check immediately before the click.
    if (!visible() || prompt || (run && (view.status === "loading" || view.status === "stale"))) return;
    disabled = false;
    if (failures && Date.now() >= manualAt) {
      retryAt = 0;
      manualAt = Date.now() + MINUTE;
    }
    stop();
    void refresh(true);
  }

  function disable() {
    disabled = true;
    blocked("idle");
    void device.disable().catch(() => { if (disabled) publish({ status: "unavailable", weather: null }); });
  }
  function permissionChanged(granted = true) {
    disabled = !granted;
    if (!granted) blocked('idle');
    else if (!prompt) wake();
  }
  return { subscribe, getSnapshot: () => view, enable, disable, permissionChanged };
}
