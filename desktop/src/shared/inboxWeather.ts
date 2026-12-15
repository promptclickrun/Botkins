// The viewing device owns this data. Nothing here belongs in a snapshot, log or Link call.
import catalog from "./inboxWeatherStations.json" with { type: "json" };
import { brightSky, HOUR, within, type ForecastDay } from "./weatherHours.ts";
import { gridFor, nwsForecast, usStation } from "./nwsForecast.ts";
import { createWarningReader, alertAreas, type InboxAlert } from './inboxAlerts.ts';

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
const publicRequest = {
  method: "GET",
  credentials: "omit",
  referrerPolicy: "no-referrer",
  redirect: "error",
  cache: "no-store",
} as const;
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
    options: publicRequest,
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
type View = {
  weather: InboxWeather | null; alerts: readonly InboxAlert[];
  refreshing?: boolean;
  refreshLimited?: boolean;
  status: Exclude<WeatherAccess, "granted"> | "loading" | "ready" | "stale";
};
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
  return new Promise<Coordinates | "denied" | null>((resolve) => {
    let stop: Stop | undefined;
    let finished = false;
    function finish(result: Coordinates | "denied" | null) {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", cancel);
      stop?.();
      resolve(result);
    }
    const cancel = () => finish(null);
    signal.addEventListener("abort", cancel);
    Promise.resolve(device.watch(finish)).then((remove) => {
      if (finished) remove();
      else stop = remove;
    }, cancel);
  });
}

const idle: View = { weather: null, alerts: [], status: "idle" };
export const inactiveWeather = { observe: () => () => {}, getSnapshot: () => idle, enable: () => {}, refresh: () => {} };

/** One foreground source per viewing app. Never cache a device fix between visits. */
export function createInboxWeather(device: Device) {
  const listeners = new Set<() => void>();
  const watchers = new Set<symbol>();
  let unlisten: Stop | undefined;
  let view = idle;
  let cached: InboxWeather | null = null;
  let retryAt = 0;
  let alertsAt = Infinity;
  let zonesAt = 0;
  let warnings = createWarningReader();
  let region: { point: string; areas: string[]; until: number } | undefined;
  let feedRetryAt = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let manualAt = 0;
  let disabled = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let run: AbortController | undefined;
  let prompt: Promise<WeatherAccess> | undefined;
  let mapping: { point: string; grid: NonNullable<ReturnType<typeof gridFor>>; zones: unknown[]; expires: number } | undefined;

  function publish(next: View) {
    if (!next.alerts.length) clearTimeout(expiry);
    view = next;
    for (const notify of listeners) notify();
  }

  const visible = () => watchers.size > 0 && device.visible();
  function showAlerts(alerts: readonly InboxAlert[], staleAt = alertsAt + 30_000) {
    clearTimeout(expiry);
    const now = Date.now();
    const active = visible() && !disabled && now < staleAt ? alerts.filter(a => a.expires > now) : [];
    if (active.length) {
      const end = Math.min(staleAt, ...active.map(a => a.expires));
      expiry = setTimeout(() => showAlerts(active, staleAt), end - now);
    }
    if (active.length || view.alerts.length) publish({ ...view, alerts: active });
  }

  function stop() {
    clearTimeout(timer);
    run?.abort();
    run = undefined;
  }

  function blocked(status: Exclude<WeatherAccess, "granted">) {
    stop();
    cached = null;
    mapping = undefined;
    alertsAt = Infinity;
    region = undefined;
    warnings = createWarningReader();
    feedRetryAt = 0;
    retryAt = manualAt = failures = zonesAt = 0;
    publish({ ...idle, status });
  }

  function showWeather(loading = false) {
    const now = Date.now();
    if (cached && now - cached.observedAt >= MAX_AGE) cached = null;
    const age = cached ? now - cached.observedAt : 0;
    const stale = failures > 0 || age >= 60 * MINUTE;
    const expires = cached ? (stale ? MAX_AGE : 60 * MINUTE) - age : Infinity;
    const status = cached ? (stale ? "stale" : "ready") : loading ? "loading" : "unavailable";
    const refreshing = !!cached && loading;
    const refreshLimited = !!cached && manualAt > now;
    if (view.weather !== cached || view.status !== status || !!view.refreshing !== refreshing || !!view.refreshLimited !== refreshLimited) {
      publish({ weather: cached, alerts: view.alerts, status, ...(cached && { refreshing, refreshLimited }) });
    }
    return Math.min(Math.min(retryAt, alertsAt, refreshLimited ? manualAt : Infinity) - now, expires);
  }

  function schedule() {
    stop();
    if (!visible()) return publish(idle);
    const delay = showWeather();
    if (visible() && !disabled) timer = setTimeout(wake, Math.max(0, delay));
  }

  function backoff(throttled = false) {
    retryAt = Date.now() + Math.min(60, 5 * 2 ** failures++) * MINUTE;
    if (throttled) manualAt = retryAt;
  }

  async function forecast(request: Request, load: (url: string, timeout: number) => Promise<unknown>, allowed: () => Promise<boolean>) {
    if (request.us) {
      const { point, lat, lon } = request.us;
      const known = mapping?.point === point && mapping.expires > Date.now() ? mapping : undefined;
      const data = known ? null : await load(request.url, 4000) as { properties?: Record<string, unknown> } | null;
      const grid = known?.grid ?? gridFor(data);
      if (!await allowed()) return null;
      if (grid) {
        if (!known) mapping = { point, grid, zones: [data?.properties?.forecastZone, data?.properties?.county], expires: Date.now() + 24 * HOUR };
        const raw = await load(grid.url, 5000);
        if (!await allowed()) return null;
        const now = Date.now();
        const reading = nwsForecast(raw, now, grid);
        if (reading) return { ...reading, ...daylight({ lat, lon, id: point, zone: grid.zone }, now) };
        mapping = undefined;
      }
    }
    if (!request.fallback) return null;
    const raw = await load(request.fallback, 10000);
    return readWeather(raw, Date.now(), request);
  }

  async function refresh(ask: boolean, manual = false) {
    const { signal } = run = device.controller();
    const live = () => !signal.aborted && visible();
    let needForecast = false;
    function failed() {
      if (signal.aborted) return;
      if (needForecast) backoff();
      if (alertsAt <= Date.now()) alertsAt = Date.now() + MINUTE;
      showAlerts([]);
      schedule();
    }
    async function allowed() {
      if (!live()) return false;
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
      let throttled = false;
      let expires = 0;
      const load = async (url: string, timeout: number, kind: 'forecast' | 'feed' | 'zone' = 'forecast') => {
        if (!live()) return null;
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
            const response = await device.fetch(url, { ...publicRequest, signal: child.signal });
            if (!live() || child.signal.aborted) return null;
            if (response.status === 429) {
              if (kind === 'feed') alertsAt = feedRetryAt = Date.now() + 5 * MINUTE;
              else if (kind === 'zone') zonesAt = Date.now() + 5 * MINUTE;
              else throttled = true;
            }
            if (!response.ok) return null;
            const until = Date.parse(response.headers?.get('Expires') ?? '');
            if (kind === 'feed' && until < Date.now() - MINUTE) return null;
            if (kind === 'forecast') expires = until || 0;
            return response.json();
          };
          return await Promise.race([read(), stopped]);
        } catch { return null; }
        finally { clearTimeout(deadline); signal.removeEventListener('abort', cancel); }
      };
      needForecast = manual || Date.now() >= retryAt;
      const rematch = !!region && warnings.hasCandidates();
      if (!needForecast && !rematch && Date.now() < alertsAt) return schedule();
      showWeather(needForecast);
      if (!live()) return;

      const readZone = async (url: string) => {
        if (Date.now() < zonesAt || !await allowed()) return undefined;
        return load(url, 2500, 'zone');
      };
      const refreshFeed = async (areas: string[]) => {
        if (Date.now() < feedRetryAt) {
          alertsAt = feedRetryAt;
          return;
        }
        alertsAt = Date.now() + MINUTE;
        await warnings.refresh(areas, url => load(url, 5000, 'feed'), signal);
      };
      // Check for new warnings every minute using only the public station's region.
      // Recheck the station at least every 15 minutes, even during forecast backoff.
      let checkedFeed = false;
      if (!needForecast && region && Date.now() < region.until && !rematch) {
        clearTimeout(timer);
        timer = setTimeout(failed, 10_000);
        await refreshFeed(region.areas);
        if (!await allowed()) return;
        if (!warnings.hasCandidates()) {
          showAlerts([]);
          return schedule();
        }
        checkedFeed = true;
      }
      clearTimeout(timer);
      timer = setTimeout(failed, 12_000);
      const fix = await firstFix(device, signal);
      if (!live()) return;
      if (fix === "denied") return blocked("denied");
      if (!await allowed()) return;
      if (!fix) return failed();
      const request = weatherRequest(fix);
      if (!request) return failed();
      if (region && region.point !== request.us?.point && !failures) needForecast = true;
      clearTimeout(timer);
      timer = setTimeout(failed, request.us ? 23_000 : 12_000);
      // A warning can arrive while the forecast is loading or backing off.
      const updateWeather = async () => {
        if (!needForecast) return;
        retryAt = Date.now() + MINUTE; // Bound interrupted requests across rapid tab switches.
        const result = await forecast(request, load, allowed);
        if (!await allowed()) return;
        needForecast = false;
        if (!result) backoff(throttled);
        else {
          cached = result;
          failures = 0;
          manualAt = throttled ? Date.now() + 5 * MINUTE : 0;
          retryAt = Math.max(Date.now() + 15 * MINUTE, Math.min(result.observedAt + HOUR, expires));
        }
        showWeather(manual && !!result);
      };
      const updateWarnings = async () => {
        if (!request.us) {
          region = undefined;
          alertsAt = Infinity;
          return showAlerts([]);
        }
        const { point } = request.us;
        const areas = alertAreas(request.us);
        const changed = region?.areas.join(',') !== areas.join(',');
        region = { point, areas, until: Date.now() + 15 * MINUTE };
        const due = changed || manual || Date.now() >= alertsAt;
        // A simultaneous station lookup can lose permission before this request.
        if (due && await allowed()) await refreshFeed(areas);
        if (!live()) return;
        await warnings.match(areas, fix, due || checkedFeed ? readZone : null,
          async alerts => { if (await allowed() && live()) showAlerts(alerts); },
          () => mapping?.point === point ? mapping.zones : [], signal);
      };
      await Promise.all([updateWeather(), updateWarnings()]);
      if (live()) schedule();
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

  // A scrolled-away header can keep displaying the same public forecast without
  // keeping timers, location or HTTP alive. Revocation still clears its snapshot.
  function observe(notify: () => void) {
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
      if (!listeners.size) view = idle;
    };
  }

  function start() {
    const watcher = Symbol();
    watchers.add(watcher);
    if (watchers.size === 1) {
      unlisten = device.listen(wake);
      wake();
    }
    return () => {
      if (!watchers.delete(watcher) || watchers.size) return;
      unlisten?.();
      stop();
      clearTimeout(expiry);
      if (view.alerts.length || view.refreshing) publish({ ...view, refreshing: false, alerts: [] });
    };
  }

  function subscribe(notify: () => void) {
    const unsubscribe = observe(() => notify());
    const pause = start();
    return () => {
      unsubscribe();
      pause();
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

  function refreshNow() {
    // Refresh is never a permission request. A forecast already in progress covers the tap.
    if (disabled || !visible() || !view.weather || view.refreshing || prompt || Date.now() < manualAt) return;
    stop();
    publish({ ...view, refreshing: true });
    void refresh(false, true);
  }

  function disable() {
    disabled = true;
    blocked("idle");
    void device.disable().catch(() => { if (disabled) publish({ ...idle, status: "unavailable" }); });
  }
  function permissionChanged(granted = true) {
    disabled = !granted;
    if (!granted) blocked('idle');
    else if (!prompt) wake();
  }
  return { subscribe, observe, start, getSnapshot: () => view, enable, refresh: refreshNow, disable, permissionChanged };
}
