// A link and an app of two versions ("app-accounts-v1"): a member's own account is never applied to a shared one.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LinkHost } from "../desktop/link/index.mjs";
import { MEMBER_ACCOUNT_CALLS, MEMBER_CATALOG_ADD, REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { deviceCall } from "../desktop/device-call.mjs";
import { headlessBackend } from "../desktop/headless/backend.mjs";
import { workspaceActions } from "../desktop/headless/workspace.mjs";

const MEMBER = "m_sam";
const UPDATE = /Update Botkins on this computer/;

/**
 * A link whose app answers as `app` does. `capabilities` is what the link last heard from it. Sam is
 * a member whose role may use tools; Kim's may only view them.
 */
function linkWith(t, app, capabilities) {
  const dir = mkdtempSync(join(tmpdir(), "bk-accounts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const servers = [{ id: "own", person: MEMBER }, { id: "shared" }];
  const host = new LinkHost({
    dir,
    backend: {
      capabilities,
      snapshot: () => ({ bots: [], chats: [], requests: [], runs: [], mcpServers: servers }),
      subscribe: () => () => {},
      call: app,
    },
  });
  host.store.data.devices = [
    { id: "dev-owner", name: "Owner's phone", pub: "x" },
    { id: "dev-sam", name: "Sam's phone", memberId: MEMBER, pub: "x" },
    { id: "dev-kim", name: "Kim's phone", memberId: "m_kim", pub: "x" },
  ];
  host.store.data.team = {
    ...host.store.data.team,
    roles: [...host.store.data.team.roles, { id: "r_tools", name: "Tools", perms: { mcp: ["view", "use"] } }, { id: "r_look", name: "Look", perms: { mcp: ["view"] } }],
    groups: [...host.store.data.team.groups, { id: "g_tools", name: "Tools", roleId: "r_tools" }, { id: "g_look", name: "Look", roleId: "r_look" }],
    members: [{ id: MEMBER, name: "Sam", groupId: "g_tools" }, { id: "m_kim", name: "Kim", groupId: "g_look" }],
  };
  return host;
}

/** An app from before app accounts: it ignores who called, and its catalog add changes the one shared record. */
function olderApp() {
  const shared = { keys: null, calls: [] };
  const known = new Set([...REMOTE_METHODS].filter((name) => !["mcpCatalog.addMail", "mcpCatalog.removeAccount"].includes(name)));
  const call = async (method, args) => {
    if (!known.has(method)) throw new Error("Unknown workspace call.");
    shared.calls.push(method);
    if (method === "mcpCatalog.add") shared.keys = args[1]?.keys ?? null;
    return { serverId: "shared", next: "done" };
  };
  return { shared, call };
}

const add = ["render", { keys: { key: "sam-key" } }];

test("a member's account calls are refused while the app does not name app-accounts-v1, and the shared account stays", async (t) => {
  const app = olderApp();
  const host = linkWith(t, app.call, ["models-v2"]);
  for (const [method, args] of [["mcpCatalog.add", add], ["mcpCatalog.addMail", [{ provider: "gmail", email: "s@x.y" }, "pw"]], ["mcpCatalog.removeAccount", ["0b6c6a3e-6e5e-4a39-9a0b-1c2d3e4f5a6b"]], ["signInMcpServer", ["own"]], ["cancelMcpSignIn", ["own"]], ["signOutMcpServer", ["own"]]]) {
    await assert.rejects(host.dispatch({ deviceId: "dev-sam" }, { m: method, a: args }), UPDATE, method);
  }
  assert.deepEqual([app.shared.keys, app.shared.calls], [null, []], "the older app heard nothing");
  // Positive control: the owner still adds to the shared account by the legacy name.
  assert.deepEqual(await host.dispatch({ deviceId: "dev-owner" }, { m: "mcpCatalog.add", a: ["render", { keys: { key: "owner-key" } }] }), { serverId: "shared", next: "done" });
  assert.deepEqual([app.shared.keys, app.shared.calls], [{ key: "owner-key" }, ["mcpCatalog.add"]]);
  // A member's other tool calls are unchanged by the gate.
  assert.equal(MEMBER_ACCOUNT_CALLS.has("mcpCatalog.list"), false);
  assert.deepEqual(await host.dispatch({ deviceId: "dev-sam" }, { m: "mcpCatalog.list", a: [] }), { serverId: "shared", next: "done" });
});

test("a stale list of capabilities still never has a member's add applied by an older app", async (t) => {
  const app = olderApp();
  // The link last heard a list that names app-accounts-v1, but the app was put back to an older one.
  const host = linkWith(t, app.call, ["models-v2", "app-accounts-v1"]);
  await assert.rejects(host.dispatch({ deviceId: "dev-sam" }, { m: "mcpCatalog.add", a: add }), /Unknown workspace call/);
  assert.deepEqual([app.shared.keys, app.shared.calls], [null, []], "the shared account was not changed");
  // Positive control: the owner's add reaches it.
  await host.dispatch({ deviceId: "dev-owner" }, { m: "mcpCatalog.add", a: ["render", {}] });
  assert.deepEqual(app.shared.calls, ["mcpCatalog.add"]);
});

test("with a capable app a member's add arrives as their own, and the owner's as the owner's", async (t) => {
  const heard = [];
  const handlers = { "mcpCatalog.add": (id, options, person) => (heard.push([id, options, person]), { serverId: person === "owner" ? "shared" : "own", next: "done" }) };
  const workspace = { state: { bots: [], chats: [] }, teamOf: () => ({ members: [], roles: [], groups: [] }), save() {} };
  const app = deviceCall({ workspace, handlers, folders: {} });
  const host = linkWith(t, app, ["models-v2", "app-accounts-v1"]);
  assert.deepEqual(await host.dispatch({ deviceId: "dev-sam" }, { m: "mcpCatalog.add", a: add }), { serverId: "own", next: "done" });
  assert.deepEqual(await host.dispatch({ deviceId: "dev-owner" }, { m: "mcpCatalog.add", a: ["render", { shared: false }] }), { serverId: "shared", next: "done" });
  assert.deepEqual(heard, [["render", { keys: { key: "sam-key" } }, MEMBER], ["render", { shared: false }, "owner"]]);
  // Existing permissions are kept: a role that may only view tools is refused before the app.
  await assert.rejects(host.dispatch({ deviceId: "dev-kim" }, { m: "mcpCatalog.add", a: add }), /role can't/);
  assert.equal(heard.length, 2);
});

test("the app takes the member's name from a member only, and the plain add from a member never", async () => {
  const heard = [];
  const handlers = { "mcpCatalog.add": (id, options, person) => (heard.push(person), { serverId: "x", next: "done" }) };
  const workspace = { state: { bots: [], chats: [] }, teamOf: () => ({ members: [], roles: [], groups: [] }), save() {} };
  const app = deviceCall({ workspace, handlers, folders: {} });
  const member = { principal: { kind: "member", memberId: MEMBER, name: "Sam" } };
  assert.equal(REMOTE_METHODS.has(MEMBER_CATALOG_ADD), false, "no device can send it");
  // An older link sends a member's add by the plain name: refused, never taken as the owner's.
  await assert.rejects(app("mcpCatalog.add", add, member), UPDATE);
  await assert.rejects(app(MEMBER_CATALOG_ADD, add, { principal: { kind: "owner" } }), /Unknown workspace call/);
  await assert.rejects(app(MEMBER_CATALOG_ADD, add, {}), /Unknown workspace call/);
  assert.deepEqual(heard, []);
  await app(MEMBER_CATALOG_ADD, add, member);
  await app("mcpCatalog.add", add, { principal: { kind: "owner" } });
  assert.deepEqual(heard, [MEMBER, "owner"]);
});

test("the member's add crosses the two-container socket; a device cannot send it", async (t) => {
  const { listenWorkspace, workspaceRequest } = await import("../desktop/headless/transport.mjs");
  const dir = mkdtempSync(join(tmpdir(), "bk-accounts-sock-"));
  const socket = join(dir, "workspace.sock");
  const heard = [];
  const actions = workspaceActions({ snapshot: () => ({ bots: [], chats: [], runs: [], settings: {} }), capabilities: ["app-accounts-v1"], subscribe: () => () => {}, call: (name, args, who) => (heard.push([name, who.principal.kind]), "ok") }, () => {});
  const close = await listenWorkspace(socket, actions.dispatch);
  t.after(() => { close(); actions.unsubscribe(); rmSync(dir, { recursive: true, force: true }); });
  const { backend } = headlessBackend((method, args) => workspaceRequest(socket, method, args), "test");
  await backend.call(MEMBER_CATALOG_ADD, add, { principal: { kind: "member", memberId: MEMBER, name: "Sam" } });
  assert.deepEqual(heard, [[MEMBER_CATALOG_ADD, "member"]]);
  const host = linkWith(t, backend.call, ["app-accounts-v1"]);
  await assert.rejects(host.dispatch({ deviceId: "dev-sam" }, { m: MEMBER_CATALOG_ADD, a: add }), /Only the owner|can't be done from a phone/);
  await assert.rejects(host.dispatch({ deviceId: "dev-owner" }, { m: MEMBER_CATALOG_ADD, a: add }), /can't be done from a phone/);
  assert.equal(heard.length, 1);
});
