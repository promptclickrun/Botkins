// Counts and times computer use on real windows: model calls, tool calls, window reads, seconds and
// whether the result is right. README.md says how to run it.
//
// With the scripted model the numbers show the mechanism (how many turns and reads a plan takes),
// not what a real model would do. `--real` asks a real one.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { hostFor, startRust } from "../parity/lib.mjs";
import { startModel } from "../parity/model.mjs";
import { ROLES, Stop, TASKS } from "./tasks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    driver: { type: "string" },
    host: { type: "string", multiple: true },
    plans: { type: "string", default: "today" },
    approval: { type: "string" },
    only: { type: "string" },
    // What a model call costs in thought. It is added to the measured time, not waited for.
    think: { type: "string", default: "7" },
    out: { type: "string" },
    real: { type: "boolean", default: false },
    root: { type: "string" },
    provider: { type: "string" },
    model: { type: "string" },
    minutes: { type: "string", default: "10" },
  },
});

function refuse(why) {
  console.error(why + "\nSee " + join(here, "README.md"));
  process.exit(2);
}
if (options.real && !(options.provider && options.model && options.root)) {
  refuse("A real model is only asked when you say which: --real --root <data folder> --provider <id> --model <id>. The bench reads no key: the folder is one you signed the provider in to yourself.");
}
const driver = options.driver && resolve(options.driver);
if (!driver || !existsSync(driver)) refuse("Name the driver to measure with: --driver <path to cua-driver>.");
const list = (text) => text.split(",").map((one) => one.trim()).filter(Boolean);
const approvals = list(options.approval ?? (options.real ? "all" : "all,ask"));
const planSets = options.real ? ["real"] : list(options.plans);
const tasks = TASKS.filter((task) => (!task.platforms || task.platforms.includes(process.platform)) && (!options.only || list(options.only).includes(task.name)));
const hosts = (options.host ?? ["this="]).map((given) => {
  const at = given.indexOf("=");
  return { label: at < 0 ? given : given.slice(0, at), program: given.slice(at + 1) || undefined };
});
const think = Number(options.think);
const ui = ROLES[process.platform];
if (!ui) refuse("The bench has windows for Linux and macOS.");

const scratch = mkdtempSync(join(tmpdir(), "bk-bench-"));
const driverLog = join(scratch, "driver.jsonl");
writeFileSync(driverLog, "");
const logged = () => readFileSync(driverLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

/** How the bench's two apps are started here. */
function appProgram() {
  if (process.platform === "linux") return ["/usr/bin/python3", [join(here, "apps/bench_gtk.py")]];
  const program = join(scratch, "BenchForm");
  const built = spawnSync("swiftc", ["-O", "-o", program, join(here, "apps/bench_mac.swift")], { stdio: "inherit" });
  if (built.status !== 0) refuse("The bench's Mac app didn't build.");
  return [program, []];
}

async function openApps([program, first], kinds, folder) {
  const running = [];
  for (const kind of kinds) {
    const child = spawn(program, [...first, kind, folder], { stdio: ["ignore", "pipe", "inherit"] });
    running.push(child);
    await new Promise((done, fail) => {
      createInterface({ input: child.stdout }).on("line", (line) => line === "ready" && done());
      child.once("exit", (code) => fail(new Error("The " + kind + " app ended: " + code)));
    });
  }
  // Until a window is drawn and on the accessibility bus, a model couldn't have seen it either.
  await sleep(1500);
  const close = async () => {
    for (const child of running) {
      const ended = new Promise((done) => child.once("exit", done));
      child.kill();
      await ended;
    }
  };
  return { close, pids: Object.fromEntries(kinds.map((kind, at) => [kind, running[at].pid])) };
}

/** What the scripted model says next for `task`, given what its tools answered. */
function next(task, plans, pids, results) {
  const script = task[plans](ui, pids);
  try {
    let step = script.next();
    for (const result of results) {
      if (step.done) break;
      step = script.next(result);
    }
    return step.value;
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return "Stopped: " + error.message;
  }
}

const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(""));
const nameOf = (tool) => tool.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "");
let asking = null;
const scripted = async (_last, body) => {
  // A title or a summary is asked for without tools.
  if (!body.tools?.length || !asking) return "Bench";
  asking.calls++;
  const at = body.messages.findLastIndex((message) => message.role === "user" && textOf(message.content).includes("BENCH["));
  const results = body.messages.slice(at + 1).filter((message) => message.role === "tool").map((message) => textOf(message.content));
  asking.answers = results;
  const step = next(asking.task, asking.plans, asking.pids, results);
  if (typeof step === "string") return (asking.said = step);
  asking.tools++;
  const offered = body.tools.find((tool) => nameOf(tool) === step.name);
  return { tools: [{ name: offered?.function.name ?? step.name, arguments: step.arguments }] };
};

/** Approves every card until it is told to stop, and counts them. */
function cards(h) {
  const seen = new Set();
  let over = false;
  const loop = (async () => {
    while (!over) {
      for (const card of h.parts.live?.requests ?? []) {
        if (seen.has(card.id)) continue;
        seen.add(card.id);
        await h.raw("respond", card.id, { action: "approve", reviewed: true }).catch(() => {});
      }
      await sleep(20);
    }
  })();
  return async () => ((over = true), await loop, seen.size);
}

async function measure(h, host, apps, task, plans, approval, bot) {
  const folder = mkdtempSync(join(scratch, task.name + "-"));
  const { close, pids } = await openApps(apps, task.apps, folder);
  const made = await h.raw("createChat", bot);
  const chat = made?.id ?? made;
  await h.until(() => h.chat(chat), "the chat");
  const answered = cards(h);
  const before = logged().length;
  asking = options.real ? null : { task, plans, pids, calls: 0, tools: 0, said: "" };
  const began = performance.now();
  let ended = true;
  try {
    await h.raw("send", chat, "BENCH[" + task.name + "] " + task.ask);
    await h.until(() => h.parts.runs?.some((run) => run.chatId === chat && run.status !== "Working"), "the task to end", Number(options.minutes) * 60000);
  } catch (error) {
    ended = false;
    console.error(task.name + ": " + error.message);
  }
  const seconds = (performance.now() - began) / 1000;
  const shown = await answered();
  const state = Object.fromEntries(task.apps.map((kind) => [kind, JSON.parse(readFileSync(join(folder, kind + ".json"), "utf8"))]));
  await close();
  const driven = logged().slice(before);
  const runs = ((await host.call("snapshot")).runs ?? []).filter((run) => run.chatId === chat);
  const calls = asking ? asking.calls : runs.reduce((sum, run) => sum + (run.usage?.requestCount ?? run.usage?.requests?.length ?? 0), 0);
  const used = asking ? asking.tools : (h.parts.runs ?? []).filter((run) => run.chatId === chat).reduce((sum, run) => sum + (run.steps?.length ?? 0), 0);
  let right = false;
  try {
    right = ended && task.right(state) === true;
  } catch {}
  const row = {
    task: task.name, plans, approval,
    modelCalls: calls, toolCalls: used,
    windowReads: driven.filter((call) => call.name === "get_window_state").length,
    picturedReads: driven.filter((call) => call.name === "get_window_state" && call.picture).length,
    driverFailures: driven.filter((call) => call.failed).map((call) => call.name),
    cards: shown,
    seconds: Number(seconds.toFixed(1)),
    // Measured, plus the thought of each model call that a real model would have added.
    withThinking: Number((seconds + (options.real ? 0 : calls * think)).toFixed(1)),
    right,
  };
  if (!right) row.said = (asking?.said ?? "").slice(0, 900);
  if (!right) row.state = state;
  // What the tools said, for finding out why.
  if (!right) row.answers = asking?.answers?.map((answer) => answer.slice(0, 400));
  return row;
}

async function onHost({ label, program }, model, apps) {
  // A real model is reached over the network, through whatever proxy this computer uses.
  const online = options.real && {
    BOTKINS_PROVIDERS: options.provider,
    ...Object.fromEntries(["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy"].map((name) => [name, process.env[name] ?? ""])),
  };
  const host = await startRust({
    program,
    folder: options.real ? resolve(options.root) : undefined,
    env: { BOTKINS_CUA_DRIVER_BIN: join(here, "driver-tap.mjs"), BENCH_CUA_DRIVER: driver, BENCH_DRIVER_LOG: driverLog, ...online },
  });
  const rows = [];
  try {
    await host.call("setPreferences", [{ aiSharing: "allow", onboarded: true }]);
    const h = await hostFor(host, model);
    if (options.real) await h.raw("setModel", "global", null, { provider: options.provider, model: options.model });
    await h.raw("setPreferences", { computerUse: true, toolLoading: "always" });
    const name = "Bench " + Date.now();
    await host.call("addBot", [{ name, role: "Helper", instructions: "Use the computer tools for what is asked.", color: "blue" }]);
    const bot = (await host.call("snapshot")).bots.find((one) => one.name === name).id;
    // The first app opened on a fresh computer may not answer accessibility for a moment: one task that isn't counted.
    if (!options.real) {
      await h.raw("setPreferences", { approval: approvals[0] });
      await measure(h, host, apps, tasks[0], planSets[0], approvals[0], bot);
    }
    for (const plans of planSets) {
      for (const approval of approvals) {
        await h.raw("setPreferences", { approval });
        for (const task of tasks) {
          const row = { host: label, ...(await measure(h, host, apps, task, plans, approval, bot)) };
          console.log(JSON.stringify(row));
          rows.push(row);
        }
      }
    }
    h.client.stop?.();
  } finally {
    await host.stop();
  }
  return rows;
}

const apps = appProgram();
const model = options.real ? undefined : await startModel(scripted);
const rows = [];
try {
  for (const host of hosts) rows.push(...(await onHost(host, model, apps)));
} finally {
  await model?.close();
}

const columns = ["host", "plans", "approval", "task", "modelCalls", "toolCalls", "windowReads", "cards", "seconds", "withThinking", "right"];
console.log("\n| " + columns.join(" | ") + " |\n|" + columns.map(() => "---").join("|") + "|");
for (const row of rows) console.log("| " + columns.map((column) => row[column]).join(" | ") + " |");
if (options.out) writeFileSync(resolve(options.out), JSON.stringify({ platform: process.platform, scripted: !options.real, thinkSeconds: think, rows }, null, 1) + "\n");
if (!process.env.KEEP) rmSync(scratch, { recursive: true, force: true });
process.exit(0);
