// The direct apps catalog (desktop/mcp-catalog.mjs): the table's shape, and adding, connecting and
// configuring an app against a real workspace with a fake model client and a fake vault-backed store.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli/main.mjs";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { CATALOG, CATEGORIES, commandLine, mcpCatalog, MCP_CATALOG_CAPABILITY, MCP_CATALOG_METHODS, publicEntry } from "../desktop/mcp-catalog.mjs";
import { remoteArgs, REMOTE_METHODS } from "../desktop/link/methods.mjs";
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
    assert.ok(["http", "stdio"].includes(e.transport), e.id + " transport");
    assert.ok(["none", "oauth", "key"].includes(e.auth), e.id + " auth");
    assert.match(e.docs, /^https:\/\//, e.id + " docs");
    assert.ok(e.verdict && e.checked, e.id + " records its check");
    if (e.transport === "http") {
      const url = new URL(e.url);
      // Only an app on this computer is reached without TLS.
      assert.equal(url.protocol === "https:" || (e.local && url.hostname === "127.0.0.1"), true, e.id + " address");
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
  const { serverId, next } = catalog.add("deepwiki");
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
  const { serverId, next } = catalog.add("linear");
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
  const { serverId, next } = catalog.add("render", { keys: { key: SECRET } });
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
  const { serverId } = catalog.add("brave-search", { keys: { key: SECRET }, confirm: line });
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
  assert.equal(await main(["tools", "connect", "brave-search", "--yes", "--secrets", secrets], io), 0);
  assert.match(out, /Brave Search is added and on/);
  assert.doesNotMatch(out + err, new RegExp(SECRET));
  assert.equal(ws.integrations.serversFor({})["brave-search"].env.BRAVE_API_KEY, SECRET);
  // An OAuth app says what to run next; a key app with no terminal and no file says where the key comes from.
  out = err = "";
  assert.equal(await main(["tools", "connect", "linear"], io), 0);
  assert.match(out, /Sign it in next: botkins tools sign-in /);
  out = err = "";
  assert.equal(await main(["tools", "connect", "render"], io), 2);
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
  const { serverId, next } = catalog.add("workiq");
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
