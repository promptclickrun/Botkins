// The Workers panel's plain logic is shared with the desktop app (desktop/src/shared/childWork.ts):
// the cases live once, in the desktop's test, and run here too. This file also checks that the
// phone's re-export (src/features/chat/childWork.ts) hands out the same functions.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as phone from "../src/features/chat/childWork";
import * as shared from "../../desktop/src/shared/childWork";
import "../../desktop/test/child-work-tree.test.mjs";

test("the phone's childWork re-exports the shared tree, preview, words and history", () => {
  for (const name of ["workerTree", "previewWords", "workerStatusWords", "agoWords", "endedWords", "workerHistory", "WORKER_TREE_DEPTH_CAP"] as const) {
    assert.ok(name in phone, name);
    assert.equal(phone[name], shared[name], name);
  }
});
