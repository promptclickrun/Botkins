// Channel Hooks as notification destinations ("channel-notify-v1") on the phone: who may pick them,
// what the routine editor saves, and the demo computer's list of approved conversations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { authorize } from "../link-host/team.mjs";
import { canPickChannels, CHANNEL_NOTIFY, channelsLine, channelsToSave, goneTargets, toggleChannelTarget } from "../src/features/work/channelTargets";

const a = { connectionId: "c1", conversationId: "dm-a" };
const b = { connectionId: "c1", conversationId: "grp" };

test("only the owner of a computer that takes channel destinations may pick them", () => {
  assert.equal(canPickChannels([CHANNEL_NOTIFY], false), true);
  assert.equal(canPickChannels([CHANNEL_NOTIFY], true), false, "a member never picks");
  assert.equal(canPickChannels(["routine-notify-targets-v1"], false), false, "an older computer has none");
  assert.equal(canPickChannels(undefined, false), false);
});

test("ticking, what is gone, and what the editor saves", () => {
  assert.deepEqual(toggleChannelTarget([], a), [a]);
  assert.deepEqual(toggleChannelTarget([a, b], a), [b]);
  assert.deepEqual(goneTargets([a, b], [{ ...a, kind: "telegram", label: "TG", type: "dm", display: "A", paused: false }]), [b]);
  // A new routine sends a list only when one is ticked.
  assert.deepEqual(channelsToSave([], undefined, true), {});
  assert.deepEqual(channelsToSave([a], undefined, true), { notifyChannels: [a] });
  // An edit sends nothing when unchanged (in any order), null when all are unticked, else the list.
  assert.deepEqual(channelsToSave([b, a], [a, b], false), {});
  assert.deepEqual(channelsToSave([], [a], false), { notifyChannels: null });
  assert.deepEqual(channelsToSave([a], [a, b], false), { notifyChannels: [a] });
  assert.equal(channelsLine([], []), "None");
  assert.equal(channelsLine([a, b, { connectionId: "c1", conversationId: "x" }], []), "dm-a, grp +1");
});

test("the demo computer lists allowlisted DMs and listed group channels, and a member can't ask", () => {
  const backend = new MockBackend({ speed: 0.01 });
  const list = backend.handlers.channelNotifyDestinations.call(backend, null) as Array<{ type: string; conversationId: string; kind: string }>;
  assert.ok(list.some((d) => d.type === "group" && d.conversationId === "#general"));
  assert.ok(list.every((d) => d.type === "dm" || d.type === "group"));
  const team = {
    roles: [{ id: "r1", name: "Helper", perms: { today: ["view", "create", "manage", "use", "delete"] }, bots: "all" }],
    groups: [{ id: "g1", name: "Family", roleId: "r1" }],
    members: [{ id: "m_bob", name: "Bob", groupId: "g1", deviceIds: ["d1"] }],
  };
  const member = { kind: "member", memberId: "m_bob", deviceId: "d1" };
  assert.ok(authorize(member, team, "channelNotifyDestinations", [null], {}));
  assert.match(authorize(member, team, "updateRoutine", ["c", { notifyChannels: [a] }], {}) ?? "", /Only the owner/);
});
