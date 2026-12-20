// Continuity 15: owner time zone preferences & precedence, per-turn metadata, and location resolution order.
//
// Spec §6.2 & §9 (docs/personal-continuity-spec.md):
// - settings.timezones = { home, work } (valid IANA strings <= 64 chars, or null)
// - Each owner message may carry message.tz (host-validated IANA string)
// - Precedence: turn message.tz -> settings.timezones.home -> host localZone()
// - Per-turn time zone metadata attaches to the turn message (outside the cached system prompt prefix)
// - Location resolution order: stated_in_chat -> message_location -> phone_read (interactive owner turns only)
//   -> last_seen -> home_address -> none. Every result reports which source was used.
// - Precise location is a sensitive kind: never written to the continuity bank or injected into prompt parts.

export const MAX_TIMEZONE_LENGTH = 64;

const TIMEZONE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;

export const DEFAULT_TIMEZONES = Object.freeze({ home: null, work: null });

export const LOCATION_SOURCES = Object.freeze([
  "stated_in_chat",
  "message_location",
  "phone_read",
  "last_seen",
  "home_address",
  "none",
]);

/** Static owner-only guidance placed in the cached system prompt prefix (never holds dynamic values). */
export const LOCATION_GUIDANCE =
  "\n\n## Location and time zones\n" +
  "Never treat a turn's time zone as a precise location. " +
  "When location matters, call `resolve_location` (stated in chat, message location, fresh phone read in interactive chats, last seen, home address) and state which source was used. " +
  "Never save precise location (coordinates, addresses, live location) to memory, bank, wiki, or cards.";

/** Returns the host machine's local IANA time zone (falling back to UTC). */
export function hostLocalZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return normalizeTimeZone(tz) || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * Validates and trims an IANA time zone string (<= 64 chars, no control/invisible chars,
 * verified via Intl.DateTimeFormat). Returns the trimmed string or null if invalid.
 */
export function normalizeTimeZone(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TIMEZONE_LENGTH) return null;
  if (TIMEZONE_CONTROL_RE.test(trimmed)) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    return null;
  }
}

/** Validates an optional IANA time zone input, throwing a plain error on invalid non-null values. */
export function validateTimeZoneInput(value, label = "time zone") {
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new Error("Invalid " + label + ": use an IANA time zone such as America/Chicago.");
  const normalized = normalizeTimeZone(value);
  if (!normalized) throw new Error("Invalid " + label + ": use an IANA time zone such as America/Chicago.");
  return normalized;
}

/**
 * Validates and merges `settings.timezones = { home, work }` against the current value.
 * Only `home` and `work` keys are accepted; invalid or control-character strings are rejected.
 */
export function timezonesField(value, current = DEFAULT_TIMEZONES) {
  const baseHome = normalizeTimeZone(current?.home) ?? null;
  const baseWork = normalizeTimeZone(current?.work) ?? null;
  if (value === undefined) return { home: baseHome, work: baseWork };
  if (value === null) return { home: null, work: null };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid timezones setting.");
  }
  const allowed = new Set(["home", "work"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error("Unknown timezones field: " + key);
  }
  const home = Object.hasOwn(value, "home") && value.home !== undefined
    ? validateTimeZoneInput(value.home, "home time zone")
    : baseHome;
  const work = Object.hasOwn(value, "work") && value.work !== undefined
    ? validateTimeZoneInput(value.work, "work time zone")
    : baseWork;
  return { home, work };
}

/**
 * Resolves the active IANA time zone using the canonical precedence:
 * 1. Turn `message.tz` when present and valid (`source: "client"`)
 * 2. Owner `settings.timezones.home` when set and valid (`source: "home"`)
 * 3. Host local zone (`source: "host"`)
 * `work` is kept distinct as an optional work time zone.
 */
export function resolveTimeZone({ messageTz, settings, hostZone } = {}) {
  const client = normalizeTimeZone(messageTz);
  const home = normalizeTimeZone(settings?.timezones?.home);
  const work = normalizeTimeZone(settings?.timezones?.work);
  const fallback = normalizeTimeZone(hostZone) || hostLocalZone();
  if (client) return { zone: client, source: "client", home, work };
  if (home) return { zone: home, source: "home", home, work };
  return { zone: fallback, source: "host", home, work };
}

/**
 * Resolves the host-level owner time zone for proactive checks and nightly upkeep:
 * `settings.timezones.home` when configured, else host `localZone()`.
 */
export function resolveOwnerHostTimeZone(settings, hostZone) {
  const home = normalizeTimeZone(settings?.timezones?.home);
  const work = normalizeTimeZone(settings?.timezones?.work);
  const fallback = normalizeTimeZone(hostZone) || hostLocalZone();
  if (home) return { zone: home, source: "home", home, work };
  return { zone: fallback, source: "host", home, work };
}

/**
 * Builds the per-turn time zone metadata line attached to an owner turn's user message,
 * outside the cached system prompt prefix so traveling or clock ticks never bust prompt caching.
 */
export function formatTurnTimeZoneMetadata({ messageTz, settings, hostZone, now = Date.now() } = {}) {
  const resolved = resolveTimeZone({ messageTz, settings, hostZone });
  const parts = [`Time zone: ${resolved.zone} (source: ${resolved.source})`];
  try {
    const localTime = new Intl.DateTimeFormat("en-US", {
      timeZone: resolved.zone,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(now));
    parts.push(`local time: ${localTime}`);
  } catch {
    // Keep zone metadata even if formatting fails.
  }
  if (resolved.home && resolved.home !== resolved.zone) {
    parts.push(`home: ${resolved.home}`);
  }
  if (resolved.work && resolved.work !== resolved.zone) {
    parts.push(`work: ${resolved.work}`);
  }
  return `[${parts.join("; ")}]`;
}

/**
 * Extracts an explicitly written `Home address:` line from owner's local USER.md on demand.
 * Used only as step 5 of `resolveLocation`; never injected into prompts or memory banks.
 */
export function extractHomeAddressFromUserMd(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*[-*•]\s*/, "").trim();
    const match = /^(?:home\s+address|street\s+address|my\s+address)\s*[:=]\s*(.+)$/i.exec(line);
    if (match) {
      const value = match[1].trim();
      if (value && value.length <= 240) return value;
    }
  }
  return null;
}

function cleanStatedLocation(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? { label: trimmed } : null;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const label = typeof value.label === "string" ? value.label.trim() : typeof value.text === "string" ? value.text.trim() : "";
    if (label) return { label };
  }
  return null;
}

function cleanMessageLocation(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? { label: trimmed } : null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out = {};
  for (const key of ["label", "name", "city", "region", "country", "address", "street", "postalCode"]) {
    if (typeof value[key] === "string" && value[key].trim()) out[key] = value[key].trim();
  }
  const lat = Number.isFinite(value.latitude) ? value.latitude : Number.isFinite(value.lat) ? value.lat : null;
  const lon = Number.isFinite(value.longitude) ? value.longitude : Number.isFinite(value.lon) ? value.lon : Number.isFinite(value.lng) ? value.lng : null;
  if (lat !== null && lon !== null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
    out.latitude = lat;
    out.longitude = lon;
  }
  return Object.keys(out).length ? out : null;
}

function cleanLastSeen(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? { label: trimmed } : null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const label = typeof value.label === "string" ? value.label.trim() : typeof value.location === "string" ? value.location.trim() : "";
  if (!label) return null;
  return {
    label,
    ...(value.event === "enter" || value.event === "exit" ? { event: value.event } : {}),
    ...(Number.isFinite(value.at) ? { at: value.at } : {}),
  };
}

/**
 * Resolves the turn person's current location in exact Spec order:
 *   1. `stated_in_chat`
 *   2. `message_location`
 *   3. `phone_read` (fresh `phone_location` read with permission; interactive owner turns ONLY;
 *      never invoked in routines, proactive checks, or unattended runs)
 *   4. `last_seen` (e.g., last known geofence place label `{ label, event, at }`, never coordinates)
 *   5. `home_address` (from owner's local USER.md on demand)
 *   else `none`.
 *
 * Steps 4 and 5 are the owner's; the caller leaves them out of a member's turn. A chat that isn't
 * private to the turn's person (`privateChat`) fails closed immediately (`source: "none"`).
 * Every result explicitly reports `source` and marks precise location as ephemeral/do-not-persist.
 */
export async function resolveLocation(ctx = {}) {
  if (ctx.privateChat !== true) {
    return {
      found: false,
      source: "none",
      location: null,
      sensitive: false,
      ephemeral: true,
      note: "Location is not accessible in shared or channel chats.",
    };
  }

  // 1. Stated in chat
  const stated = cleanStatedLocation(ctx.statedInChat);
  if (stated) {
    return {
      found: true,
      source: "stated_in_chat",
      location: stated,
      sensitive: false,
      ephemeral: true,
      note: "Resolved from what the person stated in this chat (source: stated_in_chat).",
    };
  }

  // 2. Location shared in a message
  const fromMessage = cleanMessageLocation(ctx.messageLocation);
  if (fromMessage) {
    const hasPrecise = Boolean(fromMessage.address || fromMessage.street || (fromMessage.latitude !== undefined && fromMessage.longitude !== undefined));
    return {
      found: true,
      source: "message_location",
      location: fromMessage,
      sensitive: hasPrecise,
      ephemeral: true,
      note: "Resolved from a location shared in the message (source: message_location). Do not store precise location in memory or prompts.",
    };
  }

  // 3. Fresh phone read (interactive owner turns ONLY; never invoked in routines, proactive checks, or unattended runs)
  let phoneReadSkipped = null;
  if (ctx.interactive === true && ctx.allowPhoneRead !== false && typeof ctx.readPhoneLocation === "function") {
    try {
      const reading = await ctx.readPhoneLocation();
      const cleaned = cleanMessageLocation(reading);
      if (cleaned) {
        return {
          found: true,
          source: "phone_read",
          location: cleaned,
          sensitive: true,
          ephemeral: true,
          note: "Resolved from a fresh phone location read (source: phone_read). State this source and never save coordinates or street addresses to memory, bank, wiki, or cards.",
        };
      }
    } catch {
      phoneReadSkipped = "unavailable";
    }
  } else if (ctx.interactive !== true) {
    phoneReadSkipped = "unattended";
  }

  // 4. Last seen (e.g. host in-memory last geofence transition `{ label, event, at }`)
  const lastSeen = cleanLastSeen(ctx.lastSeen);
  if (lastSeen) {
    return {
      found: true,
      source: "last_seen",
      location: lastSeen,
      sensitive: false,
      ephemeral: true,
      ...(phoneReadSkipped ? { phoneReadSkipped } : {}),
      note: "Resolved from the last seen place on file (source: last_seen).",
    };
  }

  // 5. Home address (owner local profile on demand; sensitive, never persisted to bank/prompts)
  const homeAddress = typeof ctx.homeAddress === "string" && ctx.homeAddress.trim() ? ctx.homeAddress.trim() : null;
  if (homeAddress) {
    return {
      found: true,
      source: "home_address",
      location: { address: homeAddress },
      sensitive: true,
      ephemeral: true,
      ...(phoneReadSkipped ? { phoneReadSkipped } : {}),
      note: "Resolved from the owner's home address (source: home_address). State this source and never store the street address in memory, bank, wiki, or cards.",
    };
  }

  return {
    found: false,
    source: "none",
    location: null,
    sensitive: false,
    ephemeral: true,
    ...(phoneReadSkipped ? { phoneReadSkipped } : {}),
    note: "No location source was available (source: none). Do not infer a precise location from a time zone.",
  };
}

const LOCATION_TOOL_RE = /(?:^|__|_)(?:resolve_location|phone_location)$/;

/** Returns true when a tool name resolves or reads location (`resolve_location`, `phone_location`). */
export function isLocationToolName(name) {
  return typeof name === "string" && LOCATION_TOOL_RE.test(name.trim());
}

/**
 * Redacts persisted/synced inputs for location tools: keeps only granularity (`detail`) and omits
 * free-form text or addresses (`stated_in_chat`, coordinates, etc.).
 */
export function redactLocationStepInput(name, rawInput) {
  if (!isLocationToolName(name)) return rawInput;
  if (rawInput == null || rawInput === "") return "";
  let parsed = rawInput;
  if (typeof rawInput === "string") {
    try { parsed = JSON.parse(rawInput); } catch { parsed = null; }
  }
  const detail = parsed && typeof parsed === "object" && (parsed.detail === "exact" || parsed.detail === "city")
    ? parsed.detail
    : undefined;
  return detail ? JSON.stringify({ detail }) : "{}";
}

/**
 * Redacts persisted/synced outputs for location tools (Spec §6.2 & P0 #4):
 * persists ONLY `{ found, source, granularity, status }` — never coordinates, street address,
 * city/region, or raw location objects. Works for both fresh tool results and previously saved steps.
 */
export function redactLocationStepOutput(name, rawOutput, statusHint = "ok") {
  if (!isLocationToolName(name)) return rawOutput;
  if (rawOutput == null || rawOutput === "") {
    return JSON.stringify({ found: false, source: "none", granularity: "none", status: statusHint === "error" ? "error" : "unavailable" });
  }
  let parsed = rawOutput;
  if (typeof rawOutput === "string") {
    try { parsed = JSON.parse(rawOutput); } catch { parsed = null; }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const source = LOCATION_SOURCES.includes(parsed.source)
      ? parsed.source
      : /(?:^|__)phone_location$/.test(String(name)) ? "phone_read" : "none";
    const loc = parsed.location && typeof parsed.location === "object" ? parsed.location : parsed;
    const hasExact = Boolean(
      loc &&
      (loc.address || loc.street || loc.latitude !== undefined || loc.longitude !== undefined || loc.lat !== undefined || loc.lon !== undefined || loc.lng !== undefined),
    );
    const hasCity = Boolean(loc && (loc.city || loc.region || loc.country));
    const hasPlace = Boolean(loc && (loc.label || loc.name));
    const found = typeof parsed.found === "boolean" ? parsed.found : Boolean(hasExact || hasCity || hasPlace);
    const granularity =
      typeof parsed.granularity === "string" && ["none", "place", "city", "exact"].includes(parsed.granularity)
        ? parsed.granularity
        : !found ? "none" : hasExact ? "exact" : hasCity ? "city" : "place";
    const status =
      typeof parsed.status === "string" && ["ok", "unavailable", "error"].includes(parsed.status)
        ? parsed.status
        : found ? "ok" : statusHint === "error" ? "error" : "unavailable";
    return JSON.stringify({ found, source, granularity, status });
  }
  return JSON.stringify({
    found: false,
    source: /(?:^|__)phone_location$/.test(String(name)) ? "phone_read" : "none",
    granularity: "none",
    status: statusHint === "error" ? "error" : "redacted",
  });
}
