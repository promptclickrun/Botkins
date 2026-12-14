import { descriptions, inboxForecast } from './inboxSky';
import { stationCalendar } from './weatherHours';
import type { InboxWeather } from './inboxWeather';

function icon(code: number): 'sun' | 'partly' | 'cloud' | 'fog' | 'rain' | 'snow' | 'storm' {
  if (code >= 95) return 'storm';
  if (code >= 71) return 'snow';
  if (code >= 61) return 'rain';
  if (code === 45) return 'fog';
  return code === 3 ? 'cloud' : code === 2 ? 'partly' : 'sun';
}

/** Use calendar dates, not 24-hour strides through local time. Every bar uses the same scale. */
export function weekView(weather: InboxWeather | null, now: number, locale = Intl.DateTimeFormat().resolvedOptions().locale) {
  if (!weather) return null;
  const date = stationCalendar(weather.zone);
  const today = date(now);
  const first = Date.parse(`${today}T00:00:00Z`);
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: weather.zone });
  const keys = Array.from({ length: 7 }, (_, i) => new Date(first + i * 86400000).toISOString().slice(0, 10));
  const week = (weather.days ?? []).filter(day => keys.includes(day.key));
  const min = Math.min(...week.map(d => d.lowC));
  const max = Math.max(...week.map(d => d.highC));
  const position = (c: number) => min === max ? 0.5 : Math.max(0, Math.min(1, (c - min) / (max - min)));
  const days = week.length ? keys.map((key, i) => {
    const label = i ? weekday.format(Date.parse(key + 'T00:00:00Z')) : 'Today';
    const day = week.find(d => d.key === key);
    if (!day) return { key, label, available: false, icon: null, chance: '', description: `${label}, forecast unavailable`,
      low: '', high: '', start: 0, end: 0, current: null };
    const { low, high } = inboxForecast({ ...day, tempC: weather.tempC, precipChance: day.chance }, locale);
    const chance = day.chance !== null && day.chance >= 10 ? `${Math.round(day.chance)}%` : '';
    const description = [label, descriptions[day.code], chance && `${chance} chance of precipitation`, `low ${low}`, `high ${high}`].filter(Boolean).join(', ');
    return { key, label, available: true, icon: icon(day.code), chance, description, low, high,
      start: position(day.lowC), end: position(day.highC), current: !i && date(weather.observedAt) === today ? position(weather.tempC) : null };
  }) : [];
  const { temperature } = inboxForecast(weather, locale);
  const range = days[0]?.available ? `H ${days[0].high}  L ${days[0].low}` : '';
  return { temperature, range, condition: descriptions[weather.code], updated: time.format(weather.observedAt), days };
}
