// Check the phone's worker tree re-exports against the shared implementation.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as phone from "../src/features/chat/childWork";
import * as shared from "../../desktop/src/shared/childWork";

test("the phone's childWork re-exports the shared tree, preview, words and history", () => {
  for (const name of ["workerTree", "previewWords", "workerStatusWords", "agoWords", "endedWords", "workerHistory", "WORKER_TREE_DEPTH_CAP"] as const) {
    assert.ok(name in phone, name);
    assert.equal(phone[name], shared[name], name);
  }
});
