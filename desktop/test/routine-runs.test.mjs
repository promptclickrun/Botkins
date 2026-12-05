// A routine's Runs tab ("routine-runs-v1"): what each run's row says (link/routine-runs.mjs), what its
// detail adds, that a member reads only their own routine's runs, and the shared display rules
// (src/shared/routineRuns.ts) that the desktop app and the phone draw them with.
import test from "node:test";
import assert from "node:assert/strict";
import { ROUTINE_RUNS, routineRunDetail, routineRunOutcome, routineRuns } from "../desktop/link/routine-runs.mjs";
import { authorize, BUILTIN_ROLES } from "../desktop/link/team.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { CAPABILITIES, linkCapabilities } from "../desktop/runtime.mjs";

const { filterCounts, matchesFilter, runLength, runSummary, tokensShort } = await import("../src/shared/routineRuns.ts");

const T = Date.UTC(2026, 11, 5, 10);
const routineChat = {
  id: "c1",
  botId: "b1",
  createdBy: "m1",
  schedules: [{ id: 7, routine: true, name: "Package watch" }],
  messages: [
    { role: "user", text: "Run the routine's script.", runId: "r-ok" },
    { role: "assistant", text: "Two packages arrive today.", runId: "r-ok" },
  ],
};
const runs = [
  { id: "r-live", chatId: "c1", scheduleId: 7, status: "Working", trigger: "manual", time: T + 60_000 },
  {
    id: "r-fail",
    chatId: "c1",
    scheduleId: 7,
    status: "Needs you",
    ending: "failed",
    trigger: "scheduled",
    time: T,
    finished: T + 4_000,
    detail: "The script finished (exit code 1).",
    script: { exitCode: 1 },
    steps: [{ id: "s1", name: "Script", label: "", status: "Failed", started: T, more: true }],
  },
  {
    id: "r-ok",
    chatId: "c1",
    scheduleId: 7,
    status: "Completed",
    trigger: "scheduled",
    time: T - 7_200_000,
    finished: T - 7_162_000,
    model: { model: "sonnet-5", provider: "anthropic" },
    usage: { input: 5000, output: 900, cacheRead: 300 },
    delivery: { to: "feed", itemId: "i1" },
    steps: [{ id: "s2", name: "Script", label: "", status: "Done", started: T, output: "ups: 2 tracked" }],
  },
  { id: "r-quiet", chatId: "c1", scheduleId: 7, status: "Completed", silent: true, noOutput: true, time: T - 14_400_000, finished: T - 14_398_000, script: { exitCode: 0 } },
  // Another schedule in the same chat, and a reaction turn that never replied, are not the routine's runs.
  { id: "r-other", chatId: "c1", scheduleId: 8, status: "Completed", time: T - 1 },
  { id: "r-react", chatId: "c1", scheduleId: 7, status: "Completed", reaction: true, time: T - 2 },
];
const state = { chats: [routineChat, { id: "c2", messages: [] }], runs };

test("a routine's runs list says how each ended, how long it took, its model, tokens and where its result went", () => {
  const list = routineRuns(state, "c1");
  assert.equal(list.total, 4);
  assert.deepEqual(list.runs.map((r) => [r.id, r.outcome]), [["r-live", "running"], ["r-fail", "failed"], ["r-ok", "completed"], ["r-quiet", "quiet"]]);
  const ok = list.runs[2];
  assert.equal(ok.trigger, "scheduled");
  assert.equal(ok.finished - ok.started, 38_000);
  assert.equal(ok.model, "sonnet-5");
  assert.equal(ok.tokens, 6200);
  assert.equal(ok.delivery, "feed");
  assert.deepEqual(list.runs[1].script, { exitCode: 1 });
  assert.equal(list.runs[0].trigger, "manual");
  assert.equal(routineRuns(state, "c1", 2).runs.length, 2);
  assert.equal(routineRuns(state, "c2"), null, "a chat with no routine has no Runs list");
  assert.equal(routineRunOutcome({ status: "Needs you", script: { exitCode: null, timedOut: true } }), "timedOut");
});

test("a run's detail adds the script's output, read from the store when it is kept out of memory, and the reply", () => {
  const ok = routineRunDetail(state, "c1", "r-ok");
  assert.equal(ok.scriptOutput, "ups: 2 tracked");
  assert.equal(ok.reply, "Two packages arrive today.");
  const asked = [];
  const failed = routineRunDetail(state, "c1", "r-fail", (run, step) => (asked.push([run, step]), { output: "fedex: 401 Unauthorized" }));
  assert.deepEqual(asked, [["r-fail", "s1"]]);
  assert.equal(failed.scriptOutput, "fedex: 401 Unauthorized");
  assert.equal(failed.reply, undefined);
  assert.equal(routineRunDetail(state, "c1", "r-other"), null, "another schedule's run is not this routine's");
});

test("the link checks the calls' arguments, and a member reads only their own routine's runs", () => {
  assert.deepEqual(remoteArgs("routineRuns", ["c1"]), ["c1"]);
  assert.deepEqual(remoteArgs("routineRuns", ["c1", 9999]), ["c1", 500]);
  assert.throws(() => remoteArgs("routineRuns", []), /Choose a routine/);
  assert.throws(() => remoteArgs("routineRunDetail", ["c1"]), /Choose the run/);
  // A Collaborator sees every bot and can view Today, which is all reading runs needs.
  const team = { roles: BUILTIN_ROLES, groups: [{ id: "g1", roleId: "r_collab" }], members: [{ id: "m1", groupId: "g1" }, { id: "m2", groupId: "g1" }] };
  const lookups = { routineOwners: true, chat: (id) => state.chats.find((c) => c.id === id), bot: () => ({ id: "b1" }) };
  const member = (memberId) => ({ kind: "member", memberId });
  assert.equal(authorize(member("m1"), team, "routineRuns", ["c1"], lookups), "");
  assert.equal(authorize(member("m2"), team, "routineRunDetail", ["c1", "r-ok"], lookups), "That routine belongs to the owner or another member.");
});

test("the computer says it has the Runs calls only when its window does", () => {
  assert.ok(CAPABILITIES.includes(ROUTINE_RUNS));
  assert.ok(linkCapabilities(new Set(["routineRuns", "routineRunDetail"])).includes(ROUTINE_RUNS));
  assert.ok(!linkCapabilities(new Set(["routineRuns"])).includes(ROUTINE_RUNS));
});

test("the apps' filters, lengths and summaries", () => {
  const rows = routineRuns(state, "c1").runs;
  assert.deepEqual(filterCounts(rows), { all: 4, completed: 1, failed: 1, quiet: 1 });
  assert.ok(matchesFilter({ outcome: "timedOut" }, "failed"));
  assert.equal(runLength({ started: 0, finished: 4_000 }), "0:04");
  assert.equal(runLength({ started: 0, finished: 600_000 }), "10:00");
  assert.equal(runLength({ started: 0 }, 3_725_000), "1:02:05");
  assert.equal(runSummary(rows[1]), "Scheduled · Script exit 1");
  assert.equal(runSummary(rows[2]), "Scheduled · Sent to Feed");
  assert.equal(runSummary(rows[0]), "Run now · Working");
  assert.equal(tokensShort(820), "820");
  assert.equal(tokensShort(6200), "6.2k");
  assert.equal(tokensShort(1_400_000), "1.4M");
});
