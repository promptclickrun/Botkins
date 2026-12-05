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
  kindWords,
  latestWords,
  modelWords,
  workersByChat,
  workersOf,
  workingCount,
  type ChildWorkRow,
} from "../src/features/chat/childWork";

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
