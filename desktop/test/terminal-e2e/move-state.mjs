// For the tests of a move from the JavaScript host to the Rust one and back: says whether two snapshots of a host hold the same things.
//
//   node move-state.mjs <earlier folder> <later folder> [--added] [--hosts] [--changed <path>]...
//
// Each folder holds what the command line printed as JSON, one file for each command. What is new
// with every start or look (when a device was last seen, what runs right now) is left out. With
// --added the later snapshot may hold more than the earlier one, but must hold all of it. With
// --hosts the two were taken from different hosts, and what the two say differently by design is
// left out too. --changed names a value that the run changed on purpose between the two.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [before, after] = process.argv.slice(2, 4);
const added = process.argv.includes("--added");
const hosts = process.argv.includes("--hosts");
const CHANGED = new Set(process.argv.flatMap((word, at) => (process.argv[at - 1] === "--changed" ? [word] : [])));

// Words for right now, not for what is kept.
const PASSING = new Set(["lastSeen", "lastSeenAt", "connected", "online", "checkedAt"]);
// What a provider's list says of its program: what is installed, and whether it can be updated.
const PROGRAM = new Set(["models", "version", "latestVersion", "installedVersion", "updateAvailable", "binaryPath", "binarySource", "cliUpdate"]);
const without = (value, names) => {
  if (Array.isArray(value)) return value.map((one) => without(one, names));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key, one]) => !names.has(key) && one !== null && one !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, one]) => [key, without(one, names)]));
};

/** A file of a snapshot, less what may differ. */
function kept(file, value) {
  let out = without(value, PASSING);
  if (file === "providers.json") {
    // The Rust host has one harness and leaves out the providers that only the JavaScript host
    // runs (Grok, Kiro, Antigravity, fx). One that was turned on has to stay.
    if (hosts) out = out.filter((provider) => provider.enabled !== false);
    out = without(out, PROGRAM);
  }
  // One harness there, so the command line shows no choice of one. The saved choice stays on disk:
  // those tests compare the first snapshot with the one taken back on the JavaScript host, without this.
  if (hosts && file === "preferences.json") out = without(out, new Set(["harness", "harnessEngine"]));
  // The dock is new after 0.18.3: an older host has no such setting, so it shows none.
  if (hosts && file === "preferences.json") out = without(out, new Set(["dock.enabled", "dock.style", "dock.place"]));
  // So is the choice of the Home screen, after 0.18.6.
  if (hosts && file === "preferences.json") out = without(out, new Set(["appearance.homeScreen"]));
  // A count of the wiki's changes since the host started.
  if (file === "wiki.json") out = without(out, new Set(["revision"]));
  return out;
}
/** What names an entry of a list, so that one added in front doesn't shift the others. */
const named = (entry) => (entry && typeof entry === "object" ? (entry.id ?? entry.name ?? entry.key ?? JSON.stringify(entry)) : JSON.stringify(entry));

function differences(a, b, at, out) {
  if (Array.isArray(a) && Array.isArray(b)) {
    const later = new Map(b.map((entry) => [named(entry), entry]));
    for (const entry of a) {
      if (!later.has(named(entry))) out.push(at + "[" + named(entry) + "] is gone");
      else differences(entry, later.get(named(entry)), at + "[" + named(entry) + "]", out);
    }
    const earlier = new Set(a.map(named));
    if (!added) for (const entry of b) if (!earlier.has(named(entry))) out.push(at + "[" + named(entry) + "] is new");
  } else if (a && b && typeof a === "object" && typeof b === "object") {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(key in b)) out.push(at + "." + key + " is gone (was " + JSON.stringify(a[key]).slice(0, 120) + ")");
      else if (!(key in a)) {
        if (!added) out.push(at + "." + key + " is new (" + JSON.stringify(b[key]).slice(0, 120) + ")");
      } else differences(a[key], b[key], at + "." + key, out);
    }
  } else if (a !== b) {
    // What counts a list's entries, or says when it last changed, moves on when something is added.
    if (added && (/\.(updatedAt|completedAt|count|total|open|done|messages|preview|snippet|last[A-Z]\w*)$/.test(at) || /^bots\[.*\]\.chats$|^chats\[.*\]\.time$/.test(at))) return;
    if (CHANGED.has(at)) return;
    out.push(at + ": " + JSON.stringify(a)?.slice(0, 120) + " → " + JSON.stringify(b)?.slice(0, 120));
  }
}

const out = [];
const files = readdirSync(before).filter((file) => file.endsWith(".json"));
if (!files.length) throw new Error("No snapshot in " + before);
for (const file of files) {
  let later;
  try {
    later = readFileSync(join(after, file), "utf8");
  } catch {
    out.push(file + ": not in the later snapshot");
    continue;
  }
  differences(kept(file, JSON.parse(readFileSync(join(before, file), "utf8"))), kept(file, JSON.parse(later)), file.slice(0, -5), out);
}
for (const line of out) console.log("  " + line);
console.log(out.length ? out.length + " differences in " + files.length + " lists" : "The same: " + files.length + " lists.");
process.exit(out.length ? 1 : 0);
