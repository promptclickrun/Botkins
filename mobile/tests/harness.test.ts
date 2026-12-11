import assert from "node:assert/strict";
import { test } from "node:test";
import { MockBackend } from "../link-host/mock-backend.mjs";
import type { HarnessStatus } from "../src/link/types";
import {
  FEATURED_HARNESS,
  HARNESS_ENGINE_HELP,
  HARNESS_ENGINE_OPTIONS,
  HARNESS_MIGRATION_NOTICE_TEXT,
  HARNESSES,
  harnessChoices,
  harnessMigrationNoticeText,
  harnessName,
  hasHarnessMigrationNotice,
  programAction,
} from "../src/features/settings/harnessChoices";

const status = (id: string, installed: boolean): HarnessStatus => ({
  id,
  name: id === "omp" ? "OMP" : "Pi",
  description: "",
  harness: true,
  installed,
  connected: installed,
  install: { url: "https://" + id + ".test", command: "install-" + id },
});

test("harness choices show each program only when the computer reports it or it is selected", () => {
  // Settings' order: Botkins on its own, then "Other harnesses": Provider default, Copilot, Pi, OMP.
  assert.deepEqual(HARNESSES.map((choice) => choice.value), ["botkins", "provider", "copilot", "pi", "omp"]);
  assert.equal(FEATURED_HARNESS, "botkins");
  assert.deepEqual(harnessChoices("copilot", undefined).map((choice) => choice.value), ["botkins", "provider", "copilot"]);
  assert.deepEqual(harnessChoices("copilot", [status("pi", true)]).map((choice) => choice.value), ["botkins", "provider", "copilot", "pi"]);
  assert.deepEqual(harnessChoices("omp", []).map((choice) => choice.value), ["botkins", "provider", "copilot", "omp"]);
  assert.deepEqual(harnessChoices("pi", []).map((choice) => choice.value), ["botkins", "provider", "copilot", "pi"]);
  assert.equal(harnessName("copilot"), "Copilot");
  assert.equal(harnessName("botkins"), "Botkins");
  assert.equal(harnessName("omp"), "OMP");
});

test("program harness install actions are generic for Pi and OMP", () => {
  const pi = status("pi", false);
  const omp = status("omp", false);
  assert.equal(programAction(pi, true), "install");
  assert.equal(programAction(omp, false), "guide");
  assert.equal(programAction({ ...omp, installed: true }, true), null);
  assert.equal(programAction({ ...omp, install: undefined }, false), null);
});

test("Next engine copy is listed first as default, drops Preview, and never mentions OpenCode", () => {
  assert.deepEqual(
    HARNESS_ENGINE_OPTIONS.map((option) => option.value),
    ["next", "standard"],
  );
  assert.match(HARNESS_ENGINE_OPTIONS[0].label, /Next/i);
  assert.match(HARNESS_ENGINE_OPTIONS[0].label, /Default/i);
  assert.doesNotMatch(HARNESS_ENGINE_HELP.next, /preview/i);
  for (const text of [
    HARNESSES[0].subtitle,
    HARNESS_ENGINE_OPTIONS[0].label,
    HARNESS_ENGINE_OPTIONS[1].label,
    HARNESS_ENGINE_HELP.next,
    HARNESS_ENGINE_HELP.standard,
    HARNESS_MIGRATION_NOTICE_TEXT,
  ]) {
    assert.doesNotMatch(text, /opencode/i);
  }
});

test("harness migration notice appears only when active and clears on dismiss or harness/engine pick", async () => {
  assert.equal(hasHarnessMigrationNotice(undefined), false);
  assert.equal(hasHarnessMigrationNotice({ harnessMigrationNotice: null }), false);
  assert.equal(harnessMigrationNoticeText({}), null);
  const active = { harnessMigrationNotice: { version: 1, fromHarness: "pi", toHarness: "botkins", toEngine: "next" } };
  assert.equal(hasHarnessMigrationNotice(active), true);
  assert.equal(
    harnessMigrationNoticeText(active),
    "Botkins now runs on Next by default. You can switch back in Settings > Harness.",
  );

  const backend = new MockBackend();
  assert.equal(backend.state.settings.harness, "botkins");
  assert.equal(backend.state.settings.harnessEngine, "next");
  assert.equal(backend.state.settings.harnessEnginePicked, false);
  assert.equal(backend.state.settings.harnessMigrationNotice, undefined);

  backend.state.settings.harnessMigrationNotice = active.harnessMigrationNotice;
  await backend.call("setPreferences", [{ harnessMigrationNotice: null }]);
  assert.equal(backend.state.settings.harnessMigrationNotice, undefined);

  backend.state.settings.harnessMigrationNotice = active.harnessMigrationNotice;
  await backend.call("setPreferences", [{ harnessEngine: "standard" }]);
  assert.equal(backend.state.settings.harnessEngine, "standard");
  assert.equal(backend.state.settings.harnessEnginePicked, true);
  assert.equal(backend.state.settings.harnessMigrationNotice, undefined);

  backend.state.settings.harnessMigrationNotice = active.harnessMigrationNotice;
  await backend.call("setPreferences", [{ harness: "pi" }]);
  assert.equal(backend.state.settings.harness, "pi");
  assert.equal(backend.state.settings.harnessPicked, true);
  assert.equal(backend.state.settings.harnessMigrationNotice, undefined);
});
