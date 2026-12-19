// Orchestration rules on the phone ("orchestration-rules-v1"): Settings offers the page only to the owner of a
// computer that has them, the shared checks are the computer's, the Link keeps the preview the owner's and rule
// data out of a member's settings, and the demo computer saves the whole list with who saved each rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import { allowsRoute, directory } from "../src/features/settings/directory";
import { cleanRule, effortOptions, ruleProblem, ruleSummary, upsertRule } from "../../desktop/src/shared/orchestrationRules";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { authorize, filterParts, MEMBER_PREFERENCE_FIELDS, TEAM_METHODS } from "../link-host/team.mjs";
import { REMOTE_METHODS } from "../link-host/methods.mjs";

const CAP = "orchestration-rules-v1";
const owner = { owner: true, agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: true, access: true, capabilities: [CAP] };
const rows = (a: typeof owner) => directory(a).flatMap((s) => s.rows).map((r) => r.key);

test("Settings lists Orchestration rules only for the owner of a computer that has them", () => {
  assert.ok(rows(owner).includes("orchestration"));
  assert.ok(allowsRoute(owner, "models/orchestration"));
  assert.ok(allowsRoute(owner, "models/orchestration-rule"));
  const older = { ...owner, capabilities: [] };
  assert.ok(!rows(older).includes("orchestration"), "an older computer");
  assert.ok(!allowsRoute(older, "models/orchestration-rule"), "a cold deep link to the editor on an older computer");
  const member = { ...owner, owner: false };
  assert.ok(!rows(member).includes("orchestration"), "a member");
  assert.ok(!allowsRoute(member, "models/orchestration-rule"));
});

test("the phone's checks and words are the computer's", () => {
  assert.equal(ruleProblem({ id: "r1", provider: "p1", family: "model-a", defaultEffort: "medium", allowedEfforts: ["low", "medium"] }), null);
  assert.match(ruleProblem({ id: "r1", provider: "has space", defaultEffort: "low" }) ?? "", /Provider/);
  const models = [{ id: "model-a", name: "Model A", provider: "p1", providerName: "Provider One", efforts: ["low", "medium", "high"] }];
  assert.deepEqual(effortOptions({ provider: "p1", family: "model-a" }, models), ["low", "medium", "high"]);
  assert.equal(ruleSummary(cleanRule({ id: "r1", role: "task", defaultEffort: "high" }), { models }), "Tasks · High by default");
});

test("the Link: preview is the owner's, members never see or change rules", () => {
  assert.ok(REMOTE_METHODS.has("previewOrchestration"));
  assert.equal((TEAM_METHODS as Record<string, unknown>).previewOrchestration, "owner");
  assert.ok(!MEMBER_PREFERENCE_FIELDS.includes("orchestrationRules"));
  // A member whose role manages settings still can't preview or save rules.
  const team = { roles: [{ id: "r", perms: { settings: ["view", "manage"], agents: ["view", "manage"] }, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m1", groupId: "g" }] };
  const principal = { kind: "member", memberId: "m1" };
  assert.match(authorize(principal, team, "previewOrchestration", [{}]), /owner/i);
  assert.notEqual(authorize(principal, team, "setPreferences", [{ orchestrationRules: [] }]), "");
  assert.equal(authorize({ kind: "owner" }, team, "previewOrchestration", [{}]), "");
  const parts = filterParts({ settings: { orchestrationRules: [{ id: "r1", defaultEffort: "high" }], appearance: {} } }, principal, team) as { settings?: Record<string, unknown> };
  assert.ok(!("orchestrationRules" in (parts.settings ?? {})), "a member's snapshot has no rules");
});

test("the demo computer saves the whole list: the owner's saves are unstamped and a bot's untouched rule keeps its stamp", async () => {
  const backend = new MockBackend();
  assert.ok(backend.capabilities.includes(CAP));
  const r1 = { id: "r1", provider: "p1", defaultEffort: "medium" };
  await backend.call("setPreferences", [{ orchestrationRules: [r1] }]);
  const [saved] = backend.state.settings.orchestrationRules;
  assert.deepEqual(saved, r1, "a manual save carries no stamp");
  const stamped = { ...saved, by: { kind: "bot", id: "b1", name: "Pip" }, updatedAt: 5 };
  backend.state.settings.orchestrationRules = [stamped];
  await backend.call("setPreferences", [{ orchestrationRules: upsertRule([stamped], { id: "r2", role: "review", defaultEffort: "low" }) }]);
  assert.deepEqual(backend.state.settings.orchestrationRules[0], stamped, "an unchanged bot rule keeps its stamp");
  const added = backend.state.settings.orchestrationRules[1];
  assert.ok(!("by" in added) && !("updatedAt" in added), "a rule the owner adds has no stamp");
  const reordered = { defaultEffort: "medium", provider: "p1", id: "r1", by: { kind: "bot", id: "other" }, updatedAt: 99 };
  await backend.call("setPreferences", [{ orchestrationRules: [reordered] }]);
  assert.deepEqual(backend.state.settings.orchestrationRules[0], stamped, "field order and client stamps do not change authorship");
  // Editing the bot's rule makes it the owner's: the stamp goes, even when the client sends it back.
  const edited = { ...stamped, defaultEffort: "low" };
  await backend.call("setPreferences", [{ orchestrationRules: upsertRule(backend.state.settings.orchestrationRules, edited) }]);
  const after = backend.state.settings.orchestrationRules[0];
  assert.deepEqual(after, { ...r1, defaultEffort: "low" }, "an edited bot rule loses its stamp");
  await assert.rejects(backend.call("setPreferences", [{ orchestrationRules: [{ id: "r3", provider: "p1" }] }]), /preferred model/);
  const preview = await backend.call("previewOrchestration", [{ provider: "p1", model: "x", effort: "max" }]);
  assert.deepEqual(preview, { provider: "p1", model: "x", effort: "max", matched: ["r1"] });
});
