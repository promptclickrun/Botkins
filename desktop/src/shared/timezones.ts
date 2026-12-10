// Pure IANA time zone helpers shared between desktop and mobile (no React/DOM/Node/RN imports).

export const MAX_TIMEZONE_LENGTH = 64;

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;

/** Validates and trims an IANA time zone string using Intl.DateTimeFormat. Returns null when invalid. */
export function normalizeIanaTimeZone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TIMEZONE_LENGTH) return null;
  if (CONTROL_CHARS_RE.test(trimmed)) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    return null;
  }
}

/** Returns this client runtime's current IANA time zone, or undefined if unavailable. */
export function detectClientTimeZone(): string | undefined {
  try {
    const raw = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return normalizeIanaTimeZone(raw) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Curated fallback IANA time zones when Intl.supportedValuesOf is unavailable. */
export const FALLBACK_TIMEZONES: readonly string[] = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
  "America/Toronto",
  "America/Vancouver",
  "America/Mexico_City",
  "America/Sao_Paulo",
  "America/Argentina/Buenos_Aires",
  "Europe/London",
  "Europe/Dublin",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Madrid",
  "Europe/Rome",
  "Europe/Amsterdam",
  "Europe/Zurich",
  "Europe/Stockholm",
  "Europe/Warsaw",
  "Europe/Athens",
  "Europe/Istanbul",
  "Africa/Cairo",
  "Africa/Johannesburg",
  "Africa/Lagos",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Singapore",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Seoul",
  "Asia/Tokyo",
  "Australia/Perth",
  "Australia/Adelaide",
  "Australia/Brisbane",
  "Australia/Sydney",
  "Pacific/Auckland",
];

/** Returns all supported IANA time zones available on this runtime, falling back to a curated list. */
export function listIanaTimeZones(): string[] {
  const supportedValuesOf = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  if (typeof supportedValuesOf === "function") {
    try {
      const list = supportedValuesOf("timeZone").filter((tz) => normalizeIanaTimeZone(tz) !== null);
      if (list.length > 0) return list;
    } catch {
      // Fall back to curated list below.
    }
  }
  return [...FALLBACK_TIMEZONES];
}

/** Formats a short human-readable preview of an IANA time zone (e.g. "America/Chicago · 2:15 PM CST"). */
export function describeTimeZone(zone: string | null | undefined, now = Date.now()): string {
  const clean = normalizeIanaTimeZone(zone);
  if (!clean) return "Not set";
  try {
    const time = new Intl.DateTimeFormat("en-US", {
      timeZone: clean,
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(now));
    return `${clean} · ${time}`;
  } catch {
    return clean;
  }
}

/** Filters IANA time zones by a search query (matches region, city, underscore/space variants). */
export function filterTimeZones(zones: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, "_");
  if (!q) return [...zones];
  const plain = query.trim().toLowerCase();
  return zones.filter((tz) => {
    const lower = tz.toLowerCase();
    return lower.includes(q) || lower.replace(/_/g, " ").includes(plain);
  });
}
