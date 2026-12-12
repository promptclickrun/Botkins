import test from "node:test";
import assert from "node:assert/strict";
import { activeSettingsHostId, checkSettingsTarget, LOCAL_HOST_ID, settingsViewFor, routeUnifiedCall } from "../desktop/unified-hosts.mjs";
import { settingsState } from "../src/settingsHost.ts";
import { NODE_METHODS } from "../desktop/link/methods.mjs";
import { snapshotOf, syncRemotePreferences } from "../desktop/remotehosts.mjs";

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

test("Undo sees the same display preference as an older single host's window, not unrelated local values", () => {
  const local = { appearance: { theme: "dark" }, chatDisplay: { usageLine: true }, notifications: { replies: true } };
  const parts = { settings: { appearance: { contrast: 25 } } };
  const theme = { host: "r", area: "appearance", key: "theme", after: "dark" };
  const shown = snapshotOf(parts, local).settings;
  checkSettingsTarget(theme, "r", shown);
  checkSettingsTarget({ host: "r", area: "chatDisplay", key: "usageLine", after: true }, "r", shown);
  assert.throws(() => checkSettingsTarget({ host: "r", area: "notifications", key: "replies", after: true }, "r", shown), /changed elsewhere/);
  parts.settings.appearance.theme = "light";
  assert.throws(() => checkSettingsTarget(theme, "r", snapshotOf(parts, local).settings), /changed elsewhere/);
});

test("a rejected display sync keeps the saved local choice, not a rejected host write", async () => {
  const refused = { call: async () => { throw new Error("Not supported"); } };
  const display = { appearance: { thinkingStyle: "orbit" }, sidebar: { collapsed: true } };
  await syncRemotePreferences(refused, display);
  await assert.rejects(syncRemotePreferences(refused, { ...display, readAloud: false }), /Not supported/);
});

test("host settings operations do not fall back locally or route by the contents of a form", () => {
  const target = { settingsHost: "r", availableHostIds: ["r", "s"] };
  for (const name of [
    ...NODE_METHODS, "clearApprovals", "setSourceRecordTypes", "setBackgroundSync", "resetVault", "passwordManagers",
    "passwordManagerVaults", "passwordManagerItems", "passwordManagerItem", "unlockPasswordManager", "lockPasswordManager",
    "linkPasswordManagerField", "copyPasswordManagerField", "protonPassInstallPlan", "protonPassSignInCancel", "saveSavedCredential",
  ]) {
    const args = name === "nodeShareProject" ? ["project", true] : ["rh~s~label"];
    assert.deepEqual(routeUnifiedCall(name, args, target), { kind: "remote", hostId: "r", name, args }, name);
    assert.equal(routeUnifiedCall(name, args, { settingsHost: "r", availableHostIds: [] }).kind, "unavailable", name);
    assert.equal(routeUnifiedCall(name, args, { settingsHost: "local" }).kind, "local", name);
  }
  assert.deepEqual(routeUnifiedCall("nodeShareProject", ["rh~r~p", true], target).args, ["p", true]);
  assert.equal(routeUnifiedCall("nodeShareProject", ["rh~s~p", true], target).kind, "unavailable");
});

test("speech keeps the sample's computer across chunks without redirecting chat or inspecting the words", () => {
  const sample = { hostId: "r", speed: 1.25 };
  const text = "rh~s~spoken-words";
  const speak = (options, settingsHost, availableHostIds = ["r", "s"]) =>
    routeUnifiedCall("speak", [text, options], { settingsHost, availableHostIds });
  for (const selected of ["r", "s", "local"]) {
    assert.deepEqual(speak(sample, selected), { kind: "remote", hostId: "r", name: "speak", args: [text, { speed: 1.25 }] });
  }
  assert.equal(speak(sample, "s", ["s"]).kind, "unavailable");
  assert.deepEqual(speak({ hostId: "local" }, "r"), { kind: "local", args: [text, {}] });
  assert.equal(speak(undefined, "r").kind, "local");
  assert.equal(speak({ botId: "b" }, "r").kind, "local");
  assert.deepEqual(speak({ botId: "rh~s~b" }, "r"), { kind: "remote", hostId: "s", name: "speak", args: [text, { botId: "b" }] });
});

test("live previews follow the bot, or the settings host when there is no bot", () => {
  const name = "previewLiveVoice";
  const selected = { settingsHost: "r", availableHostIds: ["s", "r"] };
  const input = { botId: "rh~s~b", text: "rh~r~sample" };
  assert.deepEqual(routeUnifiedCall(name, [input], selected), { kind: "remote", hostId: "s", name, args: [{ botId: "b", text: input.text }] });
  assert.equal(routeUnifiedCall(name, [{ botId: "b" }], selected).kind, "local");
  assert.equal(routeUnifiedCall(name, [{ voice: "rh~s~label" }], selected).hostId, "r");
  assert.equal(routeUnifiedCall(name, [input], { settingsHost: "local", availableHostIds: ["r"] }).kind, "unavailable");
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
