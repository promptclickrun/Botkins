// Times computer use with a real model on two hosts, on a Mac somebody owns.
//
//     node real.mjs --before <host> --after <host> --driver <cua-driver> --app <BenchForm> --provider <id> --model <id> --effort <level> --out <file>
//
// Each task runs on both hosts right after another, and who begins changes from task to task, so that what else the
// Mac does meets both alike. Nothing begins while the Mac is busy or in use. The model gets the bench's own windows
// only (guard-tap.mjs) and no tools but those of computer use. The sign-in is used where it is and never read here.
// Pairs that are in the --out file already are kept and not run again.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { hostFor, startRust } from "../parity/lib.mjs";
import { TASKS } from "./tasks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    before: { type: "string" }, after: { type: "string" }, driver: { type: "string" }, app: { type: "string" },
    provider: { type: "string" }, model: { type: "string" }, effort: { type: "string" },
    rounds: { type: "string", default: "10" },
    tasks: { type: "string", default: "form,dialog,two-apps,drawing" },
    out: { type: "string" },
    "max-load": { type: "string", default: "6" },
    // The share of the plan that may be used before this stops.
    "plan-limit": { type: "string", default: "88" },
    minutes: { type: "string", default: "6" },
    // How long this may go on, waiting included. It ends between two pairs, and the same command goes on from there.
    stay: { type: "string", default: "105" },
    look: { type: "boolean", default: false },
  },
});
const out = resolve(options.out);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "bk-real-")));
const PIDS = join(scratch, "pids.json");
const LOG = join(scratch, "driver.jsonl");
writeFileSync(PIDS, "[]");
writeFileSync(LOG, "");
const calls = () => readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const say = (kind, row = {}) => {
  const line = { kind, at: new Date().toLocaleTimeString("en-US"), ...row };
  console.log(JSON.stringify(line));
  appendFileSync(out, JSON.stringify(line) + "\n");
};
const load = () => loadavg().map((one) => Number(one.toFixed(1)));

/** Seconds since somebody touched the mouse or the keyboard. */
function untouched() {
  const said = spawnSync("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4", "-r"], { encoding: "utf8" }).stdout;
  return Number(/"HIDIdleTime" = (\d+)/.exec(said)?.[1] ?? 0) / 1e9;
}
/** Builds and test runs of anybody, which would be timed too. */
const busyWith = () => spawnSync("/bin/ps", ["-axo", "comm="], { encoding: "utf8" }).stdout.split("\n").map((line) => line.split("/").at(-1))
  .filter((name) => ["cargo", "rustc", "xcodebuild", "swift-frontend", "clang", "ld", "XCTRunner", "Simulator"].includes(name) || name.startsWith("qemu-system"));

const LATE = "The time for one go is over. The same command goes on from here.";
const until = Date.now() + Number(options.stay) * 60000;
const late = () => Date.now() > until;

/** When somebody last touched the Mac. Input of the driver itself is not a person's. */
let person = Date.now() - untouched() * 1000;
setInterval(() => {
  const now = Date.now();
  if (untouched() > 0.7) return;
  const all = calls();
  if (!all.slice(-40).some((call) => !["list_apps", "list_windows", "get_window_state"].includes(call.name) && now - call.at < 3000)) person = now;
}, 500).unref();

/** Waits until the Mac is quiet and nobody has been at it for ten minutes. */
async function quiet() {
  let told = "";
  for (;;) {
    if (late()) throw new Error(LATE);
    const [one, five] = load();
    const busy = busyWith();
    const why = busy.length ? "building: " + [...new Set(busy)].join(", ")
      : one > Number(options["max-load"]) ? "load " + one
        : five > 2 * Number(options["max-load"]) ? "the load has not settled: " + five + " over 5 minutes"
          : Date.now() - person < 600000 ? "somebody was at the Mac in the last ten minutes" : "";
    if (!why) return;
    const kind = why.replace(/[\d.]+/g, "");
    if (kind !== told) say("waits", { why });
    told = kind;
    await sleep(10000);
  }
}

/** What the plan has used, as Codex says: percent of each window. The sign-in stays with Codex. */
async function plan() {
  const child = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
  const ask = (message) => child.stdin.write(JSON.stringify(message) + "\n");
  try {
    return await Promise.race([
      sleep(30000).then(() => null),
      new Promise((done) => {
        child.once("error", () => done(null));
        child.once("exit", () => done(null));
        createInterface({ input: child.stdout }).on("line", (line) => {
          const said = JSON.parse(line);
          if (said.id === 1) ask({ method: "initialized" }), ask({ id: 2, method: "account/rateLimits/read" });
          if (said.id !== 2) return;
          const limits = said.result?.rateLimits ?? {};
          const used = ["primary", "secondary"].map((name) => limits[name]?.usedPercent).filter((one) => typeof one === "number");
          done(used.length ? used : null);
        });
        ask({ id: 1, method: "initialize", params: { clientInfo: { name: "bench", title: "Bench", version: "1" } } });
      }),
    ]);
  } finally {
    child.kill();
  }
}

async function openApps(kinds, folder) {
  const running = [];
  for (const kind of kinds) {
    const child = spawn(resolve(options.app), [kind, folder], { stdio: ["ignore", "pipe", "inherit"] });
    running.push(child);
    await new Promise((done, fail) => {
      createInterface({ input: child.stdout }).on("line", (line) => line === "ready" && done());
      child.once("exit", (code) => fail(new Error("The " + kind + " app ended: " + code)));
    });
  }
  writeFileSync(PIDS, JSON.stringify(running.map((child) => child.pid)));
  await sleep(1500);
  return async () => {
    for (const child of running) {
      const ended = new Promise((done) => child.once("exit", done));
      child.kill();
      await ended;
    }
    writeFileSync(PIDS, "[]");
  };
}

async function open(label, program) {
  const root = join(scratch, label);
  mkdirSync(root);
  const online = Object.fromEntries(["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy"].map((name) => [name, process.env[name] ?? ""]));
  const host = await startRust({
    program: resolve(program),
    folder: root,
    env: {
      ...online, BOTKINS_PROVIDERS: options.provider, CODEX_HOME: process.env.CODEX_HOME || join(homedir(), ".codex"),
      BOTKINS_CUA_DRIVER_BIN: join(here, "guard-tap.mjs"), BENCH_CUA_DRIVER: resolve(options.driver), BENCH_DRIVER_LOG: LOG, BENCH_PIDS: PIDS,
    },
  });
  await host.call("setPreferences", [{ aiSharing: "allow", onboarded: true }]);
  const h = await hostFor(host);
  await h.raw("setPreferences", { computerUse: true, toolLoading: "always", approval: "all" });
  await host.call("addBot", [{ name: "Bench", role: "Helper", instructions: "Use the computer tools for what is asked.", color: "blue" }]);
  const bot = (await host.call("snapshot")).bots.find((one) => one.name === "Bench").id;
  // No shell, files, web or mail for this bot: the computer tools alone.
  const families = (await h.raw("botTools", bot)).families.map((one) => one.family ?? one.id);
  for (const family of families) {
    if (family !== "computerUse") await h.raw("setBotToolPolicy", bot, family, "off", { scope: "family" });
  }
  const left = (await h.raw("botTools", bot)).families.filter((one) => (one.setting ?? one.effective) !== "off").map((one) => one.family ?? one.id);
  return { label, host, h, bot, left };
}

/** One task on one host. Answers a row, or null when somebody touched the Mac meanwhile. */
async function measure({ label, host, h, bot }, task, round) {
  const folder = mkdtempSync(join(scratch, task.name + "-"));
  const close = await openApps(task.apps, folder);
  const chat = await h.raw("createChat", bot).then((made) => made?.id ?? made);
  await h.until(() => h.chat(chat), "the chat");
  const first = calls().length;
  const started = load();
  const began = performance.now();
  const from = Date.now();
  const touched = () => person > from;
  let ended = "";
  try {
    await h.raw("send", chat, task.ask);
    const end = Date.now() + Number(options.minutes) * 60000;
    for (;;) {
      const run = h.parts.runs?.find((run) => run.chatId === chat && run.status !== "Working");
      if (run) { ended = run.status; break; }
      if (touched() || Date.now() > end) break;
      await sleep(50);
    }
    if (!ended) await h.raw("stop", chat).catch(() => {});
  } catch (error) {
    ended = "refused: " + error.message.slice(0, 200);
  }
  const seconds = (performance.now() - began) / 1000;
  // What was typed is in the file a moment later.
  await sleep(700);
  const state = Object.fromEntries(task.apps.map((kind) => [kind, JSON.parse(readFileSync(join(folder, kind + ".json"), "utf8"))]));
  await close();
  if (touched()) return null;
  const driven = calls().slice(first).filter((call) => !call.begins);
  const run = ((await host.call("snapshot")).runs ?? []).find((run) => run.chatId === chat);
  let right = false;
  try { right = task.right(state) === true; } catch {}
  return {
    round, host: label, task: task.name, seconds: Number(seconds.toFixed(1)), right, ended: ended || "ran out of time",
    modelCalls: run?.usage?.requestCount ?? run?.usage?.requests?.length ?? null, steps: run?.steps?.length ?? null,
    model: run?.model?.model ?? run?.model, effort: run?.model?.reasoningEffort ?? null,
    windowReads: driven.filter((call) => call.name === "get_window_state").length,
    driverSeconds: Number((driven.reduce((sum, call) => sum + (call.ms ?? 0), 0) / 1000).toFixed(1)),
    refusedByGuard: driven.filter((call) => call.refused).length,
    load: started, ...(!right && { state, error: JSON.stringify(run?.error ?? run?.failure ?? null).slice(0, 400) }),
  };
}

const middle = (numbers) => { const all = [...numbers].sort((a, b) => a - b); return all.length ? (all[(all.length - 1) >> 1] + all[all.length >> 1]) / 2 : NaN; };
function report(rows) {
  const names = [...new Set(rows.map((row) => row.task)), "all"];
  const lines = ["| Task | Host | Runs | Median s | Slowest s | Failed | Model calls (median) |", "|---|---|---|---|---|---|---|"];
  for (const name of names) for (const label of ["before", "after"]) {
    const own = rows.filter((row) => row.host === label && (name === "all" || row.task === name));
    const good = own.filter((row) => row.right).map((row) => row.seconds);
    lines.push("| " + [name, label, own.length, middle(good).toFixed(1), Math.max(...own.map((row) => row.seconds)).toFixed(1), own.length - good.length, middle(own.map((row) => row.modelCalls ?? 0))].join(" | ") + " |");
  }
  return lines.join("\n");
}

const before = existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const rows = before.filter((line) => line.kind === "run").map(({ kind: _kind, at: _at, ...row }) => row);
const hosts = [];
let stopped = "";
let begun = before.find((line) => line.kind === "round begins")?.plan;
try {
  for (const label of ["before", "after"]) hosts.push(await open(label, options[label]));
  for (const one of hosts) say("host", { host: one.label, toolsLeft: one.left });
  if (options.look) {
    const listed = await hosts[0].h.raw("models");
    const models = Array.isArray(listed) ? listed : listed.models ?? [];
    say("models", { shape: Array.isArray(listed) ? "list" : Object.keys(listed), chosen: hosts[0].h.parts.settings?.model, models: models.filter((model) => model.available !== false).map((model) => [model.provider, model.id, model.efforts?.join("/")].join(" ")), plan: await plan() });
  } else {
    for (const { h, bot } of hosts) {
      await h.raw("setModel", "global", null, { provider: options.provider, model: options.model, reasoningEffort: options.effort });
      void bot;
    }
    const tasks = options.tasks.split(",").map((name) => TASKS.find((task) => task.name === name));
    for (let round = 1; round <= Number(options.rounds) && !stopped; round++) {
      if (tasks.every((task) => rows.filter((row) => row.round === round && row.task === task.name).length === 2)) continue;
      const used = await plan();
      say("round begins", { round, load: load(), plan: used });
      begun ??= used;
      if (!used) { stopped = "The plan's limit can't be read."; break; }
      if (Math.max(...used) >= Number(options["plan-limit"])) { stopped = "The plan is close to its limit: " + used.join(" and ") + " percent used."; break; }
      for (const [at, task] of tasks.entries()) {
        if (rows.filter((row) => row.round === round && row.task === task.name).length === 2) continue;
        // Both of a pair count or none does, so that a pause can't favor one side.
        for (let pair; !pair; ) {
          await quiet();
          pair = [];
          for (const one of (round + at) % 2 ? hosts : [...hosts].reverse()) {
            const row = await measure(one, task, round);
            if (!row) {
              say("paused", { why: "somebody touched the Mac", round, task: task.name });
              pair = undefined;
              break;
            }
            pair.push(row);
          }
          for (const row of pair ?? []) say("run", row), rows.push(row);
        }
        // Past the week's limit an account's credits could be spent: nothing is asked after the first word of either.
        const word = rows.slice(-2).find((row) => /credit|usage limit|limit reached|rate limit/i.test(row.error ?? ""));
        if (word) { stopped = "An answer spoke of a limit or credits: " + word.error; break; }
        const now = await plan();
        const pairs = rows.length / 2;
        if (now) say("plan", { pairs, used: now, begun, ...(pairs >= 3 && { allWouldEndAt: Math.round(Math.max(...begun) + ((Math.max(...now) - Math.max(...begun)) / pairs) * Number(options.rounds) * tasks.length) }) });
        if (!now) stopped = "The plan's limit can't be read.";
        else if (Math.max(...now) >= Number(options["plan-limit"])) stopped = "The plan has reached the cap: " + now.join(" and ") + " percent used.";
        if (stopped) break;
      }
      say("round ends", { round, load: load() });
    }
  }
} catch (error) {
  stopped = error.message;
} finally {
  for (const one of hosts) {
    one.h.client.stop?.();
    await one.host.stop();
  }
}
if (stopped) say("stopped", { why: stopped });
if (rows.length) {
  say("end", { load: load(), plan: await plan() });
  writeFileSync(out + ".md", report(rows) + "\n");
  console.log(report(rows));
}
if (!process.env.KEEP) rmSync(scratch, { recursive: true, force: true });
process.exit(stopped ? 1 : 0);
