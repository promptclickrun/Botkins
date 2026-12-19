// The dev mock answers "learning-policy-v1" like the host (desktop/learning-policy.mjs): one setup answer,
// retries by request id, conditional writes, and updates that never enable learning. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { MockBackend } from "../link-host/mock-backend.mjs";

test("mock learning policy: first answer once, retry, conflict and quiet updates", async () => {
  const backend = new MockBackend();
  const fresh = await backend.call("learningPolicy", []);
  assert.equal(fresh.consent.state, "unset");
  assert.equal(fresh.needsAnswer, true);
  assert.equal(fresh.on, false);

  const updates = await backend.call("setLearningPolicy", [{ requestId: "phone-0001", showUpdates: true }]);
  assert.equal(updates.view.on, false, "updates alone never enable learning");

  const answer = { requestId: "phone-0002", setup: "yes" };
  const first = await backend.call("setLearningPolicy", [answer]);
  assert.deepEqual([first.applied, first.view.consent.state, first.view.needsAnswer], [true, "yes", false]);
  const retry = await backend.call("setLearningPolicy", [answer]);
  assert.deepEqual([retry.applied, retry.reason, retry.view.revision], [false, "retry", first.view.revision]);
  await assert.rejects(backend.call("setLearningPolicy", [{ requestId: "phone-0002", setup: "no" }]), /different change/);
  const later = await backend.call("setLearningPolicy", [{ requestId: "desk-0003", setup: "no" }]);
  assert.deepEqual([later.applied, later.reason, later.view.consent.state], [false, "answered", "yes"]);
  const stale = await backend.call("setLearningPolicy", [{ requestId: "desk-0004", expectedRevision: 0, learn: false }]);
  assert.equal(stale.reason, "conflict");
});
