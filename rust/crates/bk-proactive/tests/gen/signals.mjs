import { mod, record, save } from "../lib.mjs";

const NOW = Date.UTC(2026, 11, 21, 18, 0);
const H = 3_600_000;

const RUNS = [
  { id: "r1", chatId: "c1", status: "Needs you", scheduleId: "s1", title: "Morning brief", time: NOW - 2 * H, finished: NOW - H, detail: "The calendar did not answer" },
  { id: "r2", chatId: "c2", status: "failed", taskId: "t1", title: "Build the report", time: NOW - 30 * H, finished: NOW - 29 * H },
  { id: "r3", chatId: "c3", status: "Error", scheduleId: "s2", title: "x".repeat(150), time: NOW - H, detail: "d".repeat(300) },
  { id: "r4", chatId: "c4", status: "Completed", stoppedOpen: true, plan: { open: [1, 2, 3] }, title: "Plan it", time: NOW - 3 * H, finished: NOW - 2 * H },
  { id: "r5", chatId: "c4", status: "Completed", stoppedOpen: true, plan: { open: 1 }, title: "Plan it again", time: NOW - 2 * H, finished: NOW - H },
  { id: "r6", chatId: "c5", status: "Completed", stoppedOpen: true, plan: { open: "2" }, title: "Old plan", time: NOW - 40 * H },
  { id: "r7", chatId: "c6", status: "failed", title: "Plain turn failed", time: NOW - H },
  { id: "r8", chatId: "c7", status: "Needs you", scheduleId: "s3", title: "No time", time: 0 },
  { id: "r9", chatId: "c8", status: "Completed", stoppedOpen: true, plan: {}, title: "no open", time: NOW - H },
  { id: "r10", chatId: "c9", status: "failed", taskId: "t2", title: 5, time: NOW - 50 * H, finished: NOW - 49 * H },
  { id: "r11", chatId: "c4", status: "failed", scheduleId: "s5", title: "Later in c4", time: NOW - 30 * 60_000 },
  { id: "r12", chatId: "c10", status: "Completed", stoppedOpen: true, plan: { open: -2 }, title: "neg", time: NOW - H },
  { id: "r13", chatId: "c10", status: "Needs you", scheduleId: "s6", title: "Q\u2603 “quoted”", time: 1e17 },
];
const TASKS = [
  { id: "k1", title: "Ship it", status: "blocked", updatedAt: NOW - 5 * H, problem: "waiting for a key" },
  { id: "k2", title: "Review me", status: "review", updatedAt: NOW - 6 * H },
  { id: "k3", title: "Fresh", status: "blocked", updatedAt: NOW - H },
  { id: "k4", title: "Working", status: "working", updatedAt: NOW - 10 * H },
  { id: "k5", title: "Reviewed", status: "review", reviewerBotId: "bot-2", updatedAt: NOW - 9 * H },
  { id: "k6", title: "Gate", status: "review", gate: { kind: "approval", waitingOn: [{ kind: "person", id: "owner" }] }, updatedAt: NOW - 9 * H },
  { id: "k7", title: "L".repeat(200), status: "blocked", updatedAt: NOW - 8 * H, problem: "p".repeat(300) },
];
const REQUESTS = [
  { id: "q1", title: "Allow the shell?", kind: "permission", time: NOW - H, chatId: "c1" },
  { id: "q2", title: "Which file?", kind: "question", time: NOW - 5 * 60_000, chatId: "c1" },
  { id: "q3", title: "Secret please", kind: "secure", createdAt: NOW - 2 * H, chatId: "c2" },
  { id: "q4", title: "No time", kind: "question", chatId: "c3" },
  { id: "q5", title: "z".repeat(300), kind: "question", time: NOW - 3 * H, chatId: "c3" },
];

export default async function () {
  const m = await mod("proactive.mjs");
  const list = [];
  const scopes = {
    all: { run: () => true, task: () => true, request: () => true },
    some: { run: (r) => r.chatId !== "c2" && r.chatId !== "c7", task: (t) => t.id !== "k3", request: (r) => r.chatId !== "c2" },
    none: { run: () => false, task: () => false, request: () => false },
  };
  const names = Object.keys(scopes);
  const watches = [["runs", "tasks", "requests"], ["runs"], ["tasks"], ["requests"], [], ["runs", "context"]];
  const keeps = [[], ["run:r2"], ["run:r2", "run:r13"]];
  const revisits = [[], [m.signalPointer ? "" : ""]];
  for (const scope of names) for (const watch of watches) for (const keep of keeps) for (const at of [NOW, NOW + 10 * H, NOW - 100 * H]) {
    const s = scopes[scope];
    record(list, "signals", ["state", "requests", watch, at, scope, keep, []], () => m.signals({ runs: RUNS, tasks: TASKS }, REQUESTS, watch, at, s, new Set(keep), []));
  }
  // Review lookups point at runs by their pointers.
  const l = await mod("proactive-learning.mjs");
  const pointers = [["routine", "r1"], ["task", "r2"], ["turn", "r4"], ["turn", "r5"], ["routine", "r3"]].map(([entity, runId]) => l.signalPointer({ signalMeta: { entity, runId } }));
  for (const pick of [[0], [1], [2], [3], [4], [0, 1, 2, 3, 4]]) {
    const revisiting = pick.map((i) => pointers[i]);
    for (const at of [NOW, NOW + 60 * H]) record(list, "signals", ["state", "requests", ["runs"], at, "all", [], revisiting], () => m.signals({ runs: RUNS, tasks: TASKS }, REQUESTS, ["runs"], at, scopes.all, new Set(), revisiting));
  }
  for (const run of RUNS) {
    record(list, "runFailed", [run], () => m.runFailed(run));
    record(list, "openSteps", [run], () => m.openSteps(run));
  }
  record(list, "openSteps", [null], () => m.openSteps(null));
  record(list, "latestRuns", ["runs"], () => [...m.latestRuns(RUNS)].map(([chat, run]) => [chat, run.id]));
  record(list, "latestRuns", [null], () => [...m.latestRuns(null)].map(([chat, run]) => [chat, run.id]));
  list.unshift({ f: "sets", a: [{ runs: RUNS, tasks: TASKS, requests: REQUESTS }], r: null });
  save("signals", list, 25);
}
