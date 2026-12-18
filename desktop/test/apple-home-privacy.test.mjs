import assert from "node:assert/strict";
import test from "node:test";
import { recordActivity, visibleActivity } from "../desktop/activity.mjs";
import { chatPart, stepDetail } from "../desktop/link/parts.mjs";
import { createDeferralBridge } from "../desktop/tool-defer.mjs";
import { Workspace } from "../desktop/workspace.mjs";

const marker = "synthetic-private-room";
const args = { roomId: marker };
const result = { homes: [{ name: marker }] };
const received = { success: true, result: { content: result } };
function activity() {
  const run = { id: "r", chatId: "c", steps: [] };
  const snapshots = [];
  const event = ev => recordActivity(run, ev, () => snapshots.push(JSON.stringify(run)));
  const emit = (phase, toolCallId, toolName, extra) => event({ type: `tool.${phase}`, data: { toolCallId, toolName, ...extra } });
  return { run, event, emit, snapshots };
}

test("Home activity stores only receipts at every event, including prefixed calls and write errors", () => {
  const { run, emit, snapshots } = activity();
  for (const name of ["phone_home_list", "botkins_phone_home_status", "mcp__botkins__phone_home_set", "botkins-phone_home_run_scene", "phone_home_control"]) {
    emit("execution_start", name, name, { arguments: { ...args, description: marker } });
    emit("execution_progress", name, name, { progressMessage: marker });
    emit("execution_partial_result", name, name, { partialOutput: result });
    emit("shell_output", name, name, { text: marker });
    emit("execution_complete", name, name, name === "phone_home_control" ? { success: false, error: { message: marker } } : received);
  }
  assert.deepEqual(run.steps.map(s => s.status), ["Done", "Done", "Done", "Done", "Failed"]);
  assert.ok(snapshots.every(text => !text.includes(marker)));
});

test("the real deferral bridge returns the Home payload only to the active caller", async () => {
  const { run, event, snapshots } = activity();
  const tool = { name: "phone_home_list", family: "phone", handler: async () => result };
  const bridge = createDeferralBridge({ ws: { policyFor: () => "deferred" }, run, turnTools: [tool], deferredTools: [tool], onInnerEvent: event });
  const live = await bridge.find(t => t.name === "tool_call").handler({ name: tool.name, args });
  assert.deepEqual(live, result);
  assert.equal(run.steps[0].status, "Done");
  assert.ok(snapshots.every(text => !text.includes(marker)));
});

test("a nested read cannot escape via Code Mode, an MCP wrapper, or a sibling in a partial batch", () => {
  const { run, emit, snapshots } = activity();
  const name = "phone_home_status";
  const single = { name, args };
  emit("execution_start", "outer", "execute", { arguments: { code: `return tools.${name}({roomId:'${marker}'})` } });
  emit("execution_start", "inner", name, { arguments: args, via: "execute" });
  emit("execution_complete", "inner", name, received);
  emit("execution_complete", "outer", "execute", received);
  emit("execution_start", "prefixed", "botkins_tool_call", { arguments: single });
  emit("execution_complete", "prefixed", "botkins_tool_call", received);
  emit("execution_start", "incomplete", "tool_call", { arguments: { calls: [{ name: "safe" }, single] } });
  emit("execution_complete", "incomplete", "tool_call", { success: true, result: { content: { results: [{ result }] } } });
  for (const [id, content] of [["full", { results: [{ name, result }, { name: "safe", result: "public" }] }], ["short", { results: [{ name, result }] }], ["invalid", marker]]) {
    emit("execution_start", id, "tool_call", { arguments: { calls: [single, { name: "safe" }] } });
    emit("execution_complete", id, "tool_call", { success: true, result: { content } });
  }
  assert.match(JSON.stringify(run), /public/);
  assert.ok(snapshots.every(text => !text.includes(marker)));
});

test("legacy Home details stay private in desktop and Link snapshots, lazy details and teammate steps", () => {
  const step = { id: "s", name: "phone_home_list", input: marker, output: marker, progress: marker, label: marker, status: "Done", more: true };
  const run = { id: "r", chatId: "c", status: "Completed", steps: [step], teamwork: [{ steps: [{ ...step, id: "a" }] }] };
  const state = { runs: [run], chats: [{ id: "c", messages: [{ runId: "r" }] }] };
  for (const view of [visibleActivity(run), chatPart(state, "c", [run], { member: true })]) {
    assert.match(JSON.stringify(view), /phone_home_list/);
    assert.ok(!JSON.stringify(view).includes(marker));
  }
  for (const id of ["a", "s"]) {
    assert.deepEqual(stepDetail(state, "c", "r", id), {});
    const ws = { state, sqlite: { readStepPayload: () => assert.fail("hydrated private step") } };
    assert.deepEqual(Workspace.prototype.stepDetail.call(ws, "c", "r", id), {});
  }
});
