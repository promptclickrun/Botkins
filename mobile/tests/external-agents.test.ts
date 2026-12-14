// Focused phone tests for Settings › Team › External agents ("external-agents-v1"):
// shared policy helpers, host-bound SETTINGS_HOST_METHODS, Settings route gating,
// computer-switch cache clearing, and MockBackend parity.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBotSelectorMode,
  botAccessSummary,
  buildSetupGuide,
  deliveryStatusBadge,
  diffPolicySummary,
  diffPolicySummary,
  emptyExternalPolicy,
  EXTERNAL_AGENTS_CAPABILITY,
  isBotFullyDenied,
  isBotGrantAllowed,
  policyAsOverrides,
  policyBotMode,
  resourceEnabled,
  revokeImpactText,
  toggleBotExplicitDeny,
  toggleBotGrant,
  toggleIncludeFutureBots,
  toggleResourceEnabled,
} from "../../desktop/src/shared/externalAgents";
import { allowsRoute } from "../src/features/settings/directory";
import { SETTINGS_HOST_METHODS } from "../src/state/unified";
import { EXTERNAL_AGENT_METHODS } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";

test("shared external-agent policy helpers enforce explicit denies over future-bot selectors", () => {
  const bots = [
    { id: "alfie", name: "Alfie" },
    { id: "proof", name: "Proof" },
    { id: "glory", name: "Glory" },
  ];
  const ids = bots.map((b) => b.id);

  let policy = emptyExternalPolicy();
  policy = toggleBotGrant(policy, "alfie", "view", true, ids);
  policy = toggleBotGrant(policy, "alfie", "send", true, ids);
  policy = toggleBotGrant(policy, "proof", "view", true, ids);
  policy = toggleBotGrant(policy, "proof", "receive", true, ids);
  policy = toggleBotExplicitDeny(policy, "glory", true);

  assert.equal(isBotGrantAllowed(policy, "alfie", "view"), true);
  assert.equal(isBotGrantAllowed(policy, "alfie", "receive"), false);
  assert.equal(botAccessSummary(policy, "proof").summary, "See and receive");
  assert.equal(botAccessSummary(policy, "proof").count, 2);
  assert.equal(botAccessSummary(policy, "glory").summary, "Denied");
  assert.equal(isBotFullyDenied(policy, "glory"), true);

  // Turning on "All" or "Include future bots" must NEVER override an explicit deny on Glory.
  const withAll = applyBotSelectorMode(policy, "all", ids);
  assert.equal(policyBotMode(withAll).includeFutureBots, true);
  assert.equal(isBotGrantAllowed(withAll, "glory", "view"), false);
  assert.equal(isBotGrantAllowed(withAll, "future-bot", "view"), true);

  const withoutFuture = toggleIncludeFutureBots(withAll, false, ids);
  assert.equal(policyBotMode(withoutFuture).includeFutureBots, false);
  assert.equal(isBotGrantAllowed(withoutFuture, "future-bot", "view"), false);
  assert.equal(isBotGrantAllowed(withoutFuture, "glory", "view"), false);

  // Resources start off and default to Selected + Read only when toggled on.
  assert.equal(resourceEnabled(policy.resources.projects), false);
  const withProjects = toggleResourceEnabled(policy, "projects", true);
  assert.equal(resourceEnabled(withProjects.resources.projects), true);
  assert.deepEqual(withProjects.resources.projects.actions, ["read"]);
  assert.equal(withProjects.resources.projects.mode, "selected");

  const diff = diffPolicySummary(policy, withProjects, bots);
  assert.ok(diff.some((line) => line.includes("Projects")));

  // Overrides round-trip cleanly and Setup guide never embeds secret placeholders as real codes.
  const overrides = policyAsOverrides(withProjects);
  assert.equal(overrides.deny?.bots?.glory?.[0], "*");
  const guide = buildSetupGuide({ name: "Juniper", client: "cli", pickup: "scheduled", intervalMinutes: 10 });
  assert.equal(guide.headline, "CLI · Scheduled pickup");
  assert.equal(guide.steps.length, 3);
  assert.equal(guide.copyText.includes("bkinv1_"), false);

  const impact = revokeImpactText({
    profile: { name: "Juniper" },
    botCount: 2,
    delivery: { observed: "unverified", webhooks: 0, queued: 1, client: "cli", pickup: "scheduled" },
  });
  assert.equal(impact.title, "Revoke Juniper’s access?");
  assert.match(impact.body, /2 bots/);
  assert.match(impact.body, /queued request/);
});

test("same-size resource changes require access review", () => {
  const a = emptyExternalPolicy(), b = emptyExternalPolicy();
  a.resources.tasks = { mode: "selected", actions: ["read"], ids: ["first"] };
  b.resources.tasks = { ...a.resources.tasks, ids: ["second"] };
  assert.match(diffPolicySummary(a, b, []).join(" "), /Tasks/);
});

test("phone status and guide distinguish a saved preference from a real connection", () => {
  for (const observed of ["unverified", "offline", "disconnected"] as const) {
    assert.equal(deliveryStatusBadge({ observed, webhooks: 1, streams: 0 }).tone, "neutral");
  }
  assert.equal(deliveryStatusBadge({ observed: "live", webhooks: 0, streams: 1 }).tone, "ok");
  assert.equal(deliveryStatusBadge({ observed: "live", webhooks: 1 }).tone, "neutral");
  const cli = buildSetupGuide({ name: "Example", client: "cli", pickup: "live", listener: { active: false } });
  assert.doesNotMatch(cli.headline, /Live/);
  assert.match(cli.steps[0].detail, /BOTKINS_EXTERNAL_PORT/);
  for (const minutes of [5, 15, 30, 60]) {
    const guide = buildSetupGuide({ name: "Example", client: "cli", pickup: "scheduled", intervalMinutes: minutes });
    assert.match(guide.copyText, new RegExp(`--minutes ${minutes}\\b`));
  }
  const a2a = buildSetupGuide({ name: "Example", client: "a2a", pickup: "manual" });
  assert.match(a2a.copyText, /GET \/\.well-known\/agent-card\.json/);
  assert.match(a2a.copyText, /POST \/a2a/);
  assert.match(a2a.copyText, /Bearer/);
  assert.match(a2a.copyText, /BOTKINS_A2A_PEERS_FILE/);
});

test("phone settings bind all external-agent methods to the selected computer and restrict routes to owners", () => {
  for (const method of EXTERNAL_AGENT_METHODS) {
    assert.ok(SETTINGS_HOST_METHODS.has(method), `${method} must be in SETTINGS_HOST_METHODS`);
  }

  const base = { agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: false, access: true };
  const ownerContext = { ...base, owner: true, capabilities: ["teams-v1", EXTERNAL_AGENTS_CAPABILITY] };
  const olderHostContext = { ...base, owner: true, capabilities: ["teams-v1"] };
  const memberContext = { ...base, owner: false, capabilities: ["teams-v1", EXTERNAL_AGENTS_CAPABILITY] };

  for (const route of [
    "settings/team/external",
    "settings/team/external-connect",
    "settings/team/external-agent",
    "settings/team/external-bot",
    "settings/team/external-role",
  ]) {
    assert.equal(allowsRoute(ownerContext, route), true, `owner should reach ${route}`);
    // Owner on older host can reach the screen so it displays the Update computer message.
    assert.equal(allowsRoute(olderHostContext, route), true, `older host owner should reach ${route} for update prompt`);
    assert.equal(allowsRoute(memberContext, route), false, `member must never reach ${route}`);
  }
});

test("MockBackend advertises external-agents-v1 and supports full owner management flow", () => {
  const backend = new MockBackend();
  assert.ok(backend.capabilities.includes(EXTERNAL_AGENTS_CAPABILITY));

  const overview = backend.handlers.externalAgentsOverview.call(backend);
  assert.ok(overview.roles.some((r: { id: string }) => r.id === "xt_messenger"));
  assert.ok(overview.principals.length >= 3);

  const first = overview.principals.find((p: { status: string }) => p.status === "active");
  assert.ok(first);

  const created = backend.handlers.externalAgentCreateInvitation.call(backend, {
    roleId: "xt_messenger",
    note: "Demo CLI",
    setup: { client: "cli", pickup: "scheduled", intervalMinutes: 10 },
  });
  assert.match(created.code, /^bkinv1_/);

  const updated = backend.handlers.externalAgentSetSetup.call(backend, first.id, { client: "mcp", pickup: "manual" });
  assert.equal(updated.principal.delivery.client, "mcp");

  const issued = backend.handlers.externalAgentIssueCredential.call(backend, first.id);
  assert.match(issued.token, /^bkx1\./);
  const rotated = backend.handlers.externalAgentRotateCredential.call(backend, issued.credentialId);
  assert.match(rotated.token, /^bkx1\./);

  const afterRevoke = backend.handlers.externalAgentRevoke.call(backend, first.id);
  const revoked = afterRevoke.principals.find((p: { id: string }) => p.id === first.id);
  assert.equal(revoked.status, "revoked");
  assert.equal(JSON.stringify(afterRevoke).includes(issued.token), false);
  assert.equal(JSON.stringify(afterRevoke).includes(rotated.token), false);
});
