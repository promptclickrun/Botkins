// Factory polish ("task-factory-v1"): pipeline throughput, cycle time per stage and stuck tasks; Board swimlanes; saved
// task filters (a synced, per-person setting); and team members as assignees and reviewers end to end: the Link's ACL,
// the push that tells a person a task now waits on them, and the Inbox per actor. The window's shared rules
// (src/shared/taskFactory.ts) are checked against the computer's (link/task-factory.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  BUILTIN_TASK_FILTERS,
  cleanSavedFilters,
  factoryStats,
  inboxWaits,
  matchesTaskFilter,
  stuckOf,
  taskFiltersField,
  TASK_FACTORY_CAPABILITY,
} from "../desktop/link/task-factory.mjs";
import { Push, cleanPrefs } from "../desktop/link/push.mjs";
import { hkdf, open } from "../desktop/link/crypto.mjs";
import { authorize, defaultTeam, MEMBER_PREFERENCE_FIELDS, MEMBER_VIEW_PREFERENCE_FIELDS } from "../desktop/link/team.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { SYNCED_SETTINGS } from "../desktop/remotehosts.mjs";
import { CAPABILITIES } from "../desktop/runtime.mjs";
import { WORKSPACE, MORE_READS, CHANGES } from "../desktop/terminal/coverage.mjs";

const H = 3_600_000;
const NOW = 1_800_000_000_000;

const piped = (id, history, extra = {}) => ({ id, title: "Task " + id, kind: "task", status: "working", priority: "normal", pipelineId: "builtin:software", updatedAt: NOW - H, stageHistory: history, ...extra });

test("throughput, cycle time per stage, lead time and stuck tasks come from stage history", () => {
  const tasks = [
    // Done 2 days ago: Spec 4 h, Build 10 h, Review 2 h.
    piped("a", [
      { stageId: "spec", name: "Spec", enteredAt: NOW - 70 * H, exitedAt: NOW - 66 * H, outcome: "passed" },
      { stageId: "build", name: "Build", enteredAt: NOW - 66 * H, exitedAt: NOW - 56 * H, outcome: "passed" },
      { stageId: "review", name: "Review", enteredAt: NOW - 56 * H, exitedAt: NOW - 48 * H + 0, outcome: "passed" },
    ], { status: "done", updatedAt: NOW - 48 * H }),
    // Done 10 days ago (last week's window).
    piped("b", [{ stageId: "build", name: "Build", enteredAt: NOW - 250 * H, exitedAt: NOW - 240 * H }], { status: "done" }),
    // In Build for 30 h: stuck (idle).
    piped("c", [
      { stageId: "spec", name: "Spec", enteredAt: NOW - 40 * H, exitedAt: NOW - 30 * H },
      { stageId: "build", name: "Build", enteredAt: NOW - 30 * H },
    ]),
    // At the Review gate for 26 h: stuck (gate).
    piped("d", [{ stageId: "review", name: "Review", enteredAt: NOW - 26 * H }], { status: "review", gate: { stageId: "review", kind: "reviewers_all", waitingOn: [{ kind: "person", id: "owner" }], since: NOW - 26 * H } }),
    // Blocked: stuck at once.
    piped("e", [{ stageId: "build", name: "Build", enteredAt: NOW - 2 * H }], { status: "blocked", updatedAt: NOW - H }),
    // Fresh, ready, later and an epic: not stuck, not counted as stages.
    piped("f", [{ stageId: "build", name: "Build", enteredAt: NOW - 2 * H }]),
    { id: "g", title: "Waiting", kind: "task", status: "ready", priority: "low", updatedAt: NOW - 100 * H },
    { id: "h", title: "Someday", kind: "task", status: "later", priority: "low", updatedAt: NOW - 500 * H },
    { id: "E", title: "Epic", kind: "epic", status: "working", priority: "normal", updatedAt: NOW - 500 * H },
  ];
  const stats = factoryStats(tasks, { now: NOW, stageOrder: [{ id: "spec", name: "Spec" }, { id: "build", name: "Build" }, { id: "review", name: "Review" }, { id: "verify", name: "Verify" }] });
  assert.equal(stats.open, 6);
  assert.deepEqual(stats.throughput, { done: 1, previous: 1, windowMs: 7 * 24 * H });
  assert.deepEqual(stats.stages.map((s) => [s.stageId, s.visits, s.medianMs / H]), [["spec", 2, 7], ["build", 2, 10], ["review", 1, 8]]);
  assert.equal(stats.leadMedianMs, 16 * H, "the median of 22 h and 10 h");
  assert.deepEqual(stats.stuck.map((s) => [s.task.id, s.reason]), [["e", "blocked"], ["d", "gate"], ["c", "idle"]]);
  assert.equal(stuckOf(tasks[2], { now: NOW, stuckMs: 48 * H }), null, "a longer stuck time lets it be");
});

test("the window's shared rules match the computer's", async () => {
  const shared = await import("../src/shared/taskFactory.ts");
  const tasks = [
    piped("a", [{ stageId: "build", name: "Build", enteredAt: NOW - 30 * H }], { assignee: { kind: "person", id: "m_ana" }, priority: "high" }),
    piped("b", [{ stageId: "review", name: "Review", enteredAt: NOW - 3 * H }], { status: "review", reviewers: [{ kind: "person", id: "owner" }], parentId: "E1" }),
    { id: "c", title: "Plain", kind: "task", status: "blocked", priority: "urgent", botId: "glory", updatedAt: NOW - 2 * H, projectId: "p1" },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(shared.factoryStats(tasks, { now: NOW }))), JSON.parse(JSON.stringify(factoryStats(tasks, { now: NOW }))));
  assert.deepEqual(shared.BUILTIN_TASK_FILTERS, BUILTIN_TASK_FILTERS.map((f) => ({ ...f })));
  for (const me of ["owner", "m_ana"]) {
    for (const f of [...BUILTIN_TASK_FILTERS.map((x) => x.filter), { reviewer: "me" }, { reviewer: "none" }, { project: "p1" }, { project: "__none" }, { epic: "E1" }, { stages: ["build", "blocked"] }, { assignee: "bot:glory" }, { blocked: true }]) {
      for (const t of tasks) {
        assert.equal(shared.matchesTaskFilter(t, f, { me, now: NOW }), matchesTaskFilter(t, f, { me, now: NOW }), JSON.stringify({ me, f, t: t.id }));
      }
    }
  }
  const raw = [{ id: "tf_1", name: "  Mine  ", filter: { assignee: "me", bogus: 1 } }, { id: "builtin:mine", name: "x", filter: {} }, { id: "tf_1", name: "dup", filter: {} }, { id: "tf_2", name: "", filter: {} }];
  assert.deepEqual(shared.cleanSavedFilters(raw), cleanSavedFilters(raw));
  assert.equal(shared.TASK_FACTORY_CAPABILITY, TASK_FACTORY_CAPABILITY);
});

test("matchesTaskFilter: every condition must hold, and 'me' is whoever is looking", () => {
  const ana = { id: "t1", kind: "task", status: "working", priority: "high", updatedAt: NOW, assignee: { kind: "person", id: "m_ana" }, reviewers: [{ kind: "bot", id: "alfie" }] };
  assert.equal(matchesTaskFilter(ana, { assignee: "me" }, { me: "m_ana" }), true);
  assert.equal(matchesTaskFilter(ana, { assignee: "me" }, { me: "owner" }), false);
  assert.equal(matchesTaskFilter(ana, { assignee: "me", priorities: ["urgent"] }, { me: "m_ana" }), false);
  assert.equal(matchesTaskFilter(ana, { reviewer: "bot:alfie", stages: ["working"] }, { me: "owner" }), true);
  assert.equal(matchesTaskFilter({ ...ana, kind: "epic" }, {}, { me: "owner" }), false, "epics never show as tasks");
  // A pipeline gate that waits on a person counts as reviewing for "reviewer: me".
  const gated = { ...ana, reviewers: [], gate: { stageId: "spec", kind: "person_approval", waitingOn: [{ kind: "person", id: "m_ana" }], since: NOW } };
  assert.equal(matchesTaskFilter(gated, { reviewer: "me" }, { me: "m_ana", reviewersOf: () => [] }), true);
});

test("saved filters are a synced setting, kept per person, and checked on the way in", () => {
  assert.ok(SYNCED_SETTINGS.includes("taskFilters"));
  assert.ok(MEMBER_PREFERENCE_FIELDS.includes("taskFilters"));
  assert.ok(MEMBER_VIEW_PREFERENCE_FIELDS.includes("taskFilters"), "a member's saved filters are their own, not the owner's");
  assert.deepEqual(defaultSettings.taskFilters, []);
  const next = changeSettings(defaultSettings, { taskFilters: [{ id: "tf_a", name: "Ana's", filter: { assignee: "person:m_ana", stuck: true, nope: 1 } }, { id: "builtin:stuck", name: "x", filter: {} }] });
  assert.deepEqual(next.taskFilters, [{ id: "tf_a", name: "Ana's", filter: { assignee: "person:m_ana", stuck: true } }]);
  assert.throws(() => changeSettings(defaultSettings, { taskFilters: "mine" }), /saved task filters/i);
  assert.throws(() => taskFiltersField(Array.from({ length: 60 }, (_, i) => ({ id: "x" + i, name: "n", filter: {} }))), /saved task filters/i);
  assert.equal(taskFiltersField(Array.from({ length: 40 }, (_, i) => ({ id: "x" + i, name: "n" + i, filter: {} }))).length, 24, "at most 24 are kept");
});

test("the capability, the CLI and the change log cover factory polish", () => {
  assert.ok(CAPABILITIES.includes(TASK_FACTORY_CAPABILITY));
  for (const read of ["tasks.stats", "tasks.filters", "tasks.filterApply"]) assert.ok(MORE_READS.projects.includes(read), read);
  for (const change of ["tasks.filterSave", "tasks.filterRename", "tasks.filterRemove"]) assert.equal(typeof CHANGES[change], "function", change);
  assert.equal(CHANGES["tasks.filterSave"]([{ name: "Mine", filter: { assignee: "me" } }], { name: "Mine" }), "Mine", "the log names a filter, never its conditions");
  assert.ok(WORKSPACE.setPreferences, "saved filters ride setPreferences, which has its command");
});

test("team members as assignees and reviewers: the Link lets them act on their own tasks, and save their own filters", () => {
  const team = defaultTeam();
  team.members.push({ id: "m_ana", name: "Ana", groupId: "g_everyone", joinedAt: 1 });
  team.members.push({ id: "m_bo", name: "Bo", groupId: "g_everyone", joinedAt: 1 });
  const task = { id: "t1", kind: "task", title: "Fix", status: "review", priority: "normal", createdBy: "person", updatedAt: NOW, assignee: { kind: "person", id: "m_bo" }, reviewers: [{ kind: "person", id: "m_ana" }], reviewRule: "all" };
  const lookups = { task: (id) => (id === "t1" ? task : null) };
  const as = (memberId) => ({ kind: "member", memberId, name: memberId, groupId: "g_everyone" });
  assert.equal(authorize(as("m_ana"), team, "reviewTask", ["t1", "approved"], lookups), "", "the reviewer may review");
  assert.equal(authorize(as("m_bo"), team, "moveTask", ["t1", "done"], lookups), "", "the person assignee may move it");
  assert.equal(authorize(as("m_bo"), team, "taskStageGate", ["t1", "approve"], lookups), "", "and pass a gate on it");
  const outsider = { ...task, assignee: { kind: "bot", id: "glory" }, reviewers: [{ kind: "person", id: "owner" }] };
  assert.notEqual(authorize(as("m_ana"), team, "reviewTask", ["t1", "approved"], { task: () => outsider }), "", "someone with no role may not");
  assert.notEqual(authorize(as("m_ana"), team, "saveTask", [{ id: "t1" }], lookups), "", "saving a task stays the owner's");
  assert.equal(authorize(as("m_ana"), team, "setPreferences", [{ taskFilters: [{ id: "tf_1", name: "Mine", filter: { assignee: "me" } }] }], {}), "", "a member saves their own filters");
});

// ── The push that tells a person a task waits on them ─────────────────────────────────────────

function harness(state, devices) {
  const keys = new Map(devices.map((d) => [d.id, randomBytes(32)]));
  const records = new Map(devices.map((d) => [d.id, { token: d.id.padEnd(64, "a"), env: "production", prefs: cleanPrefs({ previews: true }), activities: {} }]));
  const sent = [];
  const store = {
    name: "Test Mac",
    data: { devices, team: { roles: [], groups: [], members: [] }, looks: {} },
    push: (id) => records.get(id) ?? null,
    setPush: (id, rec) => (records.set(id, rec), true),
    relayKey: () => ({ publicKey: "A".repeat(43), privateKey: "A".repeat(43) }),
  };
  let now = state;
  const push = new Push({ store, deviceKey: (id) => keys.get(id) ?? null, relayUrl: () => "https://relay.test", snapshot: () => now });
  push.send = async (items) => {
    sent.push(...items);
    return items.map(() => ({ status: 200 }));
  };
  const unseal = (item, deviceId) => {
    const key = hkdf(keys.get(deviceId), Buffer.from(deviceId, "utf8"), "botkins/push/v1");
    const raw = Buffer.from(item.payload.b, "base64");
    return JSON.parse(open(key, raw.subarray(0, 12), raw.subarray(12), "botkins-push-v1").toString("utf8"));
  };
  return { push, sent, unseal, set: (next) => (now = next) };
}

test("a task that newly waits on a person tells that person's devices once, and the next wait again", () => {
  const devices = [{ id: "owner-phone", name: "Mine", platform: "ios" }, { id: "ana-phone", name: "Ana", platform: "ios", memberId: "m_ana" }, { id: "bo-phone", name: "Bo", platform: "ios", memberId: "m_bo" }];
  const base = { id: "t1", kind: "task", title: "Fix the login", status: "working", priority: "normal", updatedAt: NOW, assignee: { kind: "bot", id: "glory" }, reviewers: [{ kind: "person", id: "m_ana" }], reviewRule: "all", result: "Done: fixed.", chatId: "c1" };
  const h = harness({ bots: [], chats: [], runs: [], requests: [], tasks: [base] }, devices);
  h.push.look(); // first look: notes, tells nothing
  assert.equal(h.sent.length, 0);

  h.set({ bots: [], chats: [], runs: [], requests: [], tasks: [{ ...base, status: "review" }] });
  h.push.look();
  assert.equal(h.sent.length, 1, "only Ana reviews");
  assert.equal(h.sent[0].token, "ana-phone".padEnd(64, "a"));
  const body = h.unseal(h.sent[0], "ana-phone");
  assert.equal(body.k, "task");
  assert.equal(body.ti, "t1");
  assert.equal(body.c, "c1");
  assert.match(body.t, /^Ready for your review: Fix the login/);
  assert.equal(body.m, "Done: fixed.");

  h.push.look(); // the same wait: nothing new
  assert.equal(h.sent.length, 1);

  // Assigned to Bo, who is a person: Bo is told; then a pipeline gate on the owner: the owner is told.
  h.set({ bots: [], chats: [], runs: [], requests: [], tasks: [{ ...base, status: "ready", assignee: { kind: "person", id: "m_bo" } }] });
  h.push.look();
  assert.equal(h.sent.length, 2);
  assert.equal(h.unseal(h.sent[1], "bo-phone").t, "Assigned to you: Fix the login");
  h.set({ bots: [], chats: [], runs: [], requests: [], tasks: [{ ...base, status: "review", stageId: "spec", gate: { stageId: "spec", kind: "person_approval", waitingOn: [{ kind: "person", id: "owner" }], since: NOW } }] });
  h.push.look();
  assert.equal(h.sent.length, 3);
  assert.equal(h.unseal(h.sent[2], "owner-phone").t, "Waiting for your approval: Fix the login");
});

test("task waits follow each person's 'A bot needs me' choice and skip a phone showing the task's chat", () => {
  const devices = [{ id: "ana-phone", name: "Ana", platform: "ios", memberId: "m_ana" }];
  const base = { id: "t1", kind: "task", title: "Fix", status: "working", priority: "normal", updatedAt: NOW, reviewers: [{ kind: "person", id: "m_ana" }], chatId: "c1" };
  const h = harness({ bots: [], chats: [], runs: [], requests: [], tasks: [base] }, devices);
  h.push.look();
  h.push.setPrefs("ana-phone", { requests: false });
  h.set({ bots: [], chats: [], runs: [], requests: [], tasks: [{ ...base, status: "review" }] });
  h.push.look();
  assert.equal(h.sent.length, 0);
  h.push.setPrefs("ana-phone", { requests: true });
  h.push.setPresence("ana-phone", true, "c1");
  h.set({ bots: [], chats: [], runs: [], requests: [], tasks: [{ ...base, status: "review", stageId: "review" }] });
  h.push.look();
  assert.equal(h.sent.length, 0, "the phone is showing the task's chat");
});

test("inboxWaits: the owner is not told of blocked tasks (the turn's own alert does it); a member is", () => {
  const blocked = { id: "b1", kind: "task", status: "blocked", priority: "normal", updatedAt: NOW, assignee: { kind: "person", id: "m_ana" } };
  const waits = inboxWaits([blocked], ["owner", "m_ana"]);
  assert.deepEqual(waits.map((w) => [w.person, w.reason]), [["m_ana", "blocked"]]);
});
