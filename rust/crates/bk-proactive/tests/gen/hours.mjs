import { mod, record, save } from "../lib.mjs";

const ZONES = ["UTC", "America/New_York", "Europe/Berlin", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Auckland", "America/St_Johns"];
const HOURS = [
  { enabled: true, from: "09:00", to: "17:00" },
  { enabled: true, from: "22:00", to: "06:00" },
  { enabled: true, from: "07:00", to: "22:00", days: [1, 2, 3, 4, 5] },
  { enabled: true, from: "20:00", to: "02:00", days: [5, 6] },
  { enabled: false, from: "09:00", to: "17:00" },
  { enabled: true, from: "00:00", to: "23:59", days: [0] },
];
const QUIET = [undefined, null, { enabled: true, from: "22:00", to: "07:00" }, { enabled: true, from: "12:00", to: "13:30" }, { enabled: false, from: "22:00", to: "07:00" }, { enabled: true, from: "08:00", to: "08:00" }];
const T = Date.UTC(2026, 2, 8, 0, 0); // around a spring forward in the US
const TIMES = [
  ...Array.from({ length: 30 }, (_, i) => T + i * 3_600_000 * 5 + (i % 7) * 60_000),
  Date.UTC(2026, 9, 25, 1, 30), Date.UTC(2026, 9, 25, 2, 30), Date.UTC(2026, 10, 1, 5, 59), Date.UTC(2026, 10, 1, 6, 0), Date.UTC(2026, 2, 29, 0, 59), Date.UTC(2026, 2, 29, 1, 0),
  Date.UTC(2026, 3, 5, 14, 15, 59, 999), Date.UTC(1969, 11, 31, 23, 59), 0, 86_400_000 * 3 + 59_999, Date.UTC(2038, 0, 19, 3, 14), Date.UTC(2026, 11, 21, 20, 41, 55),
];

export default async function () {
  const hours = await mod("proactive-hours.mjs");
  const list = [];
  for (const zone of ZONES) {
    for (const at of TIMES) {
      record(list, "dayOf", [at, zone], () => hours.dayOf(at, zone));
      for (const h of HOURS) record(list, "activeDay", [h, at, zone], () => hours.activeDay(h, at, zone) ?? null);
      for (const h of HOURS.slice(0, 3)) for (const q of QUIET.slice(0, 4)) record(list, "pauseReason", [h, q, at, zone], () => hours.pauseReason(h, q, at, zone) ?? null);
      for (const q of QUIET) record(list, "pauseReason", [undefined, q, at, zone], () => hours.pauseReason(undefined, q, at, zone) ?? null);
    }
  }
  for (const zone of ZONES.slice(0, 5)) {
    for (const at of TIMES.slice(0, 40)) {
      for (const every of [15, 30, 60, 120]) {
        for (const h of [HOURS[0], HOURS[1], HOURS[2], HOURS[4]]) {
          for (const q of [undefined, QUIET[2], QUIET[3]]) {
            const config = { activeHours: h, every };
            record(list, "nextEligible", [config, q, at, zone], () => hours.nextEligible(config, q, at, zone) ?? null);
          }
        }
      }
    }
  }
  // Settings that never open: a day list that excludes every day the window can start on.
  const never = { activeHours: { enabled: true, from: "09:00", to: "10:00", days: [9] }, every: 30 };
  record(list, "nextEligible", [never, undefined, 0, "UTC"], () => hours.nextEligible(never, undefined, 0, "UTC") ?? null);
  save("hours", list, 40);
}
