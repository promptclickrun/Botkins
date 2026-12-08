// Botkins Router v2.2 live smoke: three fixed, verifiable coding tasks through a running Botkins, each in a fresh
// scratch git repository added as a project, at one router level. Spends real tokens, so it only runs by hand; nothing
// in CI calls it. Run it once on the build before a router change and once on the build with it, then compare.
//
//   node test/router-live-tasks.mjs [--level ultra|balanced] [--bot <bot>] [--label before|after] [--keep]
//
// For each task it prints: the pattern the router chose, the turn's wall time, its API cost (run.usage.apiCost via
// `botkins usage chat`), the parent's cost (requests with no worker `agent`), the route's stages, and whether the
// task's own check (`node --test`) passes in the repository afterwards. Plus the same for a Single baseline: the same
// task sent to the same chat's model with the router off (`--model <the routed parent>`), for the wall-time ratio.
//
// Needs: Botkins running, Botkins Router on with a pool that has two model families, and a Decision model.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes("--" + name) ? argv[argv.indexOf("--" + name) + 1] : fallback);
const level = opt("level", "ultra");
const label = opt("label", "run");
const keep = argv.includes("--keep");
const cli = (...args) => JSON.parse(execFileSync("botkins", [...args, "--json"], { encoding: "utf8", timeout: 30 * 60_000 }));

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

const status = cli("models", "router");
if (!status.ready && !status.enabled) {
  console.error("Botkins Router is off or has no pool.");
  process.exit(2);
}
const bot = opt("bot", process.env.ROUTER_LIVE_BOT ?? cli("bots", "list")[0]?.id);
const scratch = join(process.env.BOTKINS_DATA ?? join(homedir(), ".local/share/botkins/data"), "scratch");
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

/** One task, on a fresh repo and chat, with `model` ("router" at `level`, or a real model for the baseline). */
function runTask(task, { model, effort }) {
  const dir = join(root, task.name + "-" + (model === "router" ? "routed" : "single"));
  mkdirSync(dir);
  for (const [name, body] of Object.entries(task.files)) writeFileSync(join(dir, name), body);
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "task");
  const project = cli("projects", "add", dir, "--name", "router-live " + task.name + " " + Date.now().toString(36));
  const projectId = project.id ?? project.project?.id;
  const opened = cli("projects", "talk", projectId, "--bot", bot);
  const chatId = opened.chatId ?? opened.id;
  cli("models", "--chat", chatId, "--model", model, ...(effort ? ["--effort", effort] : []));
  const started = Date.now();
  cli("projects", "talk", projectId, task.prompt, "--bot", bot);
  const wall = (Date.now() - started) / 1000;
  const usage = cli("usage", "chat", chatId, "--limit", "1");
  const turn = usage.turns?.[0] ?? usage.latest ?? {};
  const messages = cli("chats", "messages", chatId, "--last", "20").messages ?? [];
  const reply = messages.findLast((m) => m.role === "assistant");
  const result = {
    task: task.name,
    model,
    pattern: reply?.router?.pattern ?? "single",
    parent: reply?.router?.parent?.model ?? turn.model,
    rule: reply?.router?.rule,
    wallS: Math.round(wall),
    apiCost: turn.apiCost ?? null,
    parentCost: turn.parentApiCost ?? null,
    stages: (reply?.router?.workers ?? []).map((w) => w.role),
    passes: passes(dir),
    replies: messages.filter((m) => m.role === "assistant").length,
  };
  if (!keep) cli("projects", "remove", projectId);
  return result;
}

const out = { label, level, bot, tasks: [] };
try {
  for (const task of TASKS) {
    const routed = runTask(task, { model: "router", effort: level });
    const single = runTask(task, { model: routed.parent ?? "router", effort: undefined });
    out.tasks.push({ routed, single, wallRatio: single.wallS ? Math.round((100 * routed.wallS) / single.wallS) / 100 : null });
  }
  const wf = out.tasks.filter((t) => t.routed.pattern !== "single");
  out.summary = {
    workflowTurns: wf.length,
    medianWallRatio: median(wf.map((t) => t.wallRatio).filter(Number.isFinite)),
    routedCost: out.tasks.reduce((a, t) => a + (t.routed.apiCost ?? 0), 0),
    singleCost: out.tasks.reduce((a, t) => a + (t.single.apiCost ?? 0), 0),
    allPass: out.tasks.every((t) => t.routed.passes),
    oneReplyEach: out.tasks.every((t) => t.routed.replies === 1),
  };
} finally {
  if (!keep) rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(out, null, 2));
