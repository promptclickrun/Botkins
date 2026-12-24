// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript modules in desktop/desktop, run as they are.
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(here, "../../../../desktop/desktop");
const load = (file) => import(pathToFileURL(join(host, file)).href);
const limits = await load("task-limits.mjs");
const rules = await load("link/task-pipelines.mjs");
const tasks = await load("tasks.mjs");

const cases = [];
const record = (fn, call, ...args) => {
  const copy = JSON.parse(JSON.stringify(args));
  let out;
  try {
    const value = call(...JSON.parse(JSON.stringify(args)));
    out = value === undefined ? {} : { ok: JSON.parse(JSON.stringify(value)) };
  } catch (error) {
    out = { error: String(error.message) };
  }
  cases.push({ fn, args: copy, ...out });
};
const each = (fn, call, lists) => lists.forEach((args) => record(fn, call, ...args));

// Limits.
const values = [0, 1, 5, 9999, 10000, -1, 2.5, "4", true, null, undefined, "", NaN];
for (const key of ["tasksMax", "tasksPerBot"]) each("taskLimitField", limits.taskLimitField, values.map((v) => [key, v]));
const envs = [
  {}, { BOTKINS_TASKS_MAX: "10", BOTKINS_TASKS_PER_BOT: "5" }, { BOTKINS_TASKS_MAX: "unlimited", BOTKINS_TASKS_PER_BOT: "0" }, { BOTKINS_TASKS_MAX: "-3" },
  { BOTKINS_TASKS_MAX: "999999" }, { BOTKINS_TASKS_MAX: "lots" }, { BOTKINS_TASKS_MAX: "2.5" }, { BOTKINS_TASKS_MAX: " None " }, { BOTKINS_TASKS_PER_BOT: " 7 " },
  { BOTKINS_TASKS_MAX: "1234567" }, { BOTKINS_TASKS_MAX: "-0" },
];
const settings = [{}, { tasksMax: 4, tasksPerBot: 2 }, { tasksMax: 0, tasksPerBot: 0 }, { tasksMax: 200 }, { tasksMax: -4 }, { tasksMax: "3" }, null, { tasksPerBot: 10000 }];
each("taskLimits", limits.taskLimits, envs.flatMap((env) => settings.map((s) => [s, env])));
each("atLimit", limits.atLimit, [[1000000, 0], [2, 3], [3, 3], [0, 1], [4, 3]]);

// Lanes.
const lanes = [...tasks.LANES, "archived", "nowhere", ""];
each("allowedTransition", tasks.allowedTransition, lanes.flatMap((a) => lanes.map((b) => [a, b])));

// Details diff.
const text = (n, prefix = "line") => Array.from({ length: n }, (_, i) => prefix + " " + i).join("\n");
each("formatDetailsDiff", tasks.formatDetailsDiff, [
  ["", ""], ["a", "a"], ["", "new text"], ["old text", ""], ["a\nb\nc", "a\nB\nc"], ["a\nb\nc", "a\nc"], ["a\nc", "a\nb\nc"], [text(5), text(5, "other")],
  [text(40), text(40, "x") + "\nextra"], ["x".repeat(5000), "y".repeat(5000)], ["a\r\nb", "a\nb"], ["héllo\nwörld", "héllo\nwörld!"], ["  a  \nb", "a\nb"],
  ["a\n\n\nb", "a\nb"], ["😀 one\ntwo", "😀 one\nthree"],
]);
each("formatDetailsDiffMax", (a, b, max) => tasks.formatDetailsDiff(a, b, { maxChars: max }), [
  [text(10), text(10, "z"), 100], [text(10), text(10, "z"), 10], [text(3), text(3, "q"), 0], ["a", "b", 5], ["😀".repeat(30), "🙂".repeat(30), 20], [text(30), "", 50],
]);

// Pipelines.
const software = rules.SOFTWARE_PIPELINE;
const auto = rules.SOFTWARE_AUTONOMOUS_PIPELINE;
const custom = { id: "wf1", mode: "pipeline", name: "Mine", projectId: "p1", stages: rules.normalizeStages([
  { id: "a", name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "orchestrator", where: "worktree" }, exitGate: { kind: "auto" } },
  { id: "b", name: "Check", mappedStatus: "review", entryAction: { kind: "review" }, exitGate: { kind: "reviewers_any", sendBackTo: "a" } },
  { id: "c", name: "Ship", mappedStatus: "review", entryAction: { kind: "ship", mode: "pr" }, exitGate: { kind: "merged" } },
  { id: "d", name: "Done", mappedStatus: "done", entryAction: { kind: "none" }, exitGate: { kind: "auto" } },
]) };
const pipes = [software, auto, custom];
const stageIds = (p) => [...p.stages.map((s) => s.id), "nope", "", null];
each("normalizeStage", (raw, index, strict) => rules.normalizeStage(raw, index, { strict }), [false, true].flatMap((strict) => [
  [null, 0, strict], [undefined, 1, strict], ["x", 0, strict], [[], 0, strict], [{}, 0, strict], [{ id: "A B", name: " Name " }, 2, strict],
  [{ id: "s", name: "S", mappedStatus: "bogus" }, 0, strict], [{ id: "s", name: "S", mappedStatus: "review" }, 0, strict],
  [{ id: "s", name: "x".repeat(200) }, 0, strict], [{ id: "s", name: "S", entryAction: { kind: "run", actor: "zzz", where: "moon", prompt: "p".repeat(9000) } }, 0, strict],
  [{ id: "s", name: "S", entryAction: { kind: "run", actor: "verifier", where: "worktree", prompt: "go" } }, 0, strict], [{ id: "s", name: "S", entryAction: { kind: "teleport" } }, 0, strict],
  [{ id: "s", name: "S", entryAction: { kind: "ship", mode: "pr" } }, 0, strict], [{ id: "s", name: "S", entryAction: { kind: "ship", mode: "zip" } }, 0, strict],
  [{ id: "s", name: "S", exitGate: { kind: "merged" } }, 0, strict], [{ id: "s", name: "S", exitGate: { kind: "magic" } }, 0, strict], [{ id: "s", name: "S", exitGate: "person_approval" }, 0, strict],
  [{ id: "s", name: "S", exitGate: { kind: "reviewers_all", sendBackTo: "prev" } }, 0, strict], [{ id: "s", name: "S", exitGate: { kind: "auto", sendBackTo: 7 } }, 0, strict],
  [{ id: "s", name: "S", entryAction: "run" }, 0, strict], [{ id: "s", name: "S", exitGate: null }, 0, strict], [{ id: 5, name: 6 }, 0, strict], [{ name: "Only name" }, 3, strict],
]));
each("normalizeStages", (list, strict) => rules.normalizeStages(list, { strict }), [false, true].flatMap((strict) => [
  [null, strict], [[], strict], ["x", strict], [software.stages, strict], [auto.stages, strict], [custom.stages, strict],
  [Array.from({ length: 13 }, (_, i) => ({ id: "s" + i, name: "S" + i })), strict], [Array.from({ length: 12 }, (_, i) => ({ id: "s" + i, name: "S" + i })), strict],
  [[{ id: "a", name: "A" }, { id: "a", name: "B" }], strict], [[{ id: "a", name: "A" }, { id: "b", name: "A" }], strict], [[{ id: "a", name: "A" }, null], strict],
  [[{ id: "a", name: "A", exitGate: { kind: "auto", sendBackTo: "zzz" } }], strict], [[{ id: "a", name: "A", exitGate: { kind: "auto", sendBackTo: "b" } }, { id: "b", name: "B" }], strict],
  [[{ name: "A" }, { name: "A" }], strict], [[{ name: "A", mappedStatus: "later" }, { name: "B", mappedStatus: "done" }, { name: "C", mappedStatus: "ready" }], strict],
]));
each("isPipeline", (wf) => rules.isPipeline(wf), [[null], [{}], [{ mode: "pipeline" }], [{ mode: "pipeline", stages: [] }], [{ mode: "x", stages: [] }], [custom], [software]]);
each("pipelinesFor", rules.pipelinesFor, [
  [[custom, { id: "x", mode: "pipeline", projectId: "p2", stages: [] }, { id: "y", mode: "other" }, { id: "z", mode: "pipeline", stages: [] }]], [[custom], "p1"], [[custom], "p2"],
  [[], null], [[custom, { ...custom, id: "wf2", projectId: null }], "p1"], [[custom, { ...custom, id: "wf2", projectId: null }], null],
]);
each("findPipeline", rules.findPipeline, [[[custom], "wf1"], [[custom], "builtin:software"], [[custom], "builtin:software-autonomous"], [[custom], "none"], [[], "wf1"], [[{ id: "q", mode: "x" }], "q"]]);
const board = [
  { id: "t1", pipelineId: "own" }, { id: "t2", kind: "epic", pipelineId: "epicP" }, { id: "t3", parentId: "t2" }, { id: "t4", parentId: "t3" }, { id: "t5", kind: "epic" },
  { id: "t6", parentId: "t5", projectId: "p1" }, { id: "t7", parentId: "t7" }, { id: "t8", parentId: "t9" }, { id: "t9", parentId: "t8" }, { id: "t10", projectId: "p1" },
  { id: "t11", kind: "epic", projectId: "p1" }, { id: "t12", parentId: "t3", pipelineId: "" }, { id: "t13", projectId: "gone" }, { id: "t14", parentId: "t2", pipelineId: "own2" },
];
const projects = [{ id: "p1", defaultPipelineId: "projP" }, { id: "p2" }];
each("pipelineIdOf", (task, tasks, projects) => rules.pipelineIdOf(task, { tasks, projects }), board.map((t) => [t, board, projects]));
const tasksIn = (p) => [
  { id: "a", status: "ready" }, { id: "b", status: "working" }, { id: "c", status: "blocked" }, { id: "d", status: "review" }, { id: "e", status: "done" }, { id: "f", status: "later" },
  { id: "g", status: "ready", stageId: p.stages[p.stages.length - 1].id }, { id: "h", status: "ready", stageId: "gone" }, { id: "i", status: "archived" }, { id: "j", status: "nowhere" },
];
for (const p of pipes) each("stageOf", rules.stageOf, tasksIn(p).map((t) => [t, p]));
each("stageOf", rules.stageOf, [[{ id: "x" }, { stages: [] }], [{ id: "x", status: "done" }, { stages: [] }], [{ id: "x", status: "done" }, custom]]);
for (const p of pipes) each("stageIndex", rules.stageIndex, stageIds(p).map((id) => [p, id]));
each("stageIndex", rules.stageIndex, [[null, "a"], [{}, "a"], [{ stages: [] }, "a"]]);
for (const p of pipes) {
  each("nextStage", rules.nextStage, stageIds(p).map((id) => [p, id]));
  each("sendBackStage", rules.sendBackStage, stageIds(p).map((id) => [p, id]));
}
each("verdictOf", rules.verdictOf, [
  ["Verdict: pass"], ["verdict : PASSED"], ["  VERDICT:fail"], ["Looks fine.\nVerdict: failed\nmore"], ["verdict: passing"], ["verdict: pass_"], ["verdict: failx"], ["no verdict"], [""], [null], [undefined],
  ["x verdict: pass"], ["verdict\n: pass"], ["verdict:\npass"], ["a\r\nverdict: fail"], ["Verdict: Fail."], ["verdict: pass!"], ["verdict: passé"], ["verdict: fail\u2028x"], ["\tverdict: pass"],
  ["first\nverdict: maybe\nverdict: fail"], [42], ["ＶＥＲＤＩＣＴ: pass"], ["verdict:pass9"], ["verdict: pass-ish"], ["verdict: failed, redo"],
]);
each("gateLabel", rules.gateLabel, [["auto"], ["person_approval"], ["reviewers_all"], ["reviewers_any"], ["checks_pass"], ["merged"], ["x"], [null], [undefined], [{ kind: "merged" }], [{ kind: "zzz" }], [{}], [7]]);
each("entryLabel", rules.entryLabel, [
  [null], [undefined], [{}], [{ kind: "none" }], [{ kind: "run" }], [{ kind: "run", actor: "orchestrator" }], [{ kind: "run", actor: "verifier", where: "worktree" }], [{ kind: "run", actor: "assignee", where: "chat" }],
  [{ kind: "run", actor: "x", where: "worktree" }], [{ kind: "ship" }], [{ kind: "ship", mode: "pr" }], [{ kind: "ship", mode: "bring_in" }], [{ kind: "review" }], [{ kind: "zzz" }], ["run"],
]);
for (const p of pipes) each("pipelineLanes", rules.pipelineLanes, [[p, tasksIn(p)], [p, []], [p, [{ id: "k", kind: "epic", status: "ready" }, { id: "l", status: "archived" }]]]);
each("pipelineLanes", rules.pipelineLanes, [[null, []], [{ stages: [] }, []], [custom, null], [undefined, []]]);
const history = (p) => [
  { stageId: p.stages[0].id, enteredAt: 1000, exitedAt: 2000, outcome: "passed" }, { stageId: p.stages[1].id, enteredAt: 2000 }, { stageId: p.stages[1].id, enteredAt: 3000, outcome: "sent_back" },
];
for (const p of pipes) {
  const stage = (i) => p.stages[i].id;
  each("stageProgress", rules.stageProgress, [
    [{ id: "a", status: "ready", stageHistory: history(p) }, p, 10_000], [{ id: "a", status: "review", stageId: stage(1), stageHistory: history(p) }, p, 10_000],
    [{ id: "a", status: "review", stageId: stage(1), stageHistory: history(p), gate: { stageId: stage(1), waitingOn: [{ kind: "person", id: "owner" }] } }, p, 10_000],
    [{ id: "a", status: "done", stageHistory: history(p) }, p, 10_000], [{ id: "a", status: "working", stageHistory: history(p) }, p, 500], [{ id: "a", status: "ready" }, p, 10_000],
    [{ id: "a", status: "later", stageId: "gone" }, p, 10_000],
  ]);
}
each("stageProgress", rules.stageProgress, [[null, custom, 1], [{ id: "a" }, null, 1], [{ id: "a" }, { stages: [] }, 1]]);
const gated = (waiting) => ({ gate: { waitingOn: waiting } });
each("gateWaitsOn", rules.gateWaitsOn, [
  [gated([{ kind: "person", id: "owner" }]), "owner"], [gated([{ kind: "person", id: "sam" }]), "owner"], [gated([{ kind: "bot", id: "owner" }]), "owner"], [gated([]), "owner"], [gated(null), "owner"],
  [{}, "owner"], [null, "owner"], [gated([null, { kind: "person", id: "o" }]), "o"],
]);
each("gateNeedsPerson", rules.gateNeedsPerson, [[gated([{ kind: "person", id: "x" }])], [gated([{ kind: "bot" }])], [gated([])], [gated(null)], [{}], [null], [gated([null])]]);

mkdirSync(join(here, "golden"), { recursive: true });
writeFileSync(join(here, "golden/pure.json"), JSON.stringify(cases));
console.log(cases.length + " cases");

// Whole scenarios on a real JavaScript Workspace (tests/scenario-js.mjs, steps in tests/scenarios.mjs).
const { scenarios } = await import("./scenarios.mjs");
const { runScenario } = await import("./scenario-js.mjs");
const only = process.env.SCENARIO;
const ran = [];
let steps = 0;
for (const scenario of scenarios) {
  if (only && scenario.name !== only) continue;
  const trace = await runScenario(scenario);
  steps += trace.length;
  ran.push({ ...scenario, trace });
}
// Compressed: the traces repeat a task whole at each step, and the file is about 30 times smaller.
if (!only) writeFileSync(join(here, "golden/scenarios.json.gz"), gzipSync(JSON.stringify(ran), { level: 9 }));
else console.log(JSON.stringify(ran[0]?.trace, null, 1));
console.log(ran.length + " scenarios, " + steps + " steps");
process.exit(0);
