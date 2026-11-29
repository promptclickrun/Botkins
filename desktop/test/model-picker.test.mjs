import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  areAllProvidersFolded,
  isProviderFolded,
  modelMatchesQuery,
  readFoldedProviders,
  toggleAllProvidersFold,
  toggleProviderFold,
  writeFoldedProviders,
} from "../src/modelFold.ts";

describe("modelMatchesQuery", () => {
  const sample = {
    id: "claude-opus-5.5",
    name: "Claude Opus 5.5",
    providerName: "GitHub Copilot",
    group: "Anthropic",
    description: "Deep reasoning for complex edits",
  };

  it("matches across name, id, provider, group, and description case-insensitively", () => {
    assert.equal(modelMatchesQuery(sample, ""), true);
    assert.equal(modelMatchesQuery(sample, "   "), true);
    assert.equal(modelMatchesQuery(sample, "opus"), true);
    assert.equal(modelMatchesQuery(sample, "5.5"), true);
    assert.equal(modelMatchesQuery(sample, "COPILOT"), true);
    assert.equal(modelMatchesQuery(sample, "anthropic"), true);
    assert.equal(modelMatchesQuery(sample, "complex edits"), true);
    assert.equal(modelMatchesQuery(sample, "no-such-model"), false);
  });
});

describe("provider folding helpers", () => {
  it("toggles individual providers without mutating the input array", () => {
    const initial = ["copilot"];
    const folded = toggleProviderFold(initial, "claude");
    assert.deepEqual(folded, ["copilot", "claude"]);
    assert.deepEqual(initial, ["copilot"]);
    assert.deepEqual(toggleProviderFold(folded, "copilot"), ["claude"]);
  });

  it("auto-unfolds folded providers while searching without changing saved state", () => {
    const folded = ["copilot", "opencode"];
    assert.equal(isProviderFolded(folded, "copilot", false), true);
    assert.equal(isProviderFolded(folded, "claude", false), false);
    assert.equal(isProviderFolded(folded, "copilot", true), false);
  });

  it("folds all when some or none are folded, and opens all only when every provider is folded", () => {
    const providers = ["copilot", "claude", "opencode"];
    assert.equal(areAllProvidersFolded([], providers), false);
    assert.equal(areAllProvidersFolded(["copilot"], providers), false);
    assert.equal(areAllProvidersFolded([], []), false);

    assert.deepEqual(toggleAllProvidersFold([], providers), providers);
    assert.deepEqual(toggleAllProvidersFold(["copilot"], providers), providers);
    assert.equal(areAllProvidersFolded(["opencode", "copilot", "claude"], providers), true);
    assert.deepEqual(toggleAllProvidersFold(["opencode", "copilot", "claude"], providers), []);
  });

  it("reads and writes folded providers safely across valid, corrupt, and failing storage", () => {
    const map = new Map();
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, v),
    };
    assert.deepEqual(readFoldedProviders(storage, "k"), []);
    writeFoldedProviders(["copilot", "claude"], storage, "k");
    assert.deepEqual(readFoldedProviders(storage, "k"), ["copilot", "claude"]);

    map.set("k", JSON.stringify(["copilot", "", 42, "copilot", "claude", null]));
    assert.deepEqual(readFoldedProviders(storage, "k"), ["copilot", "claude"]);

    map.set("k", "{not-json");
    assert.deepEqual(readFoldedProviders(storage, "k"), []);
    map.set("k", JSON.stringify({ copilot: true }));
    assert.deepEqual(readFoldedProviders(storage, "k"), []);

    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    assert.deepEqual(readFoldedProviders(throwing, "k"), []);
    assert.doesNotThrow(() => writeFoldedProviders(["copilot"], throwing, "k"));
  });
});
