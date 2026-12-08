// A model counted by its concrete id ("claude-opus-5-5", desktop/desktop/model-ids.mjs) is named by
// the catalog entry of the alias that stands for it ("opus"), as on the computer (desktop/src/providers.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelInfo } from "../src/link/types";
import { findModel, modelName } from "../src/state/models";

const catalog: ModelInfo[] = [
  { id: "opus", name: "Claude Opus 5.5", resolvedModel: "claude-opus-5-5", provider: "claude", efforts: [], available: true },
  { id: "claude-opus-4-8", name: "Claude Opus 4.8", provider: "claude", efforts: [], available: true },
];

test("a concrete id finds the alias entry that stands for it", () => {
  assert.equal(modelName({ model: "claude-opus-5-5", provider: "claude" }, catalog), "Claude Opus 5.5");
  assert.equal(findModel(catalog, { model: "claude-opus-5-5" })?.id, "opus");
});

test("an entry listed under its own id still wins, and the alias is still found by its id", () => {
  assert.equal(modelName({ model: "claude-opus-4-8" }, catalog), "Claude Opus 4.8");
  assert.equal(modelName({ model: "opus" }, catalog), "Claude Opus 5.5");
  assert.equal(modelName({ model: "claude-opus-5-5", provider: "codex" }, catalog), "claude-opus-5-5", "another provider's model is not this one");
});
