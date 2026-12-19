import test from "node:test";
import assert from "node:assert/strict";
import { resourceRows } from "../../desktop/src/shared/hostResources";
import { SETTINGS_HOST_METHODS } from "../src/state/unified";

test("owner resources follow Settings, report missing pressure and keep the cleanup warning", () => {
  assert.ok(SETTINGS_HOST_METHODS.has("hostResources"));
  const view = resourceRows({
    metrics: { cores: 1, runnable: null, pressure: null }, capacity: 1, isolation: "Process supervision",
    jobs: [{ id: "x", botName: "Pip", worktree: "3d9ad1", state: "cleanup uncertain", reason: "Waiting",
      kind: "test", workers: 1, elapsed: 3400, memory: 1000, cpuMs: 100, files: { started: 4, completed: 3 } }],
  });
  assert.match(view.summary, /pressure unavailable/);
  assert.match(view.jobs[0].title, /Pip/);
  assert.match(view.jobs[0].detail, /Waiting.*3 of 4/);
  assert.equal(view.jobs[0].state, "cleanup uncertain");
});
