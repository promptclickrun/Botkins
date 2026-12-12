// Custom ranges and saved views of the Usage screen: an hour to 90 days, charted by hour for two
// days or less; saved views synced as a preference; and what a paired device may send.
import test from "node:test";
import assert from "node:assert/strict";
import { rangeField, usageCsv, usageReport } from "../desktop/usage.mjs";
import { usageExportFile } from "../desktop/usage-export.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { usageViewsField } from "../desktop/link/settings-sync.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { SYNCED_SETTINGS } from "../desktop/remotehosts.mjs";

const H = 3_600_000;
const D = 24 * H;
const now = Date.UTC(2026, 11, 5, 15, 30);
const run = (id, hoursAgo, harness = "botkins") => ({ id, chatId: "c", title: id, status: "Completed", time: now - hoursAgo * H, finished: now - hoursAgo * H + 20_000, model: { model: "m", harness }, usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0 } });
const state = { bots: [{ id: "b", name: "Pip" }], chats: [{ id: "c", botId: "b", title: "One" }], runs: [run("a", 0.5), run("b", 2), run("c", 5, "claude"), run("d", 30), run("e", 24 * 10)] };

test("a custom range counts only its own turns, by hour for two days or less and by day beyond", () => {
  const hour = usageReport(state, { range: { from: now - H, to: now }, now, timeZone: "UTC" });
  assert.equal(hour.totals.turns, 1);
  assert.equal(hour.bucket, "hour");
  assert.deepEqual(hour.range, { from: now - H, to: now });
  assert.deepEqual(hour.byDay.map((b) => b.date), ["2026-12-05T14:00", "2026-12-05T15:00"]);
  const six = usageReport(state, { range: { from: now - 6 * H, to: now }, now, timeZone: "UTC" });
  assert.deepEqual([six.totals.turns, six.byDay.length, six.byDay.reduce((n, b) => n + b.turns, 0)], [3, 7, 3]);
  assert.deepEqual(six.byHarness.map((r) => r.harness).sort(), ["botkins", "claude"]);
  const narrowed = usageReport(state, { range: { from: now - 6 * H, to: now }, harness: "claude", now, timeZone: "UTC" });
  assert.equal(narrowed.totals.turns, 1);
  const week = usageReport(state, { range: { from: now - 3 * D, to: now }, now, timeZone: "UTC" });
  assert.deepEqual([week.bucket, week.byDay.length, week.totals.turns, week.days], ["day", 4, 4, 3]);
  const csv = usageCsv(state, { range: { from: now - 6 * H, to: now }, now, timeZone: "UTC" }).trim().split("\n");
  assert.equal(csv.length, 4);
  // Without a range, the days work as before.
  assert.equal(usageReport(state, { days: 7, now, timeZone: "UTC" }).range, undefined);
});

test("a range is five minutes to 90 days, ends after it starts, and doesn't start in the future", () => {
  assert.deepEqual(rangeField({ from: now - H, to: now + D }, now), { from: now - H, to: now + 60_000 }, "an end past now stops at now");
  for (const [bad, said] of [
    [{ from: now, to: now - H }, /after the start/],
    [{ from: now - 60_000, to: now }, /five minutes/],
    [{ from: now - 91 * D, to: now }, /90 days/],
    [{ from: now + D, to: now + 2 * D }, /future/],
    [{ from: "x", to: now }, /start and an end/],
  ]) {
    assert.match(String(rangeField(bad, now)), said);
    assert.throws(() => usageReport(state, { range: bad, now }), said);
  }
});

test("the export of a custom range names its span and covers only it", async () => {
  const last24h = await usageExportFile({ days: 1, tab: "overview", scope: "view", format: "csv", range: { from: now - D, to: now } }, { state, timeZone: "UTC", now, maxBytes: Infinity });
  assert.match(last24h.name, /^botkins-usage-\d{8}-\d{4}-to-\d{8}-\d{4}-overview\.csv$/);
  const file = await usageExportFile({ days: 7, tab: "harnesses", scope: "view", format: "csv", range: { from: now - 6 * H, to: now } }, { state, timeZone: "UTC", now, maxBytes: Infinity });
  assert.match(file.name, /^botkins-usage-\d{8}-\d{4}-to-\d{8}-\d{4}-harnesses\.csv$/);
  assert.deepEqual(file.text.trim().split("\n").slice(1).map((l) => l.split(",")[0]).sort(), ["botkins", "claude"]);
  const html = await usageExportFile({ days: 7, tab: "overview", scope: "view", format: "html", range: { from: now - 6 * H, to: now } }, { state, timeZone: "UTC", now, maxBytes: Infinity });
  assert.match(html.text, /Tokens by day|PM|AM/);
  assert.doesNotMatch(html.text, /class="pill on">30 days/);
});

test("saved views are a synced preference, checked as they come in", () => {
  assert.ok(SYNCED_SETTINGS.includes("usageViews"));
  assert.deepEqual(defaultSettings.usageViews, []);
  const views = [
    { id: "v1", name: "  Last 6 hours  ", tab: "harnesses", harness: "claude", range: { last: 6 * H } },
    { id: "v2", name: "Release week", tab: "overview", range: { from: now - 3 * D, to: now } },
    { id: "v3", name: "Month", tab: "bogus", range: { days: 30 } },
    { id: "v4", name: "Today", tab: "overview", range: { days: 1 } },
  ];
  const next = changeSettings(defaultSettings, { usageViews: views });
  assert.deepEqual(next.usageViews, [
    { id: "v1", name: "Last 6 hours", tab: "harnesses", harness: "claude", range: { last: 6 * H } },
    { id: "v2", name: "Release week", tab: "overview", range: { from: now - 3 * D, to: now } },
    { id: "v3", name: "Month", tab: "overview", range: { days: 30 } },
    { id: "v4", name: "Today", tab: "overview", range: { days: 1 } },
  ]);
  for (const bad of [[{ id: "v1", name: "", range: { days: 7 } }], [{ id: "v1", name: "A", range: { days: 7 } }, { id: "v1", name: "B", range: { days: 7 } }], [{ id: "v1", name: "A", range: { last: 1000 } }], [{ id: "../x", name: "A", range: { days: 7 } }], Array.from({ length: 31 }, (_, i) => ({ id: "v" + i, name: "A", range: { days: 7 } }))])
    assert.throws(() => usageViewsField(bad), undefined, JSON.stringify(bad).slice(0, 80));
});

test("a paired device may send a range with a usage call and an export, and nothing else", () => {
  const range = { from: now - H, to: now };
  assert.deepEqual(remoteArgs("usage", [7, { range }]), [7, { range }]);
  assert.deepEqual(remoteArgs("usage", [7, { range, harness: "claude" }]), [7, { harness: "claude", range }]);
  assert.deepEqual(remoteArgs("exportUsageText", [7, { range }]), [7, { range }]);
  assert.deepEqual(remoteArgs("exportUsageFile", [{ days: 7, tab: "overview", scope: "view", format: "csv", range }]), [{ days: 7, tab: "overview", scope: "view", format: "csv", range }]);
  for (const bad of [[7, { range: { from: "a", to: now } }], [7, { range: { from: 1, to: 2, extra: 3 } }], [7, { range, path: "/etc" }]]) assert.throws(() => remoteArgs("usage", bad), undefined, JSON.stringify(bad));
});

test("a report or CSV allocates date formatters per traversal, independent of the number of runs", (t) => {
  const formatters = t.mock.method(Intl, "DateTimeFormat");
  const history = { ...state, runs: Array.from({ length: 500 }, (_, i) => run("r" + i, i / 100)) };
  const options = { now, timeZone: "America/Chicago" };
  assert.equal(usageReport(history, options).totals.turns, 500);
  assert.equal(usageReport(history, { ...options, range: { from: now - D, to: now } }).totals.turns, 499);
  assert.equal(usageCsv(history, options).trim().split("\n").length, 501);
  assert.ok(formatters.mock.callCount() < 20, "formatter creation should stay bounded for large histories");
});
