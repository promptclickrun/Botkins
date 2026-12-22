import { test } from "node:test";
import assert from "node:assert/strict";
import { studioSize } from "../src/desk/studioSize.ts";
import { DraftStore } from "../src/draftStore.ts";

test("the divider preserves chat space, remembered proportions and reactive defaults", () => {
  assert.equal(studioSize(1440, "studio", false).width, 936);
  assert.equal(studioSize(1440, "studio", false, .5).width, 720);
  assert.equal(studioSize(1440, "studio", false, NaN).width, 936);
  assert.equal(studioSize(1440, "studio", true).width, 690);
  assert.equal(studioSize(1440, "project", false).width, 456);
  for (const kind of ["studio", "project"]) for (const drawer of [true, false]) {
    for (const w of [0, 220, 320, 600, 760, 1050, 1800]) {
      const size = studioSize(w, kind, drawer, .94);
      assert.ok(size.min >= 0 && size.min <= size.width && size.width <= size.max && size.max <= w);
      assert.equal(size.clamp(-2000), size.min);
      assert.equal(size.clamp(2000), size.max);
      if (!drawer && w >= 760) assert.ok(size.available - size.max >= 360);
    }
  }
});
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
