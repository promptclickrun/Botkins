// One EventKit query can fill several Link answers. Retain only this request's
// remaining rows in memory. No disk cache, background task or periodic timer.
import { type Args, DeviceError, isoLocal, limitOf, nextDay, optString, reqWhen, spanOf, startOfDay } from "./args";
import { accessOf, requireAccess } from "./access";
import type { calendarModule } from "./native";
import type { RunContext } from "./run";
import { clip, compact, fold, jsonBytes, MAX_ANSWER } from "./shape";

type Calendar = NonNullable<ReturnType<typeof calendarModule>>;
type Event = Awaited<ReturnType<Calendar["listEvents"]>>[number];
type Source = Awaited<ReturnType<Calendar["getCalendars"]>>[number];
type Projected = { id: string; calendarId: string; occurrenceId: string; start: string; end: string; title: string };
type Item = { event: Projected; details?: Event };
type Occurrence = {
  occurrenceId: string;
  event: Event;
  when: number;
  until: number;
  exception: boolean;
  included: boolean;
  conflict: boolean;
  rooms?: Map<string, string | null>;
};
type Snapshot = {
  owner: string;
  sources: string;
  checked: string[];
  grant: RunContext["grant"];
  version: string;
  observed: number;
  valid: boolean;
  conflict: boolean;
  remaining: Item[];
  offset: number;
};

const pages = new Map<string, Snapshot>();
// Keep one response to a lost continuation per active request. Replaying it
// never reads calendars or contacts a second time.
const answered = new Map<string, { page: Snapshot; answer: object }>();
const LIFETIME = 100_000;
let sequence = 0;
export function clearAgendas() {
  pages.clear();
  answered.clear();
}

function live(context: RunContext) {
  if (context.signal?.aborted || context.isCurrent?.() === false) throw new DeviceError("This calendar request ended.");
}

function owner(args: Args, context: RunContext) {
  return JSON.stringify([context.host, context.deviceId, context.agent, context.chat, context.agenda?.scope, context.agenda?.at,
    args.day, args.from, args.to, args.view, args.calendar, args.limit, args.query]);
}

function lookup(args: Args, context: RunContext) {
  const cursor = optString(args, "cursor", 250);
  if (cursor === undefined) return;
  live(context);
  const page = pages.get(cursor) ?? answered.get(cursor)?.page;
  if (!page || page.owner !== owner(args, context) || performance.now() - page.observed >= LIFETIME ||
      page.grant?.sources !== context.grant?.sources || page.grant?.limits !== context.grant?.limits) {
    throw new DeviceError("This calendar page is no longer available. Check the calendar again.");
  }
  return page;
}

// The same consent covers only the rest of an already checked, immutable
// snapshot. The cursor alone cannot authorize a query or a different view.
export function approvedAgendaPage(raw: unknown, context: RunContext): boolean {
  if (!raw || typeof raw !== "object" || !("cursor" in raw)) return false;
  if (!context.agenda?.scope || !context.grant || !context.host || !context.agent || !context.chat || !context.deviceId) return false;
  return !!lookup(raw as Args, context);
}

function windowOf(args: Args, context: RunContext) {
  const day = optString(args, "day");
  if (day === undefined) return spanOf(reqWhen(args, "from"), reqWhen(args, "to"), 400);
  const anchor = context.agenda?.at;
  if (args.from !== undefined || args.to !== undefined || !anchor || !Number.isFinite(+new Date(anchor)) ||
      (day !== "today" && day !== "tomorrow")) {
    throw new DeviceError("Use today or tomorrow with a current request, or give a start and end date.");
  }
  const start = day === "today" ? startOfDay(new Date(anchor)) : nextDay(new Date(anchor));
  return { start, end: nextDay(start) };
}

function timestamp(value: unknown): number {
  return value instanceof Date ? +value : typeof value === "string" || typeof value === "number" ? +new Date(value) : NaN;
}

// Android Instances stores an all-day date at UTC midnight. Its date
// belongs to the local day even when that instant falls on another day.
// An iOS event already supplies the local boundaries.
function boundary(event: Event, value: unknown) {
  const at = timestamp(value);
  if (!event.allDay || event.instanceId == null || !Number.isFinite(at)) return at;
  const day = new Date(at);
  return +new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
}

// A short local interval near midnight may not overlap its Android
// all-day instance in UTC. Include the edge of that date in the single
// native read, then test every normalized row against the original window.
function instanceWindow(start: Date, end: Date) {
  const last = new Date(+end - 1);
  const until = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  const since = Date.UTC(last.getFullYear(), last.getMonth(), last.getDate());
  return [new Date(Math.min(+start, until - 1)), new Date(Math.max(+end, since + 1))] as const;
}

// Calendar-specific IDs only identify one calendar's item. Merge invitations
// across calendars only if the OS supplies a shared external identifier.
function identity(event: Event, start: number) {
  const extra = event as Event & { externalId?: string; calendarItemExternalIdentifier?: string };
  const shared = extra.calendarItemExternalIdentifier || extra.externalId;
  const series = shared && typeof shared === "string" ? ["shared", shared] : ["local", event.calendarId, event.originalId || event.id];
  // A series may give every regular occurrence the series' first date.
  const original = boundary(event, event.originalStartDate);
  const detached = event.isDetached === true || !!event.originalId;
  return JSON.stringify([...series, detached && Number.isFinite(original) ? original : start]);
}

// Only an exception on the same calendar can supersede an earlier version.
// Otherwise neither the first result nor the earliest time is authoritative.
function merge(rows: Map<string, Occurrence>, key: string, next: Occurrence, sameSource: boolean) {
  const prior = rows.get(key);
  if (!prior || (sameSource && next.exception && !prior.exception)) {
    rows.set(key, next);
    return;
  }
  if (sameSource && prior.exception && !next.exception) return;
  const a = prior.event, b = next.event;
  const differs = prior.when !== next.when || prior.until !== next.until || !!a.allDay !== !!b.allDay ||
    (a.title ?? "").trim() !== (b.title ?? "").trim();
  const here = a.location?.trim() || null, there = b.location?.trim() || null;
  const separate = !sameSource && prior.included && next.included;
  if (separate) {
    // Retain the source even for matching rooms. A third calendar can
    // disagree. Never include a room from outside a filtered lookup.
    prior.rooms ??= new Map([[a.calendarId, here]]);
    prior.rooms.set(b.calendarId, there);
  }
  // For a filtered lookup retain the copy that actually matched the query.
  const chosen = prior.included ? prior : next;
  chosen.conflict = prior.conflict || next.conflict || differs || (!separate && here !== there);
  rows.set(key, chosen);
}

function select(records: Event[], names: Map<string, string>, start: Date, end: Date, query: string, details: boolean) {
  const unique = new Map<string, Occurrence>();
  const cancelled = new Set<string>();
  let valid = true;
  for (const event of records) {
    const when = boundary(event, event.startDate), until = boundary(event, event.endDate);
    if (!event.id || !names.has(event.calendarId) || !Number.isFinite(when) || !Number.isFinite(until) || until < when) {
      valid = false;
      continue;
    }
    // Apply cancellations and exceptions on their source before merging
    // shared copies. A canceled copy cannot hide another calendar's invite.
    const occurrenceId = identity(event, when);
    const key = JSON.stringify([event.calendarId, occurrenceId]);
    if (/^cancel(l)?ed$/i.test(String(event.status))) {
      cancelled.add(key);
      continue;
    }
    const exception = event.isDetached === true || !!event.originalId;
    const included = when < +end && (until > +start || when >= +start) &&
      (!query || [event.title, event.location, event.notes].some(text => text && fold(text).includes(query)));
    merge(unique, key, { occurrenceId, event, when, until, exception, included, conflict: false }, true);
  }
  const shared = new Map<string, Occurrence>();
  for (const [key, entry] of unique) {
    if (!cancelled.has(key)) merge(shared, entry.occurrenceId, entry, false);
  }
  let conflict = false;
  const remaining: Item[] = [];
  for (const item of [...shared.values()].sort((a, b) => a.when - b.when)) {
    if (!item.included) continue;
    if (item.conflict) {
      conflict = true;
      continue;
    }
    const { occurrenceId, event, when, until } = item;
    const rooms = item.rooms;
    const locationsByCalendar = rooms && new Set(rooms.values()).size > 1
      ? [...rooms.keys()].sort().map(calendarId => ({
          calendarId, calendar: clip(names.get(calendarId), 200), location: clip(rooms.get(calendarId), 300) ?? null,
        }))
      : undefined;
    const row = {
      id: event.id, calendarId: event.calendarId, occurrenceId,
      title: clip(event.title, 300) ?? "(no title)", start: isoLocal(when), end: isoLocal(until),
      ...compact({ allDay: !!event.allDay, locationsByCalendar,
        location: locationsByCalendar ? undefined : clip(event.location, 300), calendar: clip(names.get(event.calendarId), 200),
        recurring: event.recurrenceRule || event.isDetached ? true : undefined }),
    };
    remaining.push({ event: row, ...(details && { details: event }) });
  }
  return { valid: valid && !conflict, conflict, remaining };
}

async function expand(item: Item) {
  const event = item.details;
  if (!event) return;
  let attendees;
  let attendeesUnavailable;
  try {
    const people = await event.getAttendees();
    attendees = people.slice(0, 30).map(person => compact({ name: clip(person.name, 120), email: clip(person.email, 200),
      status: person.status && person.status !== "unknown" ? String(person.status) : undefined }));
    if (people.length > 30) attendeesUnavailable = true;
  } catch {
    attendeesUnavailable = true;
  }
  Object.assign(item.event, compact({ attendees, attendeesUnavailable, notes: clip(event.notes, 1000), url: clip(event.url, 500) }));
  delete item.details;
}

async function readPage(Calendar: Calendar, chosen: Source[], args: Args, context: RunContext) {
  live(context);
  const { start, end } = windowOf(args, context);
  if (+end <= +start) throw new DeviceError("Choose an end time after the start.");
  const limit = limitOf(args, 50, 200);
  const query = fold(optString(args, "query", 200)?.trim() ?? "");
  const view = optString(args, "view") ?? (context.agenda ? "agenda" : "details");
  if (view !== "agenda" && view !== "details") throw new DeviceError("Choose agenda or details for the calendar view.");
  const names = new Map(chosen.map(calendar => [calendar.id, calendar.title]));
  const expected = [...names.keys()];
  if (names.size !== chosen.length || expected.some(id => !id)) throw new DeviceError("I couldn't identify every calendar.");
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const sources = JSON.stringify([timeZone, isoLocal(start), isoLocal(end),
    chosen.map(c => [c.id, c.title, c.source?.id, c.source?.name, c.accessLevel, c.isVisible, c.isSynced]).sort()]);
  let page = lookup(args, context);
  if (page) {
    if (page.sources !== sources) {
      pages.delete(args.cursor as string);
      answered.delete(args.cursor as string);
      throw new DeviceError("The available calendars changed. Check the calendar again.");
    }
    const previous = answered.get(args.cursor as string);
    if (previous) return previous.answer;
    // Consume once before awaiting any attendee lookup.
    pages.delete(args.cursor as string);
  } else {
    const observed = performance.now();
    // Expo's Android instance query silently filters to visible calendars.
    const checked = chosen.filter(c => c.isVisible !== false && c.isSynced !== false &&
      c.accessLevel !== "none" && c.accessLevel !== "freebusy").map(c => c.id);
    const android = chosen.some(c => c.isVisible !== undefined || c.isSynced !== undefined);
    const [from, to] = android ? instanceWindow(start, end) : [start, end];
    const records = checked.length ? await Calendar.listEvents(checked, from, to) : [];
    live(context);
    const result = select(records, new Map(checked.map(id => [id, names.get(id)!])), start, end, query, view === "details");
    page = { ...result, checked, owner: owner(args, context), sources, grant: context.grant, observed, offset: 0,
      version: Date.now().toString(36) + "-" + (++sequence).toString(36) };
  }
  const { version: sourceVersion, remaining, checked } = page;
  const unavailable = chosen.filter(c => !checked.includes(c.id)).map(c => ({ id: c.id, name: clip(c.title, 200) }));
  const header = { sourceVersion, timeZone, from: isoLocal(start), to: isoLocal(end),
    ...(page.conflict && { gap: "Copies of an event disagree. I left it out of the list. Check the original invitation." }),
    coverage: { expected, checked, complete: false, ...(unavailable.length && { unavailable }) } };
  const events: Projected[] = [];
  // Account for the actual UTF-8 envelope and reserve space for the longest
  // possible cursor. Never cut a row, skip a fitted-out entry or return a loop.
  let bytes = jsonBytes({ ...header, events, cursor: sourceVersion + "-0000000000", more: remaining.length, truncated: true });
  if (bytes > MAX_ANSWER) throw new DeviceError("There are too many calendars. Choose a smaller set.");
  for (const item of remaining) {
    if (events.length >= limit) break;
    live(context);
    if (item.details) await expand(item);
    bytes += jsonBytes(item.event) + 1;
    if (bytes > MAX_ANSWER) break;
    events.push(item.event);
  }
  live(context);
  const more = remaining.length - events.length;
  if (more && !events.length) throw new DeviceError("An event is too large to show in this view. Try the agenda.");
  requireAccess("calendar", accessOf(await Calendar.getCalendarPermissions(false)));
  live(context);
  header.coverage.complete = page.valid && expected.length > 0 && expected.length === checked.length && more === 0;
  if (!more) return { ...header, events };
  const offset = page.offset + events.length;
  const cursor = sourceVersion + "-" + offset.toString(36);
  const rest = remaining.slice(events.length);
  // An oversized snapshot is still a partial answer. Do not invent an
  // unresumable cursor or keep unbounded native event references.
  if (rest.length > (view === "details" ? 1024 : 8192) || (!page.offset && jsonBytes(rest.map(r => r.event)) > 4 * 1024 * 1024) ||
      performance.now() - page.observed >= LIFETIME) return { ...header, events, more, truncated: true };
  for (const [key, held] of pages) if (performance.now() - held.observed >= LIFETIME) pages.delete(key);
  while (pages.size >= 4) pages.delete(pages.keys().next().value!);
  pages.set(cursor, { ...page, offset, remaining: rest });
  return { ...header, events, more, cursor, ...(events.length < limit && { truncated: true }) };
}

export async function agenda(Calendar: Calendar, chosen: Source[], args: Args, context: RunContext) {
  for (const [key, {page}] of answered) if (performance.now() - page.observed >= LIFETIME) answered.delete(key);
  const key = optString(args, "cursor", 250);
  const page = key && pages.get(key);
  const answer = await readPage(Calendar, chosen, args, context);
  if (page && key && context.agenda?.scope) {
    for (const [prior, value] of answered) if (value.page.version === page.version) answered.delete(prior);
    while (answered.size >= 4) answered.delete(answered.keys().next().value!);
    answered.set(key, { page: { ...page, remaining: [] }, answer });
  }
  return answer;
}
