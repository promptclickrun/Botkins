import assert from "node:assert/strict";
import test from "node:test";
import { widgetOptions, widgetSample, widgetSettings } from "../src/shared/widgetPreview.ts";

const now = 1_800_000_000_000;
const widget = {
  id: "w", chatId: "chat", revision: 0, title: "Meetings", size: "medium", style: "coast", kind: "agenda",
  source: "Calendar", refresh: "Read upcoming meetings.", everyMinutes: 30, updatedAt: now, showNotes: true, showJoin: true,
  items: [
    { label: "Later", at: now + 30_000 },
    { label: "Earlier", at: now - 20_000, until: now },
    { label: "Ongoing", at: now - 10_000, until: now + 10_000, detail: "Agenda", url: "https://example.com" },
  ],
};

test("only settings go back to the host; a draft can't opt itself into scheduled runs", () => {
  const options = widgetOptions(widget);
  assert.deepEqual(options, {
    title: "Meetings", size: "medium", style: "coast", everyMinutes: 0, revision: 0, showNotes: true, showJoin: true,
  });
  assert.ok(widgetSettings(widget, { ...options, everyMinutes: 30 }).needsConsent);
  const saved = { ...widget, revision: 7 };
  const current = widgetOptions(saved);
  assert.deepEqual(current, { ...options, everyMinutes: 30, revision: 7 });
  assert.equal(widgetSettings(saved, current).needsConsent, false);
  assert.ok(widgetSettings(saved, { ...current, everyMinutes: 60 }).needsConsent);
  assert.equal(widgetOptions({ ...saved, refresh: undefined }).everyMinutes, 0);
});

test("agenda follows event end times, family, privacy choices and missed refreshes", () => {
  const options = widgetOptions(widget);
  const sample = changes => widgetSample(widget, { ...options, ...changes }, now);
  assert.deepEqual(sample({ size: "large" }).rows.map(item => item.label), ["Ongoing", "Later"]);
  assert.equal(sample().rows[0].detail, "Agenda");
  assert.ok(sample().join);
  for (const hidden of [{ size: "small" }, { showNotes: false, showJoin: false }]) {
    assert.equal(sample(hidden).rows[0].detail, undefined);
    assert.equal(sample(hidden).join, false);
  }
  assert.equal(widgetSample(widget, options, now + 10_000).join, false);
  const stale = { ...widget, revision: 1, updatedAt: now - 60 * 60_000 };
  assert.deepEqual(widgetSample(stale, widgetOptions(stale), now).rows, []);
});

test("grocery rows are grouped by aisle and capped without changing the chat's items", () => {
  const items = ["Produce", "Bakery", "Bakery", "Produce"].map((aisle, i) => ({ label: String(i), aisle }));
  const groceries = { ...widget, kind: "groceries", size: "small", items };
  const { rows } = widgetSample(groceries, widgetOptions(groceries), now);
  assert.deepEqual(rows.map(({ label, aisle }) => [label, aisle]), [["1", "Bakery"], ["2", undefined], ["0", "Produce"]]);
  assert.equal(items[0].label, "0");
});
