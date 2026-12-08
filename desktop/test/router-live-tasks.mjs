// Botkins Router v2.2 live smoke: three fixed, verifiable coding tasks through a running Botkins, each in a fresh
// scratch git repository added as a project, at one router level. Spends real tokens, so it only runs by hand; nothing
// in CI calls it. Run it once on the build before a router change and once on the build with it, then compare.
//
//   node test/router-live-tasks.mjs [--level ultra|balanced] [--bot <bot>] [--label before|after] [--keep]
//
// For each task it prints what the run itself saved (read-only from the workspace database, like router-replay.mjs):
// the pattern and rule the router chose, the parent model, the route's stages, the run's wall time (finished - time),
// its API cost (run.usage.apiCost), the parent's own cost (usage requests with no worker `agent`; on v2.2 also the
// rows tagged role "root"/"revise"), and whether the task's own check (`node --test`) passes in the repository after.
// Plus the same for a Single baseline: the same task sent with `--model <the routed parent>`, for the wall-time ratio.
//
// Works against any build that has the `botkins` CLI (0.17.55 = "before", a build of the v2.2 branch = "after").
// Needs: Botkins running, Botkins Router on with a pool that has two model families, and a Decision model.
//   --db <workspace.db>   the running Botkins' database (default: <data>/workspace.db)
//   --root <folder>       where the throwaway task repos go (default ~/botkins-router-live; never a hidden folder)
//   --dry-run             set up each project and chat through the CLI, then remove them; send nothing, spend nothing
//   --compare <before.json> <after.json>   print the before/after table and the two targets from two saved outputs
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes("--" + name) ? argv[argv.indexOf("--" + name) + 1] : fallback);
const level = opt("level", "ultra");
const label = opt("label", "run");
const keep = argv.includes("--keep");
const cli = (...args) => JSON.parse(execFileSync("botkins", [...args, "--json"], { encoding: "utf8", timeout: 30 * 60_000 }));
const dataDir = process.env.BOTKINS_DATA ?? join(homedir(), ".local/share/botkins/data");
const dbPath = opt("db", join(dataDir, "workspace.db"));
/** The saved runs of a chat, newest first (read-only). */
function runsOf(chatId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT data FROM runs WHERE chat_id = ? ORDER BY created_at DESC").all(chatId).map((r) => JSON.parse(r.data));
  } finally {
    db.close();
  }
}
/** "provider/model" of a saved { provider, model }, or null. */
const modelRef = (m) => (m?.provider && m?.model ? m.provider + "/" + m.model : null);
const sum = (rows) => rows.reduce((a, r) => a + (Number.isFinite(r.cost) ? r.cost : 0), 0);
const round = (x, d = 4) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);

const TASKS = [
  {
    name: "interval-merge",
    files: {
      "merge.js": "export function merge(intervals) {\n  return intervals;\n}\n",
      "merge.test.js": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { merge } from './merge.js';\ntest('merges', () => {\n  assert.deepEqual(merge([[1,3],[2,6],[8,10],[15,18]]), [[1,6],[8,10],[15,18]]);\n  assert.deepEqual(merge([[1,4],[4,5]]), [[1,5]]);\n  assert.deepEqual(merge([]), []);\n  assert.deepEqual(merge([[5,6],[1,2]]), [[1,2],[5,6]]);\n});\n",
    },
    prompt: "In this project, implement merge() in merge.js so it merges overlapping intervals (unsorted input, touching intervals merge). Run `node --test` and make it pass. Change only merge.js.",
  },
  {
    name: "lru-cache",
    files: {
      "lru.js": "export class LRU {\n  constructor(capacity) { this.capacity = capacity; }\n  get(key) { return undefined; }\n  set(key, value) {}\n}\n",
      "lru.test.js": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { LRU } from './lru.js';\ntest('evicts least recently used', () => {\n  const c = new LRU(2);\n  c.set('a', 1); c.set('b', 2); c.get('a'); c.set('c', 3);\n  assert.equal(c.get('b'), undefined);\n  assert.equal(c.get('a'), 1);\n  assert.equal(c.get('c'), 3);\n  c.set('a', 9);\n  assert.equal(c.get('a'), 9);\n});\n",
    },
    prompt: "In this project, implement the LRU cache in lru.js (get and set in O(1), evicting the least recently used key past capacity; set on an existing key updates it and makes it most recent). Run `node --test` and make it pass. Change only lru.js.",
  },
  {
    name: "csv-parse",
    files: {
      "csv.js": "export function parse(text) {\n  return text.split('\\n').map((line) => line.split(','));\n}\n",
      "csv.test.js": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { parse } from './csv.js';\ntest('quoted fields', () => {\n  assert.deepEqual(parse('a,b\\n1,\"x,y\"'), [['a','b'],['1','x,y']]);\n  assert.deepEqual(parse('\"he said \"\"hi\"\"\",2'), [['he said \"hi\"','2']]);\n  assert.deepEqual(parse('a,b\\n'), [['a','b']]);\n  assert.deepEqual(parse('\"multi\\nline\",z'), [['multi\\nline','z']]);\n});\n",
    },
    prompt: "In this project, fix parse() in csv.js to follow RFC 4180: quoted fields may hold commas, newlines and doubled quotes, and a trailing newline adds no empty row. Run `node --test` and make it pass. Change only csv.js.",
  },
];

const dryRun = argv.includes("--dry-run");
if (argv.includes("--compare")) {
  const [a, b] = argv.slice(argv.indexOf("--compare") + 1).map((f) => JSON.parse(readFileSync(f, "utf8")));
  const row = (o) => o.summary;
  // Only tasks that were workflow turns (not Single) in both runs, with a known parent cost in both, are compared.
  const matched = b.tasks
    .map((t, i) => ({ before: a.tasks[i]?.routed, after: t.routed }))
    .filter((p) => p.before && p.before.task === p.after.task && p.before.pattern !== "single" && p.after.pattern !== "single" && Number.isFinite(p.before.parentCost) && Number.isFinite(p.after.parentCost));
  const beforeCost = matched.reduce((s, p) => s + p.before.parentCost, 0);
  const afterCost = matched.reduce((s, p) => s + p.after.parentCost, 0);
  const costDrop = matched.length && beforeCost > 0 ? round(1 - afterCost / beforeCost, 3) : null;
  const wall = row(b).medianWallRatio;
  console.log(JSON.stringify({
    before: { label: a.label, ...row(a) },
    after: { label: b.label, ...row(b) },
    targets: {
      // "not comparable" when there is nothing to judge: no workflow turn after, or no matched task with known costs.
      workflowWallVsSingle: Number.isFinite(wall) && row(b).workflowTurns > 0 ? { after: wall, target: "<= 2.5", met: wall <= 2.5 } : { met: "not comparable", reason: "no workflow turn with a wall time in the after run" },
      parentCostDropOnWorkflowTurns: costDrop !== null ? { drop: costDrop, matchedTasks: matched.map((p) => p.after.task), target: ">= 0.60", met: costDrop >= 0.6 } : { met: "not comparable", reason: "no task was a workflow turn with a known parent cost in both runs" },
    },
    perTask: b.tasks.map((t, i) => ({ task: t.routed.task, before: a.tasks[i]?.routed && { pattern: a.tasks[i].routed.pattern, wallS: a.tasks[i].routed.wallS, apiCost: a.tasks[i].routed.apiCost, parentCost: a.tasks[i].routed.parentCost, passes: a.tasks[i].routed.passes }, after: { pattern: t.routed.pattern, wallS: t.routed.wallS, apiCost: t.routed.apiCost, parentCost: t.routed.parentCost, passes: t.routed.passes, stages: t.routed.stages } })),
  }, null, 2));
  process.exit(0);
}
const status = cli("models", "router");
/** A real model for the dry run's Single leg: the router pool's first available model, else the catalog's first. */
let dryPick;
function dryModel() {
  if (dryPick) return dryPick;
  const catalog = cli("models");
  const ok = new Set(catalog.filter((m) => m.available !== false).map((m) => m.ref));
  const pooled = (status.pool ?? []).map((e) => e.provider + "/" + e.model).find((ref) => ok.has(ref));
  dryPick = pooled ?? [...ok][0];
  if (!dryPick) throw new Error("No available model to set on the Single chat.");
  return dryPick;
}
if (!status.ready && !status.enabled) {
  console.error("Botkins Router is off or has no pool.");
  process.exit(2);
}
const bot = opt("bot", process.env.ROUTER_LIVE_BOT ?? cli("bots", "list")[0]?.id);
// A project folder can't be a hidden one (`botkins projects add` refuses), so the task repos live in a visible folder
// of the home folder, made for this run and removed after (unless --keep). --root picks another.
const scratch = opt("root", join(homedir(), "botkins-router-live"));
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, "router-live-"));
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.email=smoke@botkins", "-c", "user.name=smoke", "-c", "commit.gpgSign=false", ...a], { encoding: "utf8" });
const passes = (cwd) => {
  try {
    execFileSync(process.execPath, ["--test"], { cwd, stdio: "ignore", timeout: 120_000 });
    return true;
  } catch {
    return false;
  }
};
const median = (l) => {
  const s = [...l].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null;
};

/**
 * The bot's access to the throwaway projects. `bots access --project` sets the whole list, so each change reads the
 * list as it is right now and adds or takes out only this run's own project: any change you (or another agent) make
 * to the bot's access during the run stays. A bot with access to every project needs no change.
 */
const granted = [];
function setAccess(change) {
  const now = cli("bots", "access", bot);
  if (now.all) return;
  const ids = change(now.projects.map((p) => p.id));
  cli("bots", "access", bot, ...(ids.length ? ids.flatMap((id) => ["--project", id]) : ["--none"]));
}
function grant(projectId) {
  granted.push(projectId);
  setAccess((ids) => (ids.includes(projectId) ? ids : [...ids, projectId]));
}
function revoke(projectId) {
  const i = granted.indexOf(projectId);
  if (i < 0) return;
  granted.splice(i, 1);
  setAccess((ids) => ids.filter((id) => id !== projectId));
}
const made = new Map(); // projectId -> the throwaway chats opened in it
const quiet = (...args) => {
  try {
    execFileSync("botkins", args, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
};
/** Removes a throwaway project and its chats (`projects remove` keeps a project's chats), and its access grant. */
function dropProject(projectId) {
  for (const chatId of made.get(projectId) ?? []) quiet("chats", "delete", chatId, "--yes");
  made.delete(projectId);
  revoke(projectId);
  if (!quiet("projects", "remove", projectId, "--yes")) console.error("Couldn't remove the throwaway project " + projectId + ": remove it by hand.");
}
/** At the end: the bot's access to any throwaway project still on its list (one kept with --keep) goes. */
function restoreAccess() {
  for (const projectId of [...granted]) revoke(projectId);
}

/**
 * One task, on a fresh repo and an ordinary chat in its project, with `model`: "router" (Botkins Router at `level`) or a real
 * "provider/model" for the Single baseline. Reads the result from the saved run, never from the reply text.
 */
function runTask(task, { model, level: routerLevel }) {
  const dir = join(root, task.name + "-" + (model === "router" ? "routed" : "single"));
  mkdirSync(dir);
  for (const [name, body] of Object.entries(task.files)) writeFileSync(join(dir, name), body);
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "task");
  const project = cli("projects", "add", dir, "--name", "router-live " + task.name + " " + Date.now().toString(36));
  const projectId = project.id ?? project.project?.id;
  grant(projectId);
  made.set(projectId, []);
  // An ordinary chat in the project: its tools work in the project's folder (a project's own chat never does), and
  // yolo approves each request inside the sandbox with no terminal to ask at. Nothing is sent yet.
  const opened = cli("projects", "chat", projectId, "--bot", bot, "--mode", "yolo", "--yes");
  const chatId = opened.chatId;
  if (!chatId) throw new Error("projects chat gave no chat id for " + task.name + ".");
  made.get(projectId).push(chatId);
  // `models --chat --model router --effort <level>` picks a Botkins Router level; a real model takes no effort here.
  cli("models", "--chat", chatId, "--model", model === "router" ? "router" : model, ...(model === "router" ? ["--effort", routerLevel] : []));
  if (dryRun) {
    const set = runsOf(chatId);
    dropProject(projectId);
    return { task: task.name, model, chatId, projectId, dryRun: true, runsSoFar: set.length };
  }
  const before = new Set(runsOf(chatId).map((r) => r.id));
  // `chat -m` sends the message and returns when the turn has finished (its reply printed).
  execFileSync("botkins", ["chat", bot, "--chat", chatId, "-m", task.prompt, "--yes"], { encoding: "utf8", timeout: 30 * 60_000, stdio: ["ignore", "ignore", "inherit"] });
  const run = runsOf(chatId).find((r) => !before.has(r.id));
  if (!run) throw new Error("No saved run for " + task.name + " in chat " + chatId + ".");
  if (!Number.isFinite(run.finished)) throw new Error("The run of " + task.name + " is still " + (run.status ?? "unfinished") + ".");
  const requests = run.usage?.requests ?? [];
  // The parent's own legs: no worker agent. On v2.2 the router's tool-less legs carry an agent id, and the root's and
  // the revise's rows are tagged; on 0.17.55 the workers' rows carry their agent id.
  const parentRows = requests.filter((r) => !r.agent);
  const messages = cli("chats", "messages", chatId, "--last", "20").messages ?? [];
  const result = {
    task: task.name,
    model,
    runId: run.id,
    status: run.status,
    pattern: run.router?.pattern ?? "single",
    rule: run.router?.rule ?? null,
    parent: modelRef(run.router?.parent) ?? modelRef(run.model),
    stages: (run.route ?? []).map((st) => st.kind + (st.status && st.status !== "done" ? ":" + st.status : "")),
    roles: [...new Set(requests.map((r) => r.role ?? (r.agent ? "worker" : "parent")))],
    wallS: Number.isFinite(run.finished) && Number.isFinite(run.time) ? round((run.finished - run.time) / 1000, 1) : null,
    apiCost: round(run.usage?.apiCost ?? sum(requests)),
    parentCost: round(sum(parentRows)),
    passes: passes(dir),
    replies: messages.filter((m) => m.role === "assistant").length,
  };
  if (!keep) dropProject(projectId);
  return result;
}

const out = { label, level, bot, tasks: [] };
try {
  for (const task of TASKS) {
    const routed = runTask(task, { model: "router", level });
    if (dryRun) {
      out.tasks.push({ routed, single: runTask(task, { model: dryModel() }) });
      continue;
    }
    if (!routed.parent) throw new Error("The routed run of " + task.name + " names no parent model.");
    const single = runTask(task, { model: routed.parent });
    out.tasks.push({ routed, single, wallRatio: single.wallS ? Math.round((100 * routed.wallS) / single.wallS) / 100 : null });
  }
  if (dryRun) throw Object.assign(new Error("dry run"), { dry: true });
  const wf = out.tasks.filter((t) => t.routed.pattern !== "single");
  out.summary = {
    workflowTurns: wf.length,
    medianWallRatio: median(wf.map((t) => t.wallRatio).filter(Number.isFinite)),
    medianWorkflowWallS: median(wf.map((t) => t.routed.wallS).filter(Number.isFinite)),
    workflowParentCost: round(wf.reduce((a, t) => a + (t.routed.parentCost ?? 0), 0)),
    routedCost: out.tasks.reduce((a, t) => a + (t.routed.apiCost ?? 0), 0),
    singleCost: out.tasks.reduce((a, t) => a + (t.single.apiCost ?? 0), 0),
    allPass: out.tasks.every((t) => t.routed.passes),
    oneReplyEach: out.tasks.every((t) => t.routed.replies === 1),
  };
} catch (error) {
  if (!error?.dry) throw error;
} finally {
  // Projects (and their chats) a failed task left behind go too, unless --keep; then the bot's access goes back.
  if (!keep) for (const projectId of [...made.keys()]) dropProject(projectId);
  restoreAccess();
  if (!keep) {
    rmSync(root, { recursive: true, force: true });
    try {
      if (!readdirSync(scratch).length) rmSync(scratch, { recursive: true, force: true });
    } catch {}
  }
}
console.log(JSON.stringify(out, null, 2));
