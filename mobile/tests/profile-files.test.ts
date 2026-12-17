// A bot's profile files on the phone ("bot-profile-files-v1"): the tabs, a stale save's plain message, the owner-only
// calls, and the demo computer's answers.
import test from "node:test";
import assert from "node:assert/strict";
import { isProfileConflict, PROFILE_TABS, profileTab } from "../src/features/bots/profileFileTabs";
import { authorize } from "../link-host/team.mjs";
import { REMOTE_METHODS } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { act, createElement } from "react";
import { mount, phoneModule } from "./render-phone";
import { scopeId } from "../src/state/unified";

test("a phone Market review follows the chosen bot and cannot apply a late preview to a different bot", async () => {
  const bots = ["Pip", "Scout"].map(name => ({ name, id: scopeId("office", name), hostId: "office" }));
  const item = { id: "terse@botkins", name: "Terse", summary: "Few words.", author: "Botkins", marketplaceName: "Botkins", version: "1.0.0" };
  const writes: unknown[] = [];
  let finish: () => void;
  let confirm: () => void;
  const api = {
    "market.personalityList": async () => ({ items: [item], errors: [] }),
    "market.personalityPreview": async (bot: string) => {
      if (bot === bots[0].id) await new Promise<void>(resolve => { finish = resolve; });
      return { ...item, current: "Old", token: `review:${bot}`, text: "Use fewer words." };
    },
    setPersonality: async (...args: unknown[]) => { writes.push(args); return { current: "Use fewer words.", items: [] }; },
  };
  const { MarketPersonalities } = phoneModule("../src/features/bots/Personalities", {
    "react-native": { View: "View", Alert: { alert(_title: string, _body: string, buttons: { onPress: () => void }[]) { confirm = buttons[1].onPress; } } },
    "expo-router": { usePreventRemove() {} }, "lucide-react-native": {},
    "@/state/store": { useApp: () => "office" }, "@/state/link": { api }, "@/state/unified": {},
    "@/state/hooks": { useBots: () => bots, useHostCapability: () => true, useHostMember: () => false },
    "../settings/useFleet": { useHostView: () => ({ link: "online" }) },
    "@/ui": { space: {}, Group: "Group", Row: "Row", T: "T", Button: "Button", Label: "Label", Page: "Page", Loading: "Loading", BotAvatar: "BotAvatar" },
  });
  const { root, unmount } = await mount(createElement(MarketPersonalities));
  const press = (title: string) => act(async () => root.root.findByProps({ title }).props.onPress());
  try {
    await press("Terse");
    await press("Pip");
    await press("Scout");
    await act(async () => finish());
    assert.equal(root.root.findAllByProps({ title: "Install for Scout" }).length, 0);
    await press("Terse");
    await press("Install for Scout");
    assert.equal(writes.length, 0);
    await act(async () => confirm());
    assert.deepEqual(writes, [[bots[1].id, { op: "install", token: `review:${bots[1].id}`, previous: "Old" }]]);
  } finally { await unmount(); }
});

test("the profile route opens a supported file and falls back for unknown paths", () => {
  assert.equal(profileTab("PERSONALITY.md"), "PERSONALITY.md");
  assert.equal(profileTab("TOOLS.md"), "TOOLS.md");
  assert.equal(profileTab("../SECRETS.md"), "AGENTS.md", "an unknown name from a route opens the first tab");
});

test("the calls are the owner's alone", () => {
  assert.ok(REMOTE_METHODS.has("botProfile") && REMOTE_METHODS.has("setBotProfile"));
  const perms = { agents: ["view", "create", "edit", "delete"], skills: ["view"], today: ["view"] };
  const team = { roles: [{ id: "r", perms, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", groupId: "g" }] };
  const member = { kind: "member", memberId: "m" };
  for (const method of ["botProfile", "setBotProfile", "personalities", "setPersonality", "market.personalityList", "market.personalityPreview"]) {
    assert.notEqual(authorize(member, team, method, ["pip", "TOOLS.md", "", "x"]), "", method + " is refused to a member who manages bots");
    assert.equal(authorize({ kind: "owner" }, team, method, ["pip", "TOOLS.md", "", "x"]), "", method + " is the owner's");
  }
});

test("the demo computer saves over the text it gave, and refuses a stale save in plain words", async () => {
  const backend = new MockBackend({ speed: 0.01 });
  assert.ok(backend.capabilities.includes("bot-profile-files-v1"));
  const id = backend.state.bots[0].id;
  const view = (await backend.call("botProfile", [id])) as { files: { file: string; text: string }[] };
  assert.deepEqual(PROFILE_TABS.map(tab => tab.value), view.files.map(f => f.file));
  const tools = view.files.find((f) => f.file === "TOOLS.md")!;
  await backend.call("setBotProfile", [id, "TOOLS.md", tools.text, "- The porch camera is Front."]);
  await assert.rejects(backend.call("setBotProfile", [id, "TOOLS.md", tools.text, "- Mine."]), (error: unknown) => isProfileConflict(error));
  await assert.rejects(backend.call("setBotProfile", [id, "SECRETS.md", "", "x"]), /Choose a bot profile file/);
});
