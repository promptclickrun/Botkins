import assert from "node:assert/strict";
import { test } from "node:test";
import type { HarnessStatus } from "../src/link/types";
import {
  DEFAULT_HARNESS_ENGINE,
  FEATURED_HARNESS,
  HARNESS_ENGINE_OPTIONS,
  HARNESS_ENGINE_HELP,
  HARNESS_MIGRATION_NOTICE_TEXT,
  HARNESSES,
  harnessChoices,
  harnessEngineForHost,
  harnessEngineName,
  harnessEngineOf,
  harnessName,
  harnessSummary,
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

test("the Botkins harness stays the default and the engines carry the computer's names", () => {
  assert.equal(DEFAULT_HARNESS_ENGINE, "botkins");
  assert.deepEqual(HARNESS_ENGINE_OPTIONS, [
    { value: "botkins", label: "Botkins" },
    { value: "legacy", label: "Botkins legacy" },
  ]);
  assert.deepEqual(Object.keys(HARNESS_ENGINE_HELP).sort(), ["botkins", "legacy"]);
  assert.equal(hasHarnessMigrationNotice({}), false);
  assert.equal(hasHarnessMigrationNotice({ harnessMigrationNotice: { version: 1 } }), true);
  // Word for word what the computer saves (desktop/preferences.mjs HARNESS_MIGRATION_NOTICE).
  assert.equal(HARNESS_MIGRATION_NOTICE_TEXT, "The Botkins harness is now the default. You can switch back in Settings > Harness.");
  for (const text of [HARNESS_MIGRATION_NOTICE_TEXT, ...Object.values(HARNESS_ENGINE_HELP), ...HARNESSES.map((choice) => choice.subtitle)]) {
    assert.doesNotMatch(text, /\bLatest\b|\bNext\b|Standard\s+engine/, text);
  }
});

test("old engine names from an older computer read as the new engines and are answered in kind", () => {
  // Reads: both names mean the same engine; anything else is no engine (the picker stays hidden).
  assert.equal(harnessEngineOf("botkins"), "botkins");
  assert.equal(harnessEngineOf("next"), "botkins");
  assert.equal(harnessEngineOf("legacy"), "legacy");
  assert.equal(harnessEngineOf("standard"), "legacy");
  for (const other of [undefined, null, "", "pi", "omp", "toString", 1]) assert.equal(harnessEngineOf(other), undefined);
  assert.equal(harnessEngineName("next"), "Botkins");
  assert.equal(harnessEngineName("standard"), "Botkins legacy");
  assert.equal(harnessEngineName("legacy"), "Botkins legacy");
  // Writes: an older computer only accepts its own names, so it gets them; a newer one gets the new names.
  assert.equal(harnessEngineForHost("botkins", "standard"), "next");
  assert.equal(harnessEngineForHost("legacy", "next"), "standard");
  assert.equal(harnessEngineForHost("legacy", "botkins"), "legacy");
  assert.equal(harnessEngineForHost("botkins", "legacy"), "botkins");
  assert.equal(harnessEngineForHost("legacy", undefined), "legacy");
  // Settings › Runtime names the engine on the Botkins harness, and the harness otherwise. External Pi stays Pi.
  assert.equal(harnessSummary({ harness: "botkins", harnessEngine: "next" }), "Botkins");
  assert.equal(harnessSummary({ harness: "botkins", harnessEngine: "standard" }), "Botkins legacy");
  assert.equal(harnessSummary({ harness: "botkins", harnessEngine: "legacy" }), "Botkins legacy");
  assert.equal(harnessSummary({ harness: "botkins" }), "Botkins");
  assert.equal(harnessSummary({ harness: "pi", harnessEngine: "legacy" }), "Pi");
  assert.equal(harnessSummary({ harness: "copilot", harnessEngine: "botkins" }), "Copilot");
  assert.equal(harnessSummary(undefined), undefined);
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
  assert.equal(backend.state.settings.harnessEngine, "botkins");
  assert.notEqual(backend.state.settings.harnessEnginePicked, true);
  assert.equal(backend.state.settings.ompMigrated, true);
  // An older phone still sends the old names; the demo takes them as the computer does.
  await backend.call("setPreferences", [{ harnessEngine: "standard" }]);
  assert.equal(backend.state.settings.harnessEngine, "legacy");
  assert.equal(backend.state.settings.harnessEnginePicked, true);
  await backend.call("setPreferences", [{ harnessEngine: "next" }]);
  assert.equal(backend.state.settings.harnessEngine, "botkins");
  await backend.call("setPreferences", [{ harnessEngine: "legacy" }]);
  assert.equal(backend.state.settings.harnessEngine, "legacy");
  await assert.rejects(backend.call("setPreferences", [{ harnessEngine: "toString" }]), /botkins or legacy/);
  assert.equal(backend.state.settings.harnessEngine, "legacy");
  assert.equal(backend.state.settings.ompMigrated, undefined);
  await backend.call("setPreferences", [{ harness: "omp" }]);
  assert.equal(backend.state.settings.ompMigrated, true);
  await backend.call("setPreferences", [{ ompMigrated: null }]);
  assert.equal(backend.state.settings.ompMigrated, undefined);
  await assert.rejects(backend.call("setPreferences", [{ harness: "unknown" }]), /Choose a harness/);
});
