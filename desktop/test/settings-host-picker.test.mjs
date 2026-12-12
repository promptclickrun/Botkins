import test from "node:test";
import assert from "node:assert/strict";
import { activeSettingsHostId, checkSettingsTarget, LOCAL_HOST_ID, settingsViewFor, routeUnifiedCall } from "../desktop/unified-hosts.mjs";
import { settingsState } from "../src/settingsHost.ts";

// The rows main.mjs passes in come from RemoteHosts.unifiedEntries(): { host: { id, ... }, snapshot }.
const remotes = [
  { host: { id: "srv-cloud", name: "Botkins Cloud", state: "online" }, snapshot: {} },
  { host: { id: "srv-mac", name: "Mac Studio", state: "online" }, snapshot: {} },
];

test("choosing another computer in Applying to computer sticks", () => {
  assert.equal(activeSettingsHostId("srv-cloud", remotes), "srv-cloud");
  assert.equal(activeSettingsHostId("srv-mac", remotes), "srv-mac");
});

test("this computer, nothing chosen, or a computer no longer in the view falls back to local", () => {
  assert.equal(activeSettingsHostId(LOCAL_HOST_ID, remotes), LOCAL_HOST_ID);
  assert.equal(activeSettingsHostId(undefined, remotes), LOCAL_HOST_ID);
  assert.equal(activeSettingsHostId("", remotes), LOCAL_HOST_ID);
  assert.equal(activeSettingsHostId("srv-gone", remotes), LOCAL_HOST_ID);
  assert.equal(activeSettingsHostId("srv-cloud", []), LOCAL_HOST_ID);
});

test("a switch or a newer write after the renderer snapshot cancels the pending operation", () => {
  const expected = { host: "r", area: "quietHours", key: "from", after: "22:00" };
  const settings = { notifications: { quietHours: { from: "22:00" } } };
  checkSettingsTarget(expected, "r", settings);
  assert.throws(() => checkSettingsTarget({ host: "r" }, "local", settings), /computer changed/);
  settings.notifications.quietHours.from = "21:00";
  assert.throws(() => checkSettingsTarget(expected, "r", settings), /changed elsewhere/);
  assert.throws(() => checkSettingsTarget(expected, "r", settings, true), /permission/);
});

test("Settings reads only the selected computer's preferences and team, not its chats", () => {
  const selected = { host: { id: "remote", member: true }, snapshot: { settings: { model: { model: "other" } }, team: { me: {} }, chats: ["private"] } };
  const view = settingsViewFor("remote", [...remotes, selected]);
  assert.equal(view.settings.model.model, "other");
  assert.equal(view.team, selected.snapshot.team);
  assert.ok(view.host.member);
  assert.ok(!("chats" in view));
  assert.equal(settingsViewFor("local", remotes), undefined);
  for (const name of ["testNotification", "cacheInfo", "workspaceStats", "workspacePrune", "clearCache", "clearModelHold", "setVoice", "startPhonePairing", "setPhonePerson", "link.team.setAdminMode"]) {
    assert.equal(routeUnifiedCall(name, [], { settingsHost: "remote" }).hostId, "remote", name);
  }
});

test("unified Settings binds to one live team without changing chat or unrelated writes", () => {
  const local = { id: "b", hostId: "local" };
  const other = { id: "rh~r~b", hostId: "r" };
  const host = { id: "r", state: "online", member: true };
  const settingsView = { host, settings: { model: { model: "remote" } }, team: { me: {} } };
  const state = { settings: { model: { model: "home" } }, remote: { unified: true, settingsHost: "r", settingsView }, bots: [local, other], chats: [] };
  const view = settingsState(state);
  assert.deepEqual(view.bots, [other]);
  assert.equal(view.remote.using.member, true);
  assert.equal(view.settings.model.model, "remote");
  assert.equal(state.settings.model.model, "home");
  host.state = "offline";
  assert.equal(settingsState(state), undefined);
  state.remote.settingsHost = "local";
  assert.deepEqual(settingsState(state).bots, [local]);
  for (const [name, args] of [["setModel", ["bot", local.id, null]], ["setModel", ["chat", "c", null]], ["send", ["c", "hello"]], ["profileUpdate", [{}]]]) {
    assert.equal(routeUnifiedCall(name, args, { settingsHost: "r" }).kind, "local", name);
  }
});
