// Drive the actual phone adapter. Only the on-device calendar store is simulated.
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import { MAX_ANSWER } from "../src/device/shape";

process.env.TZ = "America/New_York";
const load = createRequire(__filename);
let allowed = true;
let calendars = ["work", "home"];
let records: ReturnType<typeof entry>[] = [];
let guests = 0;
const reads: { ids: string[]; start: Date; end: Date }[] = [];
const os = {
  EntityTypes: { EVENT: "event" },
  getCalendarPermissions: async () => ({ granted: allowed }),
  getCalendars: async () => calendars.map(id => ({ id, title: "Schedule", source: { name: id } })),
  listEvents: async (ids: string[], start: Date, end: Date) => {
    reads.push({ ids, start, end });
    return records;
  },
};
const id = load.resolve("../src/device/native");
const replacement = new Module(id);
replacement.exports = { calendarModule: () => os, need: (read: () => unknown) => read() };
replacement.loaded = true;
load.cache[id] = replacement;
const { calendarTools } = load("../src/device/calendar");
const events = calendarTools.phone_calendar_events;
const ctx = { deviceId: "phone", host: "one", agent: "private", chat: "a", askId: "lookup",
  agenda: { at: Date.parse("2027-03-13T23:55:00-05:00"), scope: "turn-1" }, isCurrent: () => true };
const query = { day: "tomorrow", view: "agenda" };
function entry(n: number, extra: Record<string, unknown> = {}) {
  const date = (minutes: number) => new Date(Date.parse("2027-03-14T00:00:00-05:00") + minutes * 60_000);
  return { id: "event-" + n, calendarId: "work", title: "Book club", notes: "personal", startDate: date(n),
    endDate: date(n+30), allDay: false, getAttendees: async () => { guests++; return [{ name: "Sam" }]; }, ...extra };
}
test("a checked empty day differs from no calendars and follows both DST transitions", async () => {
  for (const [at, hours] of [["2027-03-13T23:55:00-05:00", 23], ["2027-11-06T23:55:00-04:00", 25]] as const) {
    const answer = await events(query, { ...ctx, agenda: { at: Date.parse(at), scope: "turn-2" } });
    assert.equal(answer.coverage.complete, true);
    assert.deepEqual(answer.coverage.expected, ["work", "home"]);
    assert.deepEqual(answer.coverage.checked, ["work", "home"]);
    assert.equal(answer.timeZone, "America/New_York");
    const call = reads.at(-1)!;
    assert.deepEqual(call.ids, calendars);
    assert.equal(+call.end - +call.start, hours * 3600_000);
    assert.equal(call.start.getHours(), 0);
    assert.equal(call.end.getHours(), 0);
  }
  calendars = [];
  const none = await events(query, ctx);
  assert.equal(none.coverage.complete, false);
  assert.deepEqual(none.coverage.checked, []);
  assert.equal(reads.length, 2);
  calendars = ["work", "home"];
  await assert.rejects(events({ ...query, calendar: "Schedule" }, ctx), /more than one|several/i);
  await assert.rejects(events({ ...query, day: "later" }, ctx));
  await assert.rejects(events({ ...query, from: "2027-01-01", to: "2027-01-02" }, ctx));
});
test("one authorized multi-calendar snapshot, stable order and an actual byte-fitted cursor", async () => {
  const before = reads.length;
  records = Array.from({length:211}, (_, n) => entry(n, { title: "界".repeat(300), location: "家".repeat(300) })).reverse();
  const received = [];
  let cursor;
  do {
    const answer = await events({ ...query, limit: 200, cursor }, ctx);
    assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= MAX_ANSWER);
    assert.ok(answer.events.length > 0 && answer.events.length < 200);
    assert.equal(answer.coverage.complete, !answer.cursor);
    assert.ok(answer.events.every((e: any) => e.occurrenceId && e.calendarId && !e.attendees && !e.notes));
    received.push(...answer.events.map((e: any) => e.id));
    assert.equal(answer.more ?? 0, 211 - received.length);
    cursor = answer.cursor;
  } while (cursor);
  assert.deepEqual(received, records.map(e => e.id).reverse());
  assert.equal(reads.length - before, 1);
  assert.equal(guests, 0);
});
test("the same cursor cannot cross an account, grant, calendar, correction, view or changed source", async () => {
  records = [entry(1), entry(2)];
  const args = { ...query, limit: 1 };
  const {cursor} = await events(args, ctx);
  assert.ok(cursor);
  const page = { ...args, cursor };
  for (const change of [{agent:"else"}, {host:"two"}, {deviceId:"different"}, {chat:"b"},
    {agenda:{...ctx.agenda,scope:"steered"}}, {isCurrent:()=>false}]) {
    await assert.rejects(events(page, { ...ctx, ...change }));
  }
  await assert.rejects(events({...page,view:"details"},ctx));
  await assert.rejects(events({...page,calendar:"work"},ctx));
  allowed = false;
  await assert.rejects(events(page,ctx));
  allowed = true;
  calendars = ["work"];
  await assert.rejects(events(page,ctx));
  calendars = ["work","home"];
  assert.equal(guests,0);
});
test("shared occurrences, exceptions, overnight and unrelated overlapping appointments", async () => {
  const originalStartDate = entry(50).startDate;
  records = [
    entry(1, {externalId:"shared"}), entry(1, {externalId:"shared", calendarId:"home",id:"copy"}),
    entry(-10), entry(1, {id:"other"}), entry(50),
    entry(100, {id:"event-50",isDetached:true,originalStartDate}),
    entry(20, {status:"canceled"}), entry(130, {id:"event-50",recurrenceRule:{frequency:"weekly"}}),
    entry(-40), entry(1600),
  ];
  const result = await events(query,ctx);
  assert.deepEqual(result.events.map((e: any) => e.id),["event--10","event-1","other","event-50","event-50"]);
  assert.equal(new Set(result.events.map((e: any) => e.occurrenceId)).size, 5);
  assert.equal(guests,0);
  records = [entry(30)];
  const detailed = await events({ ...query, view:"details" },ctx);
  assert.equal(detailed.events[0].notes,"personal");
  assert.equal(detailed.events[0].attendees[0].name,"Sam");
  assert.equal(guests,1);
});
test("an out-of-scope or invalid row cannot become evidence for a clear day", async () => {
  records = [entry(1, {calendarId:"private"}),entry(5, {endDate:"invalid"})];
  const answer = await events(query,ctx);
  assert.deepEqual(answer.events,[]);
  assert.equal(answer.coverage.complete,false);
});
test("a lost page can be delivered again without another OS query or another confirmation", async () => {
  records = [entry(5),entry(10),entry(15)];
  const before = reads.length;
  const access = { ...ctx, grant: { sources: {}, limits: {} } };
  const { approvedAgendaPage } = load("../src/device/agenda");
  const args = { ...query, limit: 1 };
  const first = await events(args,access);
  const continuation = { ...args, cursor: first.cursor };
  assert.equal(approvedAgendaPage(continuation, access),true);
  const second = await events(continuation,access);
  assert.deepEqual(await events(continuation,access), second);
  assert.equal(approvedAgendaPage(continuation, access),true);
  await assert.rejects(events(continuation, {...access,grant:{sources:{},limits:{}}}));
  const last = await events({ ...args, cursor:second.cursor },access);
  assert.equal(last.coverage.complete, true);
  assert.equal(reads.length - before, 1);
  await assert.rejects(events(continuation,access));
});
test("calendar configuration includes a list-only source even if events are unreadable", async () => {
  const read = os.getCalendars;
  try {
    os.getCalendars = async () => (await read()).map(c => ({ ...c, accessLevel:c.id==="work" ? "read":"none" }));
    records = [];
    const answer = await events(query,ctx);
    assert.deepEqual(answer.coverage.expected,["work","home"]);
    assert.deepEqual(answer.coverage.checked,["work"]);
    assert.deepEqual(reads.at(-1)?.ids,["work"]);
    assert.equal(answer.coverage.complete,false);
  } finally {os.getCalendars=read;}
});

test("a hidden or unsynced Android calendar cannot make an agenda look empty and complete", async () => {
  const read = os.getCalendars;
  const enabled = { isVisible: true, isSynced: true };
  try {
    for (const key of ["isVisible", "isSynced"] as const) {
      os.getCalendars = async () => (await read()).map(c => ({ ...c, ...enabled, [key]: c.id === "work" }));
      records = [];
      const answer = await events(query, ctx);
      assert.deepEqual(answer.coverage.expected, ["work", "home"]);
      assert.deepEqual(answer.coverage.checked, ["work"]);
      assert.deepEqual(answer.coverage.unavailable.map((c: any) => c.id), ["home"]);
      assert.deepEqual(reads.at(-1)?.ids, ["work"]);
      assert.equal(answer.coverage.complete, false);
    }
    const before = reads.length;
    os.getCalendars = async () => (await read()).map(c => ({ ...c, ...enabled, isVisible: false }));
    const answer = await events(query, ctx);
    assert.equal(reads.length, before, "an empty ID filter must never query all sources");
    assert.equal(answer.coverage.complete, false);
    assert.deepEqual(answer.coverage.checked, []);
  } finally { os.getCalendars = read; }
});

test("changing the visible Android calendars invalidates a continuation without reading the day again", async () => {
  const read = os.getCalendars;
  try {
    let isVisible = true;
    os.getCalendars = async () => (await read()).map(c => ({ ...c, isVisible, isSynced: true }));
    records = [entry(1), entry(2)];
    const args = { ...query, limit: 1 };
    const first = await events(args, ctx);
    const before = reads.length;
    isVisible = false;
    await assert.rejects(events({ ...args, cursor: first.cursor }, ctx), /available calendars changed/);
    assert.equal(reads.length, before);
    isVisible = true;
    await assert.rejects(events({ ...args, cursor: first.cursor }, ctx), /no longer available/);
  } finally { os.getCalendars = read; }
});

test("Android all-day instances follow the local calendar date across both clock changes", async () => {
  const read = os.getCalendars;
  try {
    os.getCalendars = async () => (await read()).map(c => ({ ...c, isVisible: true, isSynced: true }));
    for (const [day, next, fromOffset, toOffset] of [
      ["2027-03-14", "2027-03-15", "-05:00", "-04:00"],
      ["2027-11-07", "2027-11-08", "-04:00", "-05:00"],
    ]) {
      const midnight = Date.parse(day + "T00:00:00.000Z");
      records = [-1, 0, 1].map(i => entry(i, {
        instanceId: String(100 + i), allDay: true, timeZone: "UTC",
        startDate: new Date(midnight + i * 86400000).toISOString(),
        endDate: new Date(midnight + (i + 1) * 86400000).toISOString(),
      }));
      records.push(entry(2, { instanceId: "200", startDate: day + "T16:00:00.000Z", endDate: day + "T17:00:00.000Z" }));
      const answer = await events({ from: day, to: next, view: "agenda" }, ctx);
      assert.equal(answer.coverage.complete, true);
      assert.deepEqual(answer.events.map((e: any) => e.id), ["event-0", "event-2"]);
      assert.equal(answer.events[0].start, day + "T00:00:00" + fromOffset);
      assert.equal(answer.events[0].end, next + "T00:00:00" + toOffset);
      assert.equal(answer.events[1].start, day + (toOffset === "-04:00" ? "T12:00:00" : "T11:00:00") + toOffset);
    }
  } finally { os.getCalendars = read; }
});

test("a cancellation on one calendar cannot erase an active shared invitation on another", async () => {
  records = [entry(5, { externalId: "joint", status: "canceled" }), entry(5, { externalId: "joint", calendarId: "home", id: "kept" })];
  const answer = await events(query, ctx);
  assert.deepEqual(answer.events.map((e: any) => e.id), ["kept"]);
  assert.equal(answer.coverage.complete, true);
});

test("a disputed meeting never hides a conflict or certifies free time, even after paging", async () => {
  const original = entry(60, { externalId: "joint" });
  const other = { calendarId: "home", externalId: "joint", id: "home-entry" };
  for (const copy of [
    entry(60, { ...other, title: "Dinner" }),
    entry(60, { id: "same-source", externalId: "joint", location: "Somewhere else" }),
    entry(60, { ...other, endDate: entry(150).endDate }),
    entry(90, { ...other, isDetached: true, originalStartDate: original.startDate }),
  ]) {
    for (const pair of [[original, copy], [copy, original]]) {
      records = pair;
      const disputed = await events(query, ctx);
      assert.equal(disputed.coverage.complete, false);
      assert.match(disputed.gap, /invitation/i);
      assert.deepEqual(disputed.events, []);
      records = [entry(1), ...pair, entry(120)];
      const before = reads.length;
      const first = await events({ ...query, limit: 1 }, ctx);
      assert.ok(first.cursor);
      const last = await events({ ...query, limit: 1, cursor: first.cursor }, ctx);
      assert.deepEqual([...first.events, ...last.events].map(e => e.id), ["event-1", "event-120"]);
      assert.equal(first.gap, disputed.gap);
      assert.equal(last.gap, disputed.gap);
      assert.equal(last.coverage.complete, false);
      assert.equal(last.cursor, undefined);
      assert.equal(reads.length - before, 1);
    }
  }
});

test("one invite can use different rooms on different calendars without losing its time or choosing a room", async () => {
  const original = entry(60, { externalId: "joint", location: "East" });
  for (const location of [undefined, "West"]) {
    const other = entry(60, { calendarId: "home", externalId: "joint", id: "copy", location });
    for (const pair of [[original, other], [other, original]]) {
      records = pair;
      const result = await events(query, ctx);
      assert.equal(result.coverage.complete, true);
      assert.equal(result.gap, undefined);
      assert.equal(result.events.length, 1);
      const [row] = result.events;
      assert.equal(Date.parse(row.start), +original.startDate);
      assert.equal(row.location, undefined);
      assert.deepEqual(row.locationsByCalendar, [
        { calendarId: "home", calendar: "Schedule", location: location ?? null },
        { calendarId: "work", calendar: "Schedule", location: "East" },
      ]);
    }
  }
  const filtered = await events({ ...query, query: "East" }, ctx);
  assert.equal(filtered.coverage.complete, false);
  assert.equal(filtered.events.length, 0);
  assert.doesNotMatch(JSON.stringify(filtered), /West/);
});

test("a moved instance supersedes its source row even when it arrives first", async () => {
  const original = entry(60);
  const moved = entry(80, { id: "changed", originalId: original.id, originalStartDate: original.startDate });
  for (const versions of [[moved, original], [original, moved]]) {
    records = versions;
    const answer = await events(query, ctx);
    assert.equal(answer.coverage.complete, true);
    assert.deepEqual(answer.events.map((e: any) => e.id), ["changed"]);
  }
  records = [moved, { ...moved, title: "Changed again" }, original];
  const answer = await events(query, ctx);
  assert.equal(answer.coverage.complete, false);
  assert.deepEqual(answer.events, []);
  assert.match(answer.gap, /invitation/i);
});

test("a late local interval still includes its Android all-day item and excludes neighboring timed events", async () => {
  const read = os.getCalendars, list = os.listEvents;
  try {
    os.getCalendars = async () => (await read()).map(c => ({ ...c, isVisible: true, isSynced: true }));
    os.listEvents = async (ids, start, end) => (await list(ids, start, end)).filter(row => +new Date(row.startDate) < +end && +new Date(row.endDate) > +start);
    records = [
      entry(0, { instanceId: "20", allDay: true, startDate: "2027-03-14T00:00:00Z", endDate: "2027-03-15T00:00:00Z" }),
      entry(1, { instanceId: "21", startDate: "2027-03-14T23:30:00Z", endDate: "2027-03-15T00:30:00Z" }),
    ];
    const before = reads.length;
    const answer = await events({ from: "2027-03-14T22:00:00-04:00", to: "2027-03-14T23:00:00-04:00", view: "agenda" }, ctx);
    assert.equal(reads.length, before + 1);
    assert.equal(answer.from, "2027-03-14T22:00:00-04:00");
    assert.deepEqual(answer.events.map((e: any) => e.id), ["event-0"]);
    assert.equal(answer.coverage.complete, true);
  } finally { os.getCalendars = read; os.listEvents = list; }
});

test("east of UTC, early Android intervals and iOS local midnights keep the date on the invitation", async () => {
  const read = os.getCalendars, list = os.listEvents, zone = process.env.TZ;
  try {
    process.env.TZ = "Asia/Tokyo";
    os.getCalendars = async () => (await read()).map(c => ({ ...c, isVisible: true, isSynced: true }));
    os.listEvents = async (ids, start, end) => (await list(ids, start, end)).filter(row => +new Date(row.startDate) < +end && +new Date(row.endDate) > +start);
    const args = { from: "2027-03-14T01:00:00+09:00", to: "2027-03-14T02:00:00+09:00", view: "agenda" };
    const start = "2027-03-14T00:00:00+09:00", end = "2027-03-15T00:00:00+09:00";
    records = [entry(0, { instanceId: "7", allDay: true, startDate: "2027-03-14T00:00:00Z", endDate: "2027-03-15T00:00:00Z" })];
    const android = await events(args, ctx);
    os.getCalendars = read;
    records = [entry(0, { allDay: true, startDate: new Date(start).toISOString(), endDate: new Date(end).toISOString() })];
    const ios = await events(args, ctx);
    for (const answer of [android, ios]) {
      assert.equal(answer.timeZone, "Asia/Tokyo");
      assert.equal(answer.events.length, 1);
      assert.equal(answer.events[0].start, start);
      assert.equal(answer.events[0].end, end);
      assert.equal(answer.coverage.complete, true);
    }
    assert.equal(+reads.at(-1)!.end, Date.parse(args.to), "no extra time range on iOS");
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    os.getCalendars = read;
    os.listEvents = list;
  }
});
