// What a chat's Connect card says and offers in each state, for both apps (src/shared/connectCard.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { connectView } from "../src/shared/connectCard.ts";

const card = { name: "Gmail" };

test("every state before connected can be dismissed, and connected can't", () => {
  for (const status of ["needed", "waiting", "failed", "expired", "sign_in"]) {
    const view = connectView({ ...card, status });
    assert.ok(view.dismiss && view.button, status);
  }
  assert.deepEqual([connectView({ ...card, status: "unavailable" })].map(({ dismiss, button }) => ({ dismiss, button })), [{ dismiss: true, button: undefined }]);
  assert.deepEqual([connectView({ ...card, status: "connected" })].map(({ dismiss, button }) => ({ dismiss, button })), [{ dismiss: false, button: undefined }]);
});

test("a closed card reads the same from this computer and over the Link", () => {
  assert.deepEqual(connectView({ ...card, status: "dismissed", note: "Dismissed" }), connectView({ ...card, status: "unavailable", closed: "dismissed", note: "Dismissed" }));
  assert.equal(connectView({ ...card, status: "dismissed" }).button, "Connect after all");
  const taken = connectView({ ...card, status: "unavailable", closed: "withdrawn", note: "No longer needed: You meant Calendar." });
  assert.deepEqual([taken.line, taken.button, taken.dismiss], ["No longer needed: You meant Calendar.", undefined, false]);
});

test("a state from a newer computer never offers Connect", () => {
  assert.equal(connectView({ ...card, status: "paused" }).button, undefined);
  assert.equal(connectView({ ...card, status: "toString" }).button, undefined);
});
