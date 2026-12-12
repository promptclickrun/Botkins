// The Usage screen's shared rules (desktop/src/shared/usageView.ts) as the phone uses them: its
// section menu, brand colors and marks, the comparison rows and bars, and the export's choices.
import assert from "node:assert/strict";
import test from "node:test";
import { brandColor, chartBars, checkExportRequest, COMPARE_COLUMNS, compareRows, exportName, isUsageTab, markOf, overviewMetrics, type Report, USAGE_TABS } from "../src/features/usage/view";

const blank = { turns: 0, input: 0, output: 0, cacheRead: 0, cost: 0, priced: 0 };
const perf = (medianMs: number) => ({ medianMs, firstTokenMs: null, toolsPerTurn: 2, finished: 9, failed: 1, stopped: 0, interrupted: 0 });
const report: Report = {
  days: 7,
  totals: { ...blank, turns: 20, input: 1000, output: 100, priced: 10, cost: 1, cacheHitRate: 0.9, performance: perf(30_000) },
  byDay: [],
  byModel: [{ ...blank, model: "gpt-6", provider: "codex", turns: 10 }],
  byBot: [{ ...blank, botId: "b1", name: "Pip", turns: 20 }],
  byHarness: [
    { ...blank, harness: "botkins", label: "Botkins", turns: 12, input: 800, cacheHitRate: 0.97, performance: perf(20_000) },
    { ...blank, harness: "copilot", label: "Copilot", turns: 8, input: 200, cacheHitRate: 0.5, performance: perf(40_000) },
  ],
};

test("the sections of Usage, in the order the phone's menu lists them", () => {
  assert.deepEqual(USAGE_TABS.map((t) => t.label), ["Overview", "Context", "Harnesses", "Models", "Bots", "Activity", "Plans & limits"]);
  assert.ok(isUsageTab("context"));
  assert.ok(isUsageTab("activity") && !isUsageTab("nope"));
});

test("each harness and provider is drawn in its brand's color with its mark", () => {
  assert.equal(brandColor("botkins"), "#A83519");
  assert.equal(brandColor("claude"), "#D97757");
  assert.equal(brandColor("anthropic"), "#D97757", "an alias takes its brand's color");
  assert.equal(brandColor("copilot"), "#8534F3");
  assert.equal(brandColor("something-new"), brandColor("something-new"), "an unknown one is steady");
  assert.equal(markOf("chatgpt"), "codex");
  const rows = compareRows(report, "harnesses");
  assert.deepEqual(rows.map((r) => [r.label, r.mark, r.color]), [["Botkins", "botkins", "#A83519"], ["Copilot", "copilot", "#8534F3"]]);
});

test("bars: a rate fills to 100%, an amount to the largest, and a missing value is left out", () => {
  const rows = compareRows(report, "harnesses");
  const cache = COMPARE_COLUMNS.find((c) => c.id === "cache")!;
  assert.deepEqual(chartBars(rows, cache.measure!, cache.value).map((b) => [b.text, b.share]), [["97%", 0.97], ["50%", 0.5]]);
  const typical = COMPARE_COLUMNS.find((c) => c.id === "typical")!;
  assert.deepEqual(chartBars(rows, typical.measure!, typical.value).map((b) => [b.text, b.share]), [["20 s", 0.5], ["40 s", 1]]);
  const first = COMPARE_COLUMNS.find((c) => c.id === "first")!;
  assert.deepEqual(chartBars(rows, first.measure!, first.value), []);
});

test("Overview's figures name the best cache and what went wrong", () => {
  const metrics = Object.fromEntries(overviewMetrics(report).map((m) => [m.id, m]));
  assert.equal(metrics.cache.note, "Best: Botkins 97%");
  assert.equal(metrics.typical.value, "30 s");
  assert.deepEqual([metrics.clean.value, metrics.clean.note], ["90%", "1 failed"]);
});

test("the export's choices: a view keeps its harness, the full report doesn't; a picture has a layout", () => {
  assert.deepEqual(checkExportRequest({ days: 1, tab: "overview", scope: "view", format: "csv" }), { days: 1, tab: "overview", scope: "view", format: "csv" });
  assert.deepEqual(checkExportRequest({ days: 30, tab: "harnesses", scope: "view", format: "png", harness: "codex" }), { days: 30, tab: "harnesses", scope: "view", format: "png", harness: "codex", orientation: "landscape" });
  assert.deepEqual(checkExportRequest({ days: 30, tab: "harnesses", scope: "full", format: "csv", harness: "codex", orientation: "portrait" }), { days: 30, tab: "harnesses", scope: "full", format: "csv" });
  assert.equal(checkExportRequest({ days: 30, tab: "harnesses", scope: "view", format: "pdf" }), "Choose CSV, PNG or HTML.");
  assert.equal(exportName({ days: 1, tab: "overview", scope: "view", format: "csv" }), "botkins-usage-1d-overview.csv");
  assert.equal(exportName({ days: 7, tab: "bots", scope: "view", format: "html", orientation: "portrait" }), "botkins-usage-7d-bots-portrait.html");
});

import { QUICK_SPANS, rangeLabel, rangeProblem, spanLabel, viewRange, viewRangeLabel, bucketLabel } from "../src/features/usage/view";

test("custom ranges: the quick spans, what is wrong with a range, and how one reads", () => {
  const H = 3_600_000;
  const now = Date.UTC(2026, 11, 5, 15, 0);
  assert.deepEqual(QUICK_SPANS.map((q) => q.label), ["Last hour", "Last 6 hours", "Last 24 hours", "Last 3 days", "Last 14 days"]);
  assert.equal(rangeProblem({ from: now - H, to: now }, now), "");
  assert.equal(rangeProblem({ from: now, to: now - H }, now), "The end must come after the start.");
  assert.equal(rangeProblem({ from: now - 60_000, to: now }, now), "Choose a range of at least five minutes.");
  assert.equal(rangeProblem({ from: now - 91 * 24 * H, to: now }, now), "Choose a range of 90 days at most.");
  assert.deepEqual([spanLabel(H), spanLabel(6 * H), spanLabel(30 * 60_000), spanLabel(26 * H)], ["1 hour", "6 hours", "30 minutes", "1 day 2 hours"]);
  assert.deepEqual(viewRange({ last: H }, now), { from: now - H, to: now }, "a saved \"last hour\" is always the last hour");
  assert.equal(viewRange({ days: 30 }, now), null);
  assert.equal(viewRangeLabel({ last: 6 * H }), "Last 6 hours");
  assert.equal(viewRangeLabel({ days: 1 }), "Today");
  assert.equal(viewRangeLabel({ days: 7 }), "7 days");
  assert.match(rangeLabel({ from: now - 2 * H, to: now }, "en-US"), / – /);
  assert.deepEqual([bucketLabel("2026-12-05T00:00"), bucketLabel("2026-12-05T13:00"), bucketLabel("2026-12-05T12:00")], ["12 AM", "1 PM", "12 PM"]);
});
