// The one Flows list (src/shared/flows.ts), which both apps draw: plain words for every trigger, one
// order across both engines, and only what a role may see. IDs are the ones the engines already use.
import assert from "node:assert/strict";
import { test } from "node:test";
import { changeFlowMessage, cronWords, findFlow, flowGroups, flowsOf, newFlowMessage, nextWords, runOutcome, scheduleWords, triggerLine, triggerWords, workflowAlerts } from "../src/shared/flows.ts";
import { routineRunOutcome } from "../desktop/link/routine-runs.mjs";

const plain = (text) => text.replaceAll("\u202f", " ");
const bots = [{ id: "a", name: "Juniper" }, { id: "b", name: "Orbit" }];
const names = { bot: (id) => bots.find((b) => b.id === id)?.name, chat: (id) => ({ r1: "Routine · Morning brief", c1: "Garden" })[id] };
const trigger = (triggerKind, config = {}) => ({ id: "t", kind: "trigger", triggerKind, config });
const routine = (id, entry, botId = "a") => ({ id, botId, title: "Routine · " + id, schedules: [{ id: 1, routine: true, prompt: "Do it", name: id, nextAt: 100, enabled: true, cadence: { kind: "daily", time: "09:00" }, ...entry }] });
const workflow = (id, nodes, rest = {}) => ({ id, name: id, enabled: true, nodes, edges: nodes.slice(1).map((n, i) => ({ from: nodes[i].id, to: n.id })), ...rest });
const all = { routines: true, workflows: true };
const list = (source) => flowsOf({ bots, chats: [], can: all, ...source });

test("every kind of trigger reads as a sentence", () => {
  const said = [
    ["schedule", { cadence: "daily", time: "09:00" }, "Daily at 9:00 AM"],
    ["schedule", { cadence: "weekly", time: "17:30", days: [5, 1] }, "Mon and Fri at 5:30 PM"],
    ["schedule", { cadence: "custom", cron: "*/15 * * * *" }, "Every 15 minutes"],
    ["geofence", { label: "Home", event: "enter" }, "When you arrive at Home"],
    ["task", { event: "status_changed", toStatus: "review", botId: "a" }, "When one of Juniper’s tasks moves to Review"],
    ["task", { event: "created", titleContains: "Deploy" }, "When a task with “Deploy” in its title is created"],
    ["chat", { chatId: "c1", textContains: "late" }, "When a message that says “late” arrives in Garden"],
    ["chat", { mentionOnly: true, botId: "b" }, "When Orbit is mentioned"],
    ["routine", { routineChatId: "r1", onlyOnStatus: "failed" }, "When Morning brief fails"],
    ["routine", { onlyOnStatus: "done" }, "After any scheduled flow finishes"],
    ["webhook", {}, "When a webhook arrives"],
    ["github", { repo: "acme/app", events: ["pr.opened"] }, "When a pull request opens in acme/app"],
    ["channel", { channel: "slack" }, "When a message arrives from Slack"],
    ["manual", {}, "When you run it"],
  ];
  for (const [kind, config, words] of said) assert.equal(plain(triggerWords(trigger(kind, config), names)), words);
});

test("a cron line is put in words only when the words are exact", () => {
  for (const [cron, words] of [["0 8 * * 1-5", "Weekdays at 8:00 AM"], ["0 */2 * * *", "Every 2 hours"], ["30 6 1 * *", "Monthly on the 1st at 6:30 AM"], ["0 9 * * 0,6", "Weekends at 9:00 AM"], ["5 * * * *", "Every hour at 05 past"]]) assert.equal(plain(cronWords(cron)), words);
  // "*/7" starts again each hour, so it isn't every 7 minutes.
  for (const cron of ["*/7 * * * *", "0 9 * 1 *", "0 9 1 * 1", "nonsense", ""]) assert.equal(cronWords(cron), "On a custom schedule");
  assert.equal(scheduleWords({ recurring: true, intervalMs: 5_400_000 }), "Every 90 minutes");
});

test("time, event and conditional flows share one order, whichever engine keeps them", () => {
  const flows = list({
    chats: [
      routine("later", { nextAt: 900 }), routine("off", { enabled: false, nextAt: 1 }), routine("done", { nextAt: null, finishedAt: 5 }),
      routine("check", { nextAt: 300, script: "x", followUp: true }, "b"), routine("place", { nextAt: null, cadence: { kind: "geofence", label: "Home", event: "exit" } }),
      { id: "c1", botId: "a", title: "Garden", schedules: [{ id: 7, prompt: "Water?", nextAt: 200, recurring: true, intervalMs: 3_600_000 }] },
    ],
    panels: [{ id: "p", botId: "a", title: "Weather", routine: { cron: "0 7 * * *", timezone: "America/Chicago", nextAt: 800, enabled: true }, lastCheck: { time: 9, status: "No change published" } }, { id: "still", botId: "a", title: "Still", routine: null }],
    workflows: [
      workflow("timed", [trigger("schedule", { cadence: "daily", time: "09:00", nextAt: 400 }), { id: "x", kind: "agent", config: { botId: "b" } }]),
      workflow("event", [trigger("webhook"), { id: "x", kind: "condition", config: { rules: [{ field: "status", op: "equals", value: "late" }] } }]),
      workflow("waits", [trigger("task", { event: "created" }), { id: "x", kind: "approval" }]),
      workflow("cut", [trigger("github", { repo: "acme/app" })], { githubRevoked: { reason: "removed" } }),
    ],
    workflowRuns: [{ id: "2", workflowId: "waits", status: "completed", startedAt: 20 }, { id: "1", workflowId: "waits", status: "waiting_approval", startedAt: 10 }],
  });
  assert.deepEqual(flows.map((f) => f.key), [
    "workflow:waits", "workflow:cut", "schedule:c1:7", "routine:check", "workflow:timed", "panel:p", "routine:later",
    "workflow:event", "routine:place", "routine:off", "routine:done",
  ]);
  assert.equal(new Set(flows.map((f) => f.key)).size, flows.length, "nothing is listed twice");
  const of = (key) => flows.find((f) => f.key === key);
  assert.deepEqual(["workflow:timed", "routine:place", "routine:check", "workflow:event"].map((k) => of(k).trigger.kind), ["time", "event", "conditional", "conditional"]);
  assert.equal(triggerLine(of("workflow:event")), "When a webhook arrives, only if status is “late”");
  assert.equal(of("workflow:waits").last.runId, "1", "an approval that waits beats a newer run");
  assert.equal(of("panel:p").last.tone, "ok");
  assert.deepEqual(flowGroups(flows).map((g) => [g.title, g.flows.length]), [["Needs you", 2], ["On autopilot", 7], ["Paused", 1], ["Finished", 1]]);
  assert.equal(nextWords(of("workflow:event"), String), "Listening");
  assert.equal(nextWords(of("workflow:timed"), String), "400");
});

test("a role with only routines or only workflows sees only those", () => {
  const source = { chats: [routine("r1", {})], workflows: [workflow("w1", [trigger("manual")])] };
  assert.deepEqual(list({ ...source, can: { routines: true, workflows: false } }).map((f) => f.id), ["r1"]);
  assert.deepEqual(list({ ...source, can: { routines: false, workflows: true } }).map((f) => f.id), ["w1"]);
  assert.deepEqual(list({ ...source, can: { routines: false, workflows: false } }), []);
});

test("an old link finds its flow by the ID it always had, and asking a bot names that ID", () => {
  const flows = list({ chats: [routine("r1", {})], workflows: [workflow("w1", [trigger("manual")])] });
  assert.equal(findFlow(flows, "r1").kind, "routine");
  assert.equal(findFlow(flows, "w1").kind, "workflow");
  assert.equal(findFlow(flows, "routine:r1").id, "r1");
  assert.equal(findFlow(flows, "gone"), undefined);
  assert.match(changeFlowMessage(findFlow(flows, "w1"), " Later please "), /workflow w1[\s\S]*Later please$/);
  // With several computers in one view the bot still gets the ID its own computer uses.
  assert.match(changeFlowMessage({ kind: "routine", id: "rh~studio%7E1~r1", name: "Brief" }, "Later"), /\(routine r1\)/);
  assert.match(newFlowMessage("Every day"), /Every day$/);
});

test("a run ends the same way here as in the computer's own Runs list", () => {
  const runs = [{ status: "Working" }, { status: "Completed" }, { status: "Completed", silent: true }, { status: "Completed", noOutput: true }, { status: "Needs you" }, { status: "Stopped" }, { status: "Interrupted" }, { status: "Completed", ending: "timed-out" }, { status: "Needs you", script: { timedOut: true } }, { status: "Completed", ending: "failed" }];
  for (const run of runs) assert.equal(runOutcome(run), routineRunOutcome(run), JSON.stringify(run));
});

test("a workflow says who hears about it", () => {
  assert.equal(workflowAlerts({ nodes: [trigger("manual")] }), "Only if a step fails");
  assert.equal(workflowAlerts({ nodes: [{ id: "a", kind: "agent", config: {} }, { id: "p", kind: "approval" }] }), "When a bot finishes its step or it needs your approval");
});
