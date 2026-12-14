import sites from './inboxUsStations.json' with { type: 'json' };
import { dailyForecast, HOUR, within } from './weatherHours.ts';

// Decide the country locally, independent of device language, selected clock and
// nearest international station. The public site is the only point sent to NWS.
function inUS(lat: number, lon: number) {
  if (lat < -15 || lat > 72 || (lon > -64 && lon < 144)) return false;
  const x = lon * 1000, y = lat * 1000;
  let inside = false;
  for (const ring of sites.rings) {
    let a = 0, b = 0, first = true;
    for (const line of ring) for (const point of line.split(' ')) {
      const sep = point.indexOf(',');
      const c = Number(point.slice(0, sep)), d = Number(point.slice(sep + 1));
      if (!first && (b > y) !== (d > y) && x < a + (c - a) * (y - b) / (d - b)) inside = !inside;
      first = false;
      a = c; b = d;
    }
  }
  return inside;
}

export function usStation(lat: number, lon: number) {
  if (!inUS(lat, lon)) return null;
  const radians = Math.PI / 180;
  const cos = Math.cos(lat * radians);
  let best = Math.sin(80 / (2 * 6371)) ** 2;
  let site = null;
  for (const point of sites.us) {
    const [y, x] = point.split(',').map(Number);
    if (Math.abs(y - lat) > 1) continue;
    const distance = Math.sin((y - lat) * radians / 2) ** 2 + cos * Math.cos(y * radians) * Math.sin((x - lon) * radians / 2) ** 2;
    if (distance < best) { best = distance; site = { point: `${y},${x}`, lat: y, lon: x }; }
  }
  return site;
}

function gridNumber(value: unknown) {
  const n = typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : value;
  return within(n, 0, 999) && Number.isInteger(n) ? n : null;
}

export function gridFor(payload: unknown) {
  const p = (payload as { properties?: Record<string, unknown> })?.properties;
  const x = gridNumber(p?.gridX), y = gridNumber(p?.gridY);
  if (!p || typeof p.gridId !== 'string' || !/^[A-Z]{3}$/.test(p.gridId) ||
      x === null || y === null || typeof p.timeZone !== 'string') return null;
  try { new Intl.DateTimeFormat('en', { timeZone: p.timeZone }); } catch { return null; }
  // Reconstruct the fixed-origin URL. Never follow URLs supplied by the point response.
  return { url: `https://api.weather.gov/gridpoints/${p.gridId}/${x},${y}`, zone: p.timeZone, office: p.gridId, x, y };
}

type Grid = NonNullable<ReturnType<typeof gridFor>>;
type Field = { uom?: string; values?: { validTime: string; value: unknown }[] };

// Raw grid intervals are run-length encoded in UTC. A single value may cover
// several hours or span local midnight. Keep nulls missing, never coerce to 0.
function expand(field: Field | undefined, start: number, unit?: string) {
  const hours = new Map<number, unknown>();
  if (!Array.isArray(field?.values) || (unit && field.uom !== `wmoUnit:${unit}`)) return hours;
  for (const period of field.values) {
    if (typeof period?.validTime !== 'string' || period.value == null) continue;
    const [iso, duration] = period.validTime.split('/');
    const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?)?$/.exec(duration);
    if (!match) continue;
    const at = Date.parse(iso);
    const durationHours = Number(match[1] || 0) * 24 + Number(match[2] || 0);
    if (!durationHours || !Number.isFinite(durationHours)) continue;
    const end = Math.min(at + durationHours * HOUR, start + 170 * HOUR);
    // QPF is an accumulation over the whole interval, not an hourly rate.
    const value = unit === 'mm' && typeof period.value === 'number' ? period.value / durationHours : period.value;
    for (let t = Math.max(start - 25 * HOUR, at); t < end; t += HOUR) hours.set(t, value);
  }
  return hours;
}

function weatherCode(conditions: unknown, clouds: number) {
  let code = clouds >= 90 ? 3 : clouds >= 40 ? 2 : clouds >= 15 ? 1 : 0;
  if (Array.isArray(conditions)) for (const event of conditions) {
    const name = event?.weather;
    if (typeof name !== 'string') continue;
    const intensity = event.intensity === 'heavy' ? 2 : ['light', 'very_light'].includes(event.intensity) ? -2 : 0;
    if (name.includes('thunder')) code = Math.max(code, 95);
    else if (name.includes('hail')) code = 96;
    else if (name.includes('snow')) code = Math.max(code, 73 + intensity);
    else if (name.includes('freezing') || name === 'ice_pellets') code = Math.max(code, 66);
    else if (name === 'drizzle') code = Math.max(code, 53 + intensity);
    else if (name.includes('rain')) code = Math.max(code, 63 + intensity);
    else if (name.includes('fog')) code = Math.max(code, 45);
  }
  return code;
}

export function nwsForecast(payload: unknown, now: number, grid: Grid) {
  const data = (payload as { properties?: Record<string, unknown> })?.properties;
  if (!data || data.gridId !== grid.office || gridNumber(data.gridX) !== grid.x || gridNumber(data.gridY) !== grid.y) return null;
  const start = Math.floor(now / HOUR) * HOUR;
  const field = (name: string, unit?: string) => expand(data[name] as Field, start, unit);
  const temps = field('temperature', 'degC'), clouds = field('skyCover', 'percent');
  const chance = field('probabilityOfPrecipitation', 'percent'), conditions = field('weather');
  const windKmh = field('windSpeed', 'km_h-1').get(start), gustKmh = field('windGust', 'km_h-1').get(start) ?? windKmh;
  const windDegrees = field('windDirection', 'degree_(angle)').get(start), cloudPct = clouds.get(start);
  if (!within(windKmh, 0, 500) || !within(gustKmh, 0, 600) || !within(windDegrees, 0, 360) || !within(cloudPct, 0, 100)) return null;
  const hours = new Map<number, { temp: number; code: number; chance: number | null }>();
  const next: number[] = [], chances: number[] = [];
  for (const [at, temp] of temps) {
    const cloud = clouds.get(at), p = chance.get(at);
    if (!within(temp, -100, 70) || !within(cloud, 0, 100)) continue;
    hours.set(at, { temp, code: weatherCode(conditions.get(at), cloud), chance: within(p, 0, 100) ? p : null });
    if (at >= start && at < start + 24 * HOUR) next.push(temp);
    if (at >= start && at < start + 3 * HOUR && within(p, 0, 100)) chances.push(p);
  }
  const current = hours.get(start);
  if (!current || next.length < 20) return null;
  const rate = field('quantitativePrecipitation', 'mm').get(start);
  return { provider: 'nws' as const, observedAt: start, tempC: current.temp, code: current.code, windKmh, gustKmh,
    windDegrees, cloudPct, precipMm: within(rate, 0, 500) ? rate : 0, precipChance: chances.length ? Math.max(...chances) : null,
    highC: Math.max(...next), lowC: Math.min(...next), zone: grid.zone, days: dailyForecast(hours, grid.zone, now) };
}
