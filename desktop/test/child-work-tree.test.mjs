// The Workers panel's plain logic (src/shared/childWork.ts), shared with the phone: a chat's
// workers as a tree (children under the worker that started them, indent capped at three levels,
// working ones first, then newest), each row's one-line progress preview, the words at its right
// ("Working · 45s", "Finished 3m ago"), and a worker's history read as a conversation (its task,
// then its steps, thinking and messages in time order, then its reply or how it ended).
// The phone runs these same cases (mobile/tests/desktop-shared.test.ts imports this file).
import test from "node:test";
import assert from "node:assert/strict";
import {
  WORKER_TREE_DEPTH_CAP,
  agoWords,
  backgroundOf,
  chatRequests,
  foldsInThreads,
  foregroundRequests,
  requestsForWorker,
  requestThread,
  requestWorker,
  workerForThread,
  workerTitle,
  endedWords,
  kindWords,
  modelWords,
  workerSpecWords,
  previewWords,
  workerChat,
  workerHistory,
  workerStatusWords,
  workerTree,
} from "../src/shared/childWork.ts";

const T0 = 1_700_000_000_000;
const S = 1000;
const MIN = 60 * S;
const row = (over) => ({ kind: "subagent", label: over.id, chatId: "c1", runId: "r1", botId: "alfie", status: "running", started: T0, steps: 0, ...over });
const ids = (tree) => tree.map((node) => node.row.id);

test("the chat and its worker share one live decision across group revisions and clearing", () => {
  const worker = { jobId: "j", threadId: "thread-12345678", name: "Rowan", title: "Review the sidebar", parentBotId: "alfie" };
  const request = { id: "q", chatId: "c1", worker, group: { groupId: "g", revision: 1 } };
  const edited = { ...request, group: { ...request.group, revision: 2 } };
  const sibling = { id: "s", chatId: "c1", worker: { ...worker, jobId: "k", threadId: "right" } };
  const other = { ...request, chatId: "c2" };
  const ordinary = { id: "o", chatId: "c1" };
  const job = row({ kind: "teammate", delegated: true, id: "j", threadId: worker.threadId, label: worker.name, title: worker.title, requests: ["q"] });
  const stale = { ...job, id: "k", threadId: "right", requests: ["q", "s"] };
  const live = [request, edited, other, sibling, ordinary];
  const parent = chatRequests(live, "c1");
  assert.deepEqual(parent, [edited, sibling, ordinary]);
  assert.strictEqual(requestsForWorker(live, job)[0], parent[0]);
  assert.deepEqual(requestsForWorker(live, stale), [sibling]);
  // New request metadata can arrive before the worker list, and only the
  // progress indicator treats those decisions as detached.
  const progress = foregroundRequests(parent, []);
  assert.ok(progress[0].detached && progress[1].detached);
  assert.strictEqual(progress[2], ordinary);
  assert.equal(edited.detached, undefined);
  assert.equal(requestWorker(edited, []), worker);
  assert.equal(requestThread(worker, false), "Review the sidebar");
  assert.equal(requestThread(worker, true), "Thread 12345678");
  const cleared = [other, sibling, ordinary];
  assert.deepEqual(requestsForWorker(cleared, job), []);
  assert.deepEqual(requestsForWorker(cleared, stale), [sibling]);
  assert.deepEqual(chatRequests(cleared, "c1"), [sibling, ordinary]);
});

test("a legacy worker request matches only an explicit reference in its own chat", () => {
  const job = row({ id: "j", kind: "teammate", delegated: true, threadId: "thread", label: "Rowan", requests: ["q"] });
  const question = { id: "q", chatId: "c1" };
  const other = { ...job, chatId: "c2" };
  assert.equal(requestWorker(question, [other]), undefined);
  assert.equal(foregroundRequests([question], [other])[0], question);
  assert.equal(requestWorker(question, [other, job]).name, "Rowan");
  assert.equal(requestWorker(question, [job, { ...job, id: "s", threadId: "sibling" }]), undefined);
});

test('MCP work shows server progress instead of inventing an agent model or a step count', () => {
  const job = row({ id: 'j', kind: 'mcp', intent: 'Stopping' });
  assert.equal(kindWords(job), 'MCP task');
  assert.equal(modelWords(job), 'MCP server');
  assert.equal(workerSpecWords(job), 'MCP server');
  assert.equal(previewWords(job), 'Stopping');
  assert.equal(previewWords({ ...job, status: 'done' }), 'Finished');
});

test("a flat list: working ones first, each part newest first; no indent, no children", () => {
  const rows = [
    row({ id: "old-done", status: "done", started: T0, finished: T0 + 2 * MIN }),
    row({ id: "new-done", status: "done", started: T0 + 1 * MIN, finished: T0 + 5 * MIN }),
    row({ id: "old-run", started: T0 + 2 * MIN }),
    row({ id: "wait", status: "waiting", started: T0 + 3 * MIN }),
    row({ id: "new-run", started: T0 + 4 * MIN }),
  ];
  const tree = workerTree(rows);
  assert.deepEqual(ids(tree), ["new-run", "wait", "old-run", "new-done", "old-done"]);
  for (const node of tree) {
    assert.equal(node.depth, 0);
    assert.equal(node.indent, 0);
    assert.equal(node.children, 0);
    assert.deepEqual(node.through, []);
  }
  assert.deepEqual(workerTree([]), []);
  assert.deepEqual(workerTree(undefined), []);
});

test("a finished worker sorts by when it finished, not when it started", () => {
  const rows = [
    row({ id: "long", status: "done", started: T0, finished: T0 + 10 * MIN }),
    row({ id: "short", status: "failed", started: T0 + 1 * MIN, finished: T0 + 2 * MIN }),
  ];
  assert.deepEqual(ids(workerTree(rows)), ["long", "short"]);
});

test("children sit under the worker that started them, with their depth, child count and last-sibling mark", () => {
  const rows = [
    row({ id: "parent", started: T0 }),
    row({ id: "a", parentAgentId: "parent", status: "done", started: T0 + 1 * MIN, finished: T0 + 2 * MIN }),
    row({ id: "b", parentAgentId: "parent", started: T0 + 3 * MIN }),
    row({ id: "a1", parentAgentId: "a", status: "done", started: T0 + 1 * MIN, finished: T0 + 90 * S }),
    row({ id: "other", status: "done", started: T0 - MIN, finished: T0 }),
  ];
  const tree = workerTree(rows);
  assert.deepEqual(ids(tree), ["parent", "b", "a", "a1", "other"]);
  const by = Object.fromEntries(tree.map((node) => [node.row.id, node]));
  assert.equal(by.parent.children, 2);
  assert.equal(by.a.children, 1);
  assert.equal(by.b.children, 0);
  assert.deepEqual([by.parent.depth, by.b.depth, by.a.depth, by.a1.depth, by.other.depth], [0, 1, 1, 2, 0]);
  assert.equal(by.b.last, false, "b has a sibling under it");
  assert.equal(by.a.last, true);
  assert.equal(by.a1.last, true);
  // The parent's rail runs past a1 only while a sibling of a1's ancestor still follows: here none does.
  assert.deepEqual(by.a1.through, []);
  assert.deepEqual(by.b.through, []);
});

test("an ancestor's rail runs through a deeper row while that ancestor has more children below", () => {
  const rows = [
    row({ id: "p", started: T0 }),
    row({ id: "x", parentAgentId: "p", started: T0 + 2 * MIN }),
    row({ id: "x1", parentAgentId: "x", started: T0 + 3 * MIN }),
    row({ id: "y", parentAgentId: "p", started: T0 + 1 * MIN }),
  ];
  const tree = workerTree(rows);
  assert.deepEqual(ids(tree), ["p", "x", "x1", "y"]);
  const x1 = tree.find((node) => node.row.id === "x1");
  assert.deepEqual(x1.through, [1], "p's rail (level 1) passes x1 on its way to y");
});

test("a parent with a working child counts as working, so it sorts with the working ones", () => {
  const rows = [
    row({ id: "fresh-done", status: "done", started: T0 + 5 * MIN, finished: T0 + 6 * MIN }),
    row({ id: "busy-parent", status: "done", started: T0, finished: T0 + MIN }),
    row({ id: "kid", parentAgentId: "busy-parent", started: T0 + 2 * MIN }),
  ];
  assert.deepEqual(ids(workerTree(rows)), ["busy-parent", "kid", "fresh-done"]);
});

test("indent stops at three levels; deeper rows keep their true depth", () => {
  const chain = ["d0", "d1", "d2", "d3", "d4"].map((id, i) => row({ id, parentAgentId: i ? "d" + (i - 1) : undefined, started: T0 + i * S }));
  const tree = workerTree(chain);
  assert.equal(WORKER_TREE_DEPTH_CAP, 3);
  assert.deepEqual(tree.map((node) => node.depth), [0, 1, 2, 3, 4]);
  assert.deepEqual(tree.map((node) => node.indent), [0, 1, 2, 3, 3]);
  for (const node of tree) assert.ok(node.through.every((level) => level >= 1 && level < Math.max(1, node.indent)), node.row.id);
});

test("a row whose parent isn't listed, names itself, or sits in a loop shows at the top, once", () => {
  const rows = [
    row({ id: "orphan", parentAgentId: "gone", started: T0 + 3 * MIN }),
    row({ id: "self", parentAgentId: "self", started: T0 + 2 * MIN }),
    row({ id: "loop-a", parentAgentId: "loop-b", started: T0 + 1 * MIN }),
    row({ id: "loop-b", parentAgentId: "loop-a", started: T0 }),
  ];
  const tree = workerTree(rows);
  assert.equal(tree.length, 4, "every row shows exactly once");
  assert.deepEqual(new Set(ids(tree)), new Set(["orphan", "self", "loop-a", "loop-b"]));
  for (const id of ["orphan", "self"]) assert.equal(tree.find((node) => node.row.id === id).depth, 0, id);
  assert.ok(tree.some((node) => node.row.id.startsWith("loop") && node.depth === 0), "a loop is broken at one of its rows");
});

test("a child in another chat is not nested under a same-id parent of this chat", () => {
  const rows = [row({ id: "p" }), row({ id: "kid", chatId: "c2", parentAgentId: "p" })];
  assert.deepEqual(workerTree(rows).map((node) => node.depth), [0, 0]);
});

test("the preview line: latest step or intent while working, a short result or why it ended once finished", () => {
  assert.equal(previewWords(row({ id: "a", latest: { id: "s", label: "Read cart.ts" }, intent: "Reading" })), "Read cart.ts");
  assert.equal(previewWords(row({ id: "b", intent: "Reading the docs" })), "Reading the docs");
  assert.equal(previewWords(row({ id: "c" })), "Starting");
  assert.equal(previewWords(row({ id: "w", status: "waiting" })), "Waiting on you");
  assert.equal(previewWords(row({ id: "w-gate", status: "waiting", gateReason: "bring_in", detail: "Ready to bring in", latest: { id: "s", label: "Ran tests" } })), "Ready to bring in");
  assert.equal(previewWords(row({ id: "w-key", status: "waiting", gateReason: "person_approval", latest: { id: "s", label: "Drafted spec" } })), "Waiting for your approval");
  assert.equal(previewWords(row({ id: "d", status: "done", resultPreview: "Two places: **cart.ts:88** and `subscription.ts`.\nMore below.", latest: { id: "s", label: "Read" } })), "Two places: cart.ts:88 and subscription.ts.");
  assert.equal(previewWords(row({ id: "e", status: "done", latest: { id: "s", label: "Ran the tests" }, steps: 4 })), "Ran the tests");
  assert.equal(previewWords(row({ id: "f", status: "done", steps: 1 })), "1 step");
  assert.equal(previewWords(row({ id: "g", status: "failed", detail: "Model refused", resultPreview: "partial" })), "Model refused");
  assert.equal(previewWords(row({ id: "h", status: "stopped" })), "Stopped");
  assert.equal(previewWords(row({ id: "i", status: "done", resultPreview: "See [the docs](https://example.com/x) for more" })), "See the docs for more");
  const long = previewWords(row({ id: "j", status: "done", resultPreview: "word ".repeat(80) }));
  assert.ok(long.length <= 160 && long.endsWith("…"), long);
});

test("the words at a row's right: the status and how long, coloured by what it is", () => {
  const now = T0 + 75 * S;
  assert.deepEqual(workerStatusWords(row({ id: "r" }), now), { status: "Working", elapsed: "1m 15s", tone: "active" });
  assert.deepEqual(workerStatusWords(row({ id: "w", status: "waiting" }), now), { status: "Needs you", elapsed: "1m 15s", tone: "attention" });
  assert.deepEqual(workerStatusWords(row({ id: "f", status: "failed", finished: T0 + 9 * S }), now), { status: "Failed", elapsed: "9s", tone: "danger" });
  assert.deepEqual(workerStatusWords(row({ id: "d", status: "done", finished: T0 + 30 * S }), now), { status: "Finished", elapsed: "30s", tone: "muted" });
  assert.deepEqual(workerStatusWords(row({ id: "s", status: "stopped", finished: T0 + 30 * S }), now), { status: "Stopped", elapsed: "30s", tone: "muted" });
});

test("how long ago, and when a finished worker ended", () => {
  const now = T0 + 10 * 24 * 60 * MIN;
  assert.equal(agoWords(now - 20 * S, now), "just now");
  assert.equal(agoWords(now - 3 * MIN, now), "3m ago");
  assert.equal(agoWords(now - 2 * 60 * MIN, now), "2h ago");
  assert.equal(agoWords(now - 3 * 24 * 60 * MIN, now), "3d ago");
  assert.equal(agoWords(now + MIN, now), "just now", "a clock a little ahead never reads as the future");
  const end = now - 3 * MIN;
  assert.equal(endedWords(row({ id: "d", status: "done", finished: end }), now), "Finished 3m ago");
  assert.equal(endedWords(row({ id: "f", status: "failed", finished: end }), now), "Failed 3m ago");
  assert.equal(endedWords(row({ id: "s", status: "stopped", finished: end }), now), "Stopped 3m ago");
  assert.equal(endedWords(row({ id: "r" }), now), "");
});

test("history reads as a conversation: the task, then steps, thinking and messages by time, then the reply", () => {
  const detail = {
    ...row({ id: "h", status: "done", started: T0, finished: T0 + 60 * S }),
    prompt: "Find where discountTotal changes.",
    result: "Two places: cart.ts and subscription.ts.",
    reasoning: [
      { id: "t1", text: "Start with the cart.", started: T0 + 1 * S, finished: T0 + 2 * S },
      { id: "t2", text: "Now subscriptions.", started: T0 + 20 * S },
    ],
    messages: [
      { role: "user", text: "Find where discountTotal changes.", time: T0 },
      { role: "assistant", text: "Looking at the cart first.", time: T0 + 5 * S },
      { role: "assistant", text: "Two places: cart.ts and subscription.ts.", time: T0 + 59 * S },
    ],
    log: [
      { id: "s1", name: "grep", label: "Searched for discountTotal", status: "Done", started: T0 + 3 * S, finished: T0 + 4 * S },
      { id: "s2", name: "view", label: "Read subscription.ts", status: "Done", started: T0 + 21 * S, finished: T0 + 22 * S },
    ],
  };
  const items = workerHistory(detail);
  assert.deepEqual(
    items.map((item) => item.kind + ":" + (item.kind === "step" ? item.step.id : item.kind === "thought" ? item.id : item.text)),
    [
      "task:Find where discountTotal changes.",
      "thought:t1",
      "step:s1",
      "message:Looking at the cart first.",
      "thought:t2",
      "step:s2",
      "reply:Two places: cart.ts and subscription.ts.",
    ],
    "the task's own message and the reply's own message are not shown twice",
  );
  assert.equal(new Set(items.map((item) => item.key)).size, items.length, "every item has its own key");
});

test("history: a thought at the same moment as a step comes first; untimed messages keep their place", () => {
  const detail = {
    ...row({ id: "h", started: T0 }),
    prompt: "Check the cart.",
    reasoning: [{ id: "t", text: "Plan", started: T0 + 5 * S }],
    log: [{ id: "s", label: "Read", status: "Done", started: T0 + 5 * S }],
    messages: [
      { role: "user", text: "Also check tax." },
      { role: "assistant", text: "Will do.", time: T0 + 9 * S },
      { role: "assistant", text: "Untimed after a timed one." },
    ],
  };
  assert.deepEqual(
    workerHistory(detail).map((item) => item.kind),
    ["task", "message", "thought", "step", "message", "message"],
  );
  assert.equal(workerHistory(detail).at(-1).text, "Untimed after a timed one.");
});

test("history: no prompt makes the first person's message the task; a failed or stopped worker ends with why", () => {
  const failed = workerHistory({
    ...row({ id: "h", status: "failed", finished: T0 + 9 * S, detail: "The model gave up." }),
    messages: [{ role: "user", text: "Check the build.", time: T0 }],
    log: [{ id: "s", label: "npm run build", status: "Failed", started: T0 + 2 * S }],
  });
  assert.deepEqual(failed.map((item) => item.kind), ["task", "step", "ended"]);
  assert.equal(failed[0].text, "Check the build.");
  assert.deepEqual({ status: failed.at(-1).status, text: failed.at(-1).text }, { status: "failed", text: "The model gave up." });
  const stopped = workerHistory({ ...row({ id: "s", status: "stopped", finished: T0 + S }), prompt: "Go", result: "Half done", log: [] });
  assert.deepEqual(stopped.map((item) => item.kind), ["task", "reply", "ended"]);
  assert.equal(stopped.at(-1).text, "Stopped");
  assert.deepEqual(workerHistory({ ...row({ id: "e" }), log: [] }), [], "a worker with nothing yet has no history");
});

test("a worker's chat: work between messages is one piece, the live turn is last, waiting messages after it", () => {
  const detail = {
    ...row({ id: "c", status: "running", started: T0 }),
    prompt: "Run the relay tests.",
    reasoning: [{ id: "t1", text: "Relay first.", started: T0 + S }],
    log: [
      { id: "s1", name: "bash", label: "npm test", status: "Done", started: T0 + 2 * S, finished: T0 + 9 * S },
      { id: "s2", name: "bash", label: "npm run docs", status: "Running", started: T0 + 30 * S },
    ],
    messages: [
      { role: "assistant", text: "17 of 18 pass.", time: T0 + 10 * S },
      { role: "user", text: "And the docs?", time: T0 + 20 * S, by: "Sam" },
    ],
    queued: [{ id: "q1", role: "user", text: "Skip the changelog." }],
  };
  const items = workerChat(detail);
  assert.deepEqual(
    items.map((item) => item.kind + ":" + (item.kind === "work" ? item.steps.map((step) => step.id).join("+") + (item.live ? ":live" : "") : item.text)),
    ["task:Run the relay tests.", "work:s1", "said:17 of 18 pass.", "said:And the docs?", "work:s2:live", "queued:Skip the changelog."],
  );
  assert.deepEqual(items[1].thoughts.map((thought) => thought.id), ["t1"]);
  assert.equal(items[3].by, "Sam");
  // Just started: it works with nothing done yet, so its live turn is there, empty.
  const fresh = workerChat({ ...detail, reasoning: [], log: [], messages: [], queued: undefined });
  assert.deepEqual(fresh.map((item) => item.kind), ["task", "work"]);
  assert.deepEqual({ live: fresh[1].live, steps: fresh[1].steps.length }, { live: true, steps: 0 });
  // A steer in the middle of a stretch stands before it, as in the parent chat, and the fold says where it came.
  const mid = workerChat({ ...detail, status: "done", result: "Done.", messages: [{ role: "user", text: "Relay only.", time: T0 + 5 * S, steered: true }], queued: undefined });
  assert.deepEqual(mid.map((item) => item.kind + ":" + (item.kind === "work" ? item.steps.length : item.text)), ["task:Run the relay tests.", "said:Relay only.", "work:2", "said:Done."]);
  assert.deepEqual({ steered: mid[1].steered, steers: mid[2].steers.map((steer) => steer.text) }, { steered: true, steers: ["Relay only."] });
  // Finished: nothing is live, and the answer is its last message.
  const done = workerChat({ ...detail, status: "done", finished: T0 + 40 * S, result: "Docs are current.", queued: undefined });
  assert.equal(done.some((item) => item.kind === "work" && item.live), false);
  assert.deepEqual({ kind: done.at(-1).kind, text: done.at(-1).text }, { kind: "said", text: "Docs are current." });
});

test("delegations open by chat and thread, even after a follow-up replaces the original job", () => {
  const old = row({ kind: "teammate", id: "one", label: "Scout", title: "Review patch", delegated: true, threadId: "A", status: "done" });
  const latest = { ...old, id: "two", status: "running", started: T0 + S };
  const other = { ...latest, id: "three", threadId: "B", title: "Run tests" };
  const privateJob = { ...latest, chatId: "private" };
  const legacy = { ...old, delegated: false, id: "old", status: "running" };
  const rows = [legacy, privateJob, other, latest];
  assert.equal(workerForThread(rows, "c1", old.id, "A"), latest);
  assert.equal(workerForThread([privateJob, other], "c1", old.id, "A"), undefined);
  assert.equal(workerForThread(rows, "c1", legacy.id), legacy);
  assert.equal(workerTitle(latest), "Scout · Review patch");
  assert.equal(workerTitle(legacy), "Scout");
  assert.equal(foldsInThreads(old), false);
  assert.equal(foldsInThreads({ ...legacy, status: "done" }), true);
  assert.deepEqual(backgroundOf(rows, "c1"), [other, latest]);
});

test("a teammate's chat separates the parent bot's requests from a person's messages", () => {
  const detail = row({ kind: "teammate", id: "two", delegated: true, status: "done", prompt: "Check", result: "OK", messages: [
    { role: "user", text: "Check" }, { role: "assistant", text: "OK" },
    { role: "user", text: "Verify" }, { role: "user", text: "Look again", fromPerson: true, steered: true },
    { role: "user", text: "Show me", fromPerson: true }, { role: "assistant", text: "OK" },
  ] });
  assert.deepEqual(workerChat(detail).map((m) => [m.kind, m.text]), [
    ["task", "Check"], ["said", "OK"], ["task", "Verify"], ["said", "Look again"], ["said", "Show me"], ["said", "OK"],
  ]);
});
