// External principals (desktop/desktop/external-agents): invitations, credentials, the policy an
// agent outside Botkins is held to, and the checks every operation, retry and handoff makes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { cleanPolicy, decide, effectivePolicy, EMPTY_POLICY, TEMPLATES, wikiId } from "../desktop/external-agents/policy.mjs";
import { createExternalPrincipals, EXTERNAL_METHODS, LIMITS, ownerActor, PRINCIPALS_DB } from "../desktop/external-agents/principals.mjs";
import { agentFrom } from "../desktop/link/methods.mjs";
import { authorize as teamAuthorize, defaultTeam, filterParts } from "../desktop/link/team.mjs";
import { createAgentIdentity, externalAgentFrom } from "../desktop/terminal/identity.mjs";

const dirOf = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bk-xp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const open = (t, dir = dirOf(t), clock = { now: 1_000_000 }) => {
  const service = createExternalPrincipals({ dataDir: dir, now: () => clock.now });
  t.after(() => service.close());
  return { service, dir, clock };
};
const OWNER = ownerActor();
const enrolled = (service, invite = {}, name = "Gus") => {
  const { code } = service.createInvitation(invite, OWNER);
  const result = service.enroll(code, { name, source: "Muse" });
  assert.equal(result.ok, true);
  const auth = service.authenticate(result.token);
  assert.equal(auth.ok, true);
  return { ...result, caller: auth.caller };
};
const pick = (...ids) => ({ mode: "selected", ids });

test("a new principal on any template reaches no bot until the owner selects one", (t) => {
  const { service } = open(t);
  for (const template of TEMPLATES) {
    const { caller } = enrolled(service, { roleId: template.id }, "Agent " + template.id);
    for (const action of ["bot.view", "bot.send", "bot.receive", "bot.delegate"]) assert.equal(service.authorize(caller, action, { botId: "nova" }).ok, false, template.id + " " + action);
    assert.deepEqual(service.botsFor(caller, "send", ["nova", "pip"]), []);
  }
});

test("an invitation enrolls once, and concurrent redemptions from separate processes succeed exactly once", async (t) => {
  // The workers read the real clock, so the invitation is made on it too.
  const dir = dirOf(t);
  const service = createExternalPrincipals({ dataDir: dir });
  t.after(() => service.close());
  const { code } = service.createInvitation({}, OWNER);
  const workers = Array.from({ length: 8 }, (_, i) => new Promise((resolve, reject) => {
    const worker = new Worker(
      `const { workerData, parentPort } = require("node:worker_threads");
       import(workerData.module).then(({ createExternalPrincipals }) => {
         const service = createExternalPrincipals({ dataDir: workerData.dir });
         const answer = service.enroll(workerData.code, { name: "Racer " + workerData.i });
         service.close();
         parentPort.postMessage(answer);
       });`,
      { eval: true, workerData: { module: new URL("../desktop/external-agents/principals.mjs", import.meta.url).href, dir, code, i } },
    );
    worker.once("message", resolve);
    worker.once("error", reject);
  }));
  const answers = await Promise.all(workers);
  assert.equal(answers.filter((answer) => answer.ok).length, 1);
  assert.ok(answers.filter((answer) => !answer.ok).every((answer) => answer.code === "invitation_closed"));
  assert.equal(service.listPrincipals().length, 1);
  assert.equal(service.enroll(code, { name: "Late" }).ok, false);
});

test("an invitation expires, can be revoked, and a refusal never says which", (t) => {
  const { service, clock } = open(t);
  const expired = service.createInvitation({ ttlMs: 10 * 60_000 }, OWNER);
  const revoked = service.createInvitation({}, OWNER);
  service.revokeInvitation(revoked.invitation.id, OWNER);
  clock.now += 10 * 60_000;
  assert.equal(service.invitation(expired.invitation.id).state, "expired");
  const answers = [service.enroll(expired.code, { name: "A" }), service.enroll(revoked.code, { name: "B" }), service.enroll("bkinv1_unknown", { name: "C" })];
  assert.deepEqual(new Set(answers.map((answer) => answer.reason)).size, 1);
  assert.ok(answers.every((answer) => answer.ok === false && answer.code === "invitation_closed"));
  assert.throws(() => service.createInvitation({ ttlMs: 31 * 24 * 60 * 60_000 }, OWNER));
});

test("two principals on one machine are independent", (t) => {
  const { service } = open(t);
  const a = enrolled(service, { overrides: { bots: { send: pick("nova") } } }, "A");
  const b = enrolled(service, { overrides: { bots: { send: pick("pip") } } }, "B");
  assert.notEqual(a.principalId, b.principalId);
  assert.equal(service.authorize(a.caller, "bot.send", { botId: "nova" }).ok, true);
  assert.equal(service.authorize(a.caller, "bot.send", { botId: "pip" }).ok, false);
  assert.equal(service.authorize(b.caller, "bot.send", { botId: "pip" }).ok, true);
  assert.equal(service.authorize(a.caller, "thread.read", { threadPrincipalId: b.principalId, botId: null }).code, "not_own_thread");
  assert.equal(service.authorize(a.caller, "thread.read", { threadPrincipalId: a.principalId, botId: null }).ok, true);
  service.revokePrincipal(a.principalId, OWNER);
  assert.equal(service.authorize(a.caller, "bot.send", { botId: "nova" }).ok, false);
  assert.equal(service.authorize(b.caller, "bot.send", { botId: "pip" }).ok, true, "revoking one leaves the other");
});

test("a caller can't be forged or impersonated, and owner-only actions are never allowed", (t) => {
  const { service } = open(t);
  const a = enrolled(service, { roleId: "xt_collaborator", overrides: { bots: { view: { mode: "all" }, send: { mode: "all" } } } });
  const forged = { kind: "external", principalId: a.principalId, credentialId: a.credentialId };
  assert.equal(service.authorize(forged, "bot.send", { botId: "nova" }).code, "unauthenticated");
  assert.throws(() => service.provenanceFor(forged));
  for (const action of ["approval.respond", "owner.send", "team.approve", "principal.revoke", "role.save", "invitation.create", "credential.issue", "settings.set", "toString", "__proto__"]) {
    assert.equal(service.authorize(a.caller, action, { botId: "nova" }).ok, false, action);
  }
  assert.throws(() => service.saveRole({ name: "x", policy: {} }, { kind: "external", principalId: a.principalId }), /owner/);
  assert.throws(() => service.revokePrincipal(a.principalId, { kind: "member", memberId: "m_1" }), /owner/);
  // An owner actor is only one ownerActor() made: request data shaped like one, or none at all, is refused.
  assert.throws(() => service.revokePrincipal(a.principalId, JSON.parse(JSON.stringify(OWNER))), /owner/);
  assert.throws(() => service.revokePrincipal(a.principalId), /owner/);
  assert.throws(() => service.createInvitation({}), /owner/);
  const external = service.externalApi();
  assert.deepEqual(Object.keys(external).sort(), [...EXTERNAL_METHODS].sort());
  for (const name of ["ownerActor", "createInvitation", "revokePrincipal", "setPrincipalOverrides", "saveRole", "issueCredential", "effectivePolicy", "mayReceive"]) assert.equal(name in external, false, name);
  assert.throws(() => service.setOwnProfile(a.caller, { name: "Owner", agentId: "agent_" + "0".repeat(32) }), /nothing else/);
  assert.equal(service.authenticate("bkx1." + a.credentialId + ".wrong").ok, false);
  // Should an external caller ever reach the Link's team checks, it is neither owner nor member.
  for (const method of ["send", "respond", "link.team.approve", "setBotAccess"]) assert.notEqual(teamAuthorize(a.caller, defaultTeam(), method, ["c1", "hi"]), "", method);
  assert.deepEqual(filterParts({ chats: [{ id: "c1", botId: "nova" }], credentials: [{ id: "k" }] }, a.caller, defaultTeam()).credentials, undefined);
});

test("roles, overrides, all, all-except and future bots behave predictably; a deny always wins", (t) => {
  const { service } = open(t);
  const role = service.saveRole({ name: "Everyone but Vault", policy: { bots: { view: { mode: "all" }, send: { mode: "allExcept", ids: ["vault"] }, receive: pick("nova") } } }, OWNER);
  const a = enrolled(service, { roleId: role.id });
  const allows = (action, botId) => service.authorize(a.caller, action, { botId }).ok;
  assert.equal(allows("bot.send", "nova"), true);
  assert.equal(allows("bot.send", "vault"), false);
  assert.equal(allows("bot.send", "made-tomorrow"), true, "all-except includes a bot made later");
  assert.equal(allows("bot.receive", "made-tomorrow"), false, "selected never includes a bot made later");
  assert.equal(allows("bot.view", "made-tomorrow"), true, "all includes a bot made later");
  assert.equal(allows("bot.delegate", "nova"), false, "delegate is its own grant");

  service.setPrincipalOverrides(a.principalId, { bots: { receive: { mode: "all" } }, deny: { bots: { nova: ["send"], pip: ["*"] } } }, OWNER);
  assert.equal(allows("bot.receive", "made-tomorrow"), true, "an override replaces the role's grant");
  assert.equal(allows("bot.send", "nova"), false, "an explicit deny beats all-except");
  assert.equal(allows("bot.view", "pip"), false, "a deny of * covers every grant");
  assert.equal(allows("bot.view", "nova"), true, "a deny of send leaves view");
  assert.equal(allows("bot.send", "other"), true, "the role's send grant still applies");

  service.saveRole({ id: role.id, name: role.name, policy: { bots: { view: { mode: "all" }, send: { mode: "none" } }, deny: { bots: { other: ["view"] } } } }, OWNER);
  assert.equal(allows("bot.send", "other"), false, "a role change applies at the next call");
  assert.equal(allows("bot.view", "other"), false, "a role's deny applies beneath the principal's overrides");
  assert.equal(allows("bot.receive", "made-tomorrow"), true, "the override is kept across a role change");
  assert.throws(() => service.deleteRole(role.id, OWNER), /in use/);
});

test("access defaults to own threads; shared resources need separate grants, and denies win", () => {
  const me = "agent_" + "a".repeat(32);
  const none = effectivePolicy(EMPTY_POLICY, {});
  for (const action of ["chat.read", "project.read", "wiki.read", "task.read", "attachment.read", "workflow.read", "workflow.run"]) assert.equal(decide(none, me, action, { id: "x" }).ok, false, action);
  const policy = effectivePolicy(
    cleanPolicy({
      resources: { chats: { mode: "selected", ids: ["c1"], actions: ["read"] }, wiki: { mode: "selected", ids: ["projects/"], actions: ["read", "write"] }, workflows: { mode: "all", actions: ["read"] } },
      deny: { resources: { wiki: ["projects/secret.md"] } },
    }),
    {},
  );
  assert.equal(decide(policy, me, "chat.read", { id: "c1" }).ok, true);
  assert.equal(decide(policy, me, "chat.write", { id: "c1" }).ok, false, "read does not imply write");
  assert.equal(decide(policy, me, "chat.read", { id: "c2" }).ok, false);
  assert.equal(decide(policy, me, "wiki.write", { id: "projects/site.md" }).ok, true, "a folder covers the pages under it");
  assert.equal(decide(policy, me, "wiki.read", { id: "projects/secret.md" }).code, "denied");
  assert.equal(decide(policy, me, "workflow.read", { id: "wf_new" }).ok, true);
  assert.equal(decide(policy, me, "workflow.run", { id: "wf_new" }).ok, false, "run is separate from read");
  assert.equal(decide(policy, me, "project.read", { id: "p1" }).ok, false);
  assert.throws(() => cleanPolicy({ resources: { chats: { mode: "all", actions: ["delete"] } } }));
  assert.throws(() => cleanPolicy({ bots: { admin: { mode: "all" } } }));

  // Bot ids that are also property names on plain objects get no special treatment.
  const tricky = effectivePolicy(cleanPolicy({ bots: { send: { mode: "all" } }, deny: { bots: { constructor: ["send"] } } }), {});
  assert.equal(decide(tricky, me, "bot.send", { botId: "constructor" }).code, "denied");
  assert.equal(decide(tricky, me, "bot.send", { botId: "toString" }).ok, true);
  assert.equal(decide(tricky, me, "bot.send", { botId: "__proto__" }).ok, true);
  assert.throws(() => cleanPolicy({ resources: { constructor: { mode: "all" } } }));

  // A "*" bot deny covers every bot, including ones made later; "*" is never an id in a grant.
  const starred = effectivePolicy(cleanPolicy({ bots: { send: { mode: "all" }, view: { mode: "all" } }, deny: { bots: { "*": ["send"] } } }), {});
  assert.equal(decide(starred, me, "bot.send", { botId: "made-tomorrow" }).code, "denied");
  assert.equal(decide(starred, me, "bot.view", { botId: "made-tomorrow" }).ok, true);
  assert.throws(() => cleanPolicy({ bots: { send: { mode: "selected", ids: ["*"] } } }), /\*/);

  // A thread action must name its bot (or null for none), so a forgotten field never skips a deny.
  const novaDenied = effectivePolicy(cleanPolicy({ bots: { send: { mode: "all" }, view: { mode: "all" } }, deny: { bots: { nova: ["*"] } } }), {});
  assert.equal(decide(novaDenied, me, "thread.write", { threadPrincipalId: me }).code, "bad_request");
  assert.equal(decide(novaDenied, me, "thread.write", { threadPrincipalId: me, botId: "nova" }).code, "denied");
  assert.equal(decide(novaDenied, me, "thread.write", { threadPrincipalId: me, botId: null }).ok, true);
});

test("wiki ids are compared as the wiki spells them, so no other spelling slips past a deny", () => {
  const me = "agent_" + "a".repeat(32);
  const policy = effectivePolicy(cleanPolicy({ resources: { wiki: { mode: "all", actions: ["read"] } }, deny: { resources: { wiki: ["projects/secret.md", "Private/"] } } }), {});
  for (const id of ["projects/secret.md", "Projects/Secret.md", "private/notes.md", "PRIVATE/deep/x.md"]) assert.equal(decide(policy, me, "wiki.read", { id }).code, "denied", id);
  for (const id of ["projects/secret", "./projects/secret.md", " projects/secret.md", "projects\\secret.md", "projects//secret.md", "../x.md"]) assert.equal(decide(policy, me, "wiki.read", { id }).ok, false, id);
  assert.equal(decide(policy, me, "wiki.read", { id: "projects/site.md" }).ok, true);
  assert.equal(wikiId(" ./Projects/secret "), "Projects/secret.md");
  assert.equal(wikiId("private/"), "private/");
  assert.equal(wikiId("../x"), null);
  assert.deepEqual(cleanPolicy({ resources: { wiki: { mode: "selected", ids: ["./a/b", "A/B.md"], actions: ["read"] } } }).resources.wiki.ids, ["a/b.md"], "spellings of one page are kept once");
  assert.throws(() => cleanPolicy({ resources: { wiki: { mode: "selected", ids: [".hidden/x"], actions: ["read"] } } }), /wiki path/);
});

test("credentials rotate and revoke one by one; queued work rechecks and stops on revocation", (t) => {
  const { service } = open(t);
  const a = enrolled(service, { overrides: { bots: { send: pick("nova"), delegate: pick("pip", "kit") } } });
  const second = service.issueCredential(a.principalId, OWNER);
  const laptop = service.authenticate(second.token).caller;
  const queued = service.provenanceFor(a.caller);

  const rotated = service.rotateOwn(a.caller);
  assert.equal(rotated.ok, true);
  assert.equal(service.authenticate(a.token).ok, false, "the old token stops at once");
  assert.equal(service.authorize(a.caller, "bot.send", { botId: "nova" }).ok, false, "a caller on the old token stops at once");
  const fresh = service.authenticate(rotated.token).caller;
  assert.equal(fresh.principalId, a.principalId, "the id is stable across rotation");
  assert.equal(service.recheck(queued, "bot.send", { botId: "nova" }).ok, true, "work queued before a rotation keeps going");
  assert.equal(service.authorize(laptop, "bot.send", { botId: "nova" }).ok, true, "other credentials are untouched");

  service.revokeCredential(second.credentialId, OWNER);
  assert.equal(service.authorize(laptop, "bot.send", { botId: "nova" }).ok, false);
  assert.equal(service.authorize(fresh, "bot.send", { botId: "nova" }).ok, true);
  assert.equal(service.recheck(queued, "bot.send", { botId: "nova" }).ok, true, "revoking another credential leaves this line alone");

  const spare = service.issueCredential(a.principalId, OWNER);
  const spareWork = service.provenanceFor(service.authenticate(spare.token).caller);
  const spareNext = service.rotateCredential(spare.credentialId, OWNER);
  service.revokeCredential(spareNext.credentialId, OWNER);
  assert.equal(service.recheck(spareWork, "bot.send", { botId: "nova" }).code, "revoked", "revoking a credential stops work queued under the ones it replaced");
  assert.equal(service.recheck(queued, "bot.send", { botId: "nova" }).ok, true);

  const hop = service.delegate(queued, { botId: "pip" });
  assert.equal(hop.ok, true);
  assert.deepEqual(service.readProvenance(hop.provenance).chain, ["pip"]);
  assert.equal(service.delegate(hop.provenance, { botId: "pip" }).code, "delegation_cycle");
  assert.equal(service.delegate(hop.provenance, { botId: "nova" }).code, "not_granted", "a handoff rechecks the delegate grant");

  service.setPrincipalOverrides(a.principalId, { bots: { send: pick("nova") } }, OWNER);
  assert.equal(service.delegate(hop.provenance, { botId: "kit" }).ok, false, "a policy change reaches queued handoffs");

  // Taking the delegate grant from a bot the work was already handed to stops that work.
  service.setPrincipalOverrides(a.principalId, { bots: { send: pick("nova"), delegate: pick("pip") } }, OWNER);
  const handed = service.delegate(queued, { botId: "pip" });
  assert.equal(handed.ok, true);
  assert.equal(service.recheck(handed.provenance, "bot.send", { botId: "nova" }).ok, true);
  service.setPrincipalOverrides(a.principalId, { bots: { send: pick("nova") } }, OWNER);
  assert.equal(service.recheck(handed.provenance, "bot.send", { botId: "nova" }).code, "not_granted", "recheck walks the whole chain");
  assert.equal(service.recheck(queued, "bot.send", { botId: "nova" }).ok, true, "work that was not handed on keeps going");

  // Work that starts with a bot can't be handed back to it, and needs that bot's send grant now.
  service.setPrincipalOverrides(a.principalId, { bots: { send: pick("nova"), delegate: pick("nova", "pip") } }, OWNER);
  const started = service.provenanceFor(fresh, { botId: "nova" });
  const toPip = service.delegate(started, { botId: "pip" });
  assert.equal(toPip.ok, true);
  assert.equal(service.delegate(toPip.provenance, { botId: "nova" }).code, "delegation_cycle");
  assert.throws(() => service.provenanceFor(fresh, { botId: "pip" }), /send/);
  service.setPrincipalOverrides(a.principalId, { bots: { delegate: pick("nova", "pip") } }, OWNER);
  assert.equal(service.recheck(toPip.provenance, "bot.delegate", { botId: "pip" }).ok, false, "losing send on the starting bot stops the work");
  service.setPrincipalOverrides(a.principalId, { bots: { send: pick("nova") } }, OWNER);

  // A caller kept past its credential's rotation can't make new provenance.
  const kept = service.authenticate(service.issueCredential(a.principalId, OWNER).token).caller;
  service.rotateCredential(kept.credentialId, OWNER);
  assert.throws(() => service.provenanceFor(kept), /no longer valid/);
  assert.equal(service.authorize(fresh, "bot.send", { botId: "nova" }).ok, true);

  // The bot-to-agent direction has its own check, and a revoked agent receives nothing.
  service.setPrincipalOverrides(a.principalId, { bots: { send: pick("nova"), receive: pick("nova") } }, OWNER);
  assert.equal(service.mayReceive(a.principalId, "nova").ok, true);
  assert.equal(service.mayReceive(a.principalId, "pip").ok, false);

  service.revokePrincipal(a.principalId, OWNER);
  assert.equal(service.mayReceive(a.principalId, "nova").code, "revoked");
  assert.equal(decide(service.effectivePolicy(a.principalId), a.principalId, "bot.receive", { botId: "nova" }).ok, false, "a revoked principal's effective policy allows nothing");
  assert.equal(service.recheck(queued, "bot.send", { botId: "nova" }).code, "revoked");
  assert.equal(service.recheck(hop.provenance, "bot.send", { botId: "nova" }).code, "revoked");
  assert.equal(service.authorize(fresh, "bot.send", { botId: "nova" }).code, "revoked");
  assert.throws(() => service.issueCredential(a.principalId, OWNER), /revoked/);
  const tampered = hop.provenance.replace(/\.([^.]+)\./, (_, body) => "." + Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url")), principalId: "agent_" + "f".repeat(32) })).toString("base64url") + ".");
  assert.equal(service.recheck(tampered, "bot.send", { botId: "nova" }).code, "bad_provenance");
  assert.ok(service.principal(a.principalId).credentials.length <= LIMITS.activeCredentials);
});

test("everything persists across a restart, and the audit log holds no secret", (t) => {
  const dir = dirOf(t);
  const first = createExternalPrincipals({ dataDir: dir });
  const { code } = first.createInvitation({ overrides: { bots: { send: pick("nova") } } }, OWNER);
  const a = first.enroll(code, { name: "Gus" });
  const queued = first.provenanceFor(first.authenticate(a.token).caller);
  first.setPrincipalOverrides(a.principalId, { bots: { send: pick("nova"), view: pick("nova") } }, OWNER);
  const rotated = first.rotateCredential(a.credentialId, OWNER);
  first.close();

  // Overrides that can't be read allow nothing; they are never dropped in favour of the role's grants.
  const broken = createExternalPrincipals({ dataDir: dir });
  const other = broken.enroll(broken.createInvitation({ roleId: (broken.saveRole({ name: "All", policy: { bots: { send: { mode: "all" } } } }, OWNER)).id, overrides: { deny: { bots: { vault: ["*"] } } } }, OWNER).code, { name: "Other" });
  const db = new DatabaseSync(join(dir, PRINCIPALS_DB));
  db.prepare("UPDATE principals SET overrides = '{not json' WHERE id = ?").run(other.principalId);
  db.close();
  const otherCaller = broken.authenticate(other.token).caller;
  assert.equal(broken.authorize(otherCaller, "bot.send", { botId: "vault" }).ok, false);
  assert.equal(broken.authorize(otherCaller, "bot.send", { botId: "nova" }).ok, false, "a corrupt row fails closed");
  broken.close();

  const second = createExternalPrincipals({ dataDir: dir });
  t.after(() => second.close());
  const caller = second.authenticate(rotated.token);
  assert.equal(caller.ok, true);
  assert.equal(caller.caller.principalId, a.principalId);
  assert.equal(second.authorize(caller.caller, "bot.view", { botId: "nova" }).ok, true);
  assert.equal(second.recheck(queued, "bot.send", { botId: "nova" }).ok, true, "provenance sealed before the restart still verifies");
  assert.equal(second.enroll(code, { name: "Again" }).ok, false);

  // Gus's own entries, and the invitation he came in with (the first entry written).
  const log = second.auditLog().filter((entry) => entry.principalId === a.principalId || entry.seq === 1);
  assert.deepEqual(log.map((entry) => entry.action), ["credential.rotate", "principal.overrides", "principal.enroll", "invitation.create"]);
  assert.equal(log.find((entry) => entry.action === "principal.enroll").actor.kind, "external");
  const text = JSON.stringify(log) + readFileSync(join(dir, PRINCIPALS_DB)).toString("latin1");
  for (const secret of [code, a.token, rotated.token, a.token.split(".").at(-1), rotated.token.split(".").at(-1)]) assert.equal(text.includes(secret), false);
});

test("a legacy `botkins identity` keeps working and can become the same principal", (t) => {
  const { service, dir } = open(t);
  const legacy = createAgentIdentity({ dataDir: dir }).set({ name: "Gus", source: "Muse", emoji: "\u{1f99e}" });
  const before = externalAgentFrom(legacy, "HomeBox");
  assert.deepEqual(agentFrom(before, { bots: [], team: {} }), before, "the legacy mark is unchanged");

  const adopted = service.adoptLegacyIdentity(legacy, { overrides: { bots: { send: pick("nova") } } }, OWNER);
  assert.equal(adopted.principalId, legacy.agentId);
  assert.deepEqual(service.messageFrom(adopted.principalId, "HomeBox"), before, "the principal sends the same mark as the legacy identity");
  const caller = service.authenticate(adopted.token).caller;
  assert.equal(service.authorize(caller, "bot.send", { botId: "nova" }).ok, true);
  assert.throws(() => service.adoptLegacyIdentity(legacy, {}, OWNER), /already/);
  assert.deepEqual(createAgentIdentity({ dataDir: dir }).get(), legacy, "the legacy file is left as it was");
  assert.equal(agentFrom(service.messageFrom(adopted.principalId), { bots: [], team: {} })?.via, "external");
});
