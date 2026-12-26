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
import { storyChapters, storySteps } from "../src/features/chat/activityStory";
import { islandLines } from "../src/features/chat/islandModel";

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
  assert.equal(latestWords(row({ id: "w", status: "waiting", gateReason: "bring_in", detail: "Ready to bring in", latest: { id: "s", label: "git commit" } })), "Ready to bring in");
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
  assert.equal(chatWorkersLine(workersOf(list, "c1")), "1 helper needs you");
  assert.equal(chatWorkersLine([row({ id: "x" }), row({ id: "y" })]), "2 helpers working");
  assert.equal(chatWorkersLine([row({ id: "x", status: "done" })]), "1 helper finished");
  assert.deepEqual(workersOf(undefined, "c1"), []);
});

test("Activity groups by bot: a bot with a worker waiting on you first; Working hides finished ones", () => {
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
  // The demo takes a message to a subagent ("worker-message-v1"): it steers one that works.
  assert.ok(demo.capabilities.includes("worker-message-v1"));
  assert.equal(listed.messageable, true);
  assert.deepEqual(await demo.call("messageWorker", [chat.id, "sub-1", "Skip the docs"], {}), { delivery: "steer" });
  assert.deepEqual((await demo.call("childWorkDetail", [chat.id, "sub-1"], {})).messages.map((m: { role: string; text: string; steered?: boolean }) => [m.role, m.text, m.steered]), [["user", "Skip the docs", true]]);
});

test("ledger formatting shows model + reasoning effort when reported, omits when absent, and summarizes statuses", () => {
  assert.equal(reasoningWords("high"), "High");
  assert.equal(reasoningWords("xhigh"), "Extra high");
  assert.equal(reasoningWords("max"), "Max");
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
    "1 working · 1 needs you · 1 finished · 1 failed",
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

  const prefs: TurnPrefs = { work: "full" };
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
  // No crew card in the chat: helpers and background commands are the rail's Agents and its sheet.
  assert.equal(items.some((i) => (i.kind as string) === "crew"), false, "no crew card in the chat");
  // Agent calls are dividers in the chat, never a rail card: the node call and the task handoff each draw one.
  assert.equal(items.some((i) => (i.kind as string) === "agent-rail"), false, "no inline agent rail");
  assert.ok(items.filter((i) => i.kind === "call").length >= 2, "node call and task handoff each draw a call divider");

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
  assert.equal(deduped.some((i) => (i.kind as string) === "crew"), false, "no inline crew card");
  assert.equal(deduped.some((i) => (i.kind as string) === "agent-rail"), false, "no inline agent rail");
  // Once it ended, the bot's own step is in its line's story; a ledger worker's step is the Agents sheet's.
  const ended = chatTimeline({
    messages: [{ role: "user", text: "Go", time: T0, runId: "r2" }, { role: "assistant", text: "Done.", time: T0 + 100, runId: "r2" }],
    from: 0,
    runs: { r2: { ...onlyWorkers, status: "Completed" as const, finished: T0 + 100 } },
    timeline: true,
    group: false,
    prefs,
    ledgerWorkerIds: new Set(["sub-1", "tm-1"]),
  });
  const fold = ended.find((i) => i.kind === "fold");
  const foldSteps = fold?.kind === "fold" ? fold.entries.flatMap((entry) => (entry.kind === "step" ? [entry.step.id] : [])) : [];
  assert.equal(foldSteps.includes("own-1"), true, "bot's own non-worker activity stays intact");
  assert.equal(foldSteps.includes("sub-step-1"), false, "ledger-covered subagent steps do not duplicate inline");
});

test("filterRunForWorkerLedger strips ask_teammate rail steps for ledger workers without resurrecting raw duplicate steps in ActivityPanel, island, or mobile fold", () => {
  const run = {
    id: "r-tm",
    chatId: "c1",
    time: T0,
    finished: T0 + 500,
    status: "Completed" as const,
    agents: [
      { id: "tm-1", name: "Scout", status: "Done" as const, started: T0 + 20, finished: T0 + 400 },
      { id: "tm-legacy", name: "Glory", status: "Done" as const, started: T0 + 30, finished: T0 + 420 },
    ],
    steps: [
      { id: "own-1", name: "read", label: "Read README.md", status: "Done" as const, started: T0 + 10, finished: T0 + 15 },
      { id: "call-tm-1", name: "ask_teammate", label: "ask_teammate", status: "Done" as const, started: T0 + 20, finished: T0 + 400 },
      {
        id: "call-tm-legacy",
        name: "ask_teammate",
        label: "ask_teammate",
        input: JSON.stringify({ teammate: "Glory", message: "Check legacy ask" }),
        status: "Done" as const,
        started: T0 + 30,
        finished: T0 + 420,
      },
      { id: "call-tm-failed", name: "ask_teammate", label: "ask_teammate", status: "Failed" as const, started: T0 + 40, finished: T0 + 50 },
      { id: "call-node-1", name: "list_node_files", label: "list_node_files", status: "Done" as const, started: T0 + 60, finished: T0 + 90 },
    ],
    teamwork: [
      { id: "tm-1", toolCallId: "call-tm-1", botId: "scout", message: "Check build", status: "answered" as const, started: T0 + 20, finished: T0 + 400 },
      { id: "tm-legacy", botId: "glory", message: "Check legacy ask", status: "answered" as const, started: T0 + 30, finished: T0 + 420 },
      { id: "node-1", toolCallId: "call-node-1", botId: "node:proj", remote: { hostId: "h1", hostName: "Mac", botName: "Proj" }, message: "List files", status: "answered" as const, started: T0 + 60, finished: T0 + 90 },
    ],
  };

  const filtered = filterRunForWorkerLedger(run, new Set(["tm-1", "tm-legacy"]));
  // ActivityPanel / storyChapters / storySteps on filteredRun must NOT show raw ask_teammate duplicates for stripped workers.
  const visibleStoryIds = storySteps(filtered.steps, filtered).map((s) => s.id);
  assert.deepEqual(visibleStoryIds, ["own-1", "call-tm-failed"], "filtered ActivityPanel keeps own and failed steps, drops ledger ask_teammate and rail-covered node step");
  const chapterStepIds = storyChapters(filtered).flatMap((c) => c.steps.map((s) => s.id));
  assert.deepEqual(chapterStepIds, ["own-1", "call-tm-failed"]);

  // Live mobile island on filteredRun must not show raw ask_teammate duplicates either.
  const islandStepIds = islandLines(filtered, { steps: true, thoughts: false })
    .filter((l) => l.kind === "step")
    .map((l) => l.step.id);
  assert.deepEqual(islandStepIds, ["own-1", "call-tm-failed"]);

  // Finished mobile fold must not include raw ask_teammate steps or duplicate ledger teammate dispatches.
  const prefs: TurnPrefs = { work: "full" };
  const items = chatTimeline({
    messages: [
      { role: "user", text: "Check", time: T0, runId: "r-tm" },
      { role: "assistant", text: "Done", time: T0 + 500, runId: "r-tm" },
    ],
    from: 0,
    runs: { "r-tm": run },
    running: null,
    timeline: true,
    group: false,
    prefs,
    ledgerWorkerIds: new Set(["tm-1", "tm-legacy"]),
  });
  const fold = items.find((i) => i.kind === "fold");
  assert.ok(fold && fold.kind === "fold");
  const foldStepIds = fold.entries.filter((e) => e.kind === "step").map((e) => e.step.id);
  assert.deepEqual(foldStepIds, ["own-1", "call-tm-failed"]);
  assert.deepEqual(fold.run.teamwork?.map((a) => a.id), ["node-1"], "fold run retains only non-ledger node call");
  assert.equal(fold.run.steps?.some((s) => s.id === "call-tm-1" || s.id === "call-tm-legacy"), false, "fold run does not carry raw stripped ask_teammate steps");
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
