import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { affected, runScripts } from "./card-review.mjs";
test("a change to a card is recognized by its file or by what it mounts", () => {
  assert.ok(affected("desktop/src/Other.tsx", "+ return <A2uiSurface surface={extra} />;"));
  assert.ok(affected("mobile/src/features/chat/ApprovalCard.tsx", ""));
  assert.ok(affected("mobile/src/features/home/InboxUpdates.tsx", ""));
  assert.ok(affected("desktop/desktop/inbox-actions.mjs", ""));
  assert.ok(affected("desktop/src/shared/inboxDecisions.ts", ""));
  assert.ok(!affected("desktop/src/Other.tsx", "+ return <p>Hello</p>;"));
  assert.ok(!affected("docs/cards.md", "+ <A2uiSurface />"));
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
