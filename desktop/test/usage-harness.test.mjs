// Usage by harness (desktop/usage.mjs): which harness a turn ran in, the by-harness rows, the
// filter on every part of the report and the export, and how a paired device sends the filter.
import test from "node:test";
import assert from "node:assert/strict";
import { harnessLabel, harnessOf, usageCsv, usageReport } from "../desktop/usage.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { shippedTable } from "../desktop/pricing/index.mjs";

const now = Date.UTC(2026, 11, 5, 12);
const run = (id, model, usage, extra = {}) => ({ id, chatId: extra.chatId ?? "c1", time: now - 1000 * (extra.ago ?? 1), status: "Completed", title: id, ...(model && { model }), usage });
const state = {
  bots: [{ id: "pip", name: "Pip" }, { id: "max", name: "Max" }],
  chats: [{ id: "c1", botId: "pip", title: "One" }, { id: "c2", botId: "max", title: "Two" }],
  runs: [
    // New runs name their harness: a hosted one by its route, the rest by their runner.
    run("hosted", { model: "gpt-6", provider: "codex", harness: "botkins" }, { input: 1000, output: 100, cost: 0.1 }, { ago: 1 }),
    run("claude", { model: "opus", provider: "claude", harness: "claude" }, { input: 400, output: 40, cost: 0.4 }, { ago: 2, chatId: "c2" }),
    // An older run on a provider's own program said only its provider.
    run("old-codex", { model: "gpt-5", provider: "codex" }, { input: 300, output: 30 }, { ago: 3 }),
    // An older run of a key provider, and one with no model at all, can't be told.
    run("old-keyed", { model: "llama", provider: "openrouter" }, { input: 20, output: 2 }, { ago: 4, chatId: "c2" }),
    run("bare", null, { input: 10, output: 1 }, { ago: 5 }),
    // An ACP agent goes by its own name.
    run("grok", { model: "grok-5", provider: "grok", harness: "grok" }, { input: 50, output: 5 }, { ago: 6 }),
  ],
};
const report = (options) => usageReport(state, { days: 7, now, timeZone: "UTC", ...options });

test("a turn's harness is the one it recorded, else its provider's own program, else unknown", () => {
  const [hosted, claude, oldCodex, oldKeyed, bare, grok] = state.runs;
  assert.deepEqual([hosted, claude, oldCodex, oldKeyed, bare, grok].map(harnessOf), ["botkins", "claude", "codex", "unknown", "unknown", "grok"]);
  assert.deepEqual(["botkins", "copilot", "pi", "omp", "claude", "codex", "opencode", "grok", "unknown", "something-new"].map(harnessLabel), ["Botkins", "Copilot", "Pi", "OMP", "Claude Code", "Codex", "OpenCode", "Grok", "Unknown", "something-new"]);
});

test("the report has a row per harness, largest first, and names every harness for the picker", () => {
  const all = report();
  assert.equal(all.harness, undefined);
  assert.deepEqual(all.byHarness.map((row) => [row.harness, row.label, row.turns]), [["botkins", "Botkins", 1], ["claude", "Claude Code", 1], ["codex", "Codex", 1], ["grok", "Grok", 1], ["unknown", "Unknown", 2]]);
  assert.equal(all.byHarness[0].input, 1000);
  assert.deepEqual(all.harnesses.map((item) => item.id), ["botkins", "claude", "codex", "grok", "unknown"]);
  assert.equal(all.byHarness.reduce((sum, row) => sum + row.turns, 0), all.totals.turns);
});

test("a harness filter narrows the totals, the days, the models, the bots and the harnesses", () => {
  const one = report({ harness: "claude" });
  assert.equal(one.harness, "claude");
  assert.deepEqual([one.totals.turns, one.totals.input, one.totals.output], [1, 400, 40]);
  assert.ok(Math.abs(one.totals.cost - 0.4) < 1e-9);
  assert.equal(one.byDay.reduce((sum, day) => sum + day.turns, 0), 1);
  assert.deepEqual(one.byModel.map((row) => row.model), [shippedTable().aliases.get("claude-opus-latest")], "an alias is counted as the model it stands for (desktop/model-ids.mjs)");
  assert.deepEqual(one.byBot.map((row) => row.name), ["Max"]);
  assert.deepEqual(one.byHarness.map((row) => row.harness), ["claude"]);
  assert.equal(one.harnesses.length, 5, "the picker still offers every harness of the range");
  const unknown = report({ harness: "unknown" });
  assert.deepEqual(unknown.byModel.map((row) => row.model).sort(), ["Unknown", "llama"]);
  const none = report({ harness: "omp" });
  assert.deepEqual([none.totals.turns, none.byModel.length, none.byBot.length, none.byHarness.length], [0, 0, 0, 0]);
  assert.deepEqual(report({ harness: "" }).totals, report().totals, "an empty filter is every harness");
  assert.throws(() => report({ harness: 4 }), /Choose a harness/);
});

test("the export has a harness column and obeys the filter", () => {
  const rows = usageCsv(state, { days: 7, now, timeZone: "UTC" }).trim().split("\n");
  const header = rows[0].split(",");
  const at = header.indexOf("harness");
  assert.equal(at, 15);
  // Columns are only ever added at the end, so older readers keep working.
  assert.deepEqual(header.slice(16), ["billing", "api_cost", "speed", "decision_kind", "estimated_saved_tokens", "estimated_saved_usd"]);
  assert.deepEqual(rows.slice(1).map((row) => row.split(",")[at]), ["grok", "unknown", "unknown", "codex", "claude", "botkins"]);
  const only = usageCsv(state, { days: 7, now, timeZone: "UTC", harness: "codex" }).trim().split("\n");
  assert.equal(only.length, 2);
  assert.match(only[1], /,old-codex,/);
});

test("a paired device's usage calls keep the days, and a harness only in its own shape", () => {
  assert.deepEqual(remoteArgs("usage", [30]), [30]);
  assert.deepEqual(remoteArgs("usage", [30, { harness: "claude" }]), [30, { harness: "claude" }]);
  assert.deepEqual(remoteArgs("usage", [7, null]), [7]);
  assert.deepEqual(remoteArgs("usage", [30, "claude"]), [30], "anything but options is dropped");
  for (const bad of [[30, { harness: "Claude Code" }], [30, { harness: "claude", extra: 1 }], [30, {}], ["30"], [30, {}, 1]]) assert.throws(() => remoteArgs("usage", bad), undefined, JSON.stringify(bad));
  assert.deepEqual(remoteArgs("exportUsageText", [7]), [7]);
  assert.deepEqual(remoteArgs("exportUsageText", [7, { harness: "botkins" }]), [7, { harness: "botkins" }]);
  assert.throws(() => remoteArgs("exportUsageText", [7, { harness: "../x" }]), /Choose a harness/);
});
