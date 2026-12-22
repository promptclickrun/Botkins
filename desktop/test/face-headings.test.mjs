// Face has no small capitals: a heading over a group is in Face's display type, in the case it was written.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const src = join(import.meta.dirname, "..", "src");
const files = readdirSync(src, { recursive: true }).filter((file) => file.endsWith(".css"));
const css = (file) => readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = (file) => [...css(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));

test("no style draws words in capitals", () => {
  // A calendar's month (DEC) and the first letter of a sentence.
  const kept = new Set([".a2ui-hero-cal-dow", ".task-meta em::first-letter"]);
  const capitals = files.flatMap((file) => rules(file).filter((rule) => /text-transform:\s*uppercase/.test(rule.body) && !kept.has(rule.selector)).map((rule) => file + ": " + rule.selector));
  assert.deepEqual(capitals, []);
});

test("page titles and group headings use Face's type", () => {
  for (const [file, selector] of [["ui.css", ".page-title"], ["ui.css", ".group-label"], ["settings.css", ".set-group > h3"], ["usage.css", ".usage-label"]]) {
    const rule = rules(file).find((r) => r.selector === selector);
    assert.match(rule?.body ?? "", /font-family: var\(--face-display\)/, selector);
  }
});

test("the groups in Goals and Following up keep their heading and count on one line", () => {
  const head = rules("board.css").find((r) => r.selector === ".goal-group-head");
  assert.match(head.body, /display: flex/);
  assert.match(head.body, /justify-content: space-between/);
});
