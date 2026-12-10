// Pull request presentation on the phone. The logic is the computer's shared file
// (desktop/src/shared/pullRequest.ts), re-exported at src/features/pane/pullRequest.ts; the shared
// cases run here too, as that folder's rules ask, and this file checks the phone's own pieces.
import assert from "node:assert/strict";
import test from "node:test";
import "../../desktop/test/pull-request.test.mjs";
import { patchRows } from "../link-host/pr-review.mjs";
import { pullRequestUrl } from "../link-host/pr-url.mjs";
import { diffLines, pullRequestLinksIn, pullRequestUrlOf, stateOf } from "../src/features/pane/pullRequest";

test("the phone's re-export is the shared logic", () => {
  assert.equal(stateOf({ state: "open", draft: true }), "draft");
});

test("the card's link rule matches the computer's own pull request URL rule", () => {
  for (const value of ["https://github.com/a/b/pull/1", "https://github.com/a/b/pull/1/files", "https://github.com/a/../pull/1", "https://github.com/a/b/pull/0", "http://github.com/a/b/pull/2", "https://github.com/a/b/pull/3#x"])
    assert.deepEqual(pullRequestUrlOf(value), pullRequestUrl(value), value);
  assert.deepEqual(pullRequestLinksIn(["https://github.com/a/b/pull/1 https://github.com/a/b/pull/2"], 1), ["https://github.com/a/b/pull/2"]);
});

test("diff lines carry numbers, a bar, colored code and word marks, ready for a recycling list", () => {
  const patch = "@@ -1,3 +1,3 @@\n const a = 1;\n-return total + tax;\n+return total - tax;\n\\ No newline at end of file";
  const lines = diffLines(patchRows(patch), (code) => [{ text: code.slice(0, 5), scope: "keyword" }, { text: code.slice(5) }]);
  assert.deepEqual(lines.map((line) => [line.kind, line.old, line.next]), [["hunk", null, null], ["context", 1, 1], ["del", 2, null], ["add", null, 2], ["meta", null, null]]);
  assert.deepEqual(lines[2].parts.map((part) => [part.text, !!part.changed]), [["return total ", false], ["+", true], [" tax;", false]]);
  assert.deepEqual(lines[3].parts.map((part) => [part.text, !!part.changed]), [["return total ", false], ["-", true], [" tax;", false]]);
  assert.equal(lines[1].parts.map((part) => part.text).join(""), "const a = 1;", "the sign is not part of the code");
  assert.equal(lines[0].parts[0].text, "@@ -1,3 +1,3 @@");
  assert.ok(lines.every((line, index) => line.key === String(index)));
});

test("a 3,000-line patch is turned into rows quickly and without coloring when told not to", () => {
  const patch = "@@ -1,1500 +1,1500 @@\n" + Array.from({ length: 1500 }, (_, i) => "-let v" + i + " = " + i + ";").join("\n") + "\n" + Array.from({ length: 1500 }, (_, i) => "+let v" + i + " = " + (i * 2) + ";").join("\n");
  const started = performance.now();
  const lines = diffLines(patchRows(patch), () => null);
  assert.equal(lines.length, 3001);
  assert.ok(performance.now() - started < 1500, "fast enough to build on open");
});
