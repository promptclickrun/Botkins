// Layer L4 (Surface) tests for the built-in "botkins" harness choice.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BOTKINS, COPILOT_AUTO, DEFAULT_HARNESS, HARNESSES, Harness, PI, harnessField } from "../desktop/harness/index.mjs";
import { changeSettings } from "../desktop/preferences.mjs";
import { HARNESS_ABOUT, PREFERENCES } from "../desktop/terminal/control-prefs.mjs";

const root = mkdtempSync(join(tmpdir(), "botkins-harness-surface-"));

const CATALOG = [
  { id: "gpt-6-astra", name: "GPT-6 Astra", provider: "codex", available: true, efforts: ["low", "high"], contextWindow: 400_000, maxOutput: 128_000, vision: true, tools: true },
  { id: "opus", name: "Claude Opus", provider: "claude", available: true, efforts: ["medium", "high"], contextWindow: 200_000, maxOutput: 64_000, vision: true, tools: true },
  { id: "gpt-5", name: "GPT-5", provider: "copilot", available: true, efforts: ["medium"], contextWindow: 200_000, maxOutput: 32_000, vision: true, tools: true },
  { id: "auto", name: "Auto", provider: "copilot", available: true, efforts: [], contextWindow: 128_000, maxOutput: 16_384, vision: true, tools: true },
  { id: "openrouter/model-a", name: "Model A", provider: "openrouter", available: true, efforts: ["low"], contextWindow: 128_000, maxOutput: 8_192, vision: false, tools: true },
];

function registry({ ids = ["copilot", "codex", "claude", "opencode", "openrouter", "pi", "botkins", "grok"], models = async () => CATALOG, relay = true } = {}) {
  const copilotRelay = relay
    ? {
        endpointList: { map: new Map([["gpt-5", "responses"]]) },
        endpoints: async () => new Map([["gpt-5", "responses"]]),
      }
    : null;
  const byId = new Map(
    ids.map((id) => [
      id,
      {
        id,
        name: id,
        ...(id === "copilot" && copilotRelay && { relay: () => copilotRelay }),
      },
    ]),
  );
  return {
    byId,
    models,
    for: (selection) => byId.get(selection.provider) ?? byId.get("copilot"),
  };
}

const standIn = () => {
  const gate = { stopped: 0, started: 0, secret: "s", start: async () => (gate.started++, "http://127.0.0.1:1"), stop: () => void gate.stopped++ };
  return gate;
};

const makeHarness = (providers, choice = () => BOTKINS, { picked = () => true, gate = standIn() } = {}) =>
  new Harness({ providers, choice, picked, dir: root, bridge: null, gateway: gate });

test("harnessField accepts 'botkins' and DEFAULT_HARNESS stays 'pi'", () => {
  assert.equal(BOTKINS, "botkins");
  assert.equal(DEFAULT_HARNESS, "pi");
  assert.equal(HARNESSES.indexOf("botkins"), HARNESSES.indexOf("pi") + 1);
  assert.equal(harnessField("botkins"), "botkins");
});

test("via() routes ChatGPT, Claude, Copilot (not auto), OpenCode, and keyed providers to 'botkins'", () => {
  const providers = registry();
  const h = makeHarness(providers, () => "botkins");
  for (const provider of ["codex", "claude", "copilot", "opencode", "openrouter"]) {
    assert.equal(h.via({ provider, model: "m" }), "botkins", provider);
    assert.equal(h.runner({ provider, model: "m" }), providers.byId.get("botkins"), provider);
  }
  assert.equal(h.via({ provider: "copilot", model: COPILOT_AUTO }), null, "Copilot Auto stays on Copilot runtime");
  assert.equal(h.runner({ provider: "copilot", model: COPILOT_AUTO }), providers.byId.get("copilot"));
  assert.equal(h.via({ provider: "grok", model: "grok-5" }), null, "ACP agents run themselves");
  assert.equal(h.runner({ provider: "grok", model: "grok-5" }), providers.byId.get("grok"));
  assert.equal(h.botkins, providers.byId.get("botkins"));
});

test("effective() never skips 'botkins' as missing and checkPrograms() never marks it missing", async () => {
  const providers = registry();
  const h = makeHarness(providers, () => "botkins", { picked: () => false });
  await h.checkPrograms(Date.now() + 120_000);
  assert.equal(h.missing.has("botkins"), false, "botkins is not in PROGRAMS");
  assert.equal(h.effective(), "botkins");

  // Even if something inserts 'botkins' into missing, built-in harnesses are never skipped.
  h.missing.add("botkins");
  assert.equal(h.effective(), "botkins");
});

test("session(selection, 'botkins') builds the same gateway inference.providers as Pi", async () => {
  const providers = registry();
  const h = makeHarness(providers, () => "botkins");
  for (const selection of [
    { provider: "codex", model: "gpt-6-astra", reasoningEffort: "high" },
    { provider: "claude", model: "opus", reasoningEffort: "medium" },
    { provider: "copilot", model: "gpt-5" },
    { provider: "openrouter", model: "openrouter/model-a" },
  ]) {
    const asBotkins = await h.session(selection, BOTKINS);
    const asPi = await h.session(selection, PI);
    assert.deepEqual(asBotkins, asPi, selection.provider + ":" + selection.model);
    assert.ok(asBotkins.inference.providers.length > 0);
  }
});

test("preferences and CLI metadata accept 'botkins'", () => {
  const next = changeSettings({ harness: "pi", harnessPicked: false }, { harness: "botkins" });
  assert.equal(next.harness, "botkins");
  assert.equal(next.harnessPicked, true);
  assert.ok(PREFERENCES.harness.values.includes("botkins"));
  assert.ok(HARNESS_ABOUT.botkins && HARNESS_ABOUT.botkins.length > 0);
});
