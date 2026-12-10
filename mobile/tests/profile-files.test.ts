// A bot's profile files on the phone ("bot-profile-files-v1"): the tabs, a stale save's plain message, the owner-only
// calls, and the demo computer's answers.
import test from "node:test";
import assert from "node:assert/strict";
import { isProfileConflict, PROFILE_TABS, profileTab } from "../src/features/bots/profileFileTabs";
import { authorize } from "../link-host/team.mjs";
import { REMOTE_METHODS } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";

test("the tabs are the computer's five files in its order, the two new ones included", () => {
  assert.deepEqual(PROFILE_TABS.map((tab) => tab.value), ["AGENTS.md", "USER.md", "IDENTITY.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md"]);
  assert.equal(profileTab("TOOLS.md"), "TOOLS.md");
  assert.equal(profileTab("../SECRETS.md"), "AGENTS.md", "an unknown name from a route opens the first tab");
});

test("the calls are the owner's alone", () => {
  assert.ok(REMOTE_METHODS.has("botProfile") && REMOTE_METHODS.has("setBotProfile"));
  const perms = { agents: ["view", "create", "edit", "delete"], skills: ["view"], today: ["view"] };
  const team = { roles: [{ id: "r", perms, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", groupId: "g" }] };
  const member = { kind: "member", memberId: "m" };
  for (const method of ["botProfile", "setBotProfile"]) {
    assert.notEqual(authorize(member, team, method, ["pip", "TOOLS.md", "", "x"]), "", method + " is refused to a member who manages bots");
    assert.equal(authorize({ kind: "owner" }, team, method, ["pip", "TOOLS.md", "", "x"]), "", method + " is the owner's");
  }
});

test("the demo computer saves over the text it gave, and refuses a stale save in plain words", async () => {
  const backend = new MockBackend({ speed: 0.01 });
  assert.ok(backend.capabilities.includes("bot-profile-files-v1"));
  const id = backend.state.bots[0].id;
  const view = (await backend.call("botProfile", [id])) as { files: { file: string; text: string }[] };
  const tools = view.files.find((f) => f.file === "TOOLS.md")!;
  await backend.call("setBotProfile", [id, "TOOLS.md", tools.text, "- The porch camera is Front."]);
  await assert.rejects(backend.call("setBotProfile", [id, "TOOLS.md", tools.text, "- Mine."]), (error: unknown) => isProfileConflict(error));
  await assert.rejects(backend.call("setBotProfile", [id, "SECRETS.md", "", "x"]), /Choose a bot profile file/);
});
