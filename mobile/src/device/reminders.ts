import {
  BotkinsReminders, type Due, type NativeResult, type Reminder, type ReminderAuthorization, type ReminderFields,
} from "../../modules/botkins-reminders";
import type { Access } from "./access";
import { type Args, checkArgs, DeviceError, limitOf, nextDay, optBool, optNumber, optString, optWhen, parseWhen, reqString } from "./args";
import type { RunContext } from "./run";
import { clip, fit } from "./shape";
import { argsOf, type PhoneToolName } from "./tools";

type ReminderContext = RunContext & { confirmDelete?: (summary: string) => Promise<boolean> };

const UNAVAILABLE = "Apple Reminders isn't available in this Botkins build on the phone.";
const FAILED = "Apple Reminders couldn't do that just now.";
const DENIED = "Apple Reminders needs full access in iOS Settings.";
const FAILURES: ReadonlyMap<string, string> = new Map([
  ["denied", DENIED],
  ["notFound", "No reminder with that id. List reminders again for a current id."],
  ["listNotFound", "No reminder list with that id. Use an id from phone_reminder_lists."],
  ["noDefault", "There is no default reminder list. Give a list id."],
  ["readOnly", "That reminder list is read-only."],
  ["recurring", "This reminder repeats. Change it in Apple Reminders to choose how the series is affected."],
  ["changed", "The reminder's title or list changed. Ask again before deleting it."],
  ["invalidDue", "Apple Reminders couldn't use that due date."],
  ["needsDue", "An alert needs a due date."],
  ["multipleAlerts", "This reminder has multiple time alerts. Change them in Apple Reminders."],
  ["alertNeedsDecision", "This reminder already has a timed alert. Set a new alert or explicitly clear it when changing the due date."],
  ["readbackFailed", "Apple Reminders couldn't verify the change. Check the list before retrying."],
]);

function accessOf(status: ReminderAuthorization): Access {
  switch (status) {
    case "authorized": return { state: "granted" };
    case "notDetermined": return { state: "undetermined" };
    case "denied": return { state: "denied" };
    case "restricted": return { state: "unavailable", reason: "Apple Reminders access is restricted on this phone." };
    default: return { state: "unavailable", reason: UNAVAILABLE };
  }
}

export function remindersAvailable(): boolean {
  return BotkinsReminders !== null;
}

export async function remindersAccess(): Promise<Access> {
  try {
    return accessOf(BotkinsReminders?.authorization() ?? "unavailable");
  } catch {
    return { state: "unavailable", reason: "Apple Reminders access could not be checked just now." };
  }
}

export async function askReminders(): Promise<Access> {
  if (!BotkinsReminders) return accessOf("unavailable");
  try {
    const status = BotkinsReminders.authorization();
    return accessOf(status === "notDetermined" ? await BotkinsReminders.requestAuthorization() : status);
  } catch {
    return { state: "unavailable", reason: "Apple Reminders access could not be requested just now." };
  }
}

function current(context: RunContext, writing = false) {
  if (context.isCurrent ? !context.isCurrent() : writing) throw new DeviceError("This phone request ended.");
}

function argsFor(raw: unknown, tool: PhoneToolName, context: RunContext, writing = false): Args {
  const args = checkArgs(raw, argsOf(tool));
  const deviceId = optString(args, "deviceId", 500);
  if (deviceId !== undefined && (!deviceId || deviceId !== context.deviceId)) {
    throw new DeviceError("This request is for a different phone.");
  }
  current(context, writing);
  return args;
}

function ready() {
  if (!BotkinsReminders) throw new DeviceError(UNAVAILABLE);
  let permission: Access;
  try {
    permission = accessOf(BotkinsReminders.authorization());
  } catch {
    throw new DeviceError(FAILED);
  }
  if (permission.state === "granted") return BotkinsReminders;
  if (permission.state === "unavailable") throw new DeviceError(permission.reason ?? UNAVAILABLE);
  if (permission.state === "undetermined") throw new DeviceError("Turn on Apple Reminders in Botkins on your phone first.");
  throw new DeviceError(DENIED);
}

function valueOf<T>(result: NativeResult<T>): T {
  if (result.error !== undefined) throw new DeviceError(FAILURES.get(result.error) ?? FAILED);
  return result.value;
}

function call<T>(run: () => NativeResult<T>): T {
  let result: NativeResult<T>;
  try {
    result = run();
  } catch {
    throw new DeviceError(FAILED);
  }
  return valueOf(result);
}

function listIdOf(args: Args) {
  return optString(args, "listId", 500) === undefined ? undefined : reqString(args, "listId", 500);
}

function boundOf(args: Args, key: "from" | "to") {
  const text = optString(args, key, 64);
  if (text === undefined) return undefined;
  const when = optWhen(args, key);
  if (!when || !parseWhen(text.trim().slice(0, 10))) throw new DeviceError("`" + key + "` needs a valid ISO 8601 date.");
  return (key === "to" && when.dateOnly ? nextDay(when.date) : when.date).getTime() / 1000;
}

function forAnswer(item: Reminder): Reminder {
  return {
    ...item,
    title: clip(item.title, 500) ?? "(untitled)",
    listTitle: clip(item.listTitle, 500) ?? "(untitled list)",
    ...(item.notes !== undefined && { notes: clip(item.notes, 1000) ?? "" }),
  };
}

const DUE = /^(\d{4})-(\d{2})-(\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}(?::?\d{2})?))?$/i;

function dueOf(args: Args): Due | undefined {
  const value = optString(args, "due", 64);
  if (value === undefined) return undefined;
  const bad = () => new DeviceError("`due` must be YYYY-MM-DD or an ISO date-time with Z or a UTC offset.");
  const match = DUE.exec(value.trim());
  if (!match) throw bad();
  const [, y, m, d, h, min, sec, fraction, zone] = match;
  const year = Number(y), month = Number(m), day = Number(d);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (!year || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw bad();
  if (!zone) return { year, month, day };
  const hours = zone.toUpperCase() === "Z" ? 0 : Number(zone.slice(1, 3));
  const minutes = zone.length > 3 ? Number(zone.slice(-2)) : 0;
  if (minutes >= 60 || hours * 60 + minutes > 18 * 60) throw bad();
  const offset = hours * 60 + minutes;
  return {
    year, month, day, hour: Number(h), minute: Number(min), second: Number(sec ?? 0),
    ...(fraction && { nanosecond: Number(fraction.padEnd(9, "0")) }),
    offsetMinutes: zone.startsWith("-") && offset !== 0 ? -offset : offset,
  };
}

function fieldsOf(args: Args): ReminderFields {
  const title = optString(args, "title", 500);
  if (title !== undefined && !title.trim()) throw new DeviceError("`title` is needed.");
  const priority = optNumber(args, "priority", { min: 0, max: 9 });
  if (priority !== undefined && !Number.isInteger(priority)) throw new DeviceError("`priority` must be a whole number.");
  const due = dueOf(args);
  const alertMinutes = optNumber(args, "alertMinutes", { min: 0, max: 40_320 });
  if (alertMinutes !== undefined && !Number.isInteger(alertMinutes)) throw new DeviceError("`alertMinutes` must be a whole number.");
  const clearDue = optBool(args, "clearDue");
  const clearAlert = optBool(args, "clearAlert");
  if (clearDue && due) throw new DeviceError("Give either `due` or `clearDue`, not both.");
  if (clearAlert && alertMinutes !== undefined) throw new DeviceError("Give either `alertMinutes` or `clearAlert`, not both.");
  if (clearDue && alertMinutes !== undefined) throw new DeviceError("An alert needs a due date.");
  const notes = optString(args, "notes");
  const listId = listIdOf(args);
  const completed = optBool(args, "completed");
  return {
    ...(title !== undefined && { title: title.trim() }),
    ...(listId !== undefined && { listId }),
    ...(notes !== undefined && { notes }),
    ...(due !== undefined && { due }),
    ...(alertMinutes !== undefined && { alertMinutes }),
    ...(priority !== undefined && { priority }),
    ...(completed !== undefined && { completed }),
    ...(clearDue && { clearDue }),
    ...(clearAlert && { clearAlert }),
  };
}

export const reminderTools = {
  async phone_reminder_lists(raw: unknown, context: RunContext) {
    argsFor(raw, "phone_reminder_lists", context);
    const native = ready();
    const lists = call(() => native.lists()).map(list => ({ ...list, title: clip(list.title, 500) ?? "(untitled list)" }));
    return fit({ lists }, "lists", 64 * 1024);
  },
  async phone_reminders(raw: unknown, context: RunContext) {
    const args = argsFor(raw, "phone_reminders", context);
    const listId = listIdOf(args);
    const status = optString(args, "status", 16) ?? "open";
    if (status !== "open" && status !== "completed" && status !== "all") throw new DeviceError("`status` must be open, completed or all.");
    const query = optString(args, "query", 200)?.trim() || undefined;
    const from = boundOf(args, "from");
    const to = boundOf(args, "to");
    if (from !== undefined && to !== undefined && to <= from) throw new DeviceError("`to` must be after `from`.");
    const limit = limitOf(args, 50, 200);
    const native = ready();
    let result: Awaited<ReturnType<typeof native.reminders>>;
    try {
      result = await native.reminders({
        status, limit,
        ...(listId !== undefined && { listId }),
        ...(query !== undefined && { query }),
        ...(from !== undefined && { from }),
        ...(to !== undefined && { to }),
      });
    } catch {
      throw new DeviceError(FAILED);
    } finally {
      current(context);
    }
    const { reminders, more } = valueOf(result);
    return fit({ reminders: reminders.map(forAnswer), ...(more > 0 && { more }) }, "reminders", 64 * 1024);
  },
  async phone_reminder_get(raw: unknown, context: RunContext) {
    const id = reqString(argsFor(raw, "phone_reminder_get", context), "id", 500);
    const native = ready();
    return { reminder: forAnswer(call(() => native.get(id))) };
  },
  async phone_reminder_create(raw: unknown, context: RunContext) {
    const args = argsFor(raw, "phone_reminder_create", context, true);
    reqString(args, "title", 500);
    const fields = fieldsOf(args);
    if (fields.alertMinutes !== undefined && !fields.due) throw new DeviceError("An alert needs a due date.");
    const native = ready();
    current(context, true);
    return { reminder: forAnswer(call(() => native.create(fields))) };
  },
  async phone_reminder_update(raw: unknown, context: RunContext) {
    const args = argsFor(raw, "phone_reminder_update", context, true);
    const id = reqString(args, "id", 500);
    const fields = fieldsOf(args);
    if (!Object.keys(fields).length) throw new DeviceError("Give at least one field to change.");
    const native = ready();
    current(context, true);
    return { reminder: forAnswer(call(() => native.update(id, fields))) };
  },
  async phone_reminder_delete(raw: unknown, context: ReminderContext) {
    const id = reqString(argsFor(raw, "phone_reminder_delete", context, true), "id", 500);
    if (!context.confirmDelete) throw new DeviceError("Deleting a reminder needs confirmation on the phone.");
    const native = ready();
    const item = call(() => native.get(id));
    if (item.recurring) throw new DeviceError(FAILURES.get("recurring"));
    if (!item.writable) throw new DeviceError(FAILURES.get("readOnly"));
    current(context, true);
    let confirmed: boolean;
    try {
      confirmed = await context.confirmDelete(`Delete reminder ${JSON.stringify(item.title)} from list ${JSON.stringify(item.listTitle)}?`);
    } catch {
      throw new DeviceError("The phone couldn't confirm the reminder deletion.");
    } finally {
      current(context, true);
    }
    if (confirmed !== true) throw new DeviceError("Reminder deletion wasn't confirmed on the phone.");
    current(context, true);
    call(() => native.remove(id, item.title, item.listId, item.listTitle));
    return { id, deleted: true };
  },
};
