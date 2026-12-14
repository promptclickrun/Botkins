// One daylight clock for the Inbox artwork, greeting and date. The app theme never sets the hour.
import { detectClientTimeZone, normalizeIanaTimeZone } from './timezones';
import type { InboxAlert } from './inboxAlerts';

export type CoastFrame = {
  sky: [string, string, string]; water: string; ridge: string; shore: string; light: string;
  sunX: number; sunY: number; daylight: number; stars: number;
  cloud: number; fog: number; rain: number; snow: number; hail: number;
  storm: number; wind: number; direction: number;
  hazard?: 'tornado' | 'hurricane' | 'flood';
};

type Conditions = {
  zone: string; sunrise: number | null; sunset: number | null;
  code: number; cloudPct: number; precipMm: number; windKmh: number; gustKmh: number; windDegrees: number;
};

// WMO weather interpretations. A forecast probability is not evidence that it's raining now.
export const descriptions: Record<number, string> = {
  0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Freezing fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Heavy freezing rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Light showers',
  81: 'Showers', 82: 'Heavy showers', 85: 'Snow showers', 86: 'Heavy snow showers',
  95: 'Thunderstorms', 96: 'Thunderstorms with hail', 99: 'Thunderstorms with heavy hail',
};

const clamp = (n: number) => Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
const lerp = (a: number, b: number, t: number) => a + (b - a) * clamp(t);

function blend(a: string, b: string, t: number) {
  let result = '#';
  for (let i = 1; i < 7; i += 2) {
    const channel = (c: string) => parseInt(c.slice(i, i + 2), 16);
    result += Math.round(lerp(channel(a), channel(b), t)).toString(16).padStart(2, '0');
  }
  return result;
}

// Zenith, middle sky, horizon, water, distant ridge, near shore, reflected light.
const night = ['#101936','#29335d','#605c88','#253b5d','#303556','#101d35','#e6ebff'];
const dawn = ['#747fbe','#e2a1ac','#ffd28b','#927e9f','#68567c','#283454','#ffedbc'];
const morning = ['#82bce2','#f7c1aa','#ffdf98','#80afc3','#986e81','#273f55','#fff9ce'];
const noon = ['#539ed9','#9dd5ee','#fff2cb','#53a6be','#6695a8','#24485b','#fffceb'];
const evening = ['#809ed3','#fba482','#ffd077','#a28393','#805877','#393558','#fff1ba'];
const sunset = ['#4c538c','#c2719b','#ff9c64','#74597e','#4f4167','#202846','#ffdc91'];
const dusk = ['#191e47','#594e86','#bc7896','#3e4a72','#39345c','#141f39','#ffe8be'];

function atmosphere(weather: Conditions | null | undefined, alerts: readonly InboxAlert[]) {
  const events = alerts.map(a => a.event.toLowerCase());
  const hazard: CoastFrame['hazard'] = events.includes('tornado warning') ? 'tornado' :
    events.includes('hurricane warning') || events.includes('tropical storm warning') ? 'hurricane' :
    events.some(event => event.endsWith('flood warning') || event === 'storm surge warning') ? 'flood' : undefined;
  const cyclone = hazard === 'hurricane';
  const violent = cyclone || hazard === 'tornado' || events.includes('severe thunderstorm warning');
  const code = weather?.code ?? -1;
  const storm = violent || code === 99 ? 1 : code === 96 ? 0.88 : code === 95 ? 0.72 : 0;
  const downpour = [65,67,75,82,86,99].includes(code);
  const moderate = [55,57,63,73,81,95,96].includes(code);
  const amount = Math.max(downpour ? 0.9 : moderate ? 0.55 : 0.22, clamp((weather?.precipMm ?? 0) / 6));
  const rain = cyclone ? 1 : storm || [51,53,55,56,57,61,63,65,66,67,80,81,82].includes(code) ? amount : 0;
  const snow = [71,73,75,77,85,86].includes(code) ? amount : 0;
  const fog = code === 45 || code === 48 ? 0.85 : 0;
  const cloud = Math.max(clamp((weather?.cloudPct ?? 0) / 100), code === 3 || storm ? 1 : rain || snow ? 0.72 : 0);
  const speed = Math.max(weather?.windKmh ?? 0, (weather?.gustKmh ?? 0) * 0.65, violent ? 70 : events.includes('high wind warning') ? 55 : 0);
  const direction = weather?.windDegrees;
  return {
    hazard, cloud, fog, rain, snow, storm, hail: code === 99 ? 1 : code === 96 ? 0.55 : 0,
    wind: clamp(speed / 70), direction: direction && Number.isFinite(direction) ? ((direction % 360) + 360) % 360 : 0,
  };
}

function clock(timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  });
  return (at: number) => {
    const p = Object.fromEntries(fmt.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
    return { date: p.year * 10000 + p.month * 100 + p.day, minute: (p.hour % 24) * 60 + p.minute + p.second / 60 };
  };
}

// Honor the chosen clock while travelling. Never transpose a distant location's absolute
// sunrise to the middle of that clock's night. A missing forecast still gets a full day.
function solarWindow(now: number, zone: string, weather?: Conditions | null) {
  const local = clock(zone);
  const { date, minute } = local(now);
  const fallback = { minute, rise: 360, set: 1080 };
  if (!weather || weather.sunrise == null || weather.sunset == null ||
      !Number.isFinite(weather.sunrise) || !Number.isFinite(weather.sunset) ||
      Math.abs(now - weather.sunrise) > 86400000 || Math.abs(now - weather.sunset) > 86400000) return fallback;
  const place = normalizeIanaTimeZone(weather.zone);
  if (!place) return fallback;
  const there = clock(place)(now);
  if (there.date !== date || there.minute !== minute) return fallback;
  const rise = local(weather.sunrise), set = local(weather.sunset);
  if (rise.date !== date || set.date !== date || set.minute <= rise.minute) return fallback;
  return { minute, rise: rise.minute, set: set.minute };
}

export function inboxSky(now: number, preferred?: string | null, weather?: Conditions | null, alerts: readonly InboxAlert[] = []) {
  const zone = normalizeIanaTimeZone(preferred) ?? detectClientTimeZone() ?? 'UTC';
  const { minute, rise, set } = solarWindow(now, zone, weather);
  const span = set - rise;
  const phase = clamp((minute - rise) / span);
  const twilight = Math.min(70, rise, 1440 - set);
  const stops: [number, string[]][] = [
    [rise - twilight, night], [rise, dawn], [rise + span * 0.18, morning],
    [rise + span * 0.5, noon], [set - span * 0.16, evening], [set, sunset],
    [set + twilight * 0.5, dusk], [set + twilight, night],
  ];
  const divider = stops.findIndex(([at]) => at > minute);
  const [start, a] = stops[divider - 1] ?? stops[0];
  const [end, b] = stops[divider] ?? stops[0];
  const t = end === start ? 0 : (minute - start) / (end - start);
  const daylight = clamp(0.5 + Math.min(minute - rise, set - minute) / Math.max(1, twilight * 1.5));
  const air = atmosphere(weather, alerts);
  const haze = Math.max(air.cloud * 0.55, air.fog, air.storm * 0.92);
  const shade = blend('#18253a', air.storm ? '#56647c' : '#c7d1d9', daylight);
  const color = (index: number, weight = 1) => blend(blend(a[index], b[index], t), shade, haze * weight);
  const frame: CoastFrame = {
    sky: [color(0), color(1), color(2, 0.86)], water: color(3, 0.65), ridge: color(4, 0.7),
    shore: color(5, 0.25), light: color(6, 0.5), daylight,
    // The disk travels behind the ridge, rather than jumping from east to west at midnight.
    sunX: 0.55 + (minute >= rise && minute <= set ? phase :
      1 - ((minute - set + 1440) % 1440) / (1440 - span)) * 0.32,
    sunY: 1 - 0.73 * Math.sin(Math.PI * phase) + clamp(Math.max(rise - minute, minute - set) / 48) * 0.32,
    stars: (1 - daylight) * (1 - air.cloud) * (1 - air.fog), ...air,
  };
  const label = descriptions[weather?.code ?? -1];
  return {
    zone, frame,
    greeting: minute < 300 || minute >= 1080 ? 'Good evening' : minute < 720 ? 'Good morning' : 'Good afternoon',
    date: new Intl.DateTimeFormat(undefined, { timeZone: zone, weekday: 'long', month: 'long', day: 'numeric' }).format(now),
    conditions: !weather ? '' : weather.code === 0 && daylight > 0.8 ? 'Sunny' : label ?? '',
  };
}

export function inboxForecast(data: { tempC: number; highC: number; lowC: number; precipChance: number | null },
                              locale = Intl.DateTimeFormat().resolvedOptions().locale) {
  // The temperature unit is a display preference, independent of the weather station's country.
  const fahrenheit = /-(US|BS|BZ|KY|PW)(-|$)/i.test(locale);
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 0, signDisplay: 'auto' });
  const temperature = (c: number) => number.format(Math.round(fahrenheit ? c * 1.8 + 32 : c) || 0) + '°';
  const range = `H ${temperature(data.highC)}  L ${temperature(data.lowC)}`;
  const chance = data.precipChance === null || data.precipChance < 10 ? '' : `${number.format(data.precipChance)}% chance of precipitation`;
  return { temperature: temperature(data.tempC) + (fahrenheit ? 'F' : 'C'), range, chance, low: temperature(data.lowC), high: temperature(data.highC) };
}

// Returning to the header within the same clock tick should not crossfade the entire sky.
export function inboxClock() {
  return Math.floor(Date.now() / 30_000) * 30_000;
}

export function inboxHeader(now: number, zone: string | null | undefined, name: string | undefined,
                            reading: (Conditions & Parameters<typeof inboxForecast>[0] & { observedAt: number }) | null,
                            status: string, alerts: readonly InboxAlert[] = []) {
  const stale = status === 'stale';
  const data = stale || status === 'ready' ? reading : null;
  const sky = inboxSky(now, zone, stale ? null : data, alerts);
  const warning = alerts.length ? alerts[0].event + (alerts.length > 1 ? ` +${alerts.length - 1}` : '') : null;
  const warnings = alerts.map(alert => ({ ...alert, until: new Date(alert.expires).toLocaleString(undefined,
    { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) }));
  const first = name?.trim().split(/\s+/)[0];
  const forecast = data && inboxForecast(data);
  const updated = data && new Intl.DateTimeFormat(undefined, { timeZone: sky.zone, hour: 'numeric', minute: '2-digit' }).format(data.observedAt);
  const prompt = status === 'loading' ? 'Checking weather…' : status === 'denied' ? 'Location off' :
    status === 'unavailable' ? 'Weather unavailable' : 'Local weather';
  const description = data && forecast ? [forecast.temperature, stale ? 'Last known' : sky.conditions, forecast.range].filter(Boolean).join('  ·  ') : prompt;
  const details = !data ? 'In the US, the National Weather Service receives a nearby station’s coordinates and regional alert requests. Elsewhere or during an outage, Bright Sky receives a station ID. Both reveal your approximate area. Your device checks which warnings apply locally.' :
    [stale ? 'Last known conditions' : 'Local weather', `as of ${updated}. High and low for the next 24 hours.`, !stale && forecast?.chance && `${forecast.chance} in the next three hours.`].filter(Boolean).join(' ');
  return { ...sky, warning, warnings, title: first && !first.includes('@') ? `${sky.greeting}, ${first}` : sky.greeting, description, details,
    action: status === 'loading' || (data && !stale) ? null : status === 'idle' ? 'Use my location' : 'Try again' };
}
