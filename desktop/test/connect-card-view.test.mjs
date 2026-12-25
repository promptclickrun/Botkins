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

test("a team member is told that the owner is asked, and is offered nothing the computer refuses them", () => {
  for (const status of ["needed", "waiting", "failed", "expired", "sign_in"]) {
    const view = connectView({ ...card, status, note: "The sign-in page expired. Try again." }, true);
    assert.deepEqual([view.line, view.button, view.dismiss], ["Waiting for the computer's owner to connect Gmail.", undefined, false], status);
  }
  const line = (more) => { const { line, button, dismiss } = connectView({ ...card, ...more }, true); return [line, button, dismiss]; };
  assert.deepEqual(line({ status: "unavailable", closed: "dismissed", note: "Dismissed" }), ["Dismissed", undefined, false]);
  assert.deepEqual(line({ status: "unavailable" }), ["This bot can't use Composio in this chat any more.", undefined, false]);
  assert.deepEqual(line({ status: "connected" }), ["Connected", undefined, false]);
});

test("a state from a newer computer never offers Connect", () => {
  assert.equal(connectView({ ...card, status: "paused" }).button, undefined);
  assert.equal(connectView({ ...card, status: "toString" }).button, undefined);
});
