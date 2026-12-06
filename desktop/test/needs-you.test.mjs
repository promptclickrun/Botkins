// "Needs you" (src/shared/needsYou.ts): which requests are answered in the row, and their order.
import test from "node:test";
import assert from "node:assert/strict";
import { answersInline, looksRisky, needsYouList, needsYouTitle } from "../src/shared/needsYou.ts";

const ask = (id, more = {}) => ({ id, kind: "permission", title: "Run npm test", botId: "b", ...more });

test("only an ordinary approval is answered in the row", () => {
  assert.equal(answersInline(ask("1")), true);
  for (const more of [{ kind: "question" }, { kind: "form" }, { kind: "secure" }, { review: true }, { dispatch: true }, { nodeJob: true }, { credentialGrant: true }, { artifactGrant: true }]) {
    assert.equal(answersInline(ask("x", more)), false, JSON.stringify(more));
  }
  assert.equal(answersInline(ask("x", { preview: "rm -rf build" })), false, "a risky command opens to be read");
  assert.equal(answersInline(ask("x", { title: "git push --force origin main" })), false);
  assert.equal(looksRisky({ title: "List files", preview: "ls -la" }), false);
});

test("the list puts inline approvals first, oldest first, and counts the rest", () => {
  const list = needsYouList([ask("q", { kind: "question", at: 1 }), ask("b", { at: 5 }), ask("a", { at: 2 }), ask("r", { preview: "rm -rf /", at: 0 })], 3);
  assert.deepEqual(list.rows.map((row) => [row.request.id, row.inline]), [["a", true], ["b", true], ["r", false]]);
  assert.equal(list.more, 1);
  assert.equal(list.total, 4);
  assert.deepEqual(needsYouList(undefined), { rows: [], more: 0, total: 0 });
  assert.equal(needsYouTitle(3), "Needs you · 3");
});
