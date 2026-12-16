// A bot's Proactive active hours and its check status ("proactive-active-hours-v1"), read and worded the same in the
// desktop window (src/BotProactive.tsx) and on the phone (mobile/src/features/bots/BotProactive.tsx). The host's
// contract is mobile/docs/link-contract.md, "Active hours and alert limits". Everything here reads what a host sent
// tolerantly: a shape this client doesn't know is the default, never a crash. No React, DOM or native APIs.

export const ACTIVE_HOURS_CAPABILITY = "proactive-active-hours-v1";

/** When the bot may check, in the computer's Proactive time zone. `days` lists opening weekdays (0 Sunday … 6 Saturday); missing is every day. */
export type ProactiveActiveHours = { enabled: boolean; from: string; to: string; days?: number[] };
export type ProactivePauseReason = "active_hours" | "quiet_hours" | "busy" | "off" | "upkeep_budget";
/** The recipient's next check: the zone `pings` counts in, the next eligible instant (ms) and why it waits. */
export type ProactiveCheckStatus = { zone: string; nextAt?: number; paused?: ProactivePauseReason };

export const ACTIVE_HOURS_DEFAULT: ProactiveActiveHours = { enabled: false, from: "07:00", to: "22:00" };
/** Weekday labels, Sunday first, as the routine day picker writes them. */
export const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** A strict 24-hour "HH:MM". */
export const isClock = (value: unknown): value is string => typeof value === "string" && CLOCK.test(value);
const minutesOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/** Opening weekdays as the host saves them: unique 0–6, ascending. Every day (or none, or a broken list) is undefined. */
export function daysOf(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const days = [...new Set(value.filter((day): day is number => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
  return days.length && days.length < 7 ? days : undefined;
}

/** Active hours as sent, with the default for anything missing or in a shape this client doesn't know. */
export function activeHoursOf(value: unknown): ProactiveActiveHours {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...ACTIVE_HOURS_DEFAULT };
  const raw = value as Partial<Record<keyof ProactiveActiveHours, unknown>>;
  const from = isClock(raw.from) ? raw.from : ACTIVE_HOURS_DEFAULT.from;
  const to = isClock(raw.to) ? raw.to : ACTIVE_HOURS_DEFAULT.to;
  const days = daysOf(raw.days);
  return { enabled: raw.enabled === true, from, to, ...(days && { days }) };
}

/** Whether the host would accept these hours: two distinct strict "HH:MM" times. */
export const activeHoursValid = (hours: ProactiveActiveHours) => isClock(hours.from) && isClock(hours.to) && hours.from !== hours.to;

/**
 * The whole `activeHours` value to send after a change, or a sentence saying why it can't be sent. Every day is sent
 * without `days`.
 */
export function activeHoursPatch(current: ProactiveActiveHours, change: Partial<ProactiveActiveHours>): { activeHours: ProactiveActiveHours } | { error: string } {
  const next = { ...current, ...change };
  const days = "days" in change ? daysOf(change.days) : daysOf(current.days);
  const activeHours: ProactiveActiveHours = { enabled: next.enabled === true, from: next.from, to: next.to, ...(days && { days }) };
  if (!isClock(activeHours.from) || !isClock(activeHours.to)) return { error: "Choose a start and an end time." };
  if (activeHours.from === activeHours.to) return { error: "Choose different start and end times." };
  return { activeHours };
}

/** The opening weekdays after tapping one. The last open day can't be turned off; all seven is every day (undefined). */
export function toggleDay(days: number[] | undefined, day: number): number[] | undefined {
  const open = days ?? [0, 1, 2, 3, 4, 5, 6];
  const next = open.includes(day) ? open.filter((d) => d !== day) : [...open, day];
  if (!next.length) return days;
  return daysOf(next);
}

/** "Every day", "Weekdays", "Weekends" or "Mon, Wed, Fri". */
export function daysWords(days: number[] | undefined): string {
  const open = daysOf(days);
  if (!open) return "Every day";
  const key = open.join();
  if (key === "1,2,3,4,5") return "Weekdays";
  if (key === "0,6") return "Weekends";
  if (open.length === 1) return DAY_NAMES[open[0]] + "s";
  return open.map((day) => DAY_LABELS[day]).join(", ");
}

/** One line for the setting: "Off", or "07:00 to 22:00 · Weekdays". An end before the start is the next day. */
export function activeHoursWords(hours: ProactiveActiveHours): string {
  if (!hours.enabled) return "Off";
  return hours.from + " to " + hours.to + (hours.to < hours.from ? " next day" : "") + " · " + daysWords(hours.days);
}

/** The help under the setting. */
export const ACTIVE_HOURS_HELP = "Uses your home time zone, or the computer's if unset. Choose the days checks start.";

/** The local weekday (0 Sunday) and minute of the day at `at` in `zone`, or undefined when the zone is unknown. */
export function zonedClock(at: number, zone: string): { day: number; minute: number; date: string } | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
    const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const day = DAY_LABELS.indexOf(part("weekday") as (typeof DAY_LABELS)[number]);
    if (day < 0) return undefined;
    return { day, minute: (Number(part("hour")) % 24) * 60 + Number(part("minute")), date: part("year") + "-" + part("month") + "-" + part("day") };
  } catch {
    return undefined;
  }
}

/**
 * Whether `at` falls inside the active hours in `zone`. Off is always inside. The start is inclusive and the end
 * exclusive; an overnight window belongs to the weekday it opens on (Friday 22:00 to 06:00 includes early Saturday).
 * Unknown when the zone can't be read: then it answers true and the host's own `paused` decides.
 */
export function inActiveHours(hours: ProactiveActiveHours, at: number, zone: string | undefined): boolean {
  if (!hours.enabled || !activeHoursValid(hours) || !zone) return true;
  const local = zonedClock(at, zone);
  if (!local) return true;
  const open = (day: number) => !hours.days || hours.days.includes(day);
  const from = minutesOf(hours.from);
  const to = minutesOf(hours.to);
  if (from < to) return open(local.day) && local.minute >= from && local.minute < to;
  if (local.minute >= from) return open(local.day);
  return local.minute < to && open((local.day + 6) % 7);
}

/** The check status as sent, or undefined when the host sent none (an older host) or one this client can't read. */
export function checkStatusOf(value: unknown): ProactiveCheckStatus | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Partial<Record<keyof ProactiveCheckStatus, unknown>>;
  if (typeof raw.zone !== "string" || !raw.zone) return undefined;
  const nextAt = typeof raw.nextAt === "number" && Number.isFinite(raw.nextAt) ? raw.nextAt : undefined;
  const paused = typeof raw.paused === "string" && Object.hasOwn(PAUSE_REASON, raw.paused) ? raw.paused as ProactivePauseReason : undefined;
  return { zone: raw.zone, ...(nextAt !== undefined && { nextAt }), ...(paused && { paused }) };
}

export const PAUSE_REASON: Record<ProactivePauseReason, string> = {
  active_hours: "outside active hours",
  quiet_hours: "quiet hours",
  busy: "a check is running",
  upkeep_budget: "daily upkeep limit",
  off: "turned off",
};

/** "HH:MM" at `at` in `zone`, with the short weekday first when it isn't `now`'s date there. */
export function zonedTime(at: number, zone: string, now: number): string | undefined {
  const then = zonedClock(at, zone);
  const today = zonedClock(now, zone);
  if (!then) return undefined;
  const clock = String(Math.floor(then.minute / 60)).padStart(2, "0") + ":" + String(then.minute % 60).padStart(2, "0");
  return (today && today.date !== then.date ? DAY_LABELS[then.day] + " " : "") + clock;
}

/** The zone's short name ("GMT+1", "PST") when the viewer's own zone differs, for times shown in the computer's clock. */
function zoneNote(zone: string, viewerZone: string | undefined, at: number): string {
  if (!viewerZone || viewerZone === zone) return "";
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value;
    return name ? " " + name : "";
  } catch {
    return "";
  }
}

export type CheckStatusWords = {
  /** "Next check", "Paused until" or "Paused". */
  title: string;
  /** "Tue 07:00", in the computer's zone. */
  time?: string;
  /** Why it waits, in words. */
  reason?: string;
  /** The whole line: "Next check 14:30", "Paused until 07:00 (outside active hours)", "Paused (turned off)". */
  line: string;
};

/** The next check in words, or undefined when the host sent no status. `viewerZone` adds the zone's name when it differs. */
export function checkStatusWords(status: ProactiveCheckStatus | undefined, now: number, viewerZone?: string): CheckStatusWords | undefined {
  if (!status) return undefined;
  const time = status.nextAt !== undefined ? zonedTime(status.nextAt, status.zone, now) : undefined;
  const at = time && status.nextAt !== undefined ? time + zoneNote(status.zone, viewerZone, status.nextAt) : undefined;
  const reason = status.paused ? PAUSE_REASON[status.paused] : undefined;
  if (reason) {
    const title = at ? "Paused until" : "Paused";
    return { title, ...(at && { time: at }), reason, line: title + (at ? " " + at : "") + " (" + reason + ")" };
  }
  if (at) return { title: "Next check", time: at, line: "Next check " + at };
  return { title: "Next check", reason: "none scheduled", line: "No check scheduled" };
}

/** What happens at the daily limit, in the contract's terms: checks go on, and more findings arrive quietly or wait. */
export const ALERT_CAP_NOTE = "Checks continue. New findings go to your private Feed without a notification, or wait for a fresh check.";

/** Today's alerts against the daily limit. Reaching it never stops checks. */
export function alertsTodayWords(pings: unknown, maxPerDay: number) {
  const count = typeof pings === "number" && Number.isFinite(pings) && pings >= 0 ? Math.floor(pings) : 0;
  const capped = maxPerDay > 0 && count >= maxPerDay;
  return {
    value: count + " of " + maxPerDay,
    line: "Alerts today: " + count + " of " + maxPerDay,
    capped,
    note: capped ? ALERT_CAP_NOTE : undefined,
  };
}

/** Whether Check now can run: the agent is on for this person and the host isn't waiting on active hours. `note` says why not, when it's the hours. */
export function checkNowState(standing: string, hours: ProactiveActiveHours | undefined, status: ProactiveCheckStatus | undefined, now: number): { enabled: boolean; note?: string } {
  if (standing !== "on" || status?.paused === "off" || status?.paused === "busy" || status?.paused === "upkeep_budget") return { enabled: false };
  const outside = status?.paused === "active_hours" || (!!hours && !inActiveHours(hours, now, status?.zone));
  return outside ? { enabled: false, note: CHECK_NOW_OUTSIDE } : { enabled: true };
}

export const CHECK_NOW_OUTSIDE = "Check now works during active hours.";
