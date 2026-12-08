// One id per model (desktop/model-ids.mjs): a family alias reads as the model it stands for, in
// usage, names and the Botkins harness's prompt profile.
import test from "node:test";
import assert from "node:assert/strict";
import { aliasFamily, canonicalModelId, clearModelAliases, isFamilyAlias, modelFamily, noteModelAlias, resolveAlias } from "../desktop/model-ids.mjs";
import { friendlyModel } from "../desktop/modelnames.mjs";
import { parseRateTable, recordedModel, shippedTable } from "../desktop/pricing/index.mjs";
import { modelOf, usageReport } from "../desktop/usage.mjs";
import { resolvePromptProfile } from "../desktop/providers/botkins/prompt.mjs";
import { claudeModelName } from "../desktop/providers/claude/index.mjs";
import { validateSelection } from "../desktop/preferences.mjs";

const table = parseRateTable({ "claude-opus-9": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 }, "claude-opus-latest": { alias_of: "claude-opus-9" } });

test("a family alias is told apart from a concrete id, with or without a provider prefix", (t) => {
  t.after(clearModelAliases);
  for (const id of ["opus", "claude/opus", "Sonnet", "anthropic/haiku[1m]", "claude-fable-latest", "mythos", "claude-opus"]) assert.equal(isFamilyAlias(id), true, id);
  for (const id of ["claude-opus-5-5", "gpt-6.2-sol", "default", "", null, "opus-5-5"]) assert.equal(isFamilyAlias(id), false, String(id));
  assert.equal(aliasFamily("claude/sonnet"), "sonnet");
  assert.equal(modelFamily("claude-3-5-sonnet-20241022"), "sonnet");
  assert.equal(modelFamily("claude-opus-5-5"), "opus");
  assert.equal(modelFamily("gpt-6"), null);
});

test("an alias resolves through the provider's catalog first, then the rate table's -latest alias, else its family", (t) => {
  t.after(clearModelAliases);
  clearModelAliases();
  assert.equal(canonicalModelId("opus"), "opus", "nothing says: the bare family, so its spellings still agree");
  assert.equal(canonicalModelId("claude/opus"), "opus");
  assert.equal(canonicalModelId("claude/opus", { table }), "claude-opus-9", "the table's claude-opus-latest");
  const catalog = [{ id: "opus", provider: "claude", resolvedModel: "claude-opus-10" }];
  assert.equal(canonicalModelId("opus", { catalog, table }), "claude-opus-10", "the catalog wins over the table");
  noteModelAlias("opus", "claude-opus-11");
  assert.equal(resolveAlias("claude/opus", { table }), "claude-opus-11", "what a provider reported wins over the table");
  assert.equal(canonicalModelId("opus", { resolved: "claude-opus-5.5" }), "claude-opus-5-5", "what really answered wins over everything");
  noteModelAlias("sonnet", "claude-opus-11");
  assert.equal(resolveAlias("sonnet"), null, "an answer from another family is not kept");
});

test("a concrete id is written one way and anything else is left alone", () => {
  assert.equal(canonicalModelId("anthropic/claude-opus-5.5[1m]"), "claude-opus-5-5");
  assert.equal(canonicalModelId("claude-haiku-4-5-20251001"), "claude-haiku-4-5");
  assert.equal(canonicalModelId("gpt-6.2-sol"), "gpt-6.2-sol");
  assert.equal(canonicalModelId("openrouter/qwen/qwen3-coder"), "openrouter/qwen/qwen3-coder");
});

test("the shipped table resolves today's Claude aliases", () => {
  const shipped = shippedTable();
  assert.equal(canonicalModelId("opus", { table: shipped }), shipped.aliases.get("claude-opus-latest"));
  assert.match(canonicalModelId("claude/sonnet", { table: shipped }), /^claude-sonnet-\d/);
});

test("a usage event is recorded under the model that answered, never a bare alias when something says which", (t) => {
  t.after(clearModelAliases);
  clearModelAliases();
  assert.equal(recordedModel({ model: "opus", resolvedModel: "claude-opus-9" }, { table }), "claude-opus-9");
  assert.equal(recordedModel({ model: "claude/opus" }, { table }), "claude-opus-9");
  assert.equal(recordedModel({ model: "gpt-6" }, { table }), "gpt-6");
  assert.equal(recordedModel({ model: "mystery" }, { table }), "mystery");
});

test("usage folds stored rows of one model under one id, without rewriting them", (t) => {
  t.after(clearModelAliases);
  clearModelAliases();
  noteModelAlias("opus", "claude-opus-5-5");
  const now = Date.UTC(2026, 11, 5, 12);
  const run = (id, model, usage) => ({ id, chatId: "c1", time: now - 1000, status: "Completed", title: id, model: { model, provider: "claude", harness: "claude" }, usage: { input: 100, output: 10, ...usage } });
  const runs = [
    run("a", "opus", { model: "opus" }),
    run("b", "opus", { model: "claude/opus" }),
    run("c", "claude-opus-5-5", { model: "claude-opus-5-5" }),
    run("d", "claude-opus-5.5", {}),
    // An older run whose request rows say which model the alias was then: counted as that model.
    run("e", "opus", { model: "opus", requests: [{ model: "claude-opus-4-8", input: 100, output: 10 }] }),
    run("f", "sonnet", { model: "sonnet" }),
  ];
  const state = { bots: [{ id: "pip", name: "Pip" }], chats: [{ id: "c1", botId: "pip", title: "One" }], runs };
  const before = JSON.stringify(runs);
  const report = usageReport(state, { days: 7, now, timeZone: "UTC" });
  const byId = Object.fromEntries(report.byModel.map((row) => [row.model, row.turns]));
  assert.equal(byId["claude-opus-5-5"], 4, "opus, claude/opus, claude-opus-5-5 and claude-opus-5.5 are one row");
  assert.equal(byId["claude-opus-4-8"], 1);
  assert.equal(byId.opus, undefined);
  assert.equal(byId["claude/opus"], undefined);
  assert.equal(JSON.stringify(runs), before, "stored runs are left as they were");
  assert.equal(modelOf({ usage: {}, model: {} }), "Unknown");
});

test("an alias reads as the model it stands for once a catalog has said", (t) => {
  t.after(clearModelAliases);
  clearModelAliases();
  assert.equal(friendlyModel("opus"), "Claude Opus");
  noteModelAlias("opus", "claude-opus-5-5");
  assert.equal(friendlyModel("opus"), "Claude Opus 5.5");
  assert.equal(friendlyModel("claude/opus"), "Claude Opus 5.5");
  assert.equal(friendlyModel("sonnet"), "Claude Sonnet", "another family is left alone");
});

test("Claude Code's alias entry is named for the model it stands for", () => {
  assert.equal(claudeModelName({ value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5" }), "Claude Opus 5.5");
  assert.equal(claudeModelName({ value: "opus", displayName: "Opus 5.5", resolvedModel: "claude-opus-5-5" }), "Claude Opus 5.5");
  assert.equal(claudeModelName({ value: "sonnet", displayName: "Claude Sonnet 5", resolvedModel: "claude-sonnet-5" }), "Claude Sonnet 5", "a name with its version is kept");
  assert.equal(claudeModelName({ value: "opus", displayName: "Opus" }), "Claude Opus", "with nothing resolved the name stays");
});

test("a choice may name the concrete model of an alias's catalog entry, and is kept as the provider's own id", () => {
  const catalog = [{ id: "opus", provider: "claude", resolvedModel: "claude-opus-5-5", available: true, efforts: ["high"], name: "Claude Opus 5.5" }];
  assert.deepEqual(validateSelection(catalog, { provider: "claude", model: "claude-opus-5-5", reasoningEffort: "high" }), { model: "opus", provider: "claude", reasoningEffort: "high" });
  assert.deepEqual(validateSelection(catalog, { provider: "claude", model: "opus" }), { model: "opus", provider: "claude" });
});

test("a bare Claude family alias gets the modern prompt profile", () => {
  for (const id of ["opus", "sonnet", "haiku", "fable", "mythos", "claude/opus", "claude/sonnet", "claude-haiku-latest", "claude-opus-latest"]) {
    const p = resolvePromptProfile(id);
    assert.equal(p.family, "claude-modern", id);
    assert.equal(p.tightBrevity, true, id);
  }
  assert.equal(resolvePromptProfile("claude-opus-4.7").family, "claude", "a versioned older model is still older");
  assert.equal(resolvePromptProfile("sonnet-4-5").family, "claude");
});
