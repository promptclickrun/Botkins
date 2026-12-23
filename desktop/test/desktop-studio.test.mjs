import { test } from "node:test";
import assert from "node:assert/strict";
import { DraftStore } from "../src/draftStore.ts";

test("a workspace draft keeps attachments across unmounts without exposing them in another session", () => {
  const drafts = new DraftStore();
  const files = [{ name: "brief.md", path: "/tmp/brief.md" }];
  let updates = 0;
  const off = drafts.subscribe("local", () => updates++);
  drafts.setAttachments("local", files);
  assert.deepEqual(drafts.attachments("remote"), []);
  off();
  assert.equal(drafts.attachments("local"), files);
  drafts.setAttachments("local", prev => prev.slice(1));
  assert.deepEqual(drafts.attachments("local"), []);
  assert.equal(updates, 1);
});
