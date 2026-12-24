// The checks and the arithmetic of routines that need no workspace: cron, cadences, destinations.
import { load, record, ms } from "./lib.mjs";

const panels = await load("panels.mjs");
const routines = await load("routines.mjs");
const geofences = await load("geofences.mjs");
const guard = await load("continuity-guard.mjs");

const ZONES = ["UTC", "America/New_York", "Europe/London", "Australia/Lord_Howe", "Asia/Kolkata", "Pacific/Auckland", "America/Sao_Paulo", "Africa/Cairo"];
const NOWS = [
  "2026-01-15T10:07:31.250Z", "2026-03-08T06:30:00Z", "2026-03-08T06:59:59Z", "2026-03-08T07:00:00Z", "2026-03-08T07:30:00.500Z",
  "2026-03-29T00:30:00Z", "2026-03-29T01:00:00Z", "2026-04-04T14:30:00Z", "2026-10-24T23:30:00Z", "2026-10-25T00:30:00Z", "2026-10-25T01:00:00Z",
  "2026-11-01T04:30:00Z", "2026-11-01T05:30:00Z", "2026-11-01T06:00:00Z", "2026-11-01T06:30:00Z", "2026-02-28T23:59:59Z", "2028-02-28T12:00:00Z", "2026-12-31T23:59:30Z",
];
const CRONS = [
  "* * * * *", "*/15 * * * *", "0 2 * * *", "30 2 * * *", "30 1 * * *", "0 1 * * *", "0 3 * * *", "0 */2 * * *", "0 0 * * *", "30 0 * * *", "59 23 * * *",
  "0 9 * * 1-5", "0 9-17/2 * * 1,3,5", "15 14 1 * *", "0 0 29 2 *", "0 12 L * *", "0 12 * * 5L", "0 12 * * 1#2", "0 12 * * mon-fri", "0 0 1 jan *",
  "0 0 31 * *", "0 0 13 * 5", "5 4 * * sun", "0 0 * * 7", "0 */1 * * *", "0 23 * * *", "45 2 * * 0", "*/20 1-3 * * *", "0 0 1 */3 *", "7,37 * * * *",
];
const BAD_CRONS = [
  "", "   ", "* * * *", "* * * * * *", "* * * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "1-70 * * * *", "5-1 * * * *",
  "*/0 * * * *", "a * * * *", "* * * foo *", "1,1 * * * *", "* * * * L", "0 0 5L * *", "0 0 * * 1#6", "0 0 * * 1#2,3", "*/5/2 * * * *", "1-2-3 * * * *",
  "** * * * *", "1,,2 * * * *", "0 0 31 2 *", "0 0 30 2 *", "? ? ? ? ?", "0 0 ? * ?", "x".repeat(161), "* * * * 1#0", "5/ * * * *", "- * * * *", "0 0 * * 0#2", "* * * jan-dec *", "0 0 * * 5-7",
  "@daily", "0 0 L-2 * *", "1-5/0 * * * *", "0-59/70 * * * *", "H * * * *",
].filter((cron) => cron !== "H * * * *");

function nextTimes() {
  const cases = [];
  for (const cron of CRONS) for (const zone of ["UTC", "America/New_York", "Europe/London", "Australia/Lord_Howe"]) for (const now of zone === "UTC" ? [NOWS[0], NOWS[16]] : NOWS.filter((_, at) => at % 2 === 1 || at < 2))
    cases.push({ cron, zone, now: ms(now), ...record(() => panels.nextTime(cron, zone, ms(now))) });
  for (const cron of BAD_CRONS) cases.push({ cron, zone: "UTC", now: ms(NOWS[0]), ...record(() => panels.nextTime(cron, "UTC", ms(NOWS[0]))) });
  for (const zone of ["Foo/Bar", "", null, 5, "europe/paris", "utc", "Etc/GMT+5", "Asia/Kathmandu", "America/St_Johns"])
    cases.push({ cron: "30 8 * * *", zone, now: ms(NOWS[0]), ...record(() => panels.nextTime("30 8 * * *", zone, ms(NOWS[0]))) });
  for (const cron of [null, 5, {}, ["* * * * *"]]) cases.push({ cron, zone: "UTC", now: ms(NOWS[0]), ...record(() => panels.nextTime(cron, "UTC", ms(NOWS[0]))) });
  // Whole weeks of walking from one point, as the series of a preview does.
  for (const [cron, zone, start] of [["30 2 * * *", "America/New_York", "2026-03-06T12:00:00Z"], ["30 1 * * *", "America/New_York", "2026-10-30T12:00:00Z"], ["0 2 * * *", "Europe/London", "2026-03-27T12:00:00Z"], ["0 */3 * * *", "Australia/Lord_Howe", "2026-04-03T12:00:00Z"]]) {
    let at = ms(start);
    for (let k = 0; k < 14; k++) {
      const out = record(() => panels.nextTime(cron, zone, at));
      cases.push({ cron, zone, now: at, ...out });
      if (out.err !== undefined) break;
      at = out.ok;
    }
  }
  return cases;
}

function slow() {
  const cases = [];
  for (const cron of ["* * * * *", "*/5 * * * *", "*/15 * * * *", "0 * * * *", "0 9 * * *", "0 0 31 2 *", "*/2 * * * *", "bad", "0,1 * * * *", "0 0 * * *", "@hourly", "@daily", "0 * * * * *", "*/30 * * * * *"])
    for (const [min, tz] of [[60_000, undefined], [60 * 60_000 + 1, "UTC"], [15 * 60_000, "America/New_York"], [3 * 3_600_000, "UTC"]])
      cases.push({ cron, min, tz: tz ?? null, ...record(() => routines.slowEnough(cron, min, tz)) });
  return cases;
}

const cadences = [
  { kind: "once", date: "2026-11-18", time: "09:00" }, { kind: "once", date: "2026-03-08", time: "02:30" }, { kind: "once", date: "2026-11-01", time: "01:30" },
  { kind: "once", date: "2026-02-30", time: "09:00" }, { kind: "once", date: "2020-01-01", time: "09:00" }, { kind: "once", date: "nope", time: "09:00" }, { kind: "once", time: "09:00" },
  { kind: "once", date: "2026-12-01" }, { kind: "once", date: "0050-12-01", time: "09:00" }, { kind: "once", date: "2026-12-01", time: "9:5" },
  { kind: "daily", time: "09:00" }, { kind: "daily", time: "9:00" }, { kind: "daily", time: "24:00" }, { kind: "daily", time: "09:60" }, { kind: "daily", time: 900 }, { kind: "daily", time: null }, { kind: "daily" },
  { kind: "weekdays", time: "07:45" }, { kind: "weekly", time: "18:30", days: [1, 3, 5] }, { kind: "weekly", time: "18:30", days: ["Mon", "wed", "Friday"] }, { kind: "weekly", time: "18:30", days: ["Sun", 0, "sunday"] },
  { kind: "weekly", time: "18:30", days: [] }, { kind: "weekly", time: "18:30", days: [7] }, { kind: "weekly", time: "18:30", days: ["funday"] }, { kind: "weekly", time: "18:30", days: [1.5] },
  { kind: "weekly", time: "18:30", days: [0, 1, 2, 3, 4, 5, 6, 0] }, { kind: "weekly", time: "18:30", days: "mon" }, { kind: "weekly", time: "18:30", days: [true] }, { kind: "weekly", time: "18:30", days: [null] },
  { kind: "weekly", time: "bad", days: [] },
  { kind: "custom", cron: "*/20  9-17 * * 1-5" }, { kind: "custom", cron: "  0 9 * * *  " }, { kind: "custom", cron: "" }, { kind: "custom", cron: "0\t9\n*\u00a0* *" }, { kind: "custom" }, { kind: "custom", cron: "x".repeat(161) },
  { kind: "custom", cron: "60 * * * *" }, { kind: "custom", cron: "* * * *" },
  { kind: "geofence", label: "Home", event: "enter" }, { kind: "geofence", place: "Work" }, { kind: "geofence", label: "Gym", event: "both" }, { kind: "geofence", label: "*", event: "exit" },
  { kind: "geofence", label: "Gym", event: "leave" }, { kind: "geofence", label: "12 Main Street" }, { kind: "geofence", label: "" }, { kind: "geofence", label: "x".repeat(65) }, { kind: "geofence", label: 5, place: "P" },
  { kind: "geofence", label: "40.71280, -74.00600" }, { kind: "geofence" },
  { kind: "yearly" }, { kind: null }, null, "daily", 5, [], {},
];

function cadenceCases() {
  const field = cadences.map((cadence) => ({ cadence, ...record(() => routines.cadenceField(cadence)) }));
  const compile = [];
  const now = ms("2026-11-17T12:00:00Z");
  for (const cadence of cadences) for (const zone of [undefined, "America/New_York", "Foo/Bar", "UTC"].concat(cadence?.kind === "once" || cadence?.kind === "weekly" ? ["Europe/London", "Pacific/Auckland"] : []))
    compile.push({ cadence, zone: zone ?? null, now, ...record(() => routines.compileCadence(cadence, zone, now)) });
  for (const zone of [null, "", 5, "x".repeat(65), "Asia/Tokyo", "asia/tokyo", " UTC"]) compile.push({ cadence: { kind: "daily", time: "08:00" }, zone, now, ...record(() => routines.compileCadence({ kind: "daily", time: "08:00" }, zone, now)) });
  const zoned = [];
  for (const [date, time, zone] of [
    ["2026-03-08", "02:30", "America/New_York"], ["2026-03-08", "01:59", "America/New_York"], ["2026-03-08", "03:00", "America/New_York"], ["2026-11-01", "01:30", "America/New_York"], ["2026-11-01", "00:30", "America/New_York"], ["2026-11-01", "02:00", "America/New_York"],
    ["2026-03-29", "01:30", "Europe/London"], ["2026-10-25", "01:30", "Europe/London"], ["2026-04-05", "02:00", "Australia/Lord_Howe"], ["2026-10-04", "02:15", "Australia/Lord_Howe"], ["2026-09-27", "02:30", "Pacific/Auckland"],
    ["2026-02-29", "10:00", "UTC"], ["2028-02-29", "10:00", "UTC"], ["2026-13-01", "10:00", "UTC"], ["2026-00-10", "10:00", "UTC"], ["2026-04-31", "10:00", "UTC"], ["2026-1-01", "10:00", "UTC"], [null, "10:00", "UTC"], [20261118, "10:00", "UTC"],
    ["2026-11-18", "10:00", "Asia/Kolkata"], ["2026-11-18", "23:59", "Asia/Kathmandu"], ["2026-11-18", "99:99", "UTC"], ["1969-12-31", "23:00", "UTC"], ["0050-01-01", "10:00", "UTC"],
  ]) zoned.push({ date, time, zone, ...record(() => routines.zonedTime(date, time, zone)) });
  const describe = [];
  for (const cadence of [...cadences.filter((c) => !record(() => routines.cadenceField(c)).err).map((c) => routines.cadenceField(c)), { kind: "weekly", days: [9], time: "10:00" }, { kind: "daily", time: "00:00" }, { kind: "daily", time: "12:00" }, { kind: "daily", time: "12:30" }, { kind: "daily", time: "23:59" }, { kind: "daily", time: "13:05" }, { kind: "bogus" }, null, undefined, { kind: "daily", time: "bad" }])
    describe.push({ cadence: cadence ?? null, ...record(() => routines.describeCadence(cadence)) });
  const zones = [null, undefined, "", "UTC", "Foo/Bar", 5, "x".repeat(65), "europe/paris", "America/New_York", true, {}].map((zone) => ({ zone: zone ?? null, undef: zone === undefined, ...record(() => routines.zoneField(zone)) }));
  return { field, compile, zoned, describe, zones };
}

function fieldChecks() {
  const script = [undefined, null, "", "  ", "echo hi", "a\r\nb\r\nc", "x".repeat(20000), "x".repeat(20001), 5, true, {}, "\r\n \r\n", " x "].map((value) => ({ value: value ?? null, undef: value === undefined, ...record(() => routines.scriptField(value)) }));
  const notify = [undefined, null, true, false, 0, "false", "true", {}].map((value) => ({ value: value ?? null, undef: value === undefined, ...record(() => routines.notifyField(value)) }));
  const deleteAfter = [];
  for (const value of [undefined, null, true, false, 1, "true"]) for (const cadence of [{ kind: "once" }, { kind: "daily" }, null, undefined])
    deleteAfter.push({ value: value ?? null, cadence: cadence ?? null, ...record(() => routines.deleteAfterRunField(value, cadence)) });
  const follows = [{ script: "x", followUp: true, prompt: "p" }, { script: "x", followUp: true, prompt: "" }, { script: "x", followUp: false, prompt: "p" }, { script: "", followUp: true, prompt: "p" }, {}, null, { script: "x", followUp: "yes", prompt: "p" }].map((entry) => ({ entry, out: routines.followsUp(entry) }));
  return { script, notify, deleteAfter, follows };
}

const chats = [
  { id: "c1", botId: "b1", title: "A", time: 1, messages: [] },
  { id: "c2", botId: "b2", title: "B", time: 1, messages: [] },
  { id: "c3", botId: "b1", title: "C", time: 1, createdBy: "m1", messages: [] },
  { id: "c4", botId: "b1", title: "D", time: 1, schedules: [{ id: 1, routine: true }], messages: [] },
  { id: "c5", botId: "b1", title: "E", time: 1, temporary: true, messages: [] },
  { id: "c6", botId: "b1", title: "F", time: 1, panelId: "p", messages: [] },
  { id: "c7", botId: "b1", title: "G", time: 1, helper: true, messages: [] },
  { id: "c8", botId: "b1", title: "H", time: 1, archived: true, messages: [] },
  { id: "c9", botId: "b1", title: "I", time: 1, botIds: ["b1", "b2"], messages: [] },
  { id: "c10", botId: "b1", title: "J", time: 1, schedules: [{ id: 1, cron: "* * * * *" }], messages: [] },
];

function deliveries() {
  const ws = { state: { chats }, inChat: (id, person) => (chats.find((c) => c.id === id)?.createdBy ?? "owner") === person };
  const values = [
    undefined, null, "chat", [], { to: "none" }, { to: "routine" }, { to: "chat" }, { to: "feed" }, { to: "idea" }, { to: "goal" }, { to: "goal", category: "health" }, { to: "goal", category: "wealth" }, { to: "goal", category: null },
    { to: "feed", category: "health" }, { to: "chat", category: "health" }, { to: "bogus" }, {}, { chatId: "c1" }, { to: "chat", extra: 1 }, { to: "none", chatId: "c1" }, { to: "routine", chatId: "c1" },
    { to: "feed", chatId: "c1" }, { to: "chat", chatId: "" }, { to: "chat", chatId: 5 }, { to: "chat", chatId: null },
    ...chats.map((c) => ({ to: "chat", chatId: c.id })), { to: "chat", chatId: "nope" }, { to: "routine", category: "x" }, { to: "none", category: "x" },
  ];
  const out = [];
  for (const value of values) for (const [bot, person, withWs] of [["b1", "owner", true], ["b1", "m1", true], ["b2", "owner", true], ["b1", "owner", false]])
    out.push({ value: value ?? null, undef: value === undefined, bot, person, withWs, ...record(() => routines.deliveryField(value, withWs ? ws : undefined, bot, person)) });
  return { chats, out };
}

function geofence() {
  const payloads = [
    { label: "Home", event: "enter", at: 1_700_000_000_000 }, { label: " Home ", event: "exit", at: 1_700_000_000_000.4 }, { label: "Home", event: "enter", at: 1_700_000_000_000, latitude: 1 }, { label: "Home", event: "enter" },
    { label: "", event: "enter", at: 5 }, { label: "x".repeat(65), event: "enter", at: 5 }, { label: "x".repeat(64), event: "enter", at: 5 }, { label: "a\u0000b", event: "enter", at: 5 }, { label: "a\u200bb", event: "enter", at: 5 },
    { label: "12 Main Street", event: "enter", at: 5 }, { label: "Home", event: "both", at: 5 }, { label: "Home", event: "enter", at: 0 }, { label: "Home", event: "enter", at: -5 }, { label: "Home", event: "enter", at: "5" },
    { label: "Home", event: "enter", at: 8.64e15 }, { label: "Home", event: "enter", at: 8.64e15 + 1 }, { label: 5, event: "enter", at: 5 }, null, [], "x", 5, { label: "Home", event: 5, at: 5 }, { label: "40.7128, -74.0060", event: "enter", at: 5 },
    { label: "Cafe \u00e9", event: "exit", at: 5 }, { label: "tab\there", event: "exit", at: 5 },
  ];
  const validate = payloads.map((payload) => ({ payload, ...record(() => geofences.validateGeofencePayload(payload)) }));
  const labels = [];
  for (const filter of [undefined, null, "", "  ", "*", "Home", "home", " HOME ", "Work", 5, "ÉCOLE"]) for (const label of ["Home", "home", "Work", " Home ", "École", undefined, null, 5])
    labels.push({ filter: filter ?? null, label: label ?? null, out: geofences.geofenceLabelMatches(filter, label) });
  const events = [];
  for (const filter of [undefined, null, "", "both", "enter", "exit", "x"]) for (const event of ["enter", "exit", "x", undefined])
    events.push({ filter: filter ?? null, event: event ?? null, out: geofences.geofenceEventMatches(filter, event) });
  return { validate, labels, events };
}

function location() {
  const texts = [
    "", "   ", "hello", "my home address is 12 Oak Street", "home address: 5 Elm Rd", "home address", "live location: here", "live gps on", "lives at 42", "exact coordinates please", "PO Box 12", "P.O. Box 7", "P. O. Box 99",
    "221B Baker Street", "10 Downing St.", "5 Main Way", "5 Best Way", "1st Way", "100 N. Main Boulevard", "40.7128, -74.0060", "lat: 40.71 lon: -74.00", "latitude = 40.71, longitude = -74.00",
    "34°3′8″N 118°14′37″W", "34° 3′ N, 118° 14′ W", "meet at 3 pm", "version 1.2.3", "40.7128,-74.0060", "40.7,-74.0", "Home", "Work", "Gym", "Café", "8 Mile Road", "12 12th Street", "7 Cherry Lane",
    "At 5 Park Place now", "N 5 Place", "work address is Mars", "street address:x", "my live location update", "HOME ADDRESS: x", "geofence coordinates", "current coordinates",
  ];
  return texts.map((text) => ({ text, out: guard.isPreciseLocationText(text) })).concat([null, 5, undefined].map((text) => ({ text: text ?? null, undef: text === undefined, out: guard.isPreciseLocationText(text) })));
}

export function generate() {
  return { next: nextTimes(), slow: slow(), cadence: cadenceCases(), fields: fieldChecks(), delivery: deliveries(), geofence: geofence(), location: location() };
}
