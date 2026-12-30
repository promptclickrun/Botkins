#!/usr/bin/env node
// Rehearses a release on Linux: the terminal host under test runs a copy of a real workspace for an
// hour of a normal day, sealed off from the outside, and every pause over 250 ms in which other work
// waits fails it. See README.md beside this file.
//
//   node rust/tests/rehearsal/rehearse.mjs --host <botkins-host under test> [--data <Botkins' folder>]
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, homedir, loadavg, totalmem } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { copyData, dataRoot, proofOfOff, scrub, sizes } from "./copy.mjs";
import { judge, readLog } from "./report.mjs";
import { cannotSeal, sealed } from "./sandbox.mjs";

const HELP = `Rehearses a release on Linux on a copy of a real Botkins workspace.

  node rust/tests/rehearsal/rehearse.mjs --host <path/to/botkins-host> [options]

  --host <file>     the terminal host under test: of a release package, or of a release build
  --data <folder>   Botkins' data folder to copy (default: ~/.local/share/botkins)
  --minutes <n>     how long the load runs (default 60)
  --cpu <percent>   CPU limit for the whole rehearsal, 100 = one core (default: half the computer)
  --memory <GB>     memory limit (default: half the computer)
  --report <file>   where the report goes (default: beside the copies)
  --work <folder>   where the copy is made, then deleted (default: ~/.local/share/botkins-rehearsal)

Exit code: 0 passed, 1 failed, 2 could not run.`;

const { values: args } = parseArgs({
  options: {
    host: { type: "string" },
    data: { type: "string" },
    minutes: { type: "string", default: "60" },
    cpu: { type: "string" },
    memory: { type: "string" },
    report: { type: "string" },
    work: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
const stop = (why) => {
  console.error(why);
  process.exit(2);
};
if (args.help) (console.log(HELP), process.exit(0));
if (process.platform !== "linux") stop("The rehearsal runs on Linux.");
if (!args.host) stop(HELP);
const minutes = Number(args.minutes);
if (!(minutes > 0)) stop("--minutes is a number of minutes.");
const cpu = Number(args.cpu ?? Math.max(100, (cpus().length * 100) / 2));
const memory = Number(args.memory ?? Math.max(4, Math.floor(totalmem() / 2 ** 31)));

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const uid = process.getuid();

// The whole rehearsal, the copy included, runs under one limit: a scope of its own, at low priority.
const runtime = process.env.XDG_RUNTIME_DIR ?? "/run/user/" + uid;
if (!process.env.BOTKINS_REHEARSAL_SCOPE) {
  const limits = ["--user", "--scope", "--quiet", "-p", "CPUQuota=" + cpu + "%", "-p", "CPUWeight=20", "-p", "MemoryMax=" + memory + "G", "-p", "MemorySwapMax=0"];
  const env = { ...process.env, XDG_RUNTIME_DIR: runtime };
  const scoped = spawnSync("systemd-run", [...limits, "--", "true"], { env, stdio: "ignore" }).status === 0;
  const command = ["-n", "10", "ionice", "-c2", "-n7", process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)];
  const inside = { ...env, BOTKINS_REHEARSAL_SCOPE: scoped ? "limited" : "nice" };
  const ran = scoped
    ? spawnSync("systemd-run", [...limits, "--", "nice", ...command], { env: inside, stdio: "inherit" })
    : spawnSync("nice", command, { env: inside, stdio: "inherit" });
  process.exit(ran.status ?? 2);
}
const limited = process.env.BOTKINS_REHEARSAL_SCOPE === "limited";

const why = cannotSeal();
if (why) stop(why);
const host = existsSync(args.host) ? realpathSync(args.host) : stop("No host at " + args.host);
const data = realpathSync(dataRoot(resolve(args.data ?? join(homedir(), ".local/share/botkins"))));
const wanted = resolve(args.work ?? join(homedir(), ".local/share/botkins-rehearsal"));
const within = (path, folder) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
mkdirSync(wanted, { recursive: true, mode: 0o700 });
const workRoot = realpathSync(wanted);
if (within(workRoot, data)) stop("--work is inside the data folder: the live folder is never written to.");

// What the sealed place gets to see, and nothing else: the host's own folder, node, and the tool.
const hostDir = dirname(host);
const release = existsSync(join(hostDir, "..", "package.json")) && existsSync(join(hostDir, "..", "cli")) ? dirname(hostDir) : hostDir;
const readOnly = [...new Set([release, process.execPath, join(repo, "rust/tests"), join(repo, "desktop/desktop/remote"), join(repo, "desktop/desktop/shell"), join(repo, "desktop/shared")].map((path) => realpathSync(path)))];
const database = join(data, "data", "workspace.db");
for (const mount of readOnly) if (within(database, mount)) stop("Refused: " + mount + " would show the live data to the copy. Put the host under test in a folder of its own.");

/** Copies that a killed rehearsal left behind are private data: they go. */
for (const name of readdirSync(workRoot).filter((name) => /^run-\d+-\d+$/.test(name))) {
  if (!existsSync("/proc/" + name.split("-")[2])) rmSync(join(workRoot, name), { recursive: true, force: true });
}
const work = join(workRoot, "run-" + Date.now() + "-" + process.pid);
const copy = join(work, "copy");
mkdirSync(work, { mode: 0o700 });
const clear = () => rmSync(work, { recursive: true, force: true });
process.on("exit", clear);
let sandbox;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    sandbox?.kill("SIGKILL");
    process.exit(2);
  });

// ── what the computer and the live host were doing ─────────────────────────────────────────────
const pressure = () =>
  Object.fromEntries(
    ["cpu", "io", "memory"].map((name) => {
      const some = existsSync("/proc/pressure/" + name) ? /some avg10=[\d.]+ avg60=[\d.]+ avg300=([\d.]+) total=(\d+)/.exec(readFileSync("/proc/pressure/" + name, "utf8")) : null;
      return [name, { before: Number(some?.[1] ?? 0), total: Number(some?.[2] ?? 0) }];
    }),
  );
/** The holds the live host wrote down in a window of time. Its log is only read. */
function liveHolds(from, to) {
  const file = join(data, "logs/botkins.log");
  if (!existsSync(file)) return undefined;
  const lines = readFileSync(file, "utf8").split("\n");
  const first = Date.parse(lines.find((line) => /^\d{4}-/.test(line))?.split(" ")[0] ?? "");
  const holds = readLog(lines.filter((line) => line.includes("[slow]"))).holds.filter((hold) => hold.end >= from && hold.end < to);
  return { count: holds.length, longest: Math.max(0, ...holds.map((hold) => hold.ms)), total: holds.reduce((sum, hold) => sum + hold.ms, 0), whole: first <= from };
}
/** What this scope used so far. */
function used() {
  if (!limited) return undefined;
  const group = "/sys/fs/cgroup" + readFileSync("/proc/self/cgroup", "utf8").trim().split("::")[1];
  const read = (name) => (existsSync(join(group, name)) ? readFileSync(join(group, name), "utf8") : "");
  const field = (text, name) => Number(new RegExp("^" + name + " (\\d+)", "m").exec(text)?.[1] ?? 0);
  return { cpu: field(read("cpu.stat"), "usage_usec") / 1e6, throttled: field(read("cpu.stat"), "throttled_usec") / 1e6, peak: Number(read("memory.peak")) / 1e9 };
}

// ── the copy ───────────────────────────────────────────────────────────────────────────────────
const started = Date.now();
const before = { pressure: pressure(), load: loadavg()[0] };
const say = (line) => console.log("[rehearsal] " + line);
say("copying " + data + " while it runs");
const copied = await copyData(data, copy, { log: say });
scrub(join(copy, "data/workspace.db"));
const off = proofOfOff(copy);
if (Object.values(off).some(Boolean)) stop("The copy still has something switched on, so no host is started on it: " + JSON.stringify(off));
say("copy made; routines, workflows, triggers, channels, outside tools and queued messages are off; no keys or sign-ins are in it");
const size = sizes(join(copy, "data/workspace.db"));
const bytes = statSync(join(copy, "data/workspace.db")).size;

// ── the rehearsal, sealed ──────────────────────────────────────────────────────────────────────
const result = join(work, "result.json");
const settings = join(work, "settings.json");
const cli = join(hostDir, "botkins");
writeFileSync(settings, JSON.stringify({ host, cli: existsSync(cli) && !lstatSync(cli).isDirectory() ? cli : undefined, copy, work, out: result, minutes }), { mode: 0o600 });
sandbox = sealed({
  work,
  readOnly,
  env: { PATH: dirname(process.execPath) + ":/usr/local/bin:/usr/bin:/bin", HOME: join(work, "home"), TMPDIR: "/tmp", LANG: "C.UTF-8", BOTKINS_TEST_HOST: host },
  command: [process.execPath, join(here, "drive.mjs"), settings],
});
// A host that hangs must not hang the rehearsal. Ending the sealed place ends everything in it.
const patience = setTimeout(() => sandbox.kill("SIGKILL"), (minutes + 40) * 60000);
const code = await new Promise((done) => sandbox.once("exit", (code) => done(code)));
clearTimeout(patience);
if (!existsSync(result)) stop("The rehearsal ended without a result (" + (code ?? "killed") + "). The copy is deleted.");

// ── the report ─────────────────────────────────────────────────────────────────────────────────
const found = JSON.parse(readFileSync(result, "utf8"));
const finished = Date.now();
const after = pressure();
const spent = used();
const cost = [["Copying the live database (SQLite's backup, read only)", (copied.backupMs / 1000).toFixed(0) + " s, then " + (copied.filesMs / 1000).toFixed(0) + " s for the files beside it"]];
cost.push(["Limit", limited ? "CPU " + cpu + "% of " + cpus().length + " cores, CPU weight 20 (the usual is 100), " + memory + " GB, nice 10, lowest disk priority of the normal class" : "nice 10 only: systemd-run could not make a limit"]);
if (spent) cost.push(["Used", spent.cpu.toFixed(0) + " CPU seconds (" + ((spent.cpu / ((finished - started) / 1000)) * 100).toFixed(0) + "% of one core on average, held back by the limit for " + spent.throttled.toFixed(0) + " s), peak memory " + spent.peak.toFixed(1) + " GB"]);
for (const name of ["cpu", "io", "memory"]) {
  const during = (after[name].total - before.pressure[name].total) / 1000 / (finished - started) * 100;
  cost.push(["Time some work on this computer waited for " + name, during.toFixed(1) + "% during the run, " + before.pressure[name].before.toFixed(1) + "% in the 5 min before"]);
}
cost.push(["Load average", before.load.toFixed(1) + " before, " + loadavg()[0].toFixed(1) + " at the end"]);
const [during, earlier] = [liveHolds(started, finished), liveHolds(started - (finished - started), started)];
if (during) {
  const told = (holds) => holds.count + " holds of 250 ms or more, " + (holds.total / 1000).toFixed(1) + " s in all, longest " + holds.longest + " ms";
  cost.push(["The live host's own lock holds during the run (from its log)", told(during)]);
  cost.push(["The same in the equal time before", told(earlier) + (earlier.whole ? "" : " (its log doesn't go back that far)")]);
}

const report = judge({
  ...found,
  minutes,
  limit: "Every wait is a probe's: it asks the host for the workspace lock every 20 ms, on the host's local socket.",
  data:
    "Copy of " + size.bots + " bots, " + size.chats + " chats, " + size.messages + " messages, " + size.turns + " turns, " + size.steps + " steps, database " + (bytes / 1e9).toFixed(1) + " GB.",
  cost,
});
const reports = join(workRoot, "reports");
const file = resolve(args.report ?? join(reports, "rehearsal-" + found.version + "-" + new Date(started).toISOString().replace(/[:.]/g, "-").slice(0, 19) + ".md"));
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, report.text, { mode: 0o600 });
clear();
console.log("\n" + report.text);
say("the copy is deleted: " + (existsSync(work) ? "NO, delete " + work : "yes"));
say("report: " + file);
process.exit(report.passed ? 0 : 1);
