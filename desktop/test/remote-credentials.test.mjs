import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { REMOTE_LINK_NAMES } from "../desktop/remotehosts.mjs";
import { authorize } from "../desktop/link/team.mjs";

// The owner's desktop, connected to another computer, manages that computer's saved credentials
// and password managers through the same owner-only link calls its phone uses.
const CREDENTIAL_CALLS = [
  "saveSavedCredential", "removeSavedCredential", "checkSavedCredential",
  "passwordManagers", "unlockPasswordManager", "lockPasswordManager",
  "passwordManagerVaults", "passwordManagerItems", "passwordManagerItem",
  "linkPasswordManagerField", "copyPasswordManagerField",
  "credentialGrants", "setCredentialGrant", "revokeCredentialGrant", "credentialAudit",
  "protonPassInstallPlan", "protonPassInstall", "protonPassSignInStart", "protonPassSignInRead",
  "protonPassSignInInput", "protonPassSignInCancel", "protonPassDisconnect",
];

const server = readFileSync(new URL("../desktop/link/server.mjs", import.meta.url), "utf8");

test("every credential call on a remote host maps to a link call the host answers", () => {
  for (const call of CREDENTIAL_CALLS) {
    const wire = REMOTE_LINK_NAMES[call];
    assert.ok(wire, `${call} has no remote mapping, so the desktop says it can only be done on the host`);
    assert.ok(wire.startsWith("link.credentials."), `${call} maps to ${wire}`);
    assert.ok(server.includes(`"${wire}":`), `${wire} has no handler in link/server.mjs`);
  }
});

test("the host lets its owner make these calls and refuses a team member", () => {
  const owner = { kind: "owner" };
  const member = { kind: "member", memberId: "m_1", name: "Sam", groupId: "g_m" };
  const team = { members: [{ id: "m_1", name: "Sam", groupId: "g_m" }], groups: [{ id: "g_m", name: "Members", roleId: "r_all" }], roles: [{ id: "r_all", name: "All", permissions: ["agents", "chat", "today", "view", "manage"] }] };
  for (const call of CREDENTIAL_CALLS) {
    const wire = REMOTE_LINK_NAMES[call];
    assert.equal(authorize(owner, team, wire, [], {}), "", `${wire} refused the owner`);
    assert.ok(authorize(member, team, wire, [], {}).length > 0, `${wire} let a member through`);
  }
});
