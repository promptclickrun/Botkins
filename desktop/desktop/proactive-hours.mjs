// Calendar arithmetic is on local dates. Elapsed time is always on real instants:
// a day in the person's zone need not be 24 hours long.
const MINUTE = 60_000;
const DAY = 1440;
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
let clock, last;

function local(at, zone) {
  const instant = Math.floor(at / MINUTE);
  if (last?.instant === instant && last.zone === zone) return last;
  if (!clock || last?.zone !== zone) clock = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
  const parts = Object.fromEntries(clock.formatToParts(at).map(p => [p.type, p.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const day = Date.UTC(+parts.year, +parts.month - 1, +parts.day) / (DAY * MINUTE);
  const minute = +parts.hour * 60 + +parts.minute;
  last = { instant, zone, date, day, minute, offset: day * DAY + minute - instant };
  return last;
}

export const dayOf = (at, zone) => local(at, zone).date;

export function nextDay(at, zone) {
  const today = local(at, zone);
  let next = advance(today.instant * MINUTE, DAY - today.minute, zone);
  while (local(next, zone).day === today.day) next = advance(next, DAY - local(next, zone).minute, zone);
  return next;
}

// Use the opening date as the identity of a window, even after midnight or a clock rollback.
export function activeDay(hours, at, zone) {
  const { day, minute } = local(at, zone);
  const from = minutes(hours.from), to = minutes(hours.to);
  if (from < to ? minute < from || minute >= to : minute < from && minute >= to) return null;
  const opening = minute < from ? day - 1 : day;
  return hours.days && !hours.days.includes((opening + 4) % 7) ? null : opening; // 1970-01-01 was Thursday.
}

export function pauseReason(hours, quiet, at, zone) {
  if (hours?.enabled && activeDay(hours, at, zone) === null) return "active_hours";
  if (!quiet?.enabled) return null;
  const { minute } = local(at, zone);
  const from = minutes(quiet.from), to = minutes(quiet.to);
  return (from <= to ? minute >= from && minute < to : minute >= from || minute < to) ? "quiet_hours" : null;
}

// Step to the next possible opening, not minute by minute. If the offset changes en route,
// re-evaluate at the transition itself (e.g. 03:00 when a 02:30 start does not exist).
function advance(at, delta, zone) {
  let lo = at, hi = at + delta * MINUTE;
  const { offset } = local(at, zone);
  if (local(hi, zone).offset === offset) return hi;
  while (hi - lo > MINUTE) {
    const mid = lo + Math.floor((hi - lo) / (2 * MINUTE)) * MINUTE;
    if (local(mid, zone).offset === offset) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** First eligible minute at or after `start`. Without active hours the usual cron cadence stays intact. */
export function nextEligible({ activeHours, every }, quiet, start, zone) {
  let at = Math.ceil(start / MINUTE) * MINUTE;
  // A weekly slot can disappear entirely in a spring gap. Two weeks also bounds disjoint settings.
  const end = at + 15 * DAY * MINUTE;
  while (at < end) {
    const reason = pauseReason(activeHours, quiet, at, zone);
    const { minute } = local(at, zone);
    if (!reason) {
      if (activeHours?.enabled || !(minute % every)) return at;
      at = advance(at, every - minute % every, zone);
    } else {
      const target = minutes(reason === "active_hours" ? activeHours.from : quiet.to);
      at = advance(at, (target - minute + DAY) % DAY || DAY, zone);
    }
  }
  return undefined;
}
