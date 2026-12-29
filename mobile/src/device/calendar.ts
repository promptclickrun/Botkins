// Calendar tools, through expo-calendar's object API (SDK 58).
import { type Access, accessOf, requireAccess } from "./access";
import { type Args, checkArgs, DeviceError, optBool, optNumber, optString, optWhen, reqString, reqWhen, spanOf } from "./args";
import { calendarModule, need } from "./native";
import { argsOf } from "./tools";
import { compact, fold } from "./shape";
import { agenda, clearAgendas } from "./agenda";
import type { RunContext } from "./run";

type CalendarModule = NonNullable<ReturnType<typeof calendarModule>>;
type Calendar = Awaited<ReturnType<CalendarModule["getCalendars"]>>[number];

/** Reading needs full access; so does changing an event, which is found by reading. */
export async function calendarAccess(): Promise<Access> {
  const Calendar = calendarModule();
  if (!Calendar) return { state: "unavailable" };
  return accessOf(await Calendar.getCalendarPermissions(false));
}
export async function askCalendar(): Promise<Access> {
  const Calendar = calendarModule();
  if (!Calendar) return { state: "unavailable" };
  return accessOf(await Calendar.requestCalendarPermissions(false));
}

async function ready() {
  const Calendar = need(calendarModule);
  const access = accessOf(await Calendar.getCalendarPermissions(false));
  if (access.state !== "granted") clearAgendas();
  requireAccess("calendar", access);
  return Calendar;
}

async function eventCalendars(Calendar: CalendarModule) {
  return Calendar.getCalendars(Calendar.EntityTypes.EVENT);
}

/** A calendar by id, or by name (any case). */
function findCalendar(calendars: Calendar[], wanted: string): Calendar | undefined {
  const exact = calendars.find(calendar => calendar.id === wanted);
  if (exact) return exact;
  const named = calendars.filter(calendar => fold(calendar.title) === fold(wanted));
  if (named.length > 1) throw new DeviceError("More than one calendar has that name. Check the account and choose a calendar by ID.");
  return named[0];
}

const toDate = (value: string | Date | undefined | null) => (value ? new Date(value) : undefined);

async function list(raw: unknown) {
  checkArgs(raw, argsOf("phone_calendar_list"));
  const Calendar = await ready();
  const calendars = await eventCalendars(Calendar);
  return {
    calendars: calendars.map((calendar) => compact({ id: calendar.id, name: calendar.title, account: calendar.source?.name, color: calendar.color, canAddEvents: calendar.allowsModifications })),
  };
}

async function events(raw: unknown, context: RunContext = {}) {
  const args = checkArgs(raw, argsOf("phone_calendar_events"));
  const only = optString(args, "calendar", 200)?.trim();
  const Calendar = await ready();
  const all = await eventCalendars(Calendar);
  const selected = only ? findCalendar(all, only) : undefined;
  if (only && !selected) throw new DeviceError("No calendar named " + JSON.stringify(only.slice(0, 80)) + ".");
  return agenda(Calendar, selected ? [selected] : all, args, context);
}

/** The fields an event takes, from a tool's arguments. */
function details(args: Args, creating: boolean) {
  const start = creating ? reqWhen(args, "start") : optWhen(args, "start");
  const end = creating ? reqWhen(args, "end") : optWhen(args, "end");
  let allDay = optBool(args, "allDay");
  // An event given as two dates alone is an all-day one.
  if (creating && allDay === undefined && start?.dateOnly && end?.dateOnly) allDay = true;
  let endDate = end?.date;
  if (start && end) endDate = spanOf(start, end, 3660).end;
  const title = creating ? reqString(args, "title", 500) : optString(args, "title", 500);
  return compact({
    title: title?.trim(),
    startDate: start?.date,
    endDate,
    allDay,
    location: optString(args, "location", 1000),
    notes: optString(args, "notes", 10_000),
    url: optString(args, "url", 2000),
  });
}

async function create(raw: unknown) {
  const args = checkArgs(raw, argsOf("phone_calendar_create_event"));
  const fields = details(args, true);
  const alert = optNumber(args, "alertMinutes", { min: 0, max: 40_320 });
  const wanted = optString(args, "calendar", 200)?.trim();
  const Calendar = await ready();
  let calendar: Calendar;
  if (wanted) {
    const found = findCalendar(await eventCalendars(Calendar), wanted);
    if (!found) throw new DeviceError("No calendar named " + JSON.stringify(wanted.slice(0, 80)) + ".");
    calendar = found;
  } else {
    try {
      calendar = Calendar.getDefaultCalendarSync();
    } catch {
      throw new DeviceError("This phone has no default calendar. Name one with `calendar`.");
    }
  }
  if (!calendar.allowsModifications) throw new DeviceError("Events can't be added to " + JSON.stringify(calendar.title) + ".");
  clearAgendas();
  const event = await calendar.createEvent({ ...fields, ...(alert !== undefined && { alarms: [{ relativeOffset: -Math.round(alert) }] }) });
  return { id: event.id, calendar: calendar.title };
}

async function getEvent(Calendar: CalendarModule, id: string) {
  try {
    return await Calendar.ExpoCalendarEvent.get(id);
  } catch {
    throw new DeviceError("No event with that id.");
  }
}

async function update(raw: unknown) {
  const args = checkArgs(raw, argsOf("phone_calendar_update_event"));
  const id = reqString(args, "id", 500);
  const fields = details(args, false);
  if (!Object.keys(fields).length) throw new DeviceError("Give at least one field to change.");
  const Calendar = await ready();
  const event = await getEvent(Calendar, id);
  const start = fields.startDate ?? toDate(event.startDate);
  const end = fields.endDate ?? toDate(event.endDate);
  if (start && end && end.getTime() < start.getTime()) throw new DeviceError("The event would end before it starts.");
  clearAgendas();
  await event.update(fields);
  return { id: event.id, updated: true };
}

async function remove(raw: unknown) {
  const args = checkArgs(raw, argsOf("phone_calendar_delete_event"));
  const id = reqString(args, "id", 500);
  const Calendar = await ready();
  const event = await getEvent(Calendar, id);
  clearAgendas();
  await event.delete();
  return { id, deleted: true };
}

export const calendarTools = {
  phone_calendar_list: list,
  phone_calendar_events: events,
  phone_calendar_create_event: create,
  phone_calendar_update_event: update,
  phone_calendar_delete_event: remove,
};
