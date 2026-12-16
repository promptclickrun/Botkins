// The unified view: a model picker for a bot, chat, routine or task lists the models of the computer the
// item runs on, not those of the computer Settings applies to (src/shared/hostLists.ts, src/providers.ts,
// routeUnifiedCall in desktop/unified-hosts.mjs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { composeUnifiedDesktopState, hostListRoute, routeUnifiedCall, scopeId, scopeRemoteSnapshot } from "../desktop/unified-hosts.mjs";

const { createHostLists, hostListKey, hostListsWatch, listHost, SETTINGS_LIST_KEY } = await import("../src/shared/hostLists.ts");

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("a composer edits the global default of its own computer, even when Settings points elsewhere", () => {
  const value = { provider: "claude", model: "opus" };
  const view = composeUnifiedDesktopState({ settings: { model: { model: "other" } } }, { remotes: [{
    host: { id: "b", name: "Studio", member: true },
    snapshot: { settings: { model: value, fastMode: "off", unrelated: true }, team: { me: { memberId: "member", role: { perms: { agents: ["manage"] } } } } },
  }] });
  assert.deepEqual(view.modelPickerHosts.b.defaults, { model: value, fastMode: "off" });
  assert.equal(view.modelPickerHosts.b.memberId, "member");
  const options = { settingsHost: "a", availableHostIds: ["a", "b"] };
  const change = (hostId) => routeUnifiedCall("setModel", ["global", { hostId }, value, "off"], options);
  assert.deepEqual(change("b"), { kind: "remote", hostId: "b", name: "setModel", args: ["global", null, value, "off"] });
  assert.deepEqual(change("local"), { kind: "local", args: ["global", null, value, "off"] });
  assert.equal(change("gone").kind, "unavailable");
});

test("a model list asked for one computer goes to that computer, whichever computer Settings applies to", () => {
  const options = { settingsHost: "host-a", availableHostIds: ["host-a", "host-b"] };
  assert.deepEqual(routeUnifiedCall("models", [{ hostId: "host-b" }], options), { kind: "remote", hostId: "host-b", name: "models", args: [] });
  assert.deepEqual(routeUnifiedCall("providers", [true, { hostId: "host-b" }], options), { kind: "remote", hostId: "host-b", name: "providers", args: [true] });
  assert.deepEqual(routeUnifiedCall("providerUsage", [{ refresh: true, hostId: "host-b" }], options), {
    kind: "remote",
    hostId: "host-b",
    name: "providerUsage",
    args: [{ refresh: true }],
  });
  assert.deepEqual(routeUnifiedCall("providerUsage", [{ hostId: "host-b" }], options), { kind: "remote", hostId: "host-b", name: "providerUsage", args: [] });
  // This computer's own bots, while Settings applies to another one.
  assert.deepEqual(routeUnifiedCall("models", [{ hostId: "local" }], options), { kind: "local", args: [] });
  // Without a computer: the one Settings applies to, as before.
  assert.equal(routeUnifiedCall("models", [], options).hostId, "host-a");
  assert.equal(routeUnifiedCall("providers", [false], options).hostId, "host-a");
  // A computer that is not connected says so; it never answers with another computer's list.
  assert.equal(routeUnifiedCall("models", [{ hostId: "host-c" }], options).kind, "unavailable");
});

test("a bot's own backup model is saved on the bot's computer, like its model", () => {
  const options = { settingsHost: "host-a", availableHostIds: ["host-a", "host-b"] };
  const value = { provider: "copilot", model: "gpt-6-sol" };
  for (const scope of ["bot", "botBackup", "chat"]) {
    const route = routeUnifiedCall("setModel", [scope, "rh~host-b~b1", value], options);
    assert.equal(route.hostId, "host-b", scope);
    assert.equal(route.args[1], "b1", scope + ": the bot's own id on its computer");
  }
  assert.equal(routeUnifiedCall("setModel", ["botBackup", "b1", value], { settingsHost: "host-a" }).kind, "local", "a local bot's, on this computer");
  // A host-wide backup model is still the Settings computer's.
  assert.equal(routeUnifiedCall("setModel", ["backup", null, value], options).hostId, "host-a");
});

test("the host option is never sent to a computer", () => {
  assert.equal(hostListRoute("models", []), null);
  assert.equal(hostListRoute("models", [{}]), null);
  assert.equal(hostListRoute("setModel", [{ hostId: "host-b" }]), null);
  assert.deepEqual(hostListRoute("providers", [undefined, { hostId: "host-b" }]), { hostId: "host-b", args: [] });
});

test("a bot or chat of another computer is tagged with that computer, which names its model list", () => {
  const snap = scopeRemoteSnapshot(
    { bots: [{ id: "b1", name: "Pip" }], chats: [{ id: "c1", botId: "b1", messages: [] }], runs: [], requests: [], tasks: [], projects: [], panels: [], board: [] },
    { hostId: "host-b", hostName: "Studio" },
  );
  const state = { remote: { unified: true, settingsHost: "host-a" } };
  assert.equal(listHost(state, snap.bots[0].hostId), "host-b");
  assert.equal(listHost(state, snap.chats[0].hostId), "host-b");
  assert.equal(snap.bots[0].id, scopeId("host-b", "b1"));
  // Outside the unified view there is one computer: no key of its own.
  assert.equal(listHost({ remote: { unified: false } }, "host-b"), undefined);
  assert.equal(listHost(undefined, "host-b"), undefined);
  assert.equal(hostListKey(listHost(state, undefined)), SETTINGS_LIST_KEY);
});

/** A fake window: each computer answers its own models; a load can be held to see what shows meanwhile. */
function fakeHosts() {
  const models = {
    [SETTINGS_LIST_KEY]: [{ id: "a-model", provider: "copilot" }],
    "host-a": [{ id: "a-model", provider: "copilot" }],
    "host-b": [{ id: "b-model", provider: "claude" }],
  };
  const calls = [];
  const held = new Map();
  const load = (hostId) => {
    calls.push(hostId ?? "");
    const key = hostId ?? "";
    if (held.has(key)) return new Promise((resolve) => held.get(key).push(() => resolve(structuredClone(models[key]))));
    return Promise.resolve(structuredClone(models[key]));
  };
  return { models, calls, held, load };
}

test("a bot on computer B gets B's models while Settings applies to computer A", async () => {
  const hosts = fakeHosts();
  const lists = createHostLists(hosts.load);
  const state = { remote: { unified: true, settingsHost: "host-a" } };
  const settingsKey = hostListKey(listHost(state, undefined));
  const botKey = hostListKey(listHost(state, "host-b"));
  lists.subscribe(settingsKey)(() => {});
  lists.subscribe(botKey)(() => {});
  await lists.reload(settingsKey);
  await lists.reload(botKey);
  assert.deepEqual(lists.get(settingsKey).value.map((m) => m.id), ["a-model"]);
  assert.deepEqual(lists.get(botKey).value.map((m) => m.id), ["b-model"]);
  assert.ok(hosts.calls.includes("host-b"));
  // The lists are separate objects: a change to one never shows in the other.
  hosts.models["host-b"] = [{ id: "b-model-2", provider: "claude" }];
  await lists.reload(botKey);
  assert.deepEqual(lists.get(settingsKey).value.map((m) => m.id), ["a-model"]);
  assert.deepEqual(lists.get(botKey).value.map((m) => m.id), ["b-model-2"]);
});

test("while another computer's list loads, the picker has none (its loading grid), never the wrong one", async () => {
  const hosts = fakeHosts();
  const lists = createHostLists(hosts.load);
  await lists.reload(SETTINGS_LIST_KEY);
  hosts.held.set("host-b", []);
  let changes = 0;
  lists.subscribe("host-b")(() => changes++);
  // The first subscriber asked at once: loading, with no list of any computer.
  assert.equal(lists.get("host-b").value, undefined);
  assert.equal(lists.get("host-b").loading, true);
  hosts.held.get("host-b").forEach((go) => go());
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(lists.get("host-b").value.map((m) => m.id), ["b-model"]);
  assert.ok(changes >= 2);
});

test("an answer that arrives after its key was reset is dropped", async () => {
  const hosts = fakeHosts();
  const lists = createHostLists(hosts.load);
  hosts.held.set(SETTINGS_LIST_KEY, []);
  const first = lists.reload(SETTINGS_LIST_KEY);
  // Settings now applies to another computer: the old answer must never show for it.
  lists.reset(SETTINGS_LIST_KEY);
  hosts.held.get(SETTINGS_LIST_KEY).forEach((go) => go());
  await first;
  assert.equal(lists.get(SETTINGS_LIST_KEY).value, undefined);
});

test("a computer's lists are asked again when its providers change or it reconnects, and only that computer's", () => {
  const watch = hostListsWatch();
  const view = (b, rows = {}) => ({
    providers: { revision: 1 },
    remote: {
      unified: true,
      settingsHost: "local",
      unifiedHosts: [
        { id: "local", state: "online", local: true, providersRevision: 1 },
        { id: "host-b", state: rows.state ?? "online", providersRevision: b },
      ],
    },
  });
  const first = watch(view(4));
  assert.deepEqual(first.map((s) => s.key).sort(), ["", "host-b", "local"]);
  assert.deepEqual(watch(view(4)), []);
  // B's providers changed: B alone is asked again.
  assert.deepEqual(watch(view(5)), [{ kind: "reload", key: "host-b" }]);
  // B went offline and came back.
  assert.deepEqual(watch(view(5, { state: "offline" })), []);
  assert.deepEqual(watch(view(5)), [{ kind: "reload", key: "host-b" }]);
  // B left the unified view: its list is forgotten.
  assert.deepEqual(watch({ providers: { revision: 1 }, remote: { unified: true, settingsHost: "local", unifiedHosts: [{ id: "local", state: "online", local: true, providersRevision: 1 }] } }), [
    { kind: "reset", key: "host-b" },
  ]);
});

test("Settings applying to another computer forgets the Settings list at once", () => {
  const watch = hostListsWatch();
  const rows = [
    { id: "local", state: "online", local: true, providersRevision: 1 },
    { id: "host-b", state: "online", providersRevision: 7 },
  ];
  watch({ remote: { unified: true, settingsHost: "local", unifiedHosts: rows } });
  const next = watch({ remote: { unified: true, settingsHost: "host-b", unifiedHosts: rows } });
  assert.deepEqual(next, [{ kind: "reset", key: SETTINGS_LIST_KEY }]);
  // Leaving the unified view for one computer does the same.
  assert.deepEqual(watch({ providers: { revision: 2 }, remote: { using: { id: "host-b" } } }).filter((s) => s.key === SETTINGS_LIST_KEY), [{ kind: "reset", key: SETTINGS_LIST_KEY }]);
});

test("every picker for a bot, chat, routine or project passes that item's computer", () => {
  const picker = source("../src/ModelPicker.tsx");
  assert.match(picker, /useModelCatalog\(hostId\)/);
  assert.match(picker, /useModelCatalog\(hostId, scope === "computerUse"\)/);
  assert.match(picker, /useProviders\(hostId\)/);
  assert.match(picker, /useProviderUsage\(hostId\)/);
  assert.match(picker, /<LoadingGrid[^>]*label="Loading models"/);
  assert.match(source("../src/BotProfile.tsx"), /hostId=\{listHost\(state, bot\.hostId\)\}/);
  const app = source("../src/app.tsx");
  assert.equal((app.match(/hostId=\{listHost\(state, chat\.hostId\)\}/g) ?? []).length, 2);
  assert.match(source("../src/ChatView.tsx"), /useModelCatalog\(chatHost\)/);
  assert.match(source("../src/Routines.tsx"), /hostId=\{listHost\(state, selectedBot\?\.hostId\)\}/);
  assert.match(source("../src/Workflows.tsx"), /useModelCatalog\(listHost\(state/);
  assert.match(source("../src/ProjectCoordinator.tsx"), /useModelCatalog\(listHost\(state/);
  // Settings › Models is the Settings computer's own: it names no other computer.
  assert.doesNotMatch(source("../src/Settings.tsx"), /listHost/);
});

test("consumeProviderResetCredit routes by hostId or settingsHost, strips hostId, and fails closed when disconnected", () => {
  // Explicit remote hostId routes to that host with hostId stripped.
  assert.deepEqual(
    routeUnifiedCall(
      "consumeProviderResetCredit",
      [{ provider: "codex", creditId: "rc-1", idempotencyKey: "k1", hostId: "host-b" }],
      { settingsHost: "local", availableHostIds: ["host-b"] },
    ),
    { kind: "remote", hostId: "host-b", name: "consumeProviderResetCredit", args: [{ provider: "codex", creditId: "rc-1", idempotencyKey: "k1" }] },
  );
  // Explicit local hostId routes locally with hostId stripped.
  assert.deepEqual(
    routeUnifiedCall(
      "consumeProviderResetCredit",
      [{ provider: "codex", idempotencyKey: "k2", hostId: "local" }],
      { settingsHost: "host-b", availableHostIds: ["host-b"] },
    ),
    { kind: "local", args: [{ provider: "codex", idempotencyKey: "k2" }] },
  );
  // Explicit disconnected hostId fails closed.
  assert.deepEqual(
    routeUnifiedCall(
      "consumeProviderResetCredit",
      [{ provider: "codex", hostId: "host-offline" }],
      { settingsHost: "local", availableHostIds: ["host-b"] },
    ),
    { kind: "unavailable", hostId: "host-offline", error: "That computer is not connected." },
  );
  // Without hostId, routes strictly by settingsHost (ignoring scoped-looking creditIds) and fails closed if settingsHost is offline.
  assert.deepEqual(
    routeUnifiedCall(
      "consumeProviderResetCredit",
      [{ provider: "codex", creditId: "host-b::rc-1" }],
      { settingsHost: "local", availableHostIds: ["host-b"] },
    ),
    { kind: "local", args: [{ provider: "codex", creditId: "host-b::rc-1" }] },
  );
  assert.deepEqual(
    routeUnifiedCall(
      "consumeProviderResetCredit",
      [{ provider: "codex" }],
      { settingsHost: "host-offline", availableHostIds: ["host-b"] },
    ),
    { kind: "unavailable", hostId: "host-offline", error: "That computer is not connected." },
  );
});
