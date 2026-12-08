// Task pipelines on the phone ("task-pipelines-v1"): the shared view logic (desktop/src/shared/taskPipelines.ts, the
// same rules as link-host/task-pipelines.mjs), and the demo computer's calls end to end: bind the Software pipeline,
// a new task enters Spec, a person's gate approves and sends back, and stage history is kept.
import test from "node:test";
import assert from "node:assert/strict";
import * as shared from "../src/features/work/pipelines";
import * as host from "../link-host/task-pipelines.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";

test("the phone's pipeline rules match the computer's", () => {
  assert.deepEqual(shared.SOFTWARE_PIPELINE, JSON.parse(JSON.stringify(host.SOFTWARE_PIPELINE)));
  assert.deepEqual(shared.SOFTWARE_AUTONOMOUS_PIPELINE, JSON.parse(JSON.stringify(host.SOFTWARE_AUTONOMOUS_PIPELINE)));
  assert.deepEqual(shared.EXIT_GATES, host.EXIT_GATES);
  assert.deepEqual(shared.ENTRY_ACTIONS, host.ENTRY_ACTIONS);
  assert.equal(shared.TASK_PIPELINES_CAPABILITY, host.TASK_PIPELINES_CAPABILITY);
  const task = { id: "t", status: "review", stageId: "review", gate: { stageId: "review", kind: "reviewers_all" as const, waitingOn: [{ kind: "person" as const, id: "owner" }], since: 1, reason: "review" } };
  assert.deepEqual(shared.stageProgress(task, shared.SOFTWARE_PIPELINE, 5), host.stageProgress(task, host.SOFTWARE_PIPELINE, 5));
  assert.deepEqual(shared.stageChip(task, shared.SOFTWARE_PIPELINE), { label: "Review · All reviewers", tone: "warning" });
  assert.equal(shared.gateActions(task)?.approve, "Approve");
  assert.equal(shared.gateActions({ ...task, gate: { ...task.gate, reason: "bring_in" } })?.approve, "Bring in");
  assert.equal(shared.boardPipelineId({ epic: { pipelineId: "e" }, project: { defaultPipelineId: "p" } }), "e");
  assert.equal(shared.boardPipelineId({ project: { defaultPipelineId: "p" } }), "p");
  assert.equal(shared.boardPipelineId({}), null);
  assert.equal(shared.actionChoice({ kind: "run", actor: "verifier", where: "worktree" }), "run:verifier:worktree");
  assert.ok(shared.ACTION_CHOICES.some((c) => c.value === "run:verifier:worktree"));
});

test("the demo computer binds a pipeline and moves a task through its gates", async () => {
  const backend = new MockBackend();
  assert.ok(backend.capabilities.includes("task-pipelines-v1"));
  const call = (name: string, ...args: unknown[]) => (backend as unknown as { handlers: Record<string, (...a: unknown[]) => unknown> }).handlers[name].call(backend, ...args);
  const project = backend.state.projects[0] ?? (() => { throw new Error("The demo has a project"); })();
  assert.ok((call("taskPipelines", project.id) as { id: string }[]).some((p) => p.id === "builtin:software"));
  assert.ok((call("taskPipelines", project.id) as { id: string }[]).some((p) => p.id === "builtin:software-autonomous"));
  call("setProjectPipeline", project.id, "builtin:software");
  const id = call("saveTask", { title: "Pipelined", projectId: project.id, status: "ready" }) as string;
  const task = backend.state.tasks.find((t: { id: string }) => t.id === id)!;
  assert.equal(task.pipelineId, "builtin:software");
  assert.equal(task.stageId, "spec");
  assert.equal(task.status, "review", "Spec's person approval waits in Review on the demo");
  call("taskStageGate", id, "approve", "");
  assert.equal(task.stageId, "build");
  call("moveTaskStage", id, "review", "");
  assert.equal(task.gate?.reason, "review");
  call("taskStageGate", id, "send_back", "Fix the tests");
  assert.equal(task.stageId, "build");
  assert.deepEqual(task.stageHistory!.map((h: { outcome?: string }) => h.outcome), ["passed", "moved", "sent_back", undefined]);
  call("setTaskPipeline", id, null);
  assert.equal(task.pipelineId, undefined);
});
