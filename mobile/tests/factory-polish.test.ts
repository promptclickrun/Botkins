// Factory polish on the phone ("task-factory-v1"): the shared rules (desktop/src/shared/taskFactory.ts) against the
// computer's (link-host/task-factory.mjs), swimlanes, saved filters on the demo computer, and a "task" alert's tap.
import test from "node:test";
import assert from "node:assert/strict";
import * as shared from "../src/features/work/factory";
import * as host from "../link-host/task-factory.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { MEMBER_VIEW_PREFERENCE_FIELDS } from "../link-host/team.mjs";
import { routeForNotification } from "../src/state/pushRouting";

const H = 3_600_000;
const NOW = 1_800_000_000_000;

test("the phone's factory rules match the computer's", () => {
  const tasks = [
    { id: "a", kind: "task" as const, status: "working", priority: "high" as const, updatedAt: NOW, stageHistory: [{ stageId: "build", name: "Build", enteredAt: NOW - 30 * H }] },
    { id: "b", kind: "task" as const, status: "done", priority: "normal" as const, updatedAt: NOW - 2 * H, stageHistory: [{ stageId: "build", name: "Build", enteredAt: NOW - 12 * H, exitedAt: NOW - 2 * H }] },
    { id: "c", kind: "task" as const, status: "blocked", priority: "urgent" as const, updatedAt: NOW - H, assignee: { kind: "person" as const, id: "m_ana" } },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(shared.factoryStats(tasks, { now: NOW }))), JSON.parse(JSON.stringify(host.factoryStats(tasks, { now: NOW }))));
  assert.deepEqual(shared.BUILTIN_TASK_FILTERS.map((f) => f.id), host.BUILTIN_TASK_FILTERS.map((f) => f.id));
  for (const f of shared.BUILTIN_TASK_FILTERS) for (const t of tasks) assert.equal(shared.matchesTaskFilter(t, f.filter, { me: "m_ana", now: NOW }), host.matchesTaskFilter(t, f.filter, { me: "m_ana", now: NOW }));
  assert.equal(shared.TASK_FACTORY_CAPABILITY, host.TASK_FACTORY_CAPABILITY);
});

test("swimlanes group a lane's tasks by epic, assignee or priority, and a drop says what changes", () => {
  const tasks = [
    { id: "1", status: "ready", priority: "low" as const, updatedAt: 1, parentId: "E1", botId: "glory" },
    { id: "2", status: "ready", priority: "urgent" as const, updatedAt: 1, assignee: { kind: "person" as const, id: "m_ana" } },
    { id: "3", status: "ready", priority: "normal" as const, updatedAt: 1 },
  ];
  const byPriority = shared.swimlanesOf(tasks, "priority");
  assert.deepEqual(byPriority.map((r) => r.label), ["Urgent", "Normal", "Low"]);
  const byEpic = shared.swimlanesOf(tasks, "epic", { epicTitle: (id) => (id === "E1" ? "Launch" : undefined) });
  assert.deepEqual(byEpic.map((r) => [r.label, r.tasks.length]), [["Launch", 1], ["No epic", 2]]);
  const byAssignee = shared.swimlanesOf(tasks, "assignee", { actorName: (a) => (a.id === "m_ana" ? "Ana" : "Glory") });
  assert.deepEqual(byAssignee.map((r) => r.label), ["Ana", "Glory", "Unassigned"]);
  assert.deepEqual(shared.swimlanesOf(tasks, "none")[0].tasks.length, 3);
  assert.deepEqual(shared.swimlanePatch("priority", "high"), { priority: "high" });
  assert.deepEqual(shared.swimlanePatch("assignee", "person:m_ana"), { assignee: { kind: "person", id: "m_ana" } });
  assert.deepEqual(shared.swimlanePatch("assignee", shared.NO_LANE), { assignee: null });
  assert.deepEqual(shared.swimlanePatch("epic", shared.NO_LANE), { parentId: null });
  assert.equal(shared.inSwimlane(tasks[0], "epic", "E1"), true);
  assert.equal(shared.inSwimlane(tasks[2], "assignee", shared.NO_LANE), true);
});

test("saved filters: save replaces a filter of the same name, rename, remove; built-in ones are never stored", () => {
  let list = shared.saveFilter([], "Mine", { assignee: "me" }, "tf_1");
  list = shared.saveFilter(list, "mine", { assignee: "me", stuck: true }, "tf_2");
  assert.deepEqual(list, [{ id: "tf_1", name: "mine", filter: { assignee: "me", stuck: true } }]);
  list = shared.renameFilter(list, "tf_1", "  My stuck  ");
  assert.equal(list[0].name, "My stuck");
  assert.deepEqual(shared.removeFilter(list, "tf_1"), []);
  assert.equal(shared.allFilters(list).filter((f) => f.builtin).length, shared.BUILTIN_TASK_FILTERS.length);
  assert.equal(shared.sameFilter({ stuck: true, project: "p" }, { project: "p", stuck: true }), true);
  assert.equal(shared.describeFilter({ assignee: "me", priorities: ["high", "urgent"], stuck: true }), "assigned to me, high or urgent priority, stuck");
});

test("the demo computer keeps saved filters as a synced setting, each person their own", async () => {
  const backend = new MockBackend();
  const call = (name: string, ...args: unknown[]) => (backend as unknown as { handlers: Record<string, (...a: unknown[]) => unknown> }).handlers[name].call(backend, ...args);
  assert.ok((backend as unknown as { capabilities: string[] }).capabilities.includes("task-factory-v1"));
  await call("setPreferences", { taskFilters: [{ id: "tf_a", name: "Stuck high", filter: { stuck: true, priorities: ["high"], nope: 1 } }] });
  const settings = (backend as unknown as { state: { settings: { taskFilters: unknown } } }).state.settings;
  assert.deepEqual(settings.taskFilters, [{ id: "tf_a", name: "Stuck high", filter: { stuck: true, priorities: ["high"] } }]);
  await assert.rejects(async () => call("setPreferences", { taskFilters: "nope" }));
  assert.ok(MEMBER_VIEW_PREFERENCE_FIELDS.includes("taskFilters"));
});

test("a 'task' alert opens the task, on the computer it came from", () => {
  assert.deepEqual(routeForNotification({ kind: "task", taskId: "t1", chatId: "c1", activeHostId: "h1", pairedHostIds: ["h1"] }).route, { pathname: "/task/[id]", params: { id: "t1" } });
  const elsewhere = routeForNotification({ kind: "task", taskId: "t1", host: "h2", activeHostId: "h1", pairedHostIds: ["h1", "h2"] });
  assert.equal(elsewhere.switchHost, "h2");
  // An alert from before "task-factory-v1" with no task id opens its chat as before.
  assert.deepEqual(routeForNotification({ kind: "task", chatId: "c1", activeHostId: "h1", pairedHostIds: ["h1"] }).route, { pathname: "/chat/[id]", params: { id: "c1" } });
});
