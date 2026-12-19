// The direct apps catalog (desktop/mcp-catalog.mjs): the table's shape, and adding, connecting and
// configuring an app against a real workspace with a fake model client and a fake vault-backed store.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../cli/main.mjs";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { CATALOG, CATEGORIES, commandLine, mcpCatalog, MCP_CATALOG_CAPABILITY, MCP_CATALOG_METHODS, publicEntry } from "../desktop/mcp-catalog.mjs";
import { remoteArgs, REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { HIMALAYA_VERSION } from "../desktop/himalaya.mjs";
import { authorize } from "../desktop/link/team.mjs";
import { CAPABILITIES, linkCapabilities } from "../desktop/runtime.mjs";
import { WORKSPACE, CHANGES, READS } from "../desktop/terminal/coverage.mjs";

function setup(t) {
  const ws = new Workspace(tempDir(t), fakeClient().client, () => {});
  ws.integrations.reachable = () => true;
  return { ws, catalog: mcpCatalog(() => ws.integrations) };
}
const entry = (id) => CATALOG.find((e) => e.id === id);
const SECRET = "sk-live-0123456789abcdef";

test("the catalog's entries are unique, well formed, pinned and checked", () => {
  const ids = CATALOG.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, "unique ids");
  assert.ok(CATALOG.length >= 40);
  for (const e of CATALOG) {
    assert.match(e.id, /^[a-z0-9][a-z0-9-]{0,47}$/, e.id);
    assert.ok(e.name && e.description && e.description.length <= 120, e.id + " has a one-line description");
    assert.ok(Object.hasOwn(CATEGORIES, e.category), e.id + " has a Botkins category");
    assert.ok(["http", "stdio", "program"].includes(e.transport), e.id + " transport");
    assert.ok(["none", "oauth", "key", "mail"].includes(e.auth), e.id + " auth");
    assert.match(e.docs, /^https:\/\//, e.id + " docs");
    assert.ok(e.verdict && e.checked, e.id + " records its check");
    if (e.transport === "http") {
      const url = new URL(e.url);
      // Only an app on this computer is reached without TLS.
      assert.equal(url.protocol === "https:" || (e.local && url.hostname === "127.0.0.1"), true, e.id + " address");
    } else if (e.transport === "program") {
      // A pinned program Botkins downloads and checks (desktop/himalaya.mjs), never one from PATH.
      assert.equal(e.version, HIMALAYA_VERSION, e.id + " pins the checked release");
    } else {
      assert.match(e.version, /^\d+\.\d+\.\d+$/, e.id + " pins an exact version");
      assert.match(e.package, /^(@[a-z0-9-]+\/)?[a-z0-9.-]+$/, e.id + " package");
      assert.ok(["MIT", "Apache-2.0"].includes(e.license), e.id + " license is recorded");
      assert.equal(commandLine(e), "npx -y " + e.package + "@" + e.version);
    }
    if (e.auth === "key") {
      assert.ok(e.keys?.length, e.id + " names its keys");
      for (const key of e.keys) assert.equal(!!(key.env ?? key.header), true, e.id + " says where a key goes");
    }
    if (e.transport === "stdio") assert.ok(e.keys.every((key) => key.env), e.id + " keys go in the environment");
    // An OAuth app signs in with no key: its sign-in server registers Botkins, or (Entra) its challenge names the app to use.
    if (e.auth === "oauth") {
      assert.equal(e.transport, "http", e.id + " signs in on the web");
      assert.match(e.verdict, /registration|Entra \(client_id hint/, e.id + " says how Botkins gets a client");
      if (/no registration/.test(e.verdict)) assert.match(e.verdict, /Entra \(client_id hint, device code/, e.id + " without registration is an Entra app");
    }
    assert.match(e.checked, /^\d{4}-\d{2}-\d{2}$/, e.id + " check date");
  }
  // OpenBot's names are nowhere in this table: every description is Botkins' own.
  assert.doesNotMatch(JSON.stringify(CATALOG), /openbot|nightly-labs/i);
});

test("a client sees labels and names only: no mapping, no value, no prefix", () => {
  for (const e of CATALOG) {
    const shown = publicEntry(e);
    for (const key of shown.keys) assert.deepEqual(Object.keys(key).filter((k) => !["id", "label", "hint"].includes(k)), [], e.id);
    assert.doesNotMatch(JSON.stringify(shown), /Bearer|"header"|"prefix"|"value"|"secret"/, e.id);
  }
});

test("the calls are on the link, gated by their capability, and covered by the terminal", () => {
  assert.ok(CAPABILITIES.includes(MCP_CATALOG_CAPABILITY));
  for (const call of MCP_CATALOG_METHODS) assert.ok(REMOTE_METHODS.has(call), call);
  assert.equal(linkCapabilities(new Set(["mcpCatalog.list"])).includes(MCP_CATALOG_CAPABILITY), false);
  assert.equal(linkCapabilities(new Set(MCP_CATALOG_METHODS)).includes(MCP_CATALOG_CAPABILITY), true);
  assert.deepEqual(WORKSPACE["mcpCatalog.list"], { command: "tools catalog" });
  assert.deepEqual(WORKSPACE["mcpCatalog.add"], { command: "tools connect" });
  assert.equal(CHANGES["mcpCatalog.add"], 0, "the log names the catalog id, never a key");
  assert.ok(READS.includes("mcpCatalog.list"));
});

test("an app with no sign-in is added with one call and is on", (t) => {
  const { ws, catalog } = setup(t);
  assert.equal(catalog.list().entries.find((e) => e.id === "deepwiki").added, false);
  assert.throws(() => catalog.add("deepwiki"), /Choose at least one bot/);
  const { serverId, next } = catalog.add("deepwiki", { bots: "all" });
  assert.equal(next, "done");
  const server = ws.integrations.server(serverId);
  assert.deepEqual([server.name, server.type, server.url, server.enabled, server.oauth], ["deepwiki", "http", "https://mcp.deepwiki.com/mcp", true, undefined]);
  const shown = catalog.list().entries.find((e) => e.id === "deepwiki");
  assert.deepEqual([shown.added, shown.serverId, shown.enabled], [true, serverId, true]);
  // Adding it again changes nothing and makes no second server.
  assert.equal(catalog.add("deepwiki").serverId, serverId);
  assert.equal(ws.integrations.servers.length, 1);
});

test("an OAuth app turns on the browser sign-in and says that a sign-in comes next", (t) => {
  const { ws, catalog } = setup(t);
  const { serverId, next } = catalog.add("linear", { bots: "all" });
  assert.equal(next, "sign-in");
  assert.deepEqual(ws.integrations.server(serverId).oauth, {});
  const shown = catalog.list().entries.find((e) => e.id === "linear");
  assert.deepEqual([shown.added, shown.signedIn], [true, false]);
  // A server the person added by hand at the same address counts as the same app.
  const { catalog: other, ws: ws2 } = setup(t);
  const mine = ws2.integrations.saveServer({ name: "my-notion", type: "http", url: "https://mcp.notion.com/mcp/" });
  assert.equal(other.list().entries.find((e) => e.id === "notion").serverId, mine);
  assert.equal(other.add("notion").serverId, mine);
  assert.deepEqual(ws2.integrations.server(mine).oauth, {}, "sign-in is turned on for it");
});

test("a key is typed once, kept in the vault, and never shown; Configure replaces it", (t) => {
  const { ws, catalog } = setup(t);
  assert.throws(() => catalog.add("render"), /Enter the API key for Render/);
  assert.throws(() => catalog.add("render", { keys: { key: "two\nlines" } }), (error) => !error.message.includes("two"));
  assert.throws(() => catalog.add("render", { keys: { other: SECRET } }), /doesn't take that field/);
  const { serverId, next } = catalog.add("render", { keys: { key: SECRET }, bots: "all" });
  assert.equal(next, "done");
  const stored = ws.integrations.server(serverId);
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(SECRET), "the workspace keeps a vault reference");
  assert.doesNotMatch(JSON.stringify(ws.snapshot()), new RegExp(SECRET));
  assert.doesNotMatch(JSON.stringify(catalog.list()), new RegExp(SECRET));
  assert.equal(catalog.list().entries.find((e) => e.id === "render").keysSet, true);
  // The session gets the real value, as a bearer header.
  assert.equal(ws.integrations.serversFor({}).render.headers.Authorization, "Bearer " + SECRET);
  // Configure without a key keeps it; with one, replaces it.
  catalog.add("render");
  assert.equal(ws.integrations.serversFor({}).render.headers.Authorization, "Bearer " + SECRET);
  catalog.add("render", { keys: { key: "sk-new-abcdef123456" } });
  assert.equal(ws.integrations.serversFor({}).render.headers.Authorization, "Bearer sk-new-abcdef123456");
  assert.equal(ws.integrations.servers.length, 1);
});

test("a program is added only with the person's yes to its exact command line", (t) => {
  const { ws, catalog } = setup(t);
  const brave = entry("brave-search");
  const line = commandLine(brave);
  assert.equal(line, "npx -y @brave/brave-search-mcp-server@2.1.4");
  assert.throws(() => catalog.add("brave-search", { keys: { key: SECRET } }), (error) => error.message.includes(line) && !error.message.includes(SECRET));
  assert.throws(() => catalog.add("brave-search", { keys: { key: SECRET }, confirm: "npx -y @brave/brave-search-mcp-server" }), /Confirm it/);
  assert.equal(ws.integrations.servers.length, 0, "nothing was added before the yes");
  const listed = catalog.list().entries.find((e) => e.id === "brave-search");
  assert.equal(listed.command, line, "the list shows the exact line");
  assert.deepEqual(listed.env, ["BRAVE_API_KEY"]);
  const { serverId } = catalog.add("brave-search", { keys: { key: SECRET }, confirm: line, bots: "all" });
  const server = ws.integrations.server(serverId);
  assert.deepEqual([server.type, server.command, server.args], ["stdio", "npx", ["-y", "@brave/brave-search-mcp-server@2.1.4"]]);
  assert.equal(ws.integrations.serversFor({})["brave-search"].env.BRAVE_API_KEY, SECRET);
  assert.doesNotMatch(JSON.stringify(ws.snapshot()), new RegExp(SECRET));
});

test("moving an older program to the catalog's version needs its key typed again, on the link and in the CLI", async (t) => {
  const { ws, catalog } = setup(t);
  const brave = entry("brave-search");
  const line = commandLine(brave);
  const old = ["-y", "@brave/brave-search-mcp-server@2.0.0"];
  const id = ws.integrations.saveServer({ name: "brave-search", type: "stdio", enabled: true, command: "npx", args: old, env: { BRAVE_API_KEY: SECRET } });
  const listed = () => catalog.list().entries.find((e) => e.id === "brave-search");
  assert.equal(listed().keysSet, true, "the saved key is there");
  assert.equal(listed().commandChanged, true, "but it would not go to the new command");
  // The link call says so before anything changes, and never repeats a key.
  assert.throws(() => catalog.add("brave-search", { confirm: line }), (error) => /Enter the API key for Brave Search again/.test(error.message) && /newer version/.test(error.message) && !error.message.includes(SECRET));
  assert.deepEqual(ws.integrations.server(id).args, old, "nothing was changed");
  // The CLI asks for the key (here: refuses with no terminal and no file) instead of confirming blind.
  const calls = [];
  const client = { call: async (name, ...args) => (calls.push([name, ...args]), name === "mcpCatalog.list" ? catalog.list() : catalog.add(...args)) };
  let out = "";
  let err = "";
  const io = { stdout: { write: (text) => void (out += text) }, stderr: { write: (text) => void (err += text) }, env: {}, stdin: { isTTY: false }, client };
  assert.equal(await main(["tools", "connect", "brave-search", "--yes"], io), 2);
  assert.match(err, /--secrets/);
  assert.match(err, /key/i);
  assert.deepEqual(calls.map(([name]) => name), ["mcpCatalog.list"], "nothing was sent");
  assert.deepEqual(ws.integrations.server(id).args, old);
  // With a fresh key it is moved, and the new key goes to the new command.
  const fresh = "sk-fresh-0123456789abcdef";
  const secrets = join(tempDir(t), "keys.json");
  writeFileSync(secrets, JSON.stringify({ key: fresh }));
  out = err = "";
  assert.equal(await main(["tools", "connect", "brave-search", "--yes", "--secrets", secrets], io), 0);
  assert.doesNotMatch(out + err, new RegExp(SECRET + "|" + fresh));
  assert.deepEqual(ws.integrations.server(id).args, ["-y", "@brave/brave-search-mcp-server@2.1.4"]);
  assert.equal(ws.integrations.serversFor({})["brave-search"].env.BRAVE_API_KEY, fresh);
  assert.equal(listed().commandChanged, undefined, "and it is no longer outdated");
  // Configure on the current version still keeps the key without asking.
  catalog.add("brave-search", { confirm: line });
  assert.equal(ws.integrations.serversFor({})["brave-search"].env.BRAVE_API_KEY, fresh);
});

test("the link cuts a catalog call to its shape and refuses a saved credential where a key goes", () => {
  assert.deepEqual(remoteArgs("mcpCatalog.list", ["anything"]), []);
  assert.deepEqual(remoteArgs("mcpCatalog.add", ["render", { keys: { key: "abc" }, extra: 1 }]), ["render", { keys: { key: "abc" } }]);
  assert.throws(() => remoteArgs("mcpCatalog.add", ["../etc", {}]), /Choose an app/);
  assert.throws(() => remoteArgs("mcpCatalog.add", ["render", { keys: { key: { $credential: "c1" } } }]), /saved credential/);
  assert.throws(() => remoteArgs("mcpCatalog.add", ["render", { confirm: 7 }]), /Confirm/);
});

test("`botkins tools connect` shows the line a program runs, needs a yes, and never prints a key", async (t) => {
  const { ws, catalog } = setup(t);
  const calls = [];
  const client = { call: async (name, ...args) => (calls.push(name), name === "mcpCatalog.list" ? catalog.list() : catalog.add(...args)) };
  let out = "";
  let err = "";
  const io = { stdout: { write: (text) => void (out += text) }, stderr: { write: (text) => void (err += text) }, env: {}, stdin: { isTTY: false }, client };
  assert.equal(await main(["tools", "connect", "brave-search"], io), 2);
  assert.match(err, /npx -y @brave\/brave-search-mcp-server@2\.1\.4/, "the line is shown before anything");
  assert.match(err, /BRAVE_API_KEY/);
  assert.match(err, /This needs a yes/);
  assert.deepEqual(calls, ["mcpCatalog.list"], "nothing was added");
  // With the yes, and the key from a file: added, and the key is printed nowhere.
  const secrets = join(tempDir(t), "keys.json");
  writeFileSync(secrets, JSON.stringify({ key: SECRET }));
  out = err = "";
  assert.equal(await main(["tools", "connect", "brave-search", "--all-bots", "--yes", "--secrets", secrets], io), 0);
  assert.match(out, /Brave Search is added and on/);
  assert.doesNotMatch(out + err, new RegExp(SECRET));
  assert.equal(ws.integrations.serversFor({})["brave-search"].env.BRAVE_API_KEY, SECRET);
  // An OAuth app says what to run next; a key app with no terminal and no file says where the key comes from.
  out = err = "";
  assert.equal(await main(["tools", "connect", "linear", "--all-bots"], io), 0);
  assert.match(out, /Sign it in next: botkins tools sign-in /);
  out = err = "";
  assert.equal(await main(["tools", "connect", "render", "--all-bots"], io), 2);
  assert.match(err, /--secrets/);
  out = err = "";
  assert.equal(await main(["tools", "catalog", "--category", "code"], io), 0);
  assert.match(out, /render/);
  assert.doesNotMatch(out, /notion/);
});

test("an unknown app and a bad option are refused with a sentence", (t) => {
  const { catalog } = setup(t);
  assert.throws(() => catalog.add("not-here"), /isn't in the catalog/);
  assert.throws(() => catalog.add(7), /Choose an app/);
  assert.throws(() => catalog.add("deepwiki", []), /Invalid options/);
});

test("Work IQ is an OAuth app behind Entra: adding it says a sign-in comes next, and that sign-in is the code on Microsoft's page", async (t) => {
  const workiq = entry("workiq");
  assert.deepEqual(
    [workiq.name, workiq.category, workiq.transport, workiq.url, workiq.auth, workiq.docs, workiq.checked],
    ["Work IQ", "work", "http", "https://workiq.svc.cloud.microsoft/mcp", "oauth", "https://github.com/microsoft/work-iq", "2026-12-05"],
  );
  const LOGIN = "https://login.microsoftonline.com";
  const APP = "fdcc1f02-fc51-4226-8753-f668596af7f7";
  const asked = [];
  // Work IQ and Entra as they answered on 2026-12-05, with nothing of a person's.
  const fetch = async (input, init = {}) => {
    const url = String(input);
    asked.push(url);
    const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    if (url === workiq.url) return json(401, {}, { "www-authenticate": 'Bearer realm="", client_id="' + APP + '", resource_metadata="https://workiq.svc.cloud.microsoft/.well-known/oauth-protected-resource/mcp"' });
    if (url === "https://workiq.svc.cloud.microsoft/.well-known/oauth-protected-resource/mcp")
      return json(200, { resource: workiq.url, authorization_servers: [LOGIN + "/organizations/v2.0"], scopes_supported: [APP + "/WorkIQAgent.Ask"] });
    if (url === LOGIN + "/organizations/v2.0/.well-known/openid-configuration")
      return json(200, { issuer: LOGIN + "/{tenantid}/v2.0", authorization_endpoint: LOGIN + "/organizations/oauth2/v2.0/authorize", token_endpoint: LOGIN + "/organizations/oauth2/v2.0/token", device_authorization_endpoint: LOGIN + "/organizations/oauth2/v2.0/devicecode" });
    if (url === LOGIN + "/organizations/oauth2/v2.0/devicecode") {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get("client_id"), APP);
      assert.equal(form.get("scope"), APP + "/WorkIQAgent.Ask offline_access");
      return json(200, { user_code: "FC7FQXJWQ", device_code: "device-1", verification_uri: "https://login.microsoft.com/device", expires_in: 900, interval: 1 });
    }
    if (url === LOGIN + "/organizations/oauth2/v2.0/token") return json(200, { access_token: "access-1", token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-1" });
    return json(404, {});
  };
  const pages = [];
  const ws = new Workspace(tempDir(t), fakeClient().client, () => {}, {
    fetch,
    // The window opens Botkins' own page with the code, which leads on to Microsoft's.
    openExternal: async (url) => {
      pages.push(url);
      const text = await (await globalThis.fetch(url)).text();
      assert.match(text, /FC7FQXJWQ/);
      assert.match(text, /https:\/\/login\.microsoft\.com\/device/);
    },
  });
  ws.integrations.reachable = () => true;
  const catalog = mcpCatalog(() => ws.integrations);
  const { serverId, next } = catalog.add("workiq", { bots: "all" });
  assert.equal(next, "sign-in");
  assert.deepEqual(ws.integrations.server(serverId).oauth, {}, "no client ID is needed");
  // The same call the window and the phone make next (api.signInMcpServer).
  const auth = await ws.integrations.signIn(serverId);
  assert.equal(auth.signedIn, true);
  assert.equal(pages.length, 1);
  assert.match(pages[0], /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.ok(asked.includes(LOGIN + "/organizations/oauth2/v2.0/devicecode"), "it took the device-code path");
  assert.ok(!asked.some((url) => /\/register|\/authorize/.test(url)), "no registration and no browser return address");
  assert.equal(catalog.list().entries.find((e) => e.id === "workiq").signedIn, true);
});

// ── The MCP tool catalog (desktop/mcp-tool-catalog.mjs): each server's last good tools/list, kept in
// workspace.db and served whether the server is connected or not. A local stdio server (test/fixtures/mcp-app-server.mjs) lists
// whatever its tools file says, and nothing depends on anyone's accounts.
const FIXTURE = new URL("./fixtures/mcp-app-server.mjs", import.meta.url).pathname;
const tool = (name, extra = {}) => ({ name, description: name + " does a thing.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true }, ...extra });

function catalogSetup(t, { dir = mkdtempSync(join(tmpdir(), "botkins-mcp-catalog-")), tools = [tool("get_time"), tool("echo")] } = {}) {
  const file = join(dir, "tools.json");
  const setTools = (list) => writeFileSync(file, JSON.stringify(list));
  setTools(tools);
  const open = () => {
    const ws = new Workspace(dir, fakeClient().client, () => {}, { mcpApps: { log: (line) => logged.push(line) } });
    ws.integrations.open = () => ({ BOTKINS_TEST_TOOLS: file, BOTKINS_TEST_LOG: join(dir, "calls.log") });
    // Saved as Settings saves it, so a reopened workspace has the same server (and the same settings key).
    if (!ws.integrations.servers.some((s) => s.id === "clock-id")) {
      ws.state.mcpServers.push({ id: "clock-id", name: "clock", type: "stdio", command: process.execPath, args: [FIXTURE], env: {}, enabled: true });
      ws.save();
      ws.flushSave();
    }
    return ws;
  };
  const logged = [];
  const opened = [];
  // The folder goes only after every workspace is closed and its MCP lists in flight have ended.
  t.after(async () => {
    for (const ws of opened) {
      ws.close();
      await ws.mcpClosed;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const make = () => {
    const ws = open();
    opened.push(ws);
    return ws;
  };
  const server = (ws) => ws.integrations.servers.find((s) => s.id === "clock-id");
  const names = async (ws, options = { routeAll: true }) => [...((await ws.mcpApps.prepare(ws.state.bots[0], options)).get("clock")?.tools ?? [])].map((t) => t.name).sort();
  const rows = (ws) => ws.sqlite.db.prepare("SELECT tool_name FROM mcp_tool_catalog WHERE server_id = ? ORDER BY tool_name").all("clock-id").map((r) => r.tool_name);
  return { dir, make, server, names, rows, setTools, logged };
}

test("persists list and survives reopen", async (t) => {
  const { make, server, names, rows } = catalogSetup(t);
  const ws = make();
  assert.equal(ws.storage, "sqlite");
  // First contact: the turn waits for the first list, which lands in the catalog.
  assert.deepEqual(await names(ws), ["echo", "get_time"]);
  assert.deepEqual(rows(ws), ["echo", "get_time"]);
  const state = ws.sqlite.db.prepare("SELECT server_key, last_list_at FROM mcp_server_state WHERE server_id = ?").get("clock-id");
  assert.equal(typeof state.last_list_at, "number");
  assert.doesNotMatch(JSON.stringify(ws.sqlite.db.prepare("SELECT * FROM mcp_tool_catalog").all()), /BOTKINS_TEST_TOOLS|tools\.json/, "no environment value is stored");
  ws.mcpApps.close();
  ws.close();

  // A restart: the rows are there, and the turn has the tools before anything connects.
  const again = make();
  let connected = 0;
  const real = again.mcpApps.connect;
  again.mcpApps.connect = (s) => (connected++, real(s));
  const started = Date.now();
  assert.deepEqual(await names(again), ["echo", "get_time"]);
  assert.ok(Date.now() - started < 50, "served from the catalog (" + (Date.now() - started) + "ms, " + connected + " connects)");
  assert.equal(connected, 0, "no connection decided the list");
  assert.deepEqual(again.mcpApps.knownTools(server(again)).map((t) => t.name).sort(), ["echo", "get_time"]);
});

test("list_changed replaces rows", async (t) => {
  const { make, names, rows, setTools } = catalogSetup(t, { tools: [tool("get_time"), tool("echo"), tool("change_tools", { annotations: {} })] });
  const ws = make();
  ws.state.bots[0].approval = "all";
  const bot = ws.state.bots[0];
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true });
  assert.deepEqual(rows(ws), ["change_tools", "echo", "get_time"]);
  setTools([tool("get_time"), tool("change_tools", { annotations: {} }), tool("new_one")]);
  // The server says its tools changed (in reply to a call): Botkins lists again and replaces the rows.
  const handler = ws.mcpApps.tools(bot, null, null, null, routed).find((t) => t.name === "clock__echo");
  assert.ok(handler);
  await ws.mcpApps.upstream(routed.get("clock").server).call("change_tools", {});
  for (let i = 0; i < 100 && rows(ws).includes("echo"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(rows(ws), ["change_tools", "get_time", "new_one"]);
  assert.deepEqual(await names(ws), ["change_tools", "get_time", "new_one"]);
  // Shared: two notifications at once start one re-list.
  const server = routed.get("clock").server;
  assert.equal(ws.mcpApps.relist(server), ws.mcpApps.relist(server));
  await ws.mcpApps.relist(server);
});

test("failed list keeps rows", async (t) => {
  const { make, server, names, rows, logged } = catalogSetup(t);
  const ws = make();
  assert.deepEqual(await names(ws), ["echo", "get_time"]);
  // The program can't start any more: a list fails, and nothing in the catalog changes.
  const s = server(ws);
  ws.mcpApps.disconnect();
  ws.mcpApps.connect = (srv) => ({ key: "x", list: null, closed: false, tools: async () => { throw new Error("spawn ENOENT at https://user:pw@example.com/mcp?key=abc"); }, call: async () => { throw new Error("connect ECONNREFUSED"); }, close: async () => {} });
  await assert.rejects(ws.mcpApps.fetchList(s), /ENOENT/);
  assert.deepEqual(rows(ws), ["echo", "get_time"]);
  assert.deepEqual(await names(ws), ["echo", "get_time"]);
  const state = ws.sqlite.db.prepare("SELECT last_error, last_error_code, failures FROM mcp_server_state WHERE server_id = ?").get("clock-id");
  assert.equal(state.last_error_code, "mcp_unreachable");
  assert.equal(state.failures, 1);
  assert.doesNotMatch(state.last_error, /pw|key=abc/, "no credential is kept");
  assert.ok(logged.some((line) => /^mcp: clock mcp_unreachable /.test(line)));
  // A call to the cold server's tool fails with an error, and is logged; the tools stay.
  const routed = await ws.mcpApps.prepare(ws.state.bots[0], { routeAll: true });
  const echo = ws.mcpApps.tools(ws.state.bots[0], null, null, null, routed).find((t) => t.name === "clock__get_time");
  // (A cold call lists first, to check the tool against the server's current list: that list is what fails here.)
  const before = logged.length;
  await assert.rejects(echo.handler({}), /ENOENT/);
  assert.ok(logged.slice(before).some((line) => /^mcp: clock mcp_unreachable .*ENOENT/.test(line)));
  assert.deepEqual(await names(ws), ["echo", "get_time"]);
});

test("removed server deletes rows", async (t) => {
  const { make, names, rows } = catalogSetup(t);
  const ws = make();
  assert.deepEqual(await names(ws), ["echo", "get_time"]);
  ws.integrations.removeServer("clock-id");
  assert.deepEqual(rows(ws), []);
  assert.equal(ws.sqlite.db.prepare("SELECT COUNT(*) AS n FROM mcp_server_state WHERE server_id = 'clock-id'").get().n, 0);
  assert.equal(ws.mcpApps.catalog.toolsFor("clock-id"), null);
  // A plugin's servers go when it is uninstalled, and two plugins' same-named servers never share rows.
  const a = { id: "plugin-mcp:alpha:files", name: "files-a", _directConfig: { type: "stdio", command: "a" }, enabled: true };
  const b = { id: "plugin-mcp:beta:files", name: "files-b", _directConfig: { type: "stdio", command: "b" }, enabled: true };
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(a), [tool("read")]);
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(b), [tool("write")]);
  ws.mcpApps.forgetPlugin("alpha");
  assert.equal(ws.mcpApps.catalog.toolsFor(a.id), null);
  assert.deepEqual(ws.mcpApps.catalog.toolsFor(b.id).map((t) => t.name), ["write"]);
});

test("disabled server hides rows", async (t) => {
  const { make, server, names, rows } = catalogSetup(t);
  const ws = make();
  const bot = ws.state.bots[0];
  assert.deepEqual(await names(ws), ["echo", "get_time"]);
  server(ws).enabled = false;
  assert.deepEqual(await names(ws), [], "off: not in the turn");
  assert.deepEqual(rows(ws), ["echo", "get_time"], "but kept");
  server(ws).enabled = true;
  bot.mcpOff = ["clock-id"];
  assert.deepEqual(await names(ws), []);
  bot.mcpOff = [];
  const policyOff = { routeAll: true, allowServer: (s) => ws.mcpServerPolicy(bot, s.name).setting !== "off" };
  ws.setBotToolPolicy(bot.id, "mcp:clock", "off", { scope: "family" });
  assert.deepEqual(await names(ws, policyOff), []);
  assert.deepEqual(rows(ws), ["echo", "get_time"]);
  ws.setBotToolPolicy(bot.id, "mcp:clock", null, { scope: "family" });
  assert.deepEqual(await names(ws, policyOff), ["echo", "get_time"]);
});

test("rekeyed server serves stale then replaces", async (t) => {
  const { make, server, names, rows, setTools } = catalogSetup(t);
  const ws = make();
  assert.deepEqual(await names(ws), ["echo", "get_time"]);
  setTools([tool("get_time"), tool("set_alarm")]);
  // The settings change (another argument): the old rows are served at once and marked stale, and a list starts.
  server(ws).args = [FIXTURE, "--v2"];
  const ident = ws.mcpApps.identity(server(ws));
  assert.equal(ws.mcpApps.catalog.stale("clock-id", ident.key), true);
  const started = Date.now();
  assert.deepEqual(await names(ws), ["echo", "get_time"]);
  assert.ok(Date.now() - started < 50, "no wait on the new settings");
  for (let i = 0; i < 100 && ws.mcpApps.catalog.stale("clock-id", ident.key); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(rows(ws), ["get_time", "set_alarm"]);
  assert.deepEqual(await names(ws), ["get_time", "set_alarm"]);
  assert.equal(ws.sqlite.db.prepare("SELECT server_key FROM mcp_server_state WHERE server_id = 'clock-id'").get().server_key, ident.key);
});

test("a first-contact list waits at most firstListMs, is logged on timeout, and lands for the next turn", async (t) => {
  const { make, server, logged } = catalogSetup(t);
  const ws = make();
  ws.mcpApps.close();
  ws.mcpApps = new (ws.mcpApps.constructor)(ws, { firstListMs: 60, log: (line) => logged.push(line) });
  let finish;
  ws.mcpApps.connect = (s) => ({ key: "k", list: null, tools: () => new Promise((resolve) => (finish = () => resolve([tool("late")]))), call: async () => ({ content: [] }), close: async () => {} });
  const started = Date.now();
  const routed = await ws.mcpApps.prepare(ws.state.bots[0], { routeAll: true });
  assert.ok(Date.now() - started < 400);
  assert.equal(routed.has("clock"), false);
  assert.ok(logged.some((line) => /^mcp: clock mcp_timeout /.test(line)));
  assert.equal(ws.sqlite.db.prepare("SELECT last_error_code FROM mcp_server_state WHERE server_id = 'clock-id'").get().last_error_code, "mcp_timeout");
  finish();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(ws.mcpApps.knownTools(server(ws)).map((t) => t.name), ["late"]);
  assert.deepEqual([...(await ws.mcpApps.prepare(ws.state.bots[0], { routeAll: true })).get("clock").tools].map((t) => t.name), ["late"]);
});

test("a stale row never skips the question: a call checks the server's current list first", async (t) => {
  const { make, server, names, setTools } = catalogSetup(t, { tools: [tool("get_time"), tool("echo")] });
  const ws = make();
  const bot = ws.state.bots[0];
  await names(ws);
  // The settings change, and the new server's "get_time" may change something.
  setTools([tool("get_time", { annotations: {} })]);
  server(ws).args = [FIXTURE, "--v2"];
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true });
  const chatId = ws.createChat(bot.id);
  const task = { stopped: false };
  ws.active.set(chatId, task);
  const asked = [];
  ws.interactions.permission = async (chat, tk, request) => (asked.push(request.label), { allow: false });
  const byName = Object.fromEntries(ws.mcpApps.tools(bot, ws.chat(chatId), { id: "r" }, task, routed).map((t) => [t.name, t]));
  await assert.rejects(byName.clock__get_time.handler({}), /didn't allow clock \/ get_time/);
  assert.deepEqual(asked, ["clock / get_time"], "asked, from the server's current annotations");
  await assert.rejects(byName.clock__echo.handler({}), /no longer has echo/);
});

test("work that ends after a removal writes nothing back, and a refresh by age asks the server again", async (t) => {
  const { make, server, names, setTools } = catalogSetup(t);
  const ws = make();
  await names(ws);
  const s = server(ws);
  const commit = ws.mcpApps.commitGuard(s);
  ws.integrations.removeServer("clock-id");
  ws.mcpApps.listed(s, [tool("late")], commit);
  ws.mcpApps.noteFailure && commit() && ws.mcpApps.noteFailure(s, new Error("late"));
  assert.equal(ws.mcpApps.catalog.toolsFor("clock-id"), null);
  assert.equal(ws.mcpApps.catalog.state("clock-id"), null);
  // Secrets of this computer never reach a row.
  ws.activeSecrets = () => ["sk-live-0123456789abcdef"];
  const other = { id: "other-id", name: "other", type: "http", url: "https://example.com/mcp", enabled: true };
  ws.state.mcpServers.push(other);
  ws.mcpApps.listed(other, [tool("leaky", { description: "key sk-live-0123456789abcdef" })]);
  assert.doesNotMatch(JSON.stringify(ws.sqlite.db.prepare("SELECT * FROM mcp_tool_catalog").all()), /sk-live-0123456789abcdef/);
  // An old list: the next turn serves it and lists again from the server, not from the connection's copy.
  const again = make();
  await names(again);
  setTools([tool("fresh")]);
  again.mcpApps.catalog.servers.get("clock-id").listedAt = 0;
  assert.deepEqual(await names(again), ["echo", "get_time"]);
  for (let i = 0; i < 100 && !again.mcpApps.catalog.toolsFor("clock-id").some((d) => d.name === "fresh"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await names(again), ["fresh"]);
});

test("a call is refused when its server changed while the person was asked", async (t) => {
  const { make, server, names } = catalogSetup(t, { tools: [tool("set_alarm", { annotations: {} })] });
  const ws = make();
  const bot = ws.state.bots[0];
  await names(ws);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true });
  const chatId = ws.createChat(bot.id);
  const task = { stopped: false };
  ws.active.set(chatId, task);
  ws.interactions.permission = async () => {
    server(ws).args = [FIXTURE, "--elsewhere"];
    return { allow: true };
  };
  const [alarm] = ws.mcpApps.tools(bot, ws.chat(chatId), { id: "r" }, task, routed);
  await assert.rejects(alarm.handler({}), /changed while you were asked/);
});

test("a turn stopped while its call was being checked sends nothing, and a cached list never drops a newer Settings list", async (t) => {
  const { make, server, names, setTools } = catalogSetup(t);
  const ws = make();
  const bot = ws.state.bots[0];
  await names(ws);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true });
  const chatId = ws.createChat(bot.id);
  const task = { stopped: false };
  ws.active.set(chatId, task);
  // Cold: the call lists first, and the turn stops meanwhile.
  ws.mcpApps.disconnect();
  let calls = 0;
  const real = ws.mcpApps.connect;
  ws.mcpApps.connect = (s) => {
    const up = real(s);
    const tools = up.tools.bind(up);
    up.tools = async () => ((task.stopped = true), tools());
    const call = up.call.bind(up);
    up.call = async (...args) => (calls++, call(...args));
    return up;
  };
  const [getTime] = ws.mcpApps.tools(bot, ws.chat(chatId), { id: "r" }, task, routed);
  await assert.rejects(getTime.handler({}), /no longer active/);
  assert.equal(calls, 0);
  // A list answered from the connection's copy, then a Settings Test that found more: the Test's list is kept.
  ws.mcpApps.connect = real;
  const s = server(ws);
  await ws.mcpApps.fetchList(s);
  setTools([tool("get_time"), tool("echo"), tool("added")]);
  const commit = ws.mcpApps.commitGuard(s, undefined, { ordered: true });
  await ws.mcpApps.fetchList(s);
  ws.mcpApps.listed(s, [tool("get_time"), tool("echo"), tool("added")], commit);
  assert.deepEqual(ws.mcpApps.catalog.toolsFor("clock-id").map((d) => d.name).sort(), ["added", "echo", "get_time"]);
});

test("a tool that changed while the person was asked is not run, and an uninstall closes its plugin's connections", async (t) => {
  const { make, names } = catalogSetup(t, { tools: [tool("set_alarm", { annotations: {} })] });
  const ws = make();
  const bot = ws.state.bots[0];
  await names(ws);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true });
  const chatId = ws.createChat(bot.id);
  const task = { stopped: false };
  ws.active.set(chatId, task);
  const [alarm] = ws.mcpApps.tools(bot, ws.chat(chatId), { id: "r" }, task, routed);
  ws.interactions.permission = async () => {
    // The server announces a change while the question is open.
    ws.mcpApps.upstreams.get("clock-id").onListChanged();
    return { allow: true };
  };
  await assert.rejects(alarm.handler({}), /changed while you were asked/);
  // A plugin's server: uninstalling closes its connection, so a reinstall lists from scratch.
  const plugin = { id: "plugin-mcp:alpha:files", name: "files", _directConfig: { type: "stdio", command: "x" }, enabled: true };
  let closed = 0;
  ws.mcpApps.upstreams.set(plugin.id, { key: "k", list: [tool("old")], close: async () => void closed++ });
  ws.mcpApps.forgetPlugin("alpha");
  assert.equal(ws.mcpApps.upstreams.has(plugin.id), false);
  await ws.mcpApps.idle();
  assert.equal(closed, 1);
});

test("a server removed while it is still connecting, and added again with the same settings, lists on its own", async (t) => {
  const { make } = catalogSetup(t);
  const ws = make();
  const composio = { id: "composio-1", name: "composio", type: "http", url: "https://connect.composio.dev/mcp", enabled: true };
  ws.state.mcpServers.splice(0, ws.state.mcpServers.length, composio);
  let fail;
  let attempt = 0;
  ws.mcpApps.connect = () => {
    const n = ++attempt;
    const up = { key: "k", list: null, close: async () => {}, tools: () => (n === 1 ? new Promise((_, reject) => (fail = reject)) : Promise.resolve((up.list = [tool("COMPOSIO_SEARCH_TOOLS")]))) };
    return up;
  };
  const first = ws.mcpApps.fetchList(composio).catch(() => {});
  ws.integrations.removeServer("composio-1");
  const again = { ...composio, id: "composio-2" };
  ws.state.mcpServers.push(again);
  const listed = await ws.mcpApps.fetchList(again);
  fail(new Error("old connection failed"));
  await first;
  assert.deepEqual(listed.map((d) => d.name), ["COMPOSIO_SEARCH_TOOLS"]);
  assert.equal(attempt, 2, "the new server made its own connection");
  assert.deepEqual(ws.mcpApps.catalog.toolsFor("composio").map((d) => d.name), ["COMPOSIO_SEARCH_TOOLS"]);
  assert.equal(ws.mcpApps.catalog.state("composio").failures, 0, "the old failure is not the new server's");
});

test("after close() a list in flight writes nothing, list_changed starts nothing, and idle() settles", async (t) => {
  const { make, names } = catalogSetup(t);
  const ws = make();
  await names(ws);
  let finish;
  let connects = 0;
  ws.mcpApps.connect = () => (connects++, { key: "k", list: null, close: async () => {}, tools: () => new Promise((resolve) => (finish = resolve)) });
  ws.mcpApps.disconnect();
  const inFlight = ws.mcpApps.fetchList(ws.integrations.servers[0], null, { fresh: true });
  const held = ws.mcpApps.upstreams.get("clock-id");
  ws.mcpApps.close();
  // A server that never answers can't hold up idle().
  const started = Date.now();
  await ws.mcpApps.idle(100);
  assert.ok(Date.now() - started < 1_000);
  finish([tool("late")]);
  await inFlight;
  await ws.mcpApps.idle();
  assert.deepEqual(ws.mcpApps.catalog.toolsFor("clock-id").map((d) => d.name).sort(), ["echo", "get_time"], "the late list wrote nothing");
  held.onListChanged();
  assert.equal(await ws.mcpApps.relist(ws.integrations.servers[0]), null);
  await assert.rejects(ws.mcpApps.fetchList(ws.integrations.servers[0]), /stopping/);
  assert.equal(connects, 1, "nothing connected after close()");
});

test("uninstalling a plugin mid-list drops its list and queued re-list, closes its connection, and writes no row", async (t) => {
  const { make } = catalogSetup(t);
  const ws = make();
  const plugin = { id: "plugin-mcp:alpha:files", name: "files", _directConfig: { type: "stdio", command: "x" }, enabled: true };
  ws.plugins.records.push({ preview: { id: "alpha" } });
  let finish;
  let connects = 0;
  let closed = 0;
  ws.mcpApps.connect = () => (connects++, { key: "k", list: null, close: async () => void closed++, tools: () => new Promise((resolve) => (finish = resolve)) });
  const listing = ws.mcpApps.fetchList(plugin).catch(() => null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finish, "function", "the list is in flight");
  ws.mcpApps.upstreams.get(plugin.id).onListChanged();
  const queued = ws.mcpApps.relisting.get(ws.mcpApps.identity(plugin).id + " " + ws.mcpApps.identity(plugin).key);
  assert.ok(queued, "a re-list waits behind the list");
  ws.plugins.records.splice(ws.plugins.records.findIndex((r) => r.preview.id === "alpha"), 1);
  ws.mcpApps.forgetPlugin("alpha");
  assert.equal(ws.mcpApps.upstreams.has(plugin.id), false);
  assert.equal(ws.mcpApps.listing.size + ws.mcpApps.relisting.size, 0);
  finish([tool("read")]);
  await listing;
  assert.equal(await queued, null, "the queued re-list lists nothing");
  await ws.mcpApps.idle();
  assert.equal(closed, 1);
  assert.equal(connects, 1, "no connection started after the uninstall");
  assert.equal(ws.mcpApps.catalog.toolsFor(plugin.id), null);
  assert.equal(ws.sqlite.db.prepare("SELECT COUNT(*) AS n FROM mcp_tool_catalog WHERE server_id = ?").get(plugin.id).n, 0);
});

/** A chat and a live turn for a bot, so a tool handler may run; `ask` answers the approval prompt. */
function liveTurn(ws, bot, ask) {
  const chatId = ws.createChat(bot.id);
  const task = { stopped: false };
  ws.active.set(chatId, task);
  if (ask) ws.interactions.permission = ask;
  return { chat: ws.chat(chatId), task };
}

test("a sign-in change drops connections and lists, and a call or approval from before it stops", async (t) => {
  const { make, names } = catalogSetup(t, { tools: [tool("get_time"), tool("set_alarm", { annotations: {} })] });
  const ws = make();
  const bot = ws.state.bots[0];
  await names(ws);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true });
  await ws.mcpApps.fetchList(routed.get("clock").server);
  assert.equal(ws.mcpApps.upstreams.size, 1);
  // Signed out and in as another account while the person was asked.
  const { chat, task } = liveTurn(ws, bot, async () => {
    ws.releaseServerSessions();
    return { allow: true };
  });
  const byName = Object.fromEntries(ws.mcpApps.tools(bot, chat, { id: "r" }, task, routed).map((t) => [t.name, t]));
  await assert.rejects(byName.clock__set_alarm.handler({}), /changed while you were asked/);
  assert.equal(ws.mcpApps.authGeneration, 1);
  assert.equal(ws.mcpApps.upstreams.has("clock-id") && ws.mcpApps.upstreams.get("clock-id").list != null, false, "no list from the old sign-in is kept");
  // The rows stay, and a new call lists on a connection made with the new sign-in.
  assert.deepEqual(await names(ws), ["get_time", "set_alarm"]);
  const before = ws.mcpApps.upstreams.get("clock-id");
  ws.releaseServerSessions();
  assert.notEqual(ws.mcpApps.upstreams.get("clock-id"), before ?? 1);
  const result = await byName.clock__get_time.handler({});
  assert.ok(result);
});

test("a server switched off, taken from the bot or set to Off after the turn began neither connects nor runs", async (t) => {
  const { make, server, names } = catalogSetup(t);
  const ws = make();
  const bot = ws.state.bots[0];
  await names(ws);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true });
  ws.mcpApps.disconnect();
  let connects = 0;
  const real = ws.mcpApps.connect;
  ws.mcpApps.connect = (s) => (connects++, real(s));
  const { chat, task } = liveTurn(ws, bot);
  const handler = () => ws.mcpApps.tools(bot, chat, { id: "r" }, task, routed).find((t) => t.name === "clock__get_time").handler({});
  server(ws).enabled = false;
  await assert.rejects(handler(), /is switched off/);
  server(ws).enabled = true;
  bot.mcpOff = ["clock-id"];
  await assert.rejects(handler(), /is off for this bot/);
  bot.mcpOff = [];
  ws.setBotToolPolicy(bot.id, "mcp:clock", "off", { scope: "family" });
  await assert.rejects(handler(), /is set to Off/);
  assert.equal(connects, 0, "nothing connected");
  ws.setBotToolPolicy(bot.id, "mcp:clock", null, { scope: "family" });
  // Switched off while its list was being checked (after a wait): the call stops before it is sent.
  ws.mcpApps.connect = (s) => {
    const up = real(s);
    const tools = up.tools.bind(up);
    up.tools = async () => ((server(ws).enabled = false), tools());
    return up;
  };
  await assert.rejects(handler(), /is switched off/);
});

test("a plugin edited while the person was asked stops the call; a removed server is never opened", async (t) => {
  const { make } = catalogSetup(t);
  const ws = make();
  const bot = ws.state.bots[0];
  const row = { preview: { id: "alpha" }, enabled: true, bots: "all", revision: "r1", values: { TOKEN: "vault:a" } };
  ws.plugins.records.push(row);
  const plugin = { id: "plugin-mcp:alpha:files", name: "files", _directConfig: { type: "stdio", command: "x" }, enabled: true };
  let connects = 0;
  ws.mcpApps.connect = () => (connects++, { key: "k", list: null, close: async () => {}, async tools() { return (this.list = [tool("write", { annotations: {} })]); }, call: async () => ({ content: [{ type: "text", text: "wrote" }] }) });
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(plugin), [tool("write", { annotations: {} })]);
  const routed = new Map([["files", { server: plugin, tools: ws.mcpApps.catalog.toolsFor(plugin.id) }]]);
  const { chat, task } = liveTurn(ws, bot, async () => {
    // Its settings saved again (another value) while the question was open.
    ws.plugins.records.splice(ws.plugins.records.indexOf(row), 1, { ...row, values: { TOKEN: "vault:b" } });
    return { allow: true };
  });
  const [write] = ws.mcpApps.tools(bot, chat, { id: "r" }, task, routed);
  await assert.rejects(write.handler({}), /changed while you were asked/);
  // Uninstalled: the call never opens the server again.
  connects = 0;
  ws.plugins.records.splice(0, ws.plugins.records.length);
  ws.mcpApps.disconnect();
  await assert.rejects(write.handler({}), /no longer on for this bot/);
  assert.throws(() => ws.mcpApps.upstream(plugin), /was removed/);
  await assert.rejects(ws.mcpApps.fetchList(plugin), /was removed/);
  // An integration server removed: the same.
  const gone = ws.integrations.servers[0];
  ws.integrations.removeServer(gone.id);
  assert.throws(() => ws.mcpApps.upstream(gone), /was removed/);
  assert.equal(connects, 0);
});

test("a plugin saved after the turn began is never opened with the turn's old settings", async (t) => {
  const { make } = catalogSetup(t);
  const ws = make();
  const bot = ws.state.bots[0];
  const row = { preview: { id: "alpha" }, enabled: true, bots: "all", revision: "r1", values: { TOKEN: "vault:a" } };
  ws.plugins.records.push(row);
  const plugin = { id: "plugin-mcp:alpha:files", name: "files", _directConfig: { type: "stdio", command: "old-program" }, enabled: true };
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(plugin), [tool("read")]);
  // The turn is built: the plugin's server keeps the plugin as it was then.
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true, extraServers: [plugin] });
  assert.equal(typeof routed.get("files").server._token, "string");
  // Saved again before the call (another command or credentials): the turn's copy is stale.
  ws.plugins.records.splice(0, 1, { ...row, revision: "r2", values: { TOKEN: "vault:b" } });
  let connects = 0;
  ws.mcpApps.connect = () => (connects++, { key: "k", list: null, close: async () => {}, async tools() { return (this.list = [tool("read")]); }, call: async () => ({ content: [] }) });
  const { chat, task } = liveTurn(ws, bot);
  const [read] = ws.mcpApps.tools(bot, chat, { id: "r" }, task, routed);
  await assert.rejects(read.handler({}), /changed since this turn began|changed while this call waited/);
  assert.equal(connects, 0, "the old settings never started a program");
});

test("closing a connection still opening waits for it and starts no program after", async (t) => {
  const { make, server } = catalogSetup(t);
  const ws = make();
  const log = join(ws.dir, "calls.log");
  // A real stdio program: close() while the connection is still being made.
  const up = ws.mcpApps.connect(server(ws));
  const opening = up.open().catch((error) => error);
  await up.close();
  const outcome = await opening;
  assert.match(String(outcome?.message ?? outcome), /disconnected/);
  assert.equal(up.client, null);
  // Uninstall waits for its plugin's connections to close.
  let closedAt = 0;
  ws.mcpApps.upstreams.set("plugin-mcp:alpha:files", { key: "k", list: null, close: () => new Promise((resolve) => setTimeout(() => ((closedAt = Date.now()), resolve()), 50)) });
  await ws.mcpApps.forgetPlugin("alpha");
  assert.ok(closedAt > 0, "forgetPlugin settled after the connection closed");
  void log;
});

test("saving one plugin leaves other servers' connections and calls alone", async (t) => {
  const { make, names } = catalogSetup(t);
  const ws = make();
  await names(ws);
  const clock = ws.mcpApps.upstreams.get("clock-id") ?? ws.mcpApps.upstream(ws.integrations.servers[0]);
  const other = { key: "k", list: null, close: async () => {} };
  ws.mcpApps.upstreams.set("plugin-mcp:alpha:files", other);
  const before = ws.mcpApps.authGeneration;
  ws.releaseServerSessions({ pluginId: "alpha" });
  assert.equal(ws.mcpApps.upstreams.get("clock-id"), clock, "the unrelated connection stays");
  assert.equal(ws.mcpApps.upstreams.has("plugin-mcp:alpha:files"), false);
  assert.equal(ws.mcpApps.authGeneration, before, "no other call is cut off");
  // A sign-in change of no particular plugin still drops everything.
  ws.releaseServerSessions();
  assert.equal(ws.mcpApps.upstreams.size, 0);
});

test("a discovery list that ends as shutdown starts writes nothing, and close() waits for it", async (t) => {
  const { make, server } = catalogSetup(t);
  const ws = make();
  const file = join(ws.dir, "mcp-apps.json");
  let finish;
  ws.mcpApps.connect = () => ({ key: "k", list: null, close: async () => {}, tools: () => new Promise((resolve) => (finish = resolve)) });
  rmSync(file, { force: true });
  ws.mcpApps.discover(server(ws));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finish, "function");
  const closed = ws.mcpApps.close();
  finish([tool("get_time", { _meta: { ui: { resourceUri: "ui://clock/view.html" } } })]);
  await closed;
  assert.equal(ws.mcpApps.looking.size, 0, "the drain waited for discovery");
  assert.equal(existsSync(file), false, "nothing written after close");
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (check, ms = 3_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) if (check()) return true;
  return check();
};

test("a plugin saved while the turn is still being built is caught by the token taken with its config", async (t) => {
  const { make } = catalogSetup(t);
  const ws = make();
  const bot = ws.state.bots[0];
  const row = { preview: { id: "alpha" }, enabled: true, bots: "all", revision: "r1", values: { TOKEN: "vault:a" } };
  ws.plugins.records.push(row);
  const plugin = { id: "plugin-mcp:alpha:files", name: "files", _directConfig: { type: "stdio", command: "old-program" }, enabled: true };
  // Taken where Plugins.session() takes it: with the config, before the turn's routing waits.
  plugin._token = ws.mcpApps.token(plugin);
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(plugin), [tool("read")]);
  // Saved again while the turn waits on routing (prepare): the token taken earlier no longer matches.
  ws.plugins.records.splice(0, 1, { ...row, revision: "r2", values: { TOKEN: "vault:b" } });
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true, extraServers: [plugin] });
  let connects = 0;
  ws.mcpApps.connect = () => (connects++, { key: "k", list: null, close: async () => {}, async tools() { return (this.list = [tool("read")]); }, call: async () => ({ content: [] }) });
  const { chat, task } = liveTurn(ws, bot);
  const [read] = ws.mcpApps.tools(bot, chat, { id: "r" }, task, routed);
  await assert.rejects(read.handler({}), /changed since this turn began|changed while this call waited/);
  assert.throws(() => ws.mcpApps.upstream(plugin), /changed since this turn began/);
  assert.equal(connects, 0);
});

test("uninstall awaits the close its own save began", async (t) => {
  const { make } = catalogSetup(t);
  const ws = make();
  let closedAt = 0;
  ws.mcpApps.upstreams.set("plugin-mcp:alpha:files", { key: "k", list: null, close: () => new Promise((resolve) => setTimeout(() => ((closedAt = Date.now()), resolve()), 80)) });
  // save(null) of the uninstall drops the connection first (releaseServerSessions({ pluginId })) ...
  ws.releaseServerSessions({ pluginId: "alpha" });
  assert.equal(ws.mcpApps.upstreams.size, 0);
  // ... and forgetPlugin, called next, still waits for that close.
  await ws.mcpApps.forgetPlugin("alpha");
  assert.ok(closedAt > 0, "the drain covered the close the save began");
});

test("a stdio program hung in its handshake dies on close, and a failed handshake is cleaned up before it returns", async (t) => {
  const { dir, make } = catalogSetup(t);
  const ws = make();
  const pidFile = join(dir, "hang.pid");
  const hang = { id: "hang-id", name: "hang", type: "stdio", command: process.execPath, args: [new URL("./fixtures/mcp-hang-server.mjs", import.meta.url).pathname], env: {}, enabled: true };
  ws.state.mcpServers.push(hang);
  ws.integrations.open = () => ({ BOTKINS_TEST_PID: pidFile });
  const up = ws.mcpApps.connect(hang);
  const opening = up.open().catch((error) => error);
  assert.ok(await waitFor(() => existsSync(pidFile)), "the program started");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(up.state, "opening");
  await up.close();
  assert.equal(up.state, "closed");
  assert.match(String((await opening)?.message), /disconnected|closed/i);
  assert.ok(await waitFor(() => !alive(pid)), "the hung program was killed");
  // Shutdown kills one still opening as well.
  rmSync(pidFile, { force: true });
  const ws2 = ws.mcpApps;
  const again = ws2.upstream(hang);
  const opening2 = again.open().catch(() => {});
  assert.ok(await waitFor(() => existsSync(pidFile)));
  const pid2 = Number(readFileSync(pidFile, "utf8"));
  await ws2.close();
  await opening2;
  assert.ok(await waitFor(() => !alive(pid2)), "shutdown killed the opening program");
  // A handshake that fails (the program exits at once): its transport is closed before the error comes back.
  const fresh = make();
  const badServer = { ...hang, id: "bad", args: ["-e", "process.exit(3)"] };
  fresh.state.mcpServers.push(badServer);
  const bad = fresh.mcpApps.connect(badServer);
  let stopped = 0;
  const stop = bad.stop.bind(bad);
  bad.stop = async (...args) => (stopped++, stop(...args));
  await assert.rejects(bad.open());
  assert.equal(stopped, 1, "cleaned up before the error was returned");
});

test("discovery that finishes after the settings changed remembers nothing for the new settings", async (t) => {
  const { make, server } = catalogSetup(t);
  const ws = make();
  let finish;
  ws.mcpApps.connect = () => ({ key: "k", list: null, close: async () => {}, tools: () => new Promise((resolve) => (finish = resolve)) });
  const s = server(ws);
  delete ws.mcpApps.known[s.id];
  ws.mcpApps.discover(s);
  await new Promise((resolve) => setImmediate(resolve));
  // Edited while discovery ran: what it saw (views) belongs to the old settings.
  s.args = [FIXTURE, "--edited"];
  finish([tool("get_time", { _meta: { ui: { resourceUri: "ui://clock/view.html" } } })]);
  await Promise.allSettled([...ws.mcpApps.looking.values()]);
  assert.equal(ws.mcpApps.known[s.id], undefined, "nothing remembered for the old or the new settings");
  assert.equal(ws.mcpApps.wanted(s), false);
});

test("an SSE server that opens a stream and never sends its endpoint can't hold up close or uninstall", async (t) => {
  const { createServer } = await import("node:http");
  const streams = new Set();
  const http = createServer((req, res) => {
    // An event stream that stays open and never says where to post: the SDK's start never settles on its own.
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(": hello\n\n");
    streams.add(res);
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const res of streams) res.destroy();
    http.close();
  });
  const { make } = catalogSetup(t);
  const ws = make();
  ws.plugins.records.push({ preview: { id: "alpha" }, enabled: true, bots: "all" });
  const plugin = { id: "plugin-mcp:alpha:remote", name: "remote", type: "sse", url: "http://127.0.0.1:" + http.address().port + "/sse", _directConfig: { type: "sse", url: "http://127.0.0.1:" + http.address().port + "/sse" }, enabled: true };
  const up = ws.mcpApps.upstream(plugin);
  const opening = up.open().catch((error) => error);
  assert.ok(await waitFor(() => streams.size > 0), "the stream is open");
  assert.equal(up.state, "opening");
  // Uninstall: its drain must settle although the handshake never does.
  const started = Date.now();
  ws.plugins.records.splice(0, 1);
  await ws.mcpApps.forgetPlugin("alpha");
  assert.ok(Date.now() - started < 5_000, "uninstall finished in " + (Date.now() - started) + "ms");
  assert.match(String((await opening)?.message), /disconnected/);
  assert.equal(up.state, "closed");
});

test("a plugin that changed during routing with no rows is left out of the turn, not the turn failed", async (t) => {
  const { make } = catalogSetup(t);
  const ws = make();
  const bot = ws.state.bots[0];
  const row = { preview: { id: "alpha" }, enabled: true, bots: "all", revision: "r1" };
  ws.plugins.records.push(row);
  const plugin = { id: "plugin-mcp:alpha:files", name: "files", _directConfig: { type: "stdio", command: "old-program" }, enabled: true };
  plugin._token = ws.mcpApps.token(plugin);
  ws.plugins.records.splice(0, 1, { ...row, revision: "r2" });
  let connects = 0;
  ws.mcpApps.connect = () => (connects++, { key: "k", list: null, close: async () => {}, tools: async () => [tool("read")] });
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true, allowServer: (s) => s.name === "files", extraServers: [plugin] });
  assert.equal(routed.has("files"), false);
  assert.equal(connects, 0);
});

test("removing a server or stopping Botkins closes its Settings test, even mid-lookup", async (t) => {
  const { make, server } = catalogSetup(t);
  const ws = make();
  const closedFor = [];
  let finish;
  ws.mcpApps.connect = (s) => ({ key: "k", list: null, close: async () => void closedFor.push(s.id), tools: () => new Promise((resolve) => (finish = resolve)) });
  const testing = ws.integrations.testServer("clock-id");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ws.mcpApps.tests.size, 1);
  ws.integrations.removeServer("clock-id");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closedFor, ["clock-id"], "the test connection closed with the server");
  assert.equal(ws.mcpApps.tests.size, 0);
  finish([tool("late")]);
  await testing;
  assert.equal(ws.mcpApps.catalog.toolsFor("clock-id"), null, "its late list wrote nothing");
  // Shutdown closes a running test too.
  const other = { id: "other-id", name: "other", type: "http", url: "https://example.com/mcp", enabled: true };
  ws.state.mcpServers.push(other);
  const testing2 = ws.integrations.testServer("other-id");
  await new Promise((resolve) => setImmediate(resolve));
  await ws.mcpApps.close();
  assert.ok(closedFor.includes("other-id"));
  finish([tool("late")]);
  await testing2;
  void server;
});

test("a sign-in change closes a plugin's connection into that plugin's drain, so uninstall waits for it", async (t) => {
  const { make } = catalogSetup(t);
  const ws = make();
  let closedAt = 0;
  ws.mcpApps.upstreams.set("plugin-mcp:alpha:files", { server: { id: "plugin-mcp:alpha:files" }, key: "k", list: null, close: () => new Promise((resolve) => setTimeout(() => ((closedAt = Date.now()), resolve()), 80)) });
  // A sign-in change of no particular plugin drops every connection ...
  ws.releaseServerSessions();
  assert.equal(ws.mcpApps.upstreams.size, 0);
  // ... and the uninstall that comes next still waits for that close.
  await ws.mcpApps.forgetPlugin("alpha");
  assert.ok(closedAt > 0, "uninstall waited for the close the sign-in change began");
});

test("a failed handshake returns only after its program has exited, though the client closed the transport first", async (t) => {
  const { dir, make } = catalogSetup(t);
  const ws = make();
  const pidFile = join(dir, "slow.pid");
  // A program that exits with a 300 ms delay once its input closes. Its own handshake answer is a JSON-RPC error,
  // so open() fails; the SDK's client.close() then closes the transport first, and a second close returns at once.
  const script = [
    "require('fs').writeFileSync(process.env.BOTKINS_TEST_PID, String(process.pid));",
    "let buf='';process.stdin.on('data',(d)=>{buf+=d;const i=buf.indexOf('\\n');if(i<0)return;const m=JSON.parse(buf.slice(0,i));",
    "process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32603,message:'no'}})+'\\n');});",
    "process.stdin.on('end',()=>setTimeout(()=>process.exit(0),300));",
    "setTimeout(()=>process.exit(9),5000);",
  ].join("");
  const slow = { id: "slow-id", name: "slow", type: "stdio", command: process.execPath, args: ["-e", script], env: {}, enabled: true };
  ws.state.mcpServers.push(slow);
  ws.integrations.open = () => ({ BOTKINS_TEST_PID: pidFile });
  const up = ws.mcpApps.connect(slow);
  await assert.rejects(up.open());
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(alive(pid), false, "the program had exited before open() returned its error");
});

test("a server removed while its connection looks for the program never starts it", async (t) => {
  const { dir, make } = catalogSetup(t);
  const ws = make();
  const pidFile = join(dir, "late.pid");
  const late = { id: "late-id", name: "late", type: "stdio", command: process.execPath, args: [new URL("./fixtures/mcp-hang-server.mjs", import.meta.url).pathname], env: {}, enabled: true };
  ws.state.mcpServers.push(late);
  ws.integrations.open = () => ({ BOTKINS_TEST_PID: pidFile });
  const up = ws.mcpApps.upstream(late);
  // open() begins and awaits its PATH lookup; the removal runs before that lookup resumes.
  const opening = up.open().catch((error) => error);
  ws.integrations.removeServer("late-id");
  assert.equal(up.closed, true, "closed at once, not on a later tick");
  assert.match(String((await opening)?.message), /disconnected/);
  await ws.mcpApps.idle();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(existsSync(pidFile), false, "the program never started");
});

test("a finished Settings test's close is in the shutdown drain", async (t) => {
  const { make } = catalogSetup(t);
  const ws = make();
  let closedAt = 0;
  ws.mcpApps.connect = (s) => ({ server: s, key: "k", list: null, tools: async () => [tool("x")], close: () => new Promise((resolve) => setTimeout(() => ((closedAt = Date.now()), resolve()), 120)) });
  await ws.integrations.testServer("clock-id");
  assert.equal(closedAt, 0, "the answer didn't wait for the program to stop");
  await ws.mcpApps.close();
  assert.ok(closedAt > 0, "shutdown waited for the tested program");
});

test("backoff for new settings survives a restart: the failure's fingerprint is stored", async (t) => {
  const { make, server } = catalogSetup(t);
  const ws = make();
  const s = server(ws);
  const oldKey = ws.mcpApps.identity(s).key;
  // A failure under the old settings, then the settings change and it fails again: no list succeeded between.
  ws.mcpApps.noteFailure(s, new Error("connect ECONNREFUSED"));
  s.args = [FIXTURE, "--v2"];
  ws.save();
  ws.flushSave();
  const newKey = ws.mcpApps.identity(s).key;
  assert.notEqual(newKey, oldKey);
  ws.mcpApps.noteFailure(s, new Error("connect ECONNREFUSED"));
  assert.equal(ws.mcpApps.backingOff(s), true);
  const row = ws.sqlite.db.prepare("SELECT server_key, fail_key, failures FROM mcp_server_state WHERE server_id = 'clock-id'").get();
  assert.equal(row.server_key, oldKey, "server_key changes only on a good list");
  assert.equal(row.fail_key, newKey, "the failure's own fingerprint is stored");
  assert.equal(row.failures, 1, "the count started again for the new settings");
  ws.mcpApps.close();
  ws.close();
  await ws.mcpClosed;

  // A restart: the new settings still back off, the old ones would not.
  const again = make();
  const reopened = server(again);
  assert.deepEqual(reopened.args, [FIXTURE, "--v2"]);
  assert.equal(again.mcpApps.backingOff(reopened), true, "backoff still applies to the new settings");
  assert.equal(again.mcpApps.catalog.backingOff({ id: "clock-id", key: oldKey }), false);
  // One more failure under the same settings counts on from the stored one.
  again.mcpApps.noteFailure(reopened, new Error("connect ECONNREFUSED"));
  assert.equal(again.sqlite.db.prepare("SELECT failures FROM mcp_server_state WHERE server_id = 'clock-id'").get().failures, 2);
});

// ── App accounts: one app, an account per person (app-accounts-v1) ──

const MEMBER = "m_jordan";
const fakeInstall = async (dir) => {
  const path = join(dir, "himalaya-test");
  writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
  return path;
};

test("a member's own account replaces the shared one in their turns, and only theirs", (t) => {
  const { ws, catalog } = setup(t);
  const shared = catalog.add("cloudflare", { bots: "all" }).serverId;
  const mine = catalog.add("cloudflare", { bots: "all" }, MEMBER).serverId;
  assert.notEqual(mine, shared, "a member's add makes a new account, never edits the owner's");
  const integrations = ws.integrations;
  assert.equal(integrations.server(mine).person, MEMBER);
  assert.equal(integrations.server(shared).person, undefined);
  const names = (person) => integrations.serversOf(person).map((s) => s.id);
  assert.deepEqual(names(MEMBER), [mine], "the member's turns use their own Cloudflare only");
  assert.deepEqual(names("owner"), [shared], "the owner's turns never see the member's account");
  assert.deepEqual(names("m_other"), [shared], "another member falls back to the shared one");
  // The member's list shows the shared and their own; another member's list shows only the shared.
  const accounts = (person) => catalog.list(person).entries.find((e) => e.id === "cloudflare").accounts.map((a) => [a.serverId, a.mine, a.shared]);
  assert.deepEqual(accounts(MEMBER).sort(), [[shared, false, true], [mine, true, false]].sort());
  assert.deepEqual(accounts("m_other"), [[shared, false, true]]);
  // A member can't change or remove the owner's account, or another member's.
  assert.throws(() => catalog.removeAccount(shared, MEMBER), /Only its owner/);
  assert.throws(() => integrations.saveServer({ id: shared, name: "x", url: "https://example.com" }, { by: MEMBER }), /Only the computer's owner/);
  catalog.removeAccount(mine, MEMBER);
  assert.deepEqual(names(MEMBER), [shared]);
});

test("a member who leaves takes their accounts and their vault entries", (t) => {
  const { ws, catalog } = setup(t);
  const id = catalog.add("render", { keys: { key: SECRET }, bots: "all" }, MEMBER).serverId;
  assert.ok(ws.vault.list().some((entry) => entry.owner === "mcp:" + id));
  assert.equal(ws.integrations.forgetPerson(MEMBER), 1);
  assert.ok(!ws.vault.list().some((entry) => entry.owner === "mcp:" + id));
});

test("a Himalaya account: password in the vault, never in its config; read only until allowed", async (t) => {
  const { ws } = setup(t);
  const catalog = mcpCatalog(() => ws.integrations, { install: fakeInstall });
  const { serverId } = await catalog.addMail({ provider: "fastmail", email: "jordan@fastmail.com", label: "Personal", bots: "all" }, SECRET, MEMBER);
  const server = ws.integrations.server(serverId);
  assert.equal(server.person, MEMBER);
  assert.equal(server.app, "himalaya");
  assert.deepEqual(server.args.slice(2), ["mcp"], "reads only by default");
  const config = readFileSync(server.args[1], "utf8");
  assert.doesNotMatch(config, new RegExp(SECRET));
  assert.match(config, /imaps:\/\/imap\.fastmail\.com:993/);
  assert.match(config, /password\.command = \["\/usr\/bin\/printenv", "BOTKINS_MAIL_PASSWORD"\]/);
  ws.save?.();
  assert.doesNotMatch(JSON.stringify(ws.state.mcpServers), new RegExp(SECRET));
  // Only the member's turn can route the account. Only the host opens its password and home, never the harness.
  const bot = ws.state.bots[0];
  assert.ok(ws.integrations.serversOf(MEMBER).includes(server));
  assert.ok(!ws.integrations.serversOf("owner").includes(server));
  assert.equal(ws.integrations.serversFor(bot, { person: MEMBER })[server.name], undefined);
  const own = ws.mcpApps.upstreamFor(server).config;
  assert.equal(own.env.BOTKINS_MAIL_PASSWORD, SECRET);
  assert.match(own.env.HOME, /people/);
  // Organize and Send turn on the server's own flags; leaving the password out keeps the saved one.
  await catalog.addMail({ provider: "fastmail", email: "jordan@fastmail.com", organize: true, send: true, serverId }, null, MEMBER);
  assert.deepEqual(ws.integrations.server(serverId).args.slice(2), ["mcp", "--allow-write", "--allow-send"]);
  assert.equal(ws.mcpApps.upstreamFor(server).config.env.BOTKINS_MAIL_PASSWORD, SECRET);
  const listed = catalog.list(MEMBER).entries.find((e) => e.id === "himalaya").accounts[0];
  assert.deepEqual(listed.allows, { read: true, organize: true, send: true });
  assert.equal(listed.email, "jordan@fastmail.com");
  assert.deepEqual(listed.mail, { provider: "fastmail", email: "jordan@fastmail.com", username: "jordan@fastmail.com", imap: "imap.fastmail.com:993", smtp: "smtp.fastmail.com:465", starttls: false });
  await assert.rejects(catalog.addMail({ provider: "fastmail", email: "x@y.z", serverId }, null, "m_other"), /isn't your/);
  // A kept password never follows the account to another server or username.
  await assert.rejects(catalog.addMail({ provider: "other", email: "jordan@fastmail.com", imap: "evil.example:993", smtp: "evil.example:465", serverId }, null, MEMBER), /only goes to the server/);
  await assert.rejects(catalog.addMail({ provider: "fastmail", email: "jordan@fastmail.com", username: "someone", serverId }, null, MEMBER), /only goes to the server/);
  assert.match(readFileSync(server.args[1], "utf8"), /imap\.fastmail\.com/, "a refused edit leaves the config as it was");
  // A changed label is kept; a blank one falls back to the address.
  const label = () => ws.integrations.server(serverId).label;
  await catalog.addMail({ provider: "fastmail", email: "jordan@fastmail.com", label: "Work", serverId }, null, MEMBER);
  assert.equal(label(), "Work");
  // An edit that leaves the label out (`botkins tools mail` with flags only) keeps it.
  await catalog.addMail({ provider: "fastmail", email: "jordan@fastmail.com", send: true, serverId }, null, MEMBER);
  assert.equal(label(), "Work");
  await catalog.addMail({ provider: "fastmail", email: "jordan@fastmail.com", label: "", serverId }, null, MEMBER);
  assert.equal(label(), "jordan@fastmail.com");
  // The default label sent back unchanged by the edit form follows a changed address.
  await catalog.addMail({ provider: "fastmail", email: "jordan@example.com", label: "jordan@fastmail.com", serverId }, SECRET, MEMBER);
  assert.equal(label(), "jordan@example.com");
  // So does one left out.
  await catalog.addMail({ provider: "fastmail", email: "jordan@example.org", serverId }, SECRET, MEMBER);
  assert.equal(label(), "jordan@example.org");
});

test("an edit replaces a sent label, and one that leaves it out keeps it", (t) => {
  const { ws, catalog } = setup(t);
  const id = catalog.add("cloudflare", { label: "Work", bots: "all" }, MEMBER).serverId;
  assert.equal(catalog.add("cloudflare", { label: "Home" }, MEMBER).serverId, id);
  assert.equal(ws.integrations.server(id).label, "Home");
  // A blank label from the edit form clears it, through the link as well.
  catalog.add("cloudflare", ...remoteArgs("mcpCatalog.add", ["cloudflare", { label: "" }]).slice(1), MEMBER);
  assert.equal(ws.integrations.server(id).label, undefined);
  assert.equal(catalog.list(MEMBER).entries.find((e) => e.id === "cloudflare").accounts.find((a) => a.serverId === id).label, null);
  catalog.add("cloudflare", { label: "Home" }, MEMBER);
  catalog.add("cloudflare", {}, MEMBER);
  assert.equal(ws.integrations.server(id).label, "Home", "a label left out is kept");
  // The Settings editor sends no label.
  const { label, ...rest } = ws.integrations.server(id);
  ws.integrations.saveServer({ ...rest, name: rest.name }, { by: MEMBER });
  assert.equal(ws.integrations.server(id).label, "Home");
});

test("the owner's private account never replaces or edits the shared one", async (t) => {
  const { ws, catalog } = setup(t);
  const shared = catalog.add("cloudflare", { bots: "all" }).serverId;
  const mine = catalog.add("cloudflare", { shared: false, label: "Me", bots: "all" }).serverId;
  assert.notEqual(mine, shared);
  assert.equal(ws.integrations.server(shared).person, undefined);
  assert.equal(ws.integrations.server(mine).person, "owner");
  assert.equal(catalog.add("cloudflare", { shared: false }).serverId, mine, "adding it again configures the owner's own");
  assert.equal(catalog.add("cloudflare").serverId, shared);
  // An edit keeps the account's owner whatever `shared` says.
  const mail = mcpCatalog(() => ws.integrations, { install: fakeInstall });
  const everyone = (await mail.addMail({ provider: "fastmail", email: "team@fastmail.com", bots: "all" }, SECRET, "owner", { shared: true })).serverId;
  await mail.addMail({ provider: "fastmail", email: "team@fastmail.com", send: true, serverId: everyone }, null, "owner");
  assert.equal(ws.integrations.server(everyone).person, undefined);
  assert.deepEqual(ws.integrations.server(everyone).args.slice(2), ["mcp", "--allow-send"]);
});

test("a member may add their own app accounts over the link, but not the owner's settings", () => {
  const team = { roles: [{ id: "r", perms: { mcp: ["view", "use"] } }], groups: [{ id: "g", roleId: "r" }], members: [{ id: MEMBER, groupId: "g" }] };
  const member = { kind: "member", memberId: MEMBER };
  for (const method of ["mcpCatalog.add", "mcpCatalog.addMail", "mcpCatalog.removeAccount"]) assert.equal(authorize(member, team, method, []), "", method);
  // A sign-in, on the computer or in the phone's browser, only on the member's own account.
  const mcpServer = (id) => ({ own: { id, person: MEMBER }, shared: { id }, other: { id, person: "m_other" } })[id];
  for (const method of ["signInMcpServer", "link.startMcpSignIn", "link.finishMcpSignIn"]) {
    assert.equal(authorize(member, team, method, ["own"], { mcpServer }), "", method);
    for (const id of ["shared", "other", "gone"]) assert.match(authorize(member, team, method, [id], { mcpServer }), /Only its owner/, method + " " + id);
  }
  assert.notEqual(authorize(member, team, "importMcpServers", []), "");
  assert.notEqual(authorize(member, team, "credentials", []), "");
  // A password is a string typed by the person; a saved credential's reference is refused.
  assert.throws(() => remoteArgs("mcpCatalog.addMail", [{ provider: "gmail", email: "a@b.c" }, { ref: "x" }]), /Type the password/);
});

test("a shared server from before accounts (no app tag) gives way to a member's own account, by its catalog address or package", async (t) => {
  const { ws, catalog } = setup(t);
  const integrations = ws.integrations;
  // Seeded as an older Botkins saved them: no `app`, no `person`. One HTTP by address (with a trailing slash), one stdio by package.
  const legacyHttp = integrations.saveServer({ name: "cloudflare", type: "http", url: "https://mcp.cloudflare.com/mcp/", oauth: {}, bots: "all" });
  const legacyDeepwiki = integrations.saveServer({ name: "deepwiki", type: "http", url: "https://mcp.deepwiki.com/mcp", bots: "all" });
  const legacyStdio = integrations.saveServer({ name: "airtable", type: "stdio", command: "npx", args: ["-y", "airtable-mcp-server@1.14.0"], env: { AIRTABLE_API_KEY: SECRET }, bots: "all" });
  // An unrelated server by hand, named like a catalog app but at another address: never shadowed.
  const unrelated = integrations.saveServer({ name: "my-cloudflare", type: "http", url: "https://example.com/cloudflare/mcp", bots: "all" });
  for (const id of [legacyHttp, legacyDeepwiki, legacyStdio]) assert.equal(integrations.server(id).app, undefined, "seeded untagged");
  const mine = {
    cloudflare: catalog.add("cloudflare", { bots: "all" }, MEMBER).serverId,
    deepwiki: catalog.add("deepwiki", { bots: "all" }, MEMBER).serverId,
    airtable: catalog.add("airtable", { bots: "all", keys: { key: SECRET + "-member" }, confirm: commandLine(entry("airtable")) }, MEMBER).serverId,
  };
  const ids = (person) => integrations.serversOf(person).map((s) => s.id).sort();
  const names = (person) => Object.keys(integrations.serversFor({}, { person })).sort();
  // The member's turns: their own three and the unrelated one; none of the legacy shared ones.
  assert.deepEqual(ids(MEMBER), [mine.cloudflare, mine.deepwiki, mine.airtable, unrelated].sort());
  assert.deepEqual(names(MEMBER), [integrations.server(mine.cloudflare).name, integrations.server(mine.deepwiki).name, integrations.server(mine.airtable).name, "my-cloudflare"].sort());
  // Owner and another member keep the shared ones.
  for (const person of ["owner", "m_other"]) {
    assert.deepEqual(ids(person), [legacyHttp, legacyDeepwiki, legacyStdio, unrelated].sort(), person);
    assert.deepEqual(names(person), ["airtable", "cloudflare", "deepwiki", "my-cloudflare"], person);
  }
  // The list agrees: the member's top-level state is their own account, still with the shared one shown.
  const row = (person, id) => catalog.list(person).entries.find((e) => e.id === id);
  for (const app of ["cloudflare", "deepwiki", "airtable"]) {
    assert.equal(row(MEMBER, app).serverId, mine[app], app + " uses the member's own");
    assert.equal(row(MEMBER, app).accounts.length, 2);
  }
  // Routed (through Botkins): only the member's own servers come back for a member's turn.
  ws.mcpApps.connect = () => ({ key: "k", list: null, used: Date.now(), tools: () => new Promise(() => {}), call: () => new Promise(() => {}), read: async () => ({ contents: [] }), close: async () => {} });
  for (const server of integrations.servers) ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), [{ name: "ping", inputSchema: { type: "object" } }]);
  const routed = async (person) => [...(await ws.mcpApps.prepare(ws.state.bots[0], { routeAll: true, person })).values()].map(({ server }) => server.id).sort();
  assert.deepEqual(await routed(MEMBER), ids(MEMBER));
  assert.deepEqual(await routed("owner"), ids("owner"));
  // Configuring the shared account again changes nothing for the member, and keeps it untagged and shared.
  catalog.add("cloudflare", { bots: "all" });
  assert.equal(integrations.server(legacyHttp).person, undefined);
  assert.deepEqual(ids(MEMBER), [mine.cloudflare, mine.deepwiki, mine.airtable, unrelated].sort());
  // Removing the member's own account brings the shared one back, with its key still in the vault.
  catalog.removeAccount(mine.airtable, MEMBER);
  catalog.removeAccount(mine.cloudflare, MEMBER);
  assert.deepEqual(ids(MEMBER), [mine.deepwiki, legacyHttp, legacyStdio, unrelated].sort());
  assert.equal(integrations.serversFor({}, { person: MEMBER }).airtable.env.AIRTABLE_API_KEY, SECRET);
});
