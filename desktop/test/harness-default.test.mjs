// The default harness (desktop/harness/index.mjs, Workspace's loader): a new workspace starts on
// Botkins. One that already exists keeps the harness it runs, chosen or only the default of its
// time, so an update never moves anyone's bots. A default whose program isn't here gives way to the
// next in the order.
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "../desktop/workspace.mjs";
import { DEFAULT_HARNESS, HARNESSES } from "../desktop/harness/index.mjs";
import { changeSettings } from "../desktop/preferences.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

const open = (t, settings) => {
  const dir = tempDir(t);
  if (settings) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: [], chats: [], runs: [], settings }));
  }
  return new Workspace(dir, fakeClient().client, () => {});
};

test("the order is Botkins, Pi, each provider's own, Copilot, OMP; Botkins is the default", () => {
  assert.deepEqual(HARNESSES, ["botkins", "pi", "provider", "copilot", "omp"]);
  assert.equal(DEFAULT_HARNESS, "botkins");
});

test("a new computer starts on Botkins, not as a choice", (t) => {
  const ws = open(t);
  assert.equal(ws.state.settings.harness, "botkins");
  assert.equal(ws.state.settings.harnessPicked, false);
});

test("an existing workspace keeps the harness it runs; anything chosen stays", (t) => {
  // Pi was the default before Botkins: a workspace on it by default stays on Pi, still not a choice.
  const onPi = open(t, { harness: "pi", harnessPicked: false });
  assert.deepEqual([onPi.state.settings.harness, onPi.state.settings.harnessPicked], ["pi", false]);
  // "copilot" without a choice predates Pi; that workspace has run Pi's default since 0.17 too.
  assert.equal(open(t, { harness: "copilot" }).state.settings.harness, "pi", "the oldest default runs as Pi did");
  assert.equal(open(t, {}).state.settings.harness, "pi", "an existing workspace with no harness saved runs as before");
  for (const chosen of ["botkins", "provider", "omp", "pi"]) {
    const ws = open(t, { harness: chosen });
    assert.equal(ws.state.settings.harness, chosen);
    assert.equal(ws.state.settings.harnessPicked, true);
  }
  const kept = open(t, { harness: "copilot", harnessPicked: true });
  assert.equal(kept.state.settings.harness, "copilot", "Copilot picked on purpose stays");
});

test("picking a harness marks it the person's own", () => {
  const next = changeSettings({ harness: "pi", harnessPicked: false }, { harness: "copilot" });
  assert.deepEqual([next.harness, next.harnessPicked], ["copilot", true]);
});

test("the built-in default never gives way; a chosen program is kept even when missing", (t) => {
  const ws = open(t);
  ws.harness.missing.add("pi");
  assert.equal(ws.harness.effective(), "botkins", "Botkins ships with the app");
  ws.state.settings.harness = "pi";
  ws.state.settings.harnessPicked = true;
  assert.equal(ws.harness.effective(), "pi", "a choice is kept even without its program");
});
