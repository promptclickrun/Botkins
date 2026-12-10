// How long a big folder takes to list, in the two folder browsers a person opens from a bot:
// the chat's Files tab (`files.list`, desktop/workspace-files.mjs) and a folder artifact
// (`artifacts.list` with `folder`, desktop/artifacts.mjs). Repeatable: it builds the same synthetic
// folders each run, in a temporary folder it removes at the end.
//
//   node scripts/bench-folder-listing.mjs              the table, as text
//   node scripts/bench-folder-listing.mjs --json       the same numbers as JSON
//   node scripts/bench-folder-listing.mjs --runs 9     more warm runs (the median is shown)
//
// The fixture: a git repository with `node_modules/` ignored and 10,000 entries in it (2,000
// folders, 8,000 files), a `scratch/` folder of 5,000 files, and a small `src/`. For each folder it
// measures the first listing (cold, after the folder is built) and the median of warm ones, the file
// system calls made per entry (stat, lstat, realpath and their sync forms, and content reads), the
// time `git check-ignore` takes for that folder, the answer's size in bytes, and one listing over a
// real paired link on 127.0.0.1 (round trips and time). What a window or a phone then draws is not
// measured here.
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const args = process.argv.slice(2);
const json = args.includes("--json");
const runs = Number(args[args.indexOf("--runs") + 1]) || 5;

// Count file system calls by name. The modules below are imported after this, and
// syncBuiltinESMExports makes their named imports see the counting functions.
const counts = new Map();
const COUNTED = {
  fs: ["statSync", "lstatSync", "realpathSync", "readFileSync", "openSync", "readSync", "readdirSync"],
  fsp: ["stat", "lstat", "realpath", "readFile", "open", "readdir"],
};
for (const [label, mod] of [["fs", fs], ["fsp", fsp]]) {
  for (const name of COUNTED[label]) {
    const real = mod[name];
    const key = (label === "fsp" ? "async " : "") + name;
    const counted = function (...rest) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return real.apply(this, rest);
    };
    if (name === "realpathSync") counted.native = real.native;
    mod[name] = counted;
  }
}
syncBuiltinESMExports();

const { WorkspaceFiles } = await import("../desktop/workspace-files.mjs");
const { Artifacts } = await import("../desktop/artifacts.mjs");
const { LinkHost } = await import("../desktop/link/index.mjs");
const { LinkClient, pair } = await import("../desktop/remote/link-client.mjs");

const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-bench-folders-")));
const repo = join(root, "workspace");
const write = (path, text = "x") => writeFileSync(path, text);
function build() {
  mkdirSync(join(repo, "src"), { recursive: true });
  for (let i = 0; i < 20; i++) write(join(repo, "src", "file" + i + ".ts"), "export const n = " + i + ";\n");
  write(join(repo, ".gitignore"), "node_modules/\nscratch/\n");
  const modules = join(repo, "node_modules");
  mkdirSync(modules);
  for (let i = 0; i < 2000; i++) mkdirSync(join(modules, "pkg-" + i));
  for (let i = 0; i < 8000; i++) write(join(modules, "file-" + i + ".js"), "module.exports = " + i + ";\n");
  const scratch = join(repo, "scratch");
  mkdirSync(scratch);
  for (let i = 0; i < 5000; i++) write(join(scratch, "out-" + i + ".txt"), "line " + i + "\n");
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
  } catch {
    /* No git: nothing is marked, and the git column says so. */
  }
}

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const ms = (n) => Math.round(n * 10) / 10;
async function measure(fn) {
  counts.clear();
  const start = performance.now();
  const answer = await fn();
  return { ms: performance.now() - start, answer, calls: Object.fromEntries(counts) };
}

build();
const folders = { "node_modules (10k)": join(repo, "node_modules"), "scratch (5k)": join(repo, "scratch"), "src (20)": join(repo, "src") };
const files = new WorkspaceFiles({ places: () => ({ start: repo, places: [] }) });
const ws = { dir: root, state: { chats: [{ id: "c", botId: "pip", title: "Bench", messages: [] }], runs: [], bots: [{ id: "pip" }] }, projects: { folderFor: () => null } };
const index = new Artifacts(ws);
const rows = Object.fromEntries(Object.entries(folders).map(([label, path]) => [label, index.record(path, { botId: "pip", chatId: "c", source: "tool", time: 1 }).id]));

const results = [];
for (const [label, path] of Object.entries(folders)) {
  const entries = fs.readdirSync(path).length;
  for (const [surface, list] of [
    ["files.list", () => files.list({ chatId: "c", path })],
    // The apps ask for a page of 500 (LIST_PAGE); a host from before pages answers the whole 2,000.
    ["files.list page", () => files.list({ chatId: "c", path, limit: 500 })],
    ["files.list next page", () => files.list({ chatId: "c", path, offset: 500, limit: 500 })],
    ["artifacts.list folder", () => index.list({ botId: "pip", folder: rows[label] })],
    ["artifacts.list folder (path)", () => index.list({ botId: "pip", folder: path })],
  ]) {
    const cold = await measure(list);
    const warm = [];
    for (let i = 0; i < runs; i++) warm.push((await measure(list)).ms);
    const shown = cold.answer.entries?.length ?? cold.answer.items?.length ?? 0;
    const calls = Object.values(cold.calls).reduce((a, b) => a + b, 0);
    const reads = (cold.calls["readFileSync"] ?? 0) + (cold.calls["async readFile"] ?? 0) + (cold.calls["readSync"] ?? 0) + (cold.calls["openSync"] ?? 0) + (cold.calls["async open"] ?? 0);
    const sync = ["statSync", "lstatSync", "realpathSync"].reduce((sum, name) => sum + (cold.calls[name] ?? 0), 0);
    results.push({
      folder: label,
      surface,
      entries,
      shown,
      left: cold.answer.omitted ?? cold.answer.remaining ?? null,
      coldMs: ms(cold.ms),
      warmMs: ms(median(warm)),
      fsCalls: calls,
      fsPerEntry: Math.round((calls / entries) * 100) / 100,
      syncStatsPerEntry: Math.round((sync / entries) * 100) / 100,
      contentReads: reads,
      bytes: Buffer.byteLength(JSON.stringify(cold.answer)),
    });
  }
  const names = fs.readdirSync(path, { withFileTypes: true }).slice(0, 2000).map((d) => ({ name: d.name, kind: d.isDirectory() ? "folder" : "file" }));
  const git = [];
  for (let i = 0; i < runs; i++) git.push((await measure(() => files.ignored(path, names))).ms);
  results.push({ folder: label, surface: "git check-ignore", entries, shown: names.length, warmMs: ms(median(git)) });
}

// One listing over a real paired link: how many round trips a folder takes, and how long.
const host = new LinkHost({
  dir: join(root, "wire"),
  port: 0,
  relay: false,
  backend: {
    info: () => ({ app: "botkins" }),
    capabilities: ["workspace-files-v1", "artifacts-v1"],
    snapshot: () => ({}),
    subscribe: () => () => {},
    call: (name, argv) => (name === "files.list" ? files.list(...argv) : name === "files.places" ? files.places(...argv) : name === "artifacts.list" ? index.list(...argv) : undefined),
  },
});
const link = [];
let phone;
try {
  await host.setEnabled(true);
  const identity = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Bench", platform: "ios" });
  phone = new LinkClient(identity, { fetch, onState() {}, onParts() {} });
  await phone.call("files.places", "c");
  for (const [label, path] of Object.entries(folders)) {
    const times = [];
    let page;
    let trips = 0;
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      page = await phone.call("files.list", { chatId: "c", path });
      times.push(performance.now() - start);
    }
    trips = 1;
    link.push({ folder: label, surface: "files.list over link", roundTrips: trips, warmMs: ms(median(times)), shown: page.entries.length });
    const paged = [];
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      page = await phone.call("files.list", { chatId: "c", path, limit: 500 });
      paged.push(performance.now() - start);
    }
    link.push({ folder: label, surface: "files.list page over link", roundTrips: 1, warmMs: ms(median(paged)), shown: page.entries.length, bytes: Buffer.byteLength(JSON.stringify(page)) });
    const art = [];
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      page = await phone.call("artifacts.list", { botId: "pip", folder: rows[label] });
      art.push(performance.now() - start);
    }
    link.push({ folder: label, surface: "artifacts.list over link", roundTrips: 1, warmMs: ms(median(art)), shown: page.items.length });
  }
} finally {
  phone?.stop();
  await host.stop();
  rmSync(root, { recursive: true, force: true });
}

if (json) {
  console.log(JSON.stringify({ node: process.version, platform: process.platform, runs, results, link }, null, 2));
} else {
  console.log("Node " + process.version + " on " + process.platform + ", median of " + runs + " warm runs\n");
  console.table(results);
  console.table(link);
}
