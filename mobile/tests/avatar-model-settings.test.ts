// The owner's Avatar generation model on the phone ("avatar-generation-v2", with "generated-avatars-v1"):
// Settings lists it only for the owner of a computer that has both, and the unified view never writes it to,
// or shows it from, a computer other than the one Settings is bound to.
import assert from "node:assert/strict";
import { test } from "node:test";
import { allowsRoute, directory, modelScopes, offersScope, settingsResults } from "../src/features/settings/directory";
import { mergeUnifiedParts, routeMobileCall, type PooledHostSnapshot } from "../src/state/unified";

const CAPS = ["avatar-generation-v2", "generated-avatars-v1"];
const owner = { owner: true, agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: true, access: true, capabilities: CAPS };

test("Settings offers Avatar generation only to the owner of a computer with both avatar capabilities", () => {
  const href = { pathname: "/chat/model", params: { scope: "avatar" } };
  const find = (pages: ReturnType<typeof directory>) => settingsResults(pages, "avatar generation")[0]?.rows.find((row) => row.key === "avatar")?.href;
  assert.deepEqual(find(directory(owner)), href);
  assert.equal(allowsRoute(owner, "chat/model", "avatar"), true);
  for (const [label, access] of [
    ["a member with manage rights", { ...owner, owner: false }],
    ["an older computer", { ...owner, capabilities: ["generated-avatars-v1"] }],
    ["no generated avatars", { ...owner, capabilities: ["avatar-generation-v2"] }],
  ] as const) {
    assert.equal(find(directory(access)), undefined, label);
    assert.equal(allowsRoute(access, "chat/model", "avatar"), false, label);
  }
  const entry = modelScopes.find((item) => item.scope === "avatar")!;
  assert.deepEqual([entry.title, entry.field, entry.inherit], ["Avatar generation", "avatarModel", "Automatic"]);
  assert.equal(offersScope(entry, CAPS, true), true);
  assert.equal(offersScope(entry, CAPS, false), false);
});

test("the avatar model is written only to the bound Settings computer and never borrowed from a fallback", () => {
  const context = { primaryId: "primary", settingsHostId: "selected", poolIds: ["primary", "selected"] };
  const args = ["avatar", null, { model: "quick", provider: "codex" }];
  assert.deepEqual(routeMobileCall("setModel", args, context), { kind: "single", hostId: "selected", args });
  assert.deepEqual(routeMobileCall("setModel", args, { ...context, poolIds: ["primary"] }), { kind: "unavailable", hostId: "selected", error: "That computer is not connected." });
  const chatArgs = ["global", null, { model: "chat" }];
  assert.deepEqual(routeMobileCall("setModel", chatArgs, context), { kind: "single", hostId: "selected", args: chatArgs }, "chat defaults keep their route");

  const primary: PooledHostSnapshot = {
    pairing: { serverId: "primary", serverKey: "", deviceId: "", secretKey: "", hosts: [], name: "Primary" },
    link: "online",
    synced: true,
    parts: { meta: { name: "Primary", capabilities: [...CAPS] }, settings: { model: { model: "chat" }, avatarModel: { model: "quick", provider: "codex" } } as never },
  };
  const fallback = mergeUnifiedParts([primary], context.primaryId, context.settingsHostId);
  assert.equal(fallback.settings?.avatarModel, undefined);
  assert.ok(!fallback.meta?.capabilities?.includes("avatar-generation-v2"));
  assert.ok(fallback.meta?.capabilities?.includes("generated-avatars-v1"), "only the setting is withheld");
  assert.deepEqual(fallback.settings?.model, { model: "chat" });
  const bound = mergeUnifiedParts([primary], context.primaryId, "primary");
  assert.deepEqual(bound.settings?.avatarModel, { model: "quick", provider: "codex" });
  assert.ok(bound.meta?.capabilities?.includes("avatar-generation-v2"));
});
