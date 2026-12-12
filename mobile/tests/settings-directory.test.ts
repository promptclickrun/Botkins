import assert from "node:assert/strict";
import { test } from "node:test";
import { allowsRoute, directory, destinations, settingsResults } from "../src/features/settings/directory";

const owner = { owner: true, agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: true, access: true,
  capabilities: ["model-failover-v1", "teams-v1", "permissions-v1", "model-router-v1", "voice-v1"] };

test("a search opens the leaf, and clearing it restores the grouped home", () => {
  const pages = directory(owner);
  const first = (q: string) => settingsResults(pages, q)[0]?.rows[0]?.href;
  assert.equal(first("  HOURS quiet "), "/settings/quiet-hours");
  assert.deepEqual(first("Backup model"), { pathname: "/chat/model", params: { scope: "backup" } });
  assert.equal(first("thinking style"), "/settings/thinking-style");
  assert.equal(first("dictation"), "/settings/voice/dictation");
  assert.equal(first("storage"), "/settings/storage");
  assert.equal(first("geofences"), "/settings/location");
  assert.equal(first("Next engine"), "/settings/harness");
  assert.equal(first("not a setting"), undefined);
  const routines = settingsResults(pages, "routines")[0].rows;
  assert.equal(new Set(routines.map(item => item.key)).size, routines.length);
  assert.deepEqual(settingsResults(pages, " ").map(group => group.label), ["Intelligence", "Personal", "Workspace", "Account"]);
});

test("role, platform and capability restrictions also apply to deep results", () => {
  const member = directory({ ...owner, owner: false, manage: false, tools: false, ios: false });
  const older = directory({ ...owner, capabilities: [], quiet: false });
  for (const term of ["quiet hours", "backup model", "apple watch", "approvals", "credential vault", "mcp servers", "dictation", "storage"]) {
    assert.deepEqual(settingsResults(member, term), [], term);
  }
  assert.ok(settingsResults(member, "skills").length);
  for (const term of ["quiet hours", "backup model", "botkins router", "dictation"]) assert.deepEqual(settingsResults(older, term), [], term);
  assert.equal(destinations(older, "advanced").some(row => row.href === "/settings/about"), true);
});

test("the same restrictions survive direct links and a role change with a screen open", () => {
  const restricted = { ...owner, owner: false, manage: false };
  for (const name of ["settings/quiet-hours", "settings/team/role", "settings/permissions/[section]", "settings/runtime", "models/router-pool"]) {
    assert.equal(allowsRoute(owner, name), true, name);
    assert.equal(allowsRoute(restricted, name), false, name);
  }
  assert.equal(allowsRoute(owner, "chat/model", "backup"), true);
  assert.equal(allowsRoute(restricted, "chat/model", "backup"), false);
  assert.equal(allowsRoute({ ...owner, capabilities: [] }, "chat/model", "backup"), false);
  assert.equal(allowsRoute(owner, "chat/model", "unknown"), false);
});
