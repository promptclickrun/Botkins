// Writes src/zone_names.rs from what Node's Intl knows:  node tests/zone_names.mjs > src/zone_names.rs
// Which names are time zones, and the short names ("CST", "GMT+1") en-US gives a zone at each of
// its offsets where those are not just the offset itself. The table is long and has no logic.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const accepts = (name) => {
  try { new Intl.DateTimeFormat("en-US", { timeZone: name }); return true; } catch { return false; }
};

// Candidates: the tz database's own list, the directory a computer keeps it in, and what ICU lists.
const candidates = new Set(Intl.supportedValuesOf("timeZone"));
try {
  for (const line of readFileSync("/usr/share/zoneinfo/tzdata.zi", "utf8").split("\n")) {
    const parts = line.split(" ");
    if (parts[0] === "Z") candidates.add(parts[1]);
    if (parts[0] === "L") candidates.add(parts[2]);
  }
} catch { /* no tzdata.zi here */ }
const walk = (dir, prefix) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let info;
    try { info = statSync(path); } catch { continue; }
    if (info.isDirectory()) { if (!["posix", "right", "Etc-"].includes(name)) walk(path, prefix + name + "/"); }
    else if (/^[A-Z]/.test(name)) candidates.add(prefix + name);
  }
};
try { walk("/usr/share/zoneinfo", ""); } catch { /* no directory here */ }
for (const extra of ["UTC", "GMT", "UCT", "Zulu", "Universal", "Greenwich", "SystemV/AST4", "SystemV/AST4ADT", "SystemV/CST6", "SystemV/CST6CDT", "SystemV/EST5", "SystemV/EST5EDT", "SystemV/HST10", "SystemV/MST7", "SystemV/MST7MDT", "SystemV/PST8", "SystemV/PST8PDT", "SystemV/YST9", "SystemV/YST9YDT"]) candidates.add(extra);
const names = [...candidates].filter(accepts).sort();

const probe = (zone, ms) => {
  const text = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).format(new Date(ms));
  const offset = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).format(new Date(ms)).split(", ").pop();
  const match = /GMT(?:([+-])(\d\d):(\d\d))?$/.exec(offset);
  const seconds = match?.[1] ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 3600 + Number(match[3]) * 60) : 0;
  return { seconds, name: text.split(", ").pop() };
};
const generic = (seconds) => {
  const sign = seconds < 0 ? "-" : "+";
  const abs = Math.abs(seconds);
  const [h, m, s] = [Math.floor(abs / 3600), Math.floor((abs % 3600) / 60), abs % 60];
  return `GMT${sign}${h}${m || s ? ":" + String(m).padStart(2, "0") : ""}${s ? ":" + String(s).padStart(2, "0") : ""}`;
};

const instants = [];
for (const year of [2025, 2026, 2030, 2040]) for (let month = 0; month < 12; month++) for (const day of [1, 16]) instants.push(Date.UTC(year, month, day, 12));

const groups = new Map();
const zones = [];
for (const zone of names) {
  const seen = new Map();
  for (const ms of instants) {
    const { seconds, name } = probe(zone, ms);
    if (name === generic(seconds)) continue;
    if (seen.has(seconds) && seen.get(seconds) !== name) process.stderr.write(`${zone}: ${seconds} is ${seen.get(seconds)} and ${name}\n`);
    seen.set(seconds, name);
  }
  if (!seen.size) continue;
  const pairs = [...seen].sort((a, b) => a[0] - b[0]);
  const key = JSON.stringify(pairs);
  if (!groups.has(key)) groups.set(key, { index: groups.size, pairs });
  zones.push([zone.toLowerCase(), groups.get(key).index]);
}
zones.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

const q = JSON.stringify;
const lines = [];
lines.push("//! What Intl knows of time zones: which names it takes, and the short names en-US gives them.");
lines.push("//!");
lines.push("//! Written by `tests/zone_names.mjs`; do not edit.");
lines.push("");
lines.push("/// Every name Intl takes as a time zone, in any case.");
lines.push("pub(crate) static ACCEPTED: &[&str] = &[");
for (const name of names) lines.push(`    ${q(name)},`);
lines.push("];");
lines.push("");
lines.push("/// Zones that have short names of their own (\"CST\"), by name in lower case, with the group of names they use.");
lines.push("pub(crate) static ZONES: &[(&str, usize)] = &[");
for (const [name, group] of zones) lines.push(`    (${q(name)}, ${group}),`);
lines.push("];");
lines.push("");
lines.push("/// Offsets in seconds and the short name a zone has at each.");
lines.push("pub(crate) static GROUPS: &[&[(i32, &str)]] = &[");
for (const { pairs } of groups.values()) lines.push(`    &[${pairs.map(([s, n]) => `(${s}, ${q(n)})`).join(", ")}],`);
lines.push("];");
process.stdout.write(lines.join("\n") + "\n");
