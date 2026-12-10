// Compiled voice context digest RPCs ("bot-voice-context-v1"):
// owner-only authorization, method registration, and mock backend behavior.
import test from "node:test";
import assert from "node:assert/strict";
import { authorize } from "../link-host/team.mjs";
import { REMOTE_METHODS, remoteArgs } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";

test("botVoiceContext and rebuildBotVoiceContext are registered and strictly owner-only", () => {
  for (const method of ["botVoiceContext", "rebuildBotVoiceContext"]) {
    assert.ok(REMOTE_METHODS.has(method), method + " in REMOTE_METHODS");
    assert.deepEqual(remoteArgs(method, ["pip"]), ["pip"]);
    assert.throws(() => remoteArgs(method, []), /bot/i);
  }
  const perms = { agents: ["view", "create", "edit", "delete"], skills: ["view"], today: ["view"] };
  const team = { roles: [{ id: "r", perms, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", groupId: "g" }] };
  const member = { kind: "member", memberId: "m" };
  for (const method of ["botVoiceContext", "rebuildBotVoiceContext"]) {
    assert.notEqual(authorize(member, team, method, ["pip"]), "", method + " is refused to a member who manages bots");
    assert.equal(authorize({ kind: "owner" }, team, method, ["pip"]), "", method + " is allowed for the owner");
  }
});

test("the demo computer advertises bot-voice-context-v1 and answers botVoiceContext + rebuildBotVoiceContext", async () => {
  const backend = new MockBackend({ speed: 0.01 });
  assert.ok(backend.capabilities.includes("bot-voice-context-v1"));
  const id = backend.state.bots[0].id;
  const view = (await backend.call("botVoiceContext", [id])) as {
    body: string;
    generatedAt: string | null;
    formatVersion: number | null;
    bytes: number;
    maxBytes: number;
    stale: boolean;
    building: boolean;
    sourceKeys: string[];
    lastError: string | null;
  };
  assert.ok(view.body.length > 0);
  assert.equal(view.formatVersion, 1);
  assert.ok(view.bytes > 0 && view.bytes <= view.maxBytes);
  assert.equal(view.maxBytes, 6144);
  assert.equal(view.stale, false);
  assert.equal(view.lastError, null);
  assert.ok(view.sourceKeys.includes("IDENTITY.md"));

  const rebuilt = (await backend.call("rebuildBotVoiceContext", [id])) as typeof view & { rebuilt?: boolean };
  assert.equal(rebuilt.rebuilt, true);
  assert.ok(rebuilt.generatedAt);
  await assert.rejects(backend.call("botVoiceContext", ["missing-bot"]), /no longer exists|Unknown bot/i);
});
