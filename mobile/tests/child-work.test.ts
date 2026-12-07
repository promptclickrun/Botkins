// Subagents and teammate workers ("child-work-v1") as both apps show them: the shared words
// (status, model with its fallback for a teammate on another computer, time, latest step), a chat's
// workers, the Threads line, and Activity's groups by bot. The plain logic is
// desktop/src/shared/childWork.ts, which the phone re-exports (src/features/chat/childWork.ts).
// The end-to-end check against the demo computer is at the bottom.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chatWorkersLine,
  childWorkGroups,
  elapsedWords,
  filterRunForWorkerLedger,
  kindWords,
  latestWords,
  modelWords,
  reasoningWords,
  stepDurationWords,
  workerSpecWords,
  workersByChat,
  workersLedgerStats,
  workersOf,
  workingCount,
  type ChildWorkRow,
} from "../src/features/chat/childWork";
import { chatTimeline, type TurnPrefs } from "../src/features/chat/turn";

const T0 = 1_700_000_000_000;
const row = (over: Partial<ChildWorkRow> & Pick<ChildWorkRow, "id">): ChildWorkRow => ({ kind: "subagent", label: over.id, chatId: "c1", runId: "r1", botId: "alfie", status: "running", started: T0, steps: 0, ...over });

test("a model shows without its provider; a remote teammate without one says where it runs", () => {
  assert.equal(modelWords(row({ id: "a", model: "anthropic/claude-sonnet-5" })), "claude-sonnet-5");
  assert.equal(modelWords(row({ id: "b", model: "gpt-5.2" })), "gpt-5.2");
  assert.equal(modelWords(row({ id: "c", kind: "teammate", host: "Mac Studio" })), "Runs on Mac Studio");
  assert.equal(modelWords(row({ id: "d" })), "Model not reported");
  assert.equal(kindWords(row({ id: "e", kind: "teammate", host: "Mac Studio" })), "Teammate on Mac Studio");
  assert.equal(kindWords(row({ id: "f" })), "Subagent");
});

test("time reads in seconds, minutes and hours, and stops at the finish", () => {
  assert.equal(elapsedWords(row({ id: "a" }), T0 + 45_000), "45s");
  assert.equal(elapsedWords(row({ id: "a" }), T0 + 252_000), "4m 12s");
  assert.equal(elapsedWords(row({ id: "a" }), T0 + 3_900_000), "1h 5m");
  assert.equal(elapsedWords(row({ id: "a", finished: T0 + 63_000 }), T0 + 999_000), "1m 3s");
});

test("the latest line is its newest step, or why it ended", () => {
  assert.equal(latestWords(row({ id: "a", latest: { id: "s", label: "Read README.md" }, intent: "Reading" })), "Read README.md");
  assert.equal(latestWords(row({ id: "b", intent: "Reading" })), "Reading");
  assert.equal(latestWords(row({ id: "c" })), "Starting");
  assert.equal(latestWords(row({ id: "d", status: "failed", detail: "The site refused (403)" })), "The site refused (403)");
  assert.equal(latestWords(row({ id: "e", status: "done", steps: 9 })), "9 steps");
});

test("a chat's workers: working first, each newest first; the Threads line says who needs you", () => {
  const list = [
    row({ id: "old-done", status: "done", started: T0, finished: T0 + 5 }),
    row({ id: "run", started: T0 + 10 }),
    row({ id: "wait", status: "waiting", started: T0 + 20 }),
    row({ id: "other", chatId: "c2" }),
  ];
  assert.deepEqual(workersOf(list, "c1").map((r) => r.id), ["wait", "run", "old-done"]);
  assert.deepEqual([...workersByChat(list).keys()].sort(), ["c1", "c2"]);
  assert.equal(chatWorkersLine(workersOf(list, "c1")), "1 worker needs you");
  assert.equal(chatWorkersLine([row({ id: "x" }), row({ id: "y" })]), "2 workers running");
  assert.equal(chatWorkersLine([row({ id: "x", status: "done" })]), "1 worker finished");
  assert.deepEqual(workersOf(undefined, "c1"), []);
});

test("Activity groups by bot: a bot with a worker waiting on you first; Running hides finished ones", () => {
  const list = [
    row({ id: "g1", botId: "gordie", started: T0 + 50 }),
    row({ id: "a1", botId: "alfie", status: "waiting", started: T0 + 1 }),
    row({ id: "a2", botId: "alfie", status: "done", finished: T0 + 2 }),
    row({ id: "p1", botId: "proof", status: "failed", finished: T0 + 3 }),
  ];
  const working = childWorkGroups(list, "working");
  assert.deepEqual(working.map((g) => [g.botId, g.rows.map((r) => r.id)]), [["alfie", ["a1"]], ["gordie", ["g1"]]]);
  const recent = childWorkGroups(list, "recent");
  assert.deepEqual(recent.map((g) => g.botId), ["alfie", "gordie", "proof"]);
  assert.deepEqual(recent[0].rows.map((r) => r.id), ["a1", "a2"]);
  assert.equal(workingCount(list), 2);
});

test("the demo computer lists a helper as a worker and opens it with its steps", async () => {
  const { MockBackend } = await import("../link-host/mock-backend.mjs");
  const demo = new MockBackend();
  const chat = demo.state.chats[0];
  const now = Date.now();
  demo.state.runs.unshift({ id: "rw", chatId: chat.id, time: now, status: "Working", agents: [{ id: "sub-1", name: "Scan", status: "Running", started: now - 1000, stoppable: true, prompt: "Scan it" }], steps: [{ id: "s1", agentId: "sub-1", label: "Read a file", status: "Done" }] });
  assert.ok(demo.capabilities.includes("child-work-v1"));
  const listed = demo.snapshot().childWork.find((r: ChildWorkRow) => r.id === "sub-1");
  assert.equal(listed.status, "running");
  assert.equal(listed.latest.label, "Read a file");
  const open = await demo.call("childWorkDetail", [chat.id, "sub-1"], {});
  assert.equal(open.prompt, "Scan it");
  assert.deepEqual(open.log.map((s: { label: string }) => s.label), ["Read a file"]);
});

test("ledger formatting shows model + reasoning effort when reported, omits when absent, and summarizes statuses", () => {
  assert.equal(reasoningWords("high"), "High");
  assert.equal(reasoningWords("xhigh"), "Max");
  assert.equal(reasoningWords(undefined), "");
  assert.equal(workerSpecWords(row({ id: "a", model: "openai/gpt-5.3-codex", reasoningEffort: "high" })), "gpt-5.3-codex · High");
  assert.equal(workerSpecWords(row({ id: "b", model: "anthropic/claude-sonnet-4-6" })), "claude-sonnet-4-6");
  assert.equal(
    workersLedgerStats([
      row({ id: "1", status: "running" }),
      row({ id: "2", status: "waiting" }),
      row({ id: "3", status: "done" }),
      row({ id: "4", status: "failed" }),
    ]),
    "1 running · 1 needs you · 1 done · 1 failed",
  );
  assert.equal(stepDurationWords({ started: T0, finished: T0 + 180 }), "180ms");
  assert.equal(stepDurationWords({ started: T0, finished: T0 + 2400 }), "2s");
  assert.equal(stepDurationWords({ started: T0, finished: T0 + 65_000 }), "1m 5s");
  assert.equal(stepDurationWords({ started: T0 }), "");
});

test("filterRunForWorkerLedger removes duplicate ledger workers while keeping background commands, node calls, and task handoffs", () => {
  const run = {
    id: "r1",
    chatId: "c1",
    time: T0,
    status: "Working" as const,
    agents: [
      { id: "sub-1", name: "Scanner", status: "Running" as const, started: T0 },
      { id: "tm-1", name: "Scout", status: "Running" as const, started: T0 + 50 },
    ],
    steps: [
      { id: "cmd-1", name: "bash", label: "npm run dev", status: "Running" as const, started: T0 + 100, background: true },
      { id: "own-1", name: "read", label: "Read index.ts", status: "Done" as const, started: T0 + 10, finished: T0 + 20 },
    ],
    teamwork: [
      { id: "tm-1", botId: "scout", message: "Check", status: "working" as const, started: T0 + 50 },
      { id: "node-1", botId: "node:proj", remote: { hostId: "h1", hostName: "Mac", botName: "Proj" }, message: "List files", status: "working" as const, started: T0 + 80 },
    ],
    taskHandoffs: [
      { id: "th-1", taskId: "t1", botId: "glory", title: "Ship patch", status: "working" as const, started: T0 + 90 },
    ],
  };

  const filtered = filterRunForWorkerLedger(run, new Set(["sub-1", "tm-1"]));
  assert.equal(filtered.agents, undefined, "ledger-covered agents are stripped");
  assert.deepEqual(filtered.teamwork?.map((a) => a.id), ["node-1"], "node call stays while ledger-covered teammate ask is stripped");
  assert.equal(filtered.taskHandoffs?.length, 1, "task handoff stays");

  const prefs: TurnPrefs = { steps: "show", thinking: "show", foldFinishedSteps: true };
  const items = chatTimeline({
    messages: [{ role: "user", text: "Go", time: T0, runId: "r1" }],
    from: 0,
    runs: {},
    running: run,
    timeline: true,
    group: false,
    prefs,
    ledgerWorkerIds: new Set(["sub-1", "tm-1"]),
  });
  const crew = items.find((i) => i.kind === "crew");
  assert.ok(crew && crew.kind === "crew", "background command still renders a crew card");
  assert.equal(crew.line, "1 command · 1 working", "crew card only shows the non-ledger background command");
  const rail = items.find((i) => i.kind === "agent-rail");
  assert.ok(rail && rail.kind === "agent-rail", "non-ledger node call and task handoff keep their inline rail");
  assert.deepEqual(rail.run.teamwork?.map((a) => a.id), ["node-1"]);
  assert.equal(rail.run.taskHandoffs?.length, 1);

  // When a run only has ledger-covered workers, neither CrewCard, AgentMessageRail, nor helper child steps duplicate them.
  const onlyWorkers = {
    id: "r2",
    chatId: "c1",
    time: T0,
    status: "Working" as const,
    agents: [
      { id: "sub-1", name: "Scanner", status: "Running" as const, started: T0 },
      { id: "tm-1", name: "Scout", status: "Running" as const, started: T0 + 50 },
    ],
    steps: [
      { id: "own-1", name: "bash", label: "Run npm test", status: "Done" as const, started: T0 + 10, finished: T0 + 20 },
      { id: "sub-step-1", agentId: "sub-1", name: "read", label: "Read secret.ts", status: "Done" as const, started: T0 + 15, finished: T0 + 18 },
    ],
    teamwork: [{ id: "tm-1", botId: "scout", message: "Check", status: "working" as const, started: T0 + 50 }],
  };
  const deduped = chatTimeline({
    messages: [{ role: "user", text: "Go", time: T0, runId: "r2" }],
    from: 0,
    runs: {},
    running: onlyWorkers,
    timeline: true,
    group: false,
    prefs,
    ledgerWorkerIds: new Set(["sub-1", "tm-1"]),
  });
  assert.equal(deduped.some((i) => i.kind === "crew"), false, "no duplicate inline CrewCard");
  assert.equal(deduped.some((i) => i.kind === "agent-rail"), false, "no duplicate inline AgentMessageRail");
  assert.equal(deduped.some((i) => i.kind === "live" && i.steps.some((s) => s.id === "own-1")), true, "bot's own non-worker activity stays intact");
  assert.equal(deduped.some((i) => i.kind === "live" && i.steps.some((s) => s.id === "sub-step-1")), false, "ledger-covered subagent steps do not duplicate inline");
});

test("workersOf and workersByChat isolate Main chat workers by activeFork", () => {
  const list = [
    row({ id: "w-a", chatId: "main-1", forkId: "fork-a", started: T0 }),
    row({ id: "w-b", chatId: "main-1", forkId: "fork-b", started: T0 + 10 }),
    row({ id: "w-default", chatId: "main-1", started: T0 + 20 }),
    row({ id: "w-other", chatId: "c2", started: T0 + 30 }),
  ];
  assert.deepEqual(
    workersOf(list, "main-1", { main: true, activeFork: "fork-b" }).map((r) => r.id),
    ["w-b"],
  );
  assert.deepEqual(
    workersOf(list, "main-1", { main: true, activeFork: undefined }).map((r) => r.id),
    ["w-default"],
  );
  const byChat = workersByChat(list, [
    { id: "main-1", main: true, activeFork: "fork-a" },
    { id: "c2" },
  ]);
  assert.deepEqual(byChat.get("main-1")?.map((r) => r.id), ["w-a"]);
  assert.deepEqual(byChat.get("c2")?.map((r) => r.id), ["w-other"]);
});
