import assert from "node:assert/strict";
import { test } from "node:test";
import type { HarnessStatus } from "../src/link/types";
import {
  DEFAULT_HARNESS_ENGINE,
  FEATURED_HARNESS,
  HARNESS_ENGINE_OPTIONS,
  HARNESS_MIGRATION_NOTICE_TEXT,
  HARNESSES,
  harnessChoices,
  harnessName,
  hasHarnessMigrationNotice,
  OMP_MIGRATED_NOTICE,
  programAction,
  visibleHarnessPrograms,
} from "../src/features/settings/harnessChoices";

const status = (id: string, installed: boolean): HarnessStatus => ({
  id,
  name: id === "pi" ? "Pi" : id,
  description: "",
  harness: true,
  installed,
  connected: installed,
  install: { url: "https://" + id + ".test", command: "install-" + id },
});

test("harness choices exclude retired OMP, retain Pi, and hide OMP reported by older hosts", () => {
  // Settings' order: Botkins on its own, then "Other harnesses": Provider default, Copilot, Pi.
  assert.deepEqual(HARNESSES.map((choice) => choice.value), ["botkins", "provider", "copilot", "pi"]);
  assert.equal(FEATURED_HARNESS, "botkins");
  assert.deepEqual(harnessChoices("copilot", undefined).map((choice) => choice.value), ["botkins", "provider", "copilot"]);
  assert.deepEqual(harnessChoices("copilot", [status("pi", true)]).map((choice) => choice.value), ["botkins", "provider", "copilot", "pi"]);
  assert.deepEqual(harnessChoices("pi", []).map((choice) => choice.value), ["botkins", "provider", "copilot", "pi"]);
  // An older host still reporting "omp" as selected or installed never surfaces it in the picker or program list.
  assert.deepEqual(
    harnessChoices("omp", [status("pi", true), status("omp", false)]).map((choice) => choice.value),
    ["botkins", "provider", "copilot", "pi"],
  );
  assert.deepEqual(
    visibleHarnessPrograms([status("pi", true), status("omp", false)]).map((program) => program.id),
    ["pi"],
  );
  assert.equal(harnessName("copilot"), "Copilot");
  assert.equal(harnessName("botkins"), "Botkins");
  assert.equal(harnessName("pi"), "Pi");
  assert.equal(harnessName("omp"), "Botkins");
  assert.equal(OMP_MIGRATED_NOTICE, "OMP is no longer offered. Your bots now run on Botkins.");
});

test("Latest stays the default and both engine labels preserve saved choices", () => {
  assert.equal(DEFAULT_HARNESS_ENGINE, "next");
  assert.deepEqual(HARNESS_ENGINE_OPTIONS, [
    { value: "next", label: "Latest (Default)" },
    { value: "standard", label: "Legacy" },
  ]);
  assert.equal(hasHarnessMigrationNotice({}), false);
  assert.equal(hasHarnessMigrationNotice({ harnessMigrationNotice: { version: 1 } }), true);
  assert.match(HARNESS_MIGRATION_NOTICE_TEXT, /Latest/);
});

test("program harness install actions work for Pi", () => {
  const pi = status("pi", false);
  assert.equal(programAction(pi, true), "install");
  assert.equal(programAction(pi, false), "guide");
  assert.equal(programAction({ ...pi, installed: true }, true), null);
  assert.equal(programAction({ ...pi, install: undefined }, false), null);
});

test("mock backend omits omp from harnesses and maps incoming omp preferences to botkins", async () => {
  const { MockBackend } = await import("../link-host/mock-backend.mjs");
  const backend = new MockBackend();
  const harnesses = (await backend.call("harnesses", [])) as HarnessStatus[];
  assert.deepEqual(harnesses.map((program) => program.id), ["pi"]);
  await backend.call("setPreferences", [{ harness: "omp" }]);
  assert.equal(backend.state.settings.harness, "botkins");
  assert.equal(backend.state.settings.harnessPicked, false);
  assert.equal(backend.state.settings.codeMode, false);
  await backend.call("setPreferences", [{ codeMode: true }]);
  assert.equal(backend.state.settings.codeMode, true);
  await assert.rejects(backend.call("setPreferences", [{ codeMode: "yes" }]));
  assert.equal(backend.state.settings.cacheWarming, false);
  await backend.call("setPreferences", [{ cacheWarming: true }]);
  assert.equal(backend.state.settings.cacheWarming, true);
  await backend.call("setPreferences", [{ cacheWarming: false }]);
  assert.equal(backend.state.settings.cacheWarming, false);
  await assert.rejects(backend.call("setPreferences", [{ cacheWarming: "yes" }]));
  assert.equal(backend.state.settings.harnessEngine, "next");
  assert.notEqual(backend.state.settings.harnessEnginePicked, true);
  assert.equal(backend.state.settings.ompMigrated, true);
  await backend.call("setPreferences", [{ harnessEngine: "standard" }]);
  assert.equal(backend.state.settings.harnessEngine, "standard");
  assert.equal(backend.state.settings.harnessEnginePicked, true);
  assert.equal(backend.state.settings.ompMigrated, undefined);
  await backend.call("setPreferences", [{ harness: "omp" }]);
  assert.equal(backend.state.settings.ompMigrated, true);
  await backend.call("setPreferences", [{ ompMigrated: null }]);
  assert.equal(backend.state.settings.ompMigrated, undefined);
  await assert.rejects(backend.call("setPreferences", [{ harness: "unknown" }]), /Choose a harness/);
});
