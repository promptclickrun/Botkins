// The dev mock answers "learning-policy-v1" like the host (desktop/learning-policy.mjs): it runs the same
// synthetic cases as desktop/test/learning-policy.test.mjs (revision 0, id rules, skip/skipped, nested intents,
// required revisions, retries long after the change).
import test from "node:test";
import assert from "node:assert/strict";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { learningPolicyCases, runLearningPolicyCase } from "../../desktop/test/fixtures/learning-policy-cases.mjs";

const owned = (backend: MockBackend): [string, string] => {
  const ids = (backend as unknown as { state: { bots: { id: string; createdBy?: string }[] } }).state.bots.filter((b) => (b.createdBy ?? "owner") === "owner").map((b) => b.id);
  return [ids[0], ids[1]];
};

const withMember = (backend: MockBackend) => {
  const bots = (backend as unknown as { state: { bots: Record<string, unknown>[] } }).state.bots;
  bots.push({ ...bots[0], id: "member-made", name: "Member made", createdBy: "m_1" });
  return backend;
};

for (const kase of learningPolicyCases(owned(new MockBackend()), "member-made")) {
  test("shared case (mock): " + kase.name, async () => {
    const backend = withMember(new MockBackend());
    await runLearningPolicyCase({ view: () => backend.call("learningPolicy", []), set: (change: unknown) => backend.call("setLearningPolicy", [change]) }, kase, assert);
  });
}
