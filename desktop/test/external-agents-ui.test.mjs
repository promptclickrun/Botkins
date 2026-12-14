// Focused tests for Settings › Team › External agents ("external-agents-v1"):
// shared policy helpers, owner runtime handlers over workspace.inbox.principals,
// Link validation/owner/gadget/older-host gating, unified host routing, and CLI confirmation guards.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExternalPrincipals } from "../desktop/external-agents/principals.mjs";
import { externalAgentHandlers } from "../desktop/external-agents-ipc.mjs";
import { EXTERNAL_AGENT_METHODS, REMOTE_METHODS, remoteArgs } from "../desktop/link/methods.mjs";
import { authorize, OWNER_DEVICE_ONLY, TEAM_METHODS } from "../desktop/link/team.mjs";
import { EXTERNAL_AGENTS_CAPABILITY, linkCapabilities } from "../desktop/runtime.mjs";
import { ownerRoute } from "../desktop/owner-calls.mjs";
import { routeUnifiedCall } from "../desktop/unified-hosts.mjs";
import { externalAgentsApi } from "../desktop/terminal/control-external-agents.mjs";
import { main } from "../cli/main.mjs";
import { deviceCall } from "../desktop/device-call.mjs";

function makeStubWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "bk-ext-agents-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const principals = createExternalPrincipals({ dataDir: dir });
  t.after(() => principals.close());
  const state = {
    bots: [
      { id: "alfie", name: "Alfie", role: "Assistant" },
      { id: "proof", name: "Proof", role: "Reviewer" },
      { id: "glory", name: "Glory", role: "Coding partner" },
    ],
    chats: [
      { id: "c_shared", title: "Launch copy", botId: "alfie", botIds: ["alfie", "proof"], updatedAt: 1000 },
    ],
    projects: [{ id: "p_launch", name: "Launch" }],
    tasks: [{ id: "t_1", title: "Verify copy", status: "todo" }],
    workflows: [{ id: "wf_1", name: "Release check" }],
  };
  const wiki = {
    tree: () => ({ folders: ["plans"], pages: [{ path: "plans/launch.md", title: "Launch plan" }] }),
  };
  const inbox = {
    open: true,
    enabled: true,
    principals,
    service: {
      host: {
        webhooks: { all: () => [] },
        openRequests: () => [],
        activity: () => [],
      },
    },
  };
  return { dir, state, wiki, inbox, workflows: { all: state.workflows } };
}

test("owner runtime handlers manage invitations, enrollment, policy overrides, templates, credentials, setup and revoke without leaking secrets", (t) => {
  const workspace = makeStubWorkspace(t);
  let notifications = 0;
  const handlers = externalAgentHandlers({
    workspace,
    getExternal: () => ({ port: 4789 }),
    notify: () => { notifications++; },
  });

  const initial = handlers.externalAgentsOverview();
  assert.equal(initial.listener.active, true);
  assert.equal(initial.listener.port, 4789);
  assert.deepEqual(initial.roles.map((r) => r.id), ["xt_none", "xt_messenger", "xt_collaborator"]);
  assert.equal(initial.resources.bots.length, 3);
  assert.equal(initial.resources.wiki.length, 2);

  // Create invitation with initial bot overrides + setup preferences.
  const created = handlers.externalAgentCreateInvitation({
    roleId: "xt_messenger",
    note: "Juniper",
    overrides: {
      bots: {
        view: { mode: "selected", ids: ["alfie", "proof"] },
        send: { mode: "selected", ids: ["alfie"] },
        receive: { mode: "selected", ids: ["alfie", "proof"] },
        delegate: { mode: "none", ids: [] },
      },
      deny: { bots: { glory: ["*"] } },
    },
    setup: { client: "cli", pickup: "scheduled", intervalMinutes: 10 },
  });
  assert.match(created.code, /^bkinv1_/);
  assert.equal(created.invitation.note, "Juniper");
  assert.equal(created.setup.pickup, "scheduled");

  // Overview must NEVER expose the invitation code.
  const afterInvite = handlers.externalAgentsOverview();
  assert.equal(JSON.stringify(afterInvite).includes(created.code), false);
  assert.equal(afterInvite.invitations.length, 1);
  assert.equal(afterInvite.invitations[0].state, "open");

  // Enroll the external agent using the real principals store.
  const enrolled = workspace.inbox.principals.enroll(created.code, { name: "Juniper", source: "CLI" });
  assert.equal(enrolled.ok, true);
  const pid = enrolled.principalId;

  // Detail inherits invitation setup prefs and never exposes the credential token.
  const detail = handlers.externalAgentDetail(pid);
  assert.equal(detail.principal.profile.name, "Juniper");
  assert.equal(detail.principal.botCount, 2);
  assert.equal(detail.principal.delivery.client, "cli");
  assert.equal(detail.principal.delivery.observed, "unverified");
  assert.equal(detail.principal.delivery.pickup, "scheduled");
  const offline = externalAgentHandlers({ workspace });
  assert.equal(offline.externalAgentDetail(pid).principal.delivery.observed, "offline");
  assert.throws(() => offline.externalAgentSetSetup(pid, { client: "json", pickup: "live" }), /listener/);
  assert.throws(() => handlers.externalAgentSetSetup(pid, { client: "cli", pickup: "live" }), /pickup/);
  assert.equal(detail.principal.delivery.intervalMinutes, 10);
  assert.equal(JSON.stringify(detail).includes(enrolled.token), false);

  // Custom template save, assign, and refuse delete while in use.
  const savedRole = handlers.externalAgentSaveRole({
    name: "Copy reviewer",
    policy: {
      bots: {
        view: { mode: "selected", ids: ["proof"] },
        send: { mode: "none", ids: [] },
        receive: { mode: "selected", ids: ["proof"] },
        delegate: { mode: "none", ids: [] },
      },
    },
  });
  assert.equal(savedRole.role.name, "Copy reviewer");
  const afterRole = handlers.externalAgentSetRole(pid, savedRole.role.id);
  assert.equal(afterRole.principal.roleId, savedRole.role.id);
  assert.throws(() => handlers.externalAgentDeleteRole(savedRole.role.id));

  // Switch back and delete unused custom template; built-in templates cannot be deleted.
  handlers.externalAgentSetRole(pid, "xt_messenger");
  const afterDelete = handlers.externalAgentDeleteRole(savedRole.role.id);
  assert.equal(afterDelete.roles.some((r) => r.id === savedRole.role.id), false);
  assert.throws(() => handlers.externalAgentDeleteRole("xt_messenger"));

  // Update setup preference & overrides.
  const afterSetup = handlers.externalAgentSetSetup(pid, { client: "mcp", pickup: "manual" });
  assert.equal(afterSetup.principal.delivery.client, "mcp");
  assert.equal(afterSetup.principal.delivery.observed, "unverified");
  assert.equal(afterSetup.principal.delivery.pickup, "manual");

  // Issue, rotate, and revoke credentials — tokens are returned once, never in detail/audit.
  const issued = handlers.externalAgentIssueCredential(pid);
  assert.match(issued.token, /^bkx1\./);
  const rotated = handlers.externalAgentRotateCredential(issued.credentialId);
  assert.match(rotated.token, /^bkx1\./);
  assert.notEqual(rotated.credentialId, issued.credentialId);
  const afterCredRevoke = handlers.externalAgentRevokeCredential(rotated.credentialId);
  const serialized = JSON.stringify(afterCredRevoke);
  assert.equal(serialized.includes(issued.token), false);
  assert.equal(serialized.includes(rotated.token), false);

  // Revoke principal: credentials end, botCount drops to 0, audit stays.
  const afterRevoke = handlers.externalAgentRevoke(pid);
  const revokedAgent = afterRevoke.principals.find((p) => p.id === pid);
  assert.equal(revokedAgent.status, "revoked");
  assert.equal(revokedAgent.botCount, 0);
  assert.equal(revokedAgent.activeCredentials, 0);
  assert.ok(handlers.externalAgentAudit({ principalId: pid }).length >= 4);
  assert.ok(notifications > 0);
});

test("Link security, validation, capability gating and unified routing enforce owner-device-only boundaries", async () => {
  assert.equal(EXTERNAL_AGENTS_CAPABILITY, "external-agents-v1");
  assert.ok(linkCapabilities(REMOTE_METHODS).includes(EXTERNAL_AGENTS_CAPABILITY));
  // Older host missing any method must not advertise external-agents-v1.
  const withoutOne = new Set([...REMOTE_METHODS].filter((m) => m !== "externalAgentRevoke"));
  assert.equal(linkCapabilities(withoutOne).includes(EXTERNAL_AGENTS_CAPABILITY), false);

  const calls = [];
  const fakeCall = (ctx) => deviceCall({
    handlers: Object.fromEntries(EXTERNAL_AGENT_METHODS.map((m) => [m, (...a) => { calls.push([m, a]); return { ok: true }; }])),
    workspace: { state: { bots: [] } },
    uploads: { take: () => null },
  });

  const memberTeam = {
    roles: [{ id: "r_m", name: "Member", perms: { agents: ["view"], chats: ["view"] }, bots: "all" }],
    groups: [{ id: "g_m", name: "Members", roleId: "r_m" }],
    members: [{ id: "m1", name: "Sam", groupId: "g_m" }],
  };
  for (const method of EXTERNAL_AGENT_METHODS) {
    assert.equal(TEAM_METHODS[method], "owner", `${method} must be owner-only`);
    assert.ok(OWNER_DEVICE_ONLY.has(method), `${method} must be OWNER_DEVICE_ONLY`);
    assert.equal(ownerRoute(method)?.capability, EXTERNAL_AGENTS_CAPABILITY, `${method} must gate on external-agents-v1`);
    // Member, gadget and browser refused by authorize() (non-empty refusal sentence)
    assert.ok(authorize({ kind: "member", memberId: "m1" }, memberTeam, method).length > 0);
    assert.ok(authorize({ kind: "owner" }, memberTeam, method, [], { gadget: true }).length > 0);
    assert.ok(authorize({ kind: "owner" }, memberTeam, method, [], { browser: true }).length > 0);
    assert.equal(authorize({ kind: "owner" }, memberTeam, method), "");
    // Defense-in-depth in deviceCall()
    const run = fakeCall();
    await assert.rejects(() => run(method, [], { principal: { kind: "member" } }), /Only the owner/);
    await assert.rejects(() => run(method, [], { principal: { kind: "owner" }, gadget: true }), /Only the owner/);
    await assert.rejects(() => run(method, [], { principal: { kind: "owner" }, browser: true }), /Only the owner/);
    // Unified routing pins every external-agent method to settingsHost (never scans values as scoped IDs).
    const routed = routeUnifiedCall(method, ["h_other::not-a-route"], { settingsHost: "h_target", availableHostIds: ["h_target", "h_other"] });
    assert.equal(routed.kind, "remote");
    assert.equal(routed.hostId, "h_target");
  }

  // Argument validation rejects credential refs, unknown keys, out-of-range TTLs, and invalid grants.
  assert.throws(() => remoteArgs("externalAgentCreateInvitation", [{ note: { $credential: "c1" } }]), /saved credential/i);
  assert.throws(() => remoteArgs("externalAgentCreateInvitation", [{ extra: true }]), /Invalid invitation/i);
  assert.throws(() => remoteArgs("externalAgentCreateInvitation", [{ ttlMs: 1000 }]), /between 10 minutes/i);
  assert.throws(() => remoteArgs("externalAgentSetOverrides", ["agent_1", { bots: { admin: { mode: "all" } } }]), /Invalid bot grants/i);
  assert.throws(() => remoteArgs("externalAgentSetSetup", ["agent_1", { pickup: "magic" }]), /manual, scheduled or live/i);
  assert.deepEqual(remoteArgs("externalAgentsOverview", []), []);
});

test("CLI control socket and `botkins team external` enforce explicit confirmation on revoke/delete", async (t) => {
  const workspace = makeStubWorkspace(t);
  const handlers = externalAgentHandlers({ workspace, getExternal: () => null });
  const socketApi = externalAgentsApi({ handlers });

  const created = socketApi["team.external.invite"]([{ roleId: "Messenger", note: "Slate", setup: { client: "mcp", pickup: "manual" } }]);
  assert.match(created.code, /^bkinv1_/);

  // Socket refuses invitation revoke without agreed: true.
  assert.throws(() => socketApi["team.external.inviteRevoke"]([created.invitation.id]), /confirmation/i);

  // Enroll Slate so we can test agent revoke confirmation through CLI main().
  const enrolled = workspace.inbox.principals.enroll(created.code, { name: "Slate" });
  assert.equal(enrolled.ok, true);

  const client = {
    call: async (name, ...args) => socketApi[name](args),
  };
  let stdout = "";
  let stderr = "";
  const io = {
    stdin: { isTTY: false },
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } },
    env: {},
    client,
  };

  // Show directory as JSON without a terminal.
  assert.equal(await main(["team", "external", "show", "--json"], io), 0);
  const shown = JSON.parse(stdout);
  assert.equal(shown.principals.length, 1);
  assert.equal(shown.principals[0].profile.name, "Slate");

  // Revoke without --yes fails with exit 2 and asks for confirmation.
  stdout = "";
  stderr = "";
  assert.equal(await main(["team", "external", "revoke", "Slate"], io), 2);
  assert.match(stderr, /This needs a yes\. Run it again with --yes\./);

  // Revoke with --yes succeeds.
  stdout = "";
  stderr = "";
  assert.equal(await main(["team", "external", "revoke", "Slate", "--yes", "--json"], io), 0);
  assert.equal(JSON.parse(stdout).revoked, true);
  assert.equal(handlers.externalAgentDetail(enrolled.principalId).principal.status, "revoked");
});
