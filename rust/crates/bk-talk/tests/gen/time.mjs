// Cases for time-location.mjs: zones, the turn's time-zone line, home address, location and redaction.
import { extractHomeAddressFromUserMd, formatTurnTimeZoneMetadata, isLocationToolName, normalizeTimeZone, redactLocationStepInput, redactLocationStepOutput, resolveLocation, resolveOwnerHostTimeZone, resolveTimeZone, timezonesField, validateTimeZoneInput, LOCATION_GUIDANCE, LOCATION_SOURCES, MAX_TIMEZONE_LENGTH } from "../../../../../desktop/desktop/time-location.mjs";
import { literals, one, oneAsync, over, sample } from "./common.mjs";

// The host's own zone depends on the machine, so every case that would use it is left out.
const HOST = "Europe/Paris";

export async function cases() {
  const out = [];
  const zones = ["America/Chicago", "UTC", "utc", "Utc", "GMT", "Etc/GMT+5", "Etc/GMT-14", "EST", "est", "EST5EDT", "MST7MDT", "Asia/Kolkata", "Asia/Calcutta", "America/Argentina/Buenos_Aires", "america/chicago", "AMERICA/NEW_YORK", "Mars/Olympus", "+05:00", "-0800", "+0530", "+24:00", "+05", "+5", "Z", "America/Chicago\u0000", "America/Chicago\u200b", "\u200bUTC", "  Europe/London  ", "\tUTC\n", "", " ", "A".repeat(64), "A".repeat(65), "America/" + "x".repeat(60), "Europe/Kyiv", "Europe/Kiev", "Pacific/Kiritimati", "Pacific/Chatham", "Asia/Kathmandu", "Australia/Lord_Howe", "America/St_Johns", "Africa/Casablanca", "Antarctica/Troll", "US/Pacific", "Japan", "Zulu", "Etc/UTC", "UCT", "Universal", "Europe/Paris ", "europe/paris", "Europe/PARIS", "America/Indiana/Indianapolis", "America/Buenos_Aires", "CET", "WET", "Asia/Ho_Chi_Minh", "Asia/Saigon", "America/Nuuk", "America/Godthab", "Pacific/Pago_Pago", "UTC+1", "GMT+1", "GMT-0", "Etc/GMT", "Etc/Greenwich", "Asia/Tehran", "Europe/Moscow", "Australia/Eucla", "-00:00", "+00:00", "-23:59", "+23:60", "Asia/Kolkata\u2028", "America/Chicago\u00a0", ...literals("continuity-15-timezones-location-geofences.test.mjs", { min: 3, max: 40 }).filter((t) => /^[A-Za-z_+\-/0-9: ]+$/.test(t) && !t.includes("  "))];
  out.push(...over("normalize_time_zone", [...zones.map((z) => [z]), [null], [5], [undefined], [{}], [["UTC"]]], normalizeTimeZone));
  out.push(...over("validate_time_zone_input", [...zones.map((z) => [z, "time zone"]), [null, "x"], [5, "home"], [true, "work time zone"], [[], "x"], [{}, "x"], ["Mars/Olympus", "home time zone"]], validateTimeZoneInput));

  // settings.timezones
  const fields = [{ has: false }, ...[null, {}, { home: "UTC" }, { work: "Asia/Tokyo" }, { home: "UTC", work: "Asia/Tokyo" }, { home: null }, { home: "" }, { work: "" , home: "bad/zone" }, { home: 5 }, { extra: "UTC" }, { home: "UTC", extra: 1 }, [], "x", 5, true, { home: "  Europe/London " }, { home: "UTC", work: null }, { toString: "x" }, { __proto__: 1 }].map((value) => ({ has: true, value }))];
  const currents = [null, {}, { home: "America/Chicago", work: "America/New_York" }, { home: "bad", work: 5 }, { home: " UTC " }, { work: "Asia/Tokyo" }, "x", []];
  const tf = (w, cur) => timezonesField(w.has ? w.value : undefined, cur);
  for (const w of fields) for (const cur of currents) out.push(one("timezones_field", [w, cur], tf));

  // resolve the zone
  const settingsList = [undefined, {}, { timezones: {} }, { timezones: { home: "America/Chicago" } }, { timezones: { home: "America/Chicago", work: "Asia/Tokyo" } }, { timezones: { work: "Asia/Tokyo" } }, { timezones: { home: "bad", work: "worse" } }, { timezones: { home: " UTC ", work: 5 } }, { timezones: "x" }, { timezones: null }, null];
  const tzs = [undefined, null, "", "Europe/London", "bad", " Asia/Tokyo ", 5, "America/Chicago", "utc"];
  for (const settings of settingsList) for (const tz of tzs) out.push(one("resolve_time_zone", [tz, settings ?? null, HOST], (t, s, h) => resolveTimeZone({ messageTz: t ?? undefined, settings: s ?? undefined, hostZone: h })));
  for (const settings of settingsList) out.push(one("resolve_owner_host_time_zone", [settings ?? null, HOST], (s, h) => resolveOwnerHostTimeZone(s ?? undefined, h)));
  // the turn's line, at instants on both sides of daylight-saving changes
  // Only the years the zone rules are settled for: the short names of earlier years, and of far-away ones, are not kept.
  const instants = [1735689600000, 1751328000000, 1710054000000, 1710054000000 - 1, 1730613600000, 1730613600000 + 3600000, 1893456000000, 1900000000000, 1711846800000, 1711846800000 - 1, 1792000000000, 1767225600000];
  const lineZones = ["America/Chicago", "Europe/London", "Asia/Kolkata", "Asia/Kathmandu", "Australia/Lord_Howe", "Pacific/Kiritimati", "UTC", "Etc/GMT+5", "+05:30", "-0800", "America/St_Johns", "Africa/Casablanca", "Pacific/Chatham", "America/Sao_Paulo", "Asia/Tokyo", "EST", "Europe/Moscow"];
  for (const z of lineZones) for (const now of sample(instants, 6, 2 + z.length)) out.push(one("format_turn_time_zone_metadata", [z, { timezones: {} }, HOST, now], (t, s, h, n) => formatTurnTimeZoneMetadata({ messageTz: t, settings: s, hostZone: h, now: n })));
  for (const settings of settingsList.slice(2, 8)) for (const tz of [undefined, "Asia/Tokyo", "America/Chicago", "bad"]) out.push(one("format_turn_time_zone_metadata", [tz ?? null, settings, HOST, 1735689600000], (t, s, h, n) => formatTurnTimeZoneMetadata({ messageTz: t ?? undefined, settings: s, hostZone: h, now: n })));
  // the short name of every zone Node lists, at four instants
  const shortName = (zone, now) => formatTurnTimeZoneMetadata({ messageTz: zone, settings: {}, hostZone: HOST, now }).split("; ")[1].split(" ").at(-1).replace("]", "");
  const all = [...Intl.supportedValuesOf("timeZone"), "UTC", "GMT", "EST", "MST", "HST", "EST5EDT", "CST6CDT", "MST7MDT", "PST8PDT", "CET", "EET", "MET", "WET", "Asia/Calcutta", "Europe/Kiev", "US/Eastern", "Etc/GMT+3", "Etc/GMT-9", "Japan", "Singapore", "Zulu", "NZ", "Cuba", "Egypt", "Eire", "GB", "Iran", "Israel", "Jamaica", "Libya", "Navajo", "PRC", "ROC", "ROK", "Turkey", "Poland", "Portugal", "Iceland", "Hongkong", "Greenwich"];
  const four = [1735689600000, 1751328000000, 1767225600000, 1782864000000];
  for (const zone of all) out.push(one("short_names", [zone, four], (z, ts) => ts.map((t) => shortName(z, t))));
  // a zone where the name is the offset, like "GMT+5:30", needs the offset written the JavaScript way
  out.push({ f: "constants", a: [], o: { ok: { MAX_TIMEZONE_LENGTH, LOCATION_SOURCES, LOCATION_GUIDANCE } } });

  // the home address
  const docs = ["", " ", "Home address: 12 Main St, Springfield", "home address = 12 Main St", "- Home Address: 5 Oak Ave", "* my address: 9 Elm", "• street address:\t7 Pine Rd", "Home  address: x", "HOME ADDRESS:12 Q St", "Home address:", "Home address:   ", "Home address: " + "x".repeat(240), "Home address: " + "x".repeat(241), "Name: Bob\nHome address: 1 A St\nHome address: 2 B St", "Name: Bob\r\nmy address: 3 C St\r\n", "Not home address: 4 D", "home address x: 1", "  -   Home address: 8 Spaced  ", "-Home address: 6 Dash", "Home address\n: 5", "homeaddress: 1", "Street Address = 4 Lane\nOther", "Home address: 1\u2028Home address: 2", "line1\nHome address: é\u00a0 ", "my address:: double", "* * Home address: nested bullet", "Home address:\u00a0nbsp", "Home address: " + "😀".repeat(120), "Home address: " + "😀".repeat(121)];
  out.push(...over("extract_home_address_from_user_md", [...docs.map((d) => [d]), [null], [5], [{}]], extractHomeAddressFromUserMd));

  // location
  const phones = [null, { ok: { latitude: 1.5, longitude: 2.5 } }, { ok: { label: "Cafe" } }, { ok: {} }, { ok: null }, { ok: "str" }, { fail: true }, { ok: { lat: 40, lon: -70, city: " Rome " } }];
  const stated = [undefined, null, "", "  ", " at home ", { label: " Cafe " }, { text: " Park " }, { label: "", text: "T" }, { label: 5, text: "T" }, {}, [], ["x"], 5];
  const shared = [undefined, "", " Office ", {}, [], { label: " L ", name: "N", city: "C", region: "R", country: "US", address: "1 St", street: "S", postalCode: "123", extra: 1 }, { lat: 10, lon: 20 }, { latitude: 91, longitude: 0 }, { latitude: 0, longitude: 181 }, { latitude: 90, longitude: 180 }, { latitude: -90, longitude: -180 }, { lat: 1, lng: 2 }, { latitude: "1", longitude: "2" }, { latitude: 5 }, { label: "x", latitude: 5 }, { city: "  " }, { postalCode: "9" }, { latitude: null, longitude: null, name: "n" }, { address: "A" }, { street: "S" }, { lat: 1, lon: 2, latitude: 91, longitude: 0 }, { lat: Infinity }];
  const seen = [undefined, null, "", " Gym ", { label: " Gym ", event: "enter", at: 1700000000000 }, { location: " Loc ", event: "exit" }, { label: "x", event: "other", at: "5" }, { label: "", location: "L2" }, { label: 5 }, {}, [], { label: "y", at: 1.5 }, { label: "z", at: Infinity }, { label: "w", at: null }];
  const homes = [undefined, "", " ", " 1 Main St ", 5, null];
  const base = (extra) => ({ privateChat: true, ...extra });
  const ctxs = [];
  ctxs.push({ ctx: { privateChat: false, statedInChat: "x" } }, { ctx: {} }, { ctx: { privateChat: "true" } }, { ctx: { privateChat: 1 } });
  for (const s of stated) ctxs.push({ ctx: base({ statedInChat: s, messageLocation: { label: "m" } }) });
  for (const m of shared) ctxs.push({ ctx: base({ messageLocation: m, lastSeen: "ls" }) });
  for (const p of phones) for (const interactive of [true, false, undefined, "yes"]) for (const allow of [undefined, false, true, 0]) ctxs.push({ ctx: base({ interactive, allowPhoneRead: allow, lastSeen: seen[4] }), phone: p });
  for (const l of seen) for (const h of homes) for (const interactive of [false, true]) ctxs.push({ ctx: base({ interactive, lastSeen: l, homeAddress: h }) });
  for (const h of homes) for (const p of [phones[0], phones[3], phones[6]]) ctxs.push({ ctx: base({ interactive: true, homeAddress: h }), phone: p });
  for (const { ctx, phone } of ctxs) {
    out.push(await oneAsync("resolve_location", [ctx, phone ?? null], async (c, p) => {
      const run = { ...c };
      if (p) run.readPhoneLocation = async () => { if (p.fail) throw new Error("no phone"); return p.ok; };
      return resolveLocation(run);
    }));
  }

  // tools and redaction
  const toolNames = ["resolve_location", "phone_location", "mcp__srv__phone_location", "mcp__srv__resolve_location", " resolve_location ", "x_resolve_location", "xresolve_location", "resolve_locations", "Resolve_Location", "__phone_location", "_phone_location", "a__b_phone_location", "bash", "", "phone_location\n", "location", "srv__resolve_location_x"];
  out.push(...over("is_location_tool_name", [...toolNames.map((n) => [n]), [null], [5]], isLocationToolName));
  const raws = [null, "", "{}", '{"detail":"exact"}', '{"detail":"city","q":"x"}', '{"detail":"other"}', "{bad", "[1]", '"exact"', "5", "null", { detail: "exact" }, { detail: "city", address: "1 St" }, { detail: 5 }, [], 0, false, '{"detail":"exact","stated_in_chat":"Home"}', ' {"detail":"city"} '];
  for (const name of ["resolve_location", "phone_location", "bash", "mcp__x__phone_location"]) for (const raw of raws) out.push(one("redact_location_step_input", [name, raw], redactLocationStepInput));
  const outs = [null, "", "{}", "{bad", "[1]", '"x"', "5", "null", { found: true }, { found: false, source: "stated_in_chat" }, { source: "last_seen", location: { label: "L" } }, { source: "bogus", location: { city: "Rome" } }, { location: { address: "1 St" } }, { location: { latitude: 0, longitude: 0 } }, { location: { lat: 0 } }, { location: { label: "L", city: "C" } }, { location: { name: "N" } }, { location: {} }, { location: [] }, { location: "str" }, { location: null, label: "top" }, { latitude: 1, longitude: 2 }, { found: "yes", city: "C" }, { granularity: "city", found: true }, { granularity: "bad", found: true, address: "A" }, { granularity: "exact" }, { status: "error", found: true }, { status: "weird", found: false }, { status: "ok" }, { found: true, source: "phone_read", location: { latitude: 1, longitude: 2 }, granularity: "place", status: "unavailable" },
    JSON.stringify({ found: true, source: "message_location", location: { city: "Rome", region: "Lazio" } }), JSON.stringify({ found: false, source: "none", location: null }), JSON.stringify({ source: "home_address", location: { address: "1 St" }, sensitive: true }), 0, false, true, [], [1]];
  for (const name of ["resolve_location", "mcp__s__phone_location", "phone_location", "other_tool"]) for (const raw of outs) for (const hint of ["ok", "error"]) out.push(one("redact_location_step_output", [name, raw, hint], redactLocationStepOutput));
  out.push(one("redact_location_step_output", ["resolve_location", { found: true }, null], redactLocationStepOutput), one("redact_location_step_output", ["resolve_location", null, 5], redactLocationStepOutput));
  return out;
}
