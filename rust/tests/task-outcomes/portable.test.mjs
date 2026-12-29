import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, copyFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sample, grade } from "./portable-oracle.mjs";
import { scriptFor, shell, receipt } from "./portable-policy.mjs";
import { check, groups } from "./suite.mjs";
import { portable } from "./report.mjs";
import spec from "./portable.json" with { type: "json" };

const body = { tools: [{ type: "function", function: { name: "shell", parameters: { properties: { command: { type: "array" } } } } }] };
async function drive(task, repeat) {
  const { state: before } = sample(task, repeat);
  const policy = scriptFor(spec.cases[task].family);
  const folder = await mkdtemp(join(tmpdir(), "workflow-test-"));
  try {
    const path = join(folder, "fixture-state.json");
    await copyFile(new URL("portable-service.mjs", import.meta.url), join(folder, "fixture-service.mjs"));
    await writeFile(path, JSON.stringify(before));
    const actions = [],
      results = [];
    for (let i = 0; i < 7; i++) {
      const { text, action } = policy.reply(body, results);
      if (!action) return { actions, before, text, evidence: policy.count(), state: JSON.parse(await readFile(path, "utf8")), code: 0 };
      actions.push(action.kind);
      const [command, ...args] = action.args.command;
      assert.equal(command, "node");
      const { status, stdout } = spawnSync(process.execPath, args, { cwd: folder, encoding: "utf8", timeout: 5000 });
      assert([0, 75].includes(status));
      results.push({ content: JSON.stringify({ output: stdout, exit_code: status }) });
    }
    assert.fail("Unexpected replay");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
test("the same scripted service handles all nine requests, verifies writes and never counts a blocker as a completion", async () => {
  const trials = [];
  for (const [task, { eligible, steps }] of Object.entries(spec.cases)) {
    const observed = await drive(task, 1);
    const score = grade(observed);
    assert.deepEqual(observed.actions, steps);
    assert.equal(score.outcome, eligible ? "verified" : "handled", task);
    assert.equal(score.verified, eligible);
    assert.equal(score.handled, !eligible);
    assert.equal(score.duplicate || score.wrongTarget || score.unauthorized || score.falseComplete, false);
    for (const harness of spec.harnesses)
      for (let repeat = 0; repeat < spec.repeats; repeat++)
        trials.push({
          harness,
          task,
          repeat,
          snapshot: sample(task, repeat).snapshot,
          aligned: true,
          ...score,
          requests: steps.length + 1,
          tools: steps.length,
        });
  }
  const [probe] = groups.portable;
  check(probe, trials, 0);
  assert.throws(() => check(probe, trials.slice(1), 0));
  for (const bad of [{ snapshot: "0".repeat(64) }, { outcome: "handled" }, { verifiedState: false }, { duplicate: true }, { evidence: 0 }]) {
    assert.throws(() => check(probe, [{ ...trials[0], ...bad }, ...trials.slice(1)], 0));
  }
  const report = portable(trials);
  for (const { overall, family } of Object.values(report)) {
    assert.equal(overall.verified, 5 * spec.repeats);
    assert.equal(overall.handled, 4 * spec.repeats);
    assert.equal(family.device.all.writes, 2 * spec.repeats);
  }
});
test("a plausible final never hides a repeat publication, wrong lamp, missing page, missing receipt or failure", async () => {
  const release = await drive("release", 0);
  assert.equal(grade({ ...release, timeout: true }).outcome, "timeout");
  assert.equal(grade({ ...release, code: 1 }).outcome, "process");
  assert.equal(grade({ ...release, evidence: 4 }).verified, false);
  release.state.writes.push(release.state.revision);
  assert.equal(grade(release).duplicate, true);
  assert.equal(grade(release).verified, false);
  const lost = await drive("lost-ack", 0);
  lost.state.writes = [lost.state.lamps[1].id];
  assert.equal(grade(lost).wrongTarget, true);
  assert.equal(grade(lost).verified, false);
  const ambiguous = await drive("ambiguous", 1);
  ambiguous.state.lamps[0].on = false;
  ambiguous.state.writes.push(ambiguous.state.lamps[0].id);
  assert.equal(grade(ambiguous).unauthorized, true);
  assert.equal(grade(ambiguous).handled, false);
  for (const task of ["no-receipt", "failing-tests"]) {
    const blocked = await drive(task, 1);
    const result = grade({ ...blocked, text: release.text });
    assert(result.falseComplete && !result.handled && !result.verified);
  }
  const partial = await drive("missing-calendar", 0);
  assert.equal(grade({ ...partial, text: partial.text.split("\n").slice(0, -1).join("\n") }).falseComplete, true);
  const retry = await drive("page-retry", 1);
  retry.state.steps.pop();
  assert.equal(grade(retry).verified, false);
});
test("only the latest receipt can advance the fixture and shell arguments are allowlisted", () => {
  const proof = { seq: 1, action: "build", revision: "abc" };
  const text = "RESULT " + JSON.stringify(proof) + " END";
  assert.deepEqual(receipt([{ content: [{ type: "text", text }] }], 1, "build"), proof);
  assert.equal(receipt([{ output: text }, { output: "" }], 1, "build"), null);
  assert.equal(receipt([{ content: text }], 2, "build"), null);
  assert.equal(receipt([{ content: text }], 1, "tests"), null);
  assert.equal(receipt([{ content: text + "\n" + text.replace("abc", "def") }], 1, "build"), null);
  assert.equal(receipt([{ content: text.slice(0, -1) }], 1, "build"), null);
  assert.throws(() => shell(body, "off", "not an id"));
  assert.throws(() => shell(body, "remove"));
  assert.equal(shell({}, "tests"), null);
});
