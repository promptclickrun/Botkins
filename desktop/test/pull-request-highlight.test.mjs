// The diff's code colors (src/diffHighlight.ts) come from the Markdown highlighter the app ships.
import test from "node:test";
import assert from "node:assert/strict";
import { highlightRuns } from "../src/diffHighlight.ts";
import { runsByLine } from "../src/shared/pullRequest.ts";

test("code is colored as runs with highlight.js scopes, line breaks kept", () => {
  const runs = highlightRuns("const a = 1;\n// note\nreturn a;", "typescript");
  assert.ok(runs);
  assert.equal(runs.map((run) => run.text).join(""), "const a = 1;\n// note\nreturn a;");
  assert.deepEqual(runs[0], { text: "const", scope: "keyword" });
  assert.ok(runs.some((run) => run.scope === "comment" && run.text === "// note"));
  assert.equal(runsByLine(runs).length, 3);
});

test("an unknown language, empty code or very long code is left plain", () => {
  assert.equal(highlightRuns("x", "no-such-language"), null);
  assert.equal(highlightRuns("", "typescript"), null);
  assert.equal(highlightRuns("x".repeat(200_001), "typescript"), null);
});
