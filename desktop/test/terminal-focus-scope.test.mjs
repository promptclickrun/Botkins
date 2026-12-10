// The terminal host's focus (`botkins hosts focus`) routes its socket's calls to the focused computer.
// The app's socket shares the window's computer switcher, so it never routes by focus, and a chat or
// request of this computer, named by its exact id, stays on this computer while focused.
import test from "node:test";
import assert from "node:assert/strict";
import { createRemoteControl } from "../desktop/terminal/control-remote.mjs";

const cloud = { id: "host-cloud", name: "Cloud Host", state: "online" };

function make({ inApp }) {
  const remote = {
    isUnified: () => false,
    inUse: () => cloud,
    parts: { bots: [], chats: [{ id: "remote-chat", title: "Weekly" }] },
    snapshot: () => ({ chats: [{ id: "remote-chat", title: "Weekly" }], requests: [] }),
    list: () => [cloud],
  };
  const service = { inApp, remote, revision: () => 1, waitForChange: async () => {} };
  const workspace = {
    state: { settings: {}, chats: [{ id: "local-chat", title: "Mine" }] },
    interactions: { snapshot: () => [{ id: "local-req", chatId: "local-chat" }] },
  };
  const link = { status: () => ({ name: "This Mac" }) };
  return createRemoteControl({ service, workspace, link });
}

test("the app's socket never routes by the window's chosen computer", async () => {
  const control = make({ inApp: true });
  assert.equal(control.focusedHost(), null, "a bot's shell in the app means this computer");
  assert.equal(await control.resolveChatTarget("remote-chat"), null, "an unscoped id is this computer's");
});

test("the terminal host's focus routes, but this computer's own chat and request ids stay here", async () => {
  const control = make({ inApp: false });
  assert.equal(control.focusedHost()?.id, "host-cloud");
  assert.equal(await control.resolveChatTarget("local-chat"), null, "a local routine's own chat stays local");
  const target = await control.resolveChatTarget("remote-chat");
  assert.equal(target?.hostId, "host-cloud", "any other id goes to the focused computer");
  assert.equal(control.isLocalRequestId("local-req"), true);
  assert.equal(control.isLocalRequestId("remote-req"), false);
});
