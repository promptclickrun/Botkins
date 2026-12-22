import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { affected, approved, runScripts, verify } from "./card-review.mjs";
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
test("one run shows every script: a failure or a hang doesn't hide the ones after it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "card-scripts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = (name, code) => {
    writeFileSync(join(dir, name), code);
    return join(dir, name);
  };
  const ran = join(dir, "ran");
  const fails = script("fails.mjs", "process.exit(3)");
  const hangs = script("hangs.mjs", "setInterval(() => {}, 1000)");
  const passes = script("passes.mjs", 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.RAN, "yes")');
  const env = () => ({ ...process.env, RAN: ran });
  const failed = runScripts([fails, hangs, passes], { each: 6000, total: 60000, env });
  assert.equal(failed.length, 2);
  assert.equal(failed[0], fails + " (exit 3)");
  assert.match(failed[1], /hangs\.mjs \(stopped after \d+ s\)$/);
  assert.ok(existsSync(ran));
  assert.deepEqual(runScripts([passes], { each: 6000, total: 60000, env }), []);
  assert.deepEqual(runScripts([passes], { each: 6000, total: 0, env }), [passes + " (not run: out of time)"]);
});
