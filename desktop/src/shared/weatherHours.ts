export const HOUR = 3600000;
export type ForecastDay = { key: string; lowC: number; highC: number; code: number; chance: number | null };
type Sample = { temp: number; code: number; chance: number | null };

export function stationCalendar(timeZone: string) {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (ms: number) => {
    const { year, month, day } = Object.fromEntries(date.formatToParts(ms).map(p => [p.type, p.value]));
    return `${year}-${month}-${day}`;
  };
}

/** Bucket by civil date, including 23/25-hour days and non-whole-hour offsets. */
export function dailyForecast(hours: Map<number, Sample>, zone: string, now: number) {
  const date = stationCalendar(zone);
  const today = date(now);
  const buckets = new Map<string, Sample[]>();
  for (const [at, sample] of hours) {
    const key = date(at);
    if (key < today) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(sample);
  }
  const days: ForecastDay[] = [];
  for (const [key, bucket] of buckets) {
    if (key !== today && bucket.length < 18) continue;
    const temps = bucket.map(s => s.temp);
    const chances = bucket.flatMap(s => s.chance === null ? [] : [s.chance]);
    const counts = new Map<number, number>();
    for (const { code } of bucket) counts.set(code, (counts.get(code) ?? 0) + 1);
    // Surface a storm or wet spell even when the majority of the day is dry.
    const rank = (code: number) => (code >= 95 ? 100 : code >= 61 ? 50 : 0) + counts.get(code)!;
    const code = [...counts.keys()].sort((a, b) => rank(b) - rank(a))[0];
    days.push({ key, lowC: Math.min(...temps), highC: Math.max(...temps), code, chance: chances.length ? Math.max(...chances) : null });
  }
  return days;
}

export function within(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

export function brightSky(value: unknown, now: number, station: { id: string; zone: string }) {
  type Period = Record<string, unknown>;
  const data = value as { sources?: Period[]; weather?: Period[] } | null;
  if (!Array.isArray(data?.sources) || !Array.isArray(data?.weather)) return null;
  const sources = new Set(data.sources.filter(s => s?.wmo_station_id === station.id && typeof s.id === 'number').map(s => s.id));
  const start = Math.floor(now / HOUR) * HOUR;
  const hours = new Map<number, Sample>();
  let current: Period | undefined, observedAt = now - 1.5 * HOUR;
  const temps: number[] = [], chances: number[] = [];
  for (const h of data.weather) {
    if (!sources.has(h?.source_id) || typeof h.timestamp !== 'string') continue;
    const at = Date.parse(h.timestamp);
    if (!Number.isFinite(at) || at < start - 25 * HOUR || at > start + 170 * HOUR) continue;
    if (at > observedAt && at <= now) { current = h; observedAt = at; }
    const mm = h.precipitation ?? 0;
    if (hours.has(at) || !within(h.temperature, -100, 70) || !within(mm, 0, 1000)) continue;
    const clouds = h.cloud_cover;
    const code = h.condition === 'hail' ? 96 : h.condition === 'thunderstorm' ? 95 :
      h.condition === 'snow' ? (mm >= 4 ? 75 : mm >= 1 ? 73 : 71) : h.condition === 'sleet' ? 66 :
      h.condition === 'rain' ? (mm >= 7.5 ? 65 : mm >= 1 ? 63 : 61) : h.condition === 'fog' ? 45 :
      h.condition === 'dry' && within(clouds, 0, 100) ? (clouds >= 90 ? 3 : clouds >= 40 ? 2 : clouds >= 15 ? 1 : 0) : null;
    if (code === null) continue;
    const chance = within(h.precipitation_probability, 0, 100) ? h.precipitation_probability : null;
    hours.set(at, { code, temp: h.temperature, chance });
    if (at >= start && at < start + 24 * HOUR) temps.push(h.temperature);
    if (at > now && at <= now + 3 * HOUR && chance !== null) chances.push(chance);
  }
  const sample = hours.get(observedAt);
  if (!current || !sample || temps.length < 20) return null;
  const { wind_speed: windKmh, wind_direction: windDegrees, cloud_cover: cloudPct } = current;
  const precipMm = current.precipitation ?? 0, gustKmh = current.wind_gust_speed ?? windKmh;
  if (!within(windKmh, 0, 500) || !within(cloudPct, 0, 100) || !within(gustKmh, 0, 600) ||
      !within(windDegrees, 0, 360) || !within(precipMm, 0, 1000)) return null;
  return { provider: 'brightSky' as const, observedAt, tempC: sample.temp, highC: Math.max(...temps), lowC: Math.min(...temps),
    code: sample.code, windKmh, gustKmh, windDegrees, cloudPct, precipMm, precipChance: chances.length ? Math.max(...chances) : null,
    days: dailyForecast(hours, station.zone, now) };
}
