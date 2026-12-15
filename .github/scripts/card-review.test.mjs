import test from "node:test";
import assert from "node:assert/strict";
import { affected, approved, verify } from "./card-review.mjs";
test("a new route cannot pass on a refreshed inventory or sibling evidence", () => {
  const source = "desktop/src/Other.tsx";
  assert.ok(affected(source, "+ return <A2uiSurface surface={extra} />;"));
  assert.ok(affected("mobile/src/features/chat/ApprovalCard.tsx", ""));
  assert.ok(affected("mobile/src/features/home/InboxUpdates.tsx", ""));
  assert.ok(affected("desktop/desktop/inbox-actions.mjs", ""));
  assert.ok(affected("desktop/src/shared/inboxDecisions.ts", ""));
  const row = {
    source,
    route: "Other / new entry",
    action: "choose the second answer",
    outcome: "one visible receipt",
    test: "desktop/test/other.test.mjs",
  };
  assert.throws(
    () => verify([source], [{ ...row, source: "desktop/src/Old.tsx" }], [row.test]),
    /Uncovered card route/,
  );
  assert.throws(() => verify([source], [row], ["inventory.json"]), /regression/);
  verify([source], [row], [row.test]);
});
test("only the latest owner status on the exact revision counts", () => {
  const ok = { context: "Alfie / card review", state: "success", creator: { login: "owner" }, sha: "head" };
  assert.ok(approved([ok], "owner", "head"));
  assert.ok(!approved([ok], "owner", "next"));
  assert.ok(!approved([ok], "someone", "head"));
  assert.ok(!approved([{ ...ok, state: "failure" }, ok], "owner", "head"));
});
