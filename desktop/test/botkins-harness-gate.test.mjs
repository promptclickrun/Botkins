import test from "node:test";
import assert from "node:assert/strict";
import { Interactions } from "../desktop/interactions.mjs";
import { Gate } from "../desktop/providers/botkins/gate.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mcpServers, closeMcp, mcpTransportFactory } from "../desktop/providers/botkins/mcp.mjs";
import { personHome } from "../desktop/person-home.mjs";
import { tempDir } from "./fake-copilot.mjs";
import { DirectMcpOAuth } from "../desktop/providers/shared/direct-mcp-oauth.mjs";
import { pluginAlias } from "../desktop/providers/shared/runtime.mjs";

function fixture(extra = {}, hooks = {}) {
  const cards = [], requests = [];
  const spec = { sessionId: "chat", approval: "ask", tools: [{ name: "wiki_read" }], ...extra, pluginHooks: { handlers: hooks } };
  const interactions = new Interactions({ state: { settings: {} } });
  interactions.request = async (_chat, _task, card) => { cards.push(card); return { action: "deny" }; };
  spec.handlers = { permission(request) { requests.push(request); return interactions.permission(spec, {}, request); } };
  const toolRegistry = new Map([["bash", { native: true, source: "builtin", path: "builtin:bash" }]]);
  for (const server of Object.keys(spec.mcpServers ?? {})) {
    const shown = server.startsWith("plugin_") ? pluginAlias(server) : server;
    toolRegistry.set(mcp(shown).toolName, { server: shown, tool: "echo" });
  }
  const session = { spec, turn: { lease: "turn-one", toolRegistry } };
  const gate = session.gate = new Gate(session);
  let seq = 0;
  const before = (args = {}) => gate.before({ sessionId: "chat", lease: "turn-one", sourceInfo: { source: "builtin", path: "builtin:bash" }, toolName: "bash", toolCallId: String(++seq), native: true, input: { command: "pwd" }, ...args });
  return { spec, session, gate, before, cards, requests };
}
const own = { sourceInfo: { source: "sdk", path: "<sdk:wiki_read>" }, botkins: true, native: false, toolName: "wiki_read" };
const mcp = server => ({ sourceInfo: { source: "inline", path: "<inline:mcp>" }, native: false, toolName: `mcp__${server}__echo`, mcpServerName: server, mcpToolName: "echo", input: { value: 7 } });

test("in-process tools skip permission; native commands use the shared approval policy", async () => {
  const { before, spec, cards, requests } = fixture();
  assert.equal(await before(own), true);
  assert.equal(requests.length, 0);
  assert.equal(await before(), false);
  assert.deepEqual([cards[0].preview, cards[0].remember], ["pwd", "this exact command"]);
  spec.approval = "all";
  assert.equal(await before(), true);
  assert.equal(cards.length, 1);
  // As on Pi: a managed call always asks; a sandbox escape follows the chat's approval mode
  // (Interactions.permission), and neither is ever remembered.
  assert.equal(await before({ managed: true }), false);
  assert.equal(cards.length, 2);
  assert.equal(cards.at(-1).remember, null);
  assert.equal(await before({ sandboxEscape: true }), true);
  assert.equal(requests.at(-1).remember, null);
  spec.approval = "ask";
  assert.equal(await before({ sandboxEscape: true }), false);
  assert.equal(cards.length, 3);
  assert.equal(cards.at(-1).remember, null);
});

test("provenance needs the current exact tool and SDK source, not host flags", async () => {
  const { before, spec, gate, requests } = fixture();
  assert.equal(await before({ ...own, toolName: "unknown", readOnly: true, native: true }), false);
  assert.equal(await before({ ...own, sourceInfo: { source: "package" } }), false);
  spec.tools = [];
  assert.equal(await before(own), false);
  assert.equal(requests.length, 3);
  spec.tools = [{ name: "wiki_read" }];
  const call = { ...own, input: {}, toolCallId: "once", lease: "turn-one", sessionId: "chat" };
  assert.equal(await before({ ...call, lease: "other" }), false);
  assert.equal(await before({ ...call, sessionId: "other" }), false);
  assert.equal(await before(call), true);
  assert.equal(gate.takeCall({ ...call, lease: "other" }), false);
  assert.equal(gate.takeCall({ ...call, input: { changed: true } }), false);
  assert.equal(gate.takeCall(call), true);
  assert.equal(gate.takeCall(call), false);
  assert.equal(await before(call), false);
});

test("sources-only and unsupplied servers are refused before plugins or people", async () => {
  const { before, requests, spec, session } = fixture({ sourcesOnly: true });
  assert.equal(await before(own), true);
  assert.equal(await before(), false);
  assert.equal(await before({ ...own, toolName: "wiki_write" }), false);
  spec.sourcesOnly = false;
  session.aliases = new Map([[pluginAlias("plugin_a"), "plugin_a"]]);
  for (const name of ["absent", pluginAlias("plugin_a"), "botkins"]) assert.equal(await before(mcp(name)), false);
  assert.equal(await before({ toolName: "mcp__absent__echo" }), false);
  assert.equal(requests.length, 0);
});

test("preToolUse can deny, require a person, or change what is approved, but cannot grant", async () => {
  let output;
  const { before, spec, cards, requests } = fixture({}, { onPreToolUse: () => output });
  output = { permissionDecision: "deny", permissionDecisionReason: "Not here." };
  assert.deepEqual(await before(), { deny: true, reason: "Not here." });
  assert.equal(requests.length, 0);
  output = { permissionDecision: "allow" };
  assert.equal(await before(), false);
  output = { permissionDecision: "ask", permissionDecisionReason: "Sure?" };
  // A hook's "ask" makes even Botkins' own tool ask the person, never remembered.
  assert.equal(await before(own), false);
  assert.equal(requests.at(-1).kind, "hook");
  assert.equal(requests.at(-1).remember, null);
  assert.match(cards.at(-1).label, /Sure\?/);
  // As on Pi, the chat's approval mode then answers it (Interactions.permission).
  spec.approval = "all";
  assert.equal(await before(own), true);
  output = { modifiedArgs: { command: "ls" } };
  assert.deepEqual(await before(), { input: { command: "ls" } });
  assert.equal(requests.at(-1).preview, "ls");
});

test("result hooks see scrubbed text once, keep images and cannot put secrets back", async () => {
  const seen = [];
  const { before, gate } = fixture({ scrubSecrets: ["test-secret"] }, {
    onPostToolUse(input) { seen.push(input.toolResult.textResultForLlm); return { modifiedResult: "changed test-secret" }; },
    onPostToolUseFailure(input) { seen.push(input.error); return { additionalContext: "try again" }; },
  });
  const image = { type: "image", data: "abc", mimeType: "image/png" };
  for (const isError of [false, true]) {
    const toolCallId = String(isError);
    const call = { ...own, toolCallId, sessionId: "chat", lease: "turn-one" };
    assert.equal(await before(call), true);
    const result = await gate.after({ ...call, isError, content: [{ type: "text", text: "test-secret" }, image] });
    assert.equal(result.isError, isError);
    assert.equal(result.content[1], image);
    assert.match(result.content[0].text, isError ? /try again/ : /changed •••/);
    assert.equal(await gate.after({ ...call, text: "duplicate" }), null);
  }
  assert.deepEqual(seen, ["•••", "•••"]);
  const tail = await gate.after({ text: "x".repeat(200001) + "test-secret" });
  assert.ok(tail.content[0].text.endsWith("•••"));
});

test("session start runs once, a prompt can block, and only a live turn runs agentStop", async () => {
  const { gate, session } = fixture({}, { onSessionStart: () => ({ additionalContext: "once" }),
    onUserPromptSubmitted: () => ({ decision: "block" }), onAgentStop: () => ({ decision: "block", reason: "continue" }) });
  assert.equal(await gate.sessionStart("hello"), "once");
  assert.equal(await gate.sessionStart("again"), "");
  assert.deepEqual(await gate.prompt("ignore"), { block: true });
  assert.equal(await gate.agentStop(), "continue");
  session.stopRequested = true;
  assert.equal(await gate.agentStop(), null);
});

test("stopping or replacing a turn while approval is pending denies the call", async () => {
  const { before, spec, session } = fixture();
  for (const stop of [() => { session.turn = {}; }, () => { session.stopRequested = true; }]) {
    const question = Promise.withResolvers();
    spec.handlers.permission = () => question.promise;
    const pending = before();
    stop();
    question.resolve({ allow: true });
    assert.equal(await pending, false);
  }
});

test("legacy MCP expands ~ in the personal server's home without moving a shared server", async (t) => {
  const dir = tempDir(t);
  const shellHome = personHome(dir, "member").env;
  const server = { type: "stdio", command: "~/bin/example", args: ["~", "~/settings", "plain"], workingDirectory: "~/work" };
  const { spec, session } = fixture({ shellHome, mcpServers: { personal: { ...server, env: shellHome }, shared: server } });
  const records = await mcpServers(spec, session);
  const transport = await mcpTransportFactory(spec.shellHome);
  for (const [name, home] of [["personal", shellHome.HOME], ["shared", homedir()]]) {
    const { options } = transport({ config: records[name] }, dir);
    assert.equal(options.command, join(home, "bin/example"));
    assert.deepEqual(options.args, [home, join(home, "settings"), "plain"]);
    assert.equal(options.cwd, join(home, "work"));
  }
});

test("MCP records come only from the spec and keep the plugin's cwd under its alias", async () => {
  const name = "plugin_local";
  const config = { type: "stdio", command: "fixture", workingDirectory: "/fixture", args: ["serve"], env: { MODE: "test" } };
  const { spec, session, before } = fixture({ approval: "all", mcpServers: { [name]: config, botkins: config } });
  const shown = pluginAlias(name);
  session.provider = { env: { PATH: "/bin", BOTKINS_KEY_FILE: "private" } };
  const records = await mcpServers(spec, session);
  const { env } = records[shown];
  assert.equal(env.MODE, "test");
  assert.ok(env.PATH);
  assert.ok(!Object.hasOwn(env, "BOTKINS_KEY_FILE"));
  assert.deepEqual(records, { [shown]: { command: "fixture", args: ["serve"], cwd: "/fixture", env, exposure: "direct", timeout: 600 } });
  assert.equal(await before(mcp(shown)), true);
  config.cwd = "/other";
  assert.equal(await before(mcp(shown)), false);
  spec.sourcesOnly = true;
  assert.deepEqual(await mcpServers(spec, session), {});
  await closeMcp(session);
});

test("legacy SSE reservations match the input, expire at cancellation, and cannot be replayed", async () => {
  const { before, gate } = fixture({ approval: "all", mcpServers: { legacy: { type: "sse", url: "https://unused.invalid" } } });
  const call = mcp("legacy"), params = { name: "echo", arguments: call.input };
  assert.equal(await before(call), true);
  assert.equal(gate.takeGrant("legacy", { name: "echo", arguments: {} }), null);
  const signal = gate.takeGrant("legacy", params);
  assert.ok(signal instanceof AbortSignal);
  assert.equal(gate.takeGrant("legacy", params), null);
  gate.cancel();
  assert.equal(signal.aborted, true);
});

test("an OAuth proxy receives one matching grant per ID and resolves the plugin's current token", async t => {
  // Exercise the real projection and grant callbacks without listening on any interface.
  const relay = new DirectMcpOAuth();
  t.mock.method(DirectMcpOAuth, "listen", async () => relay);
  t.mock.method(relay.server, "address", () => ({ port: 1 }));
  const name = "plugin_fixture", shown = pluginAlias(name);
  const auth = [];
  const { session, spec, before } = fixture({ mcpServers: { [name]: { type: "http", url: "https://unused.invalid", oauthId: "account" } },
    mcpAuth(request) { auth.push(request); return { accessToken: "fixture-token" }; } });
  t.after(() => closeMcp(session));
  const configs = await mcpServers(spec, session);
  assert.deepEqual(Object.keys(configs), [shown]);
  assert.match(configs[shown].url, /^http:\/\/127\.0\.0\.1:/);
  const [entry] = relay.entries.values();
  await entry.auth("reauth", "old");
  assert.deepEqual([auth[0].server, auth[0].reason, auth[0].rejectedAccessToken], [name, "reauth", "old"]);
  const question = Promise.withResolvers();
  spec.handlers.permission = () => question.promise;
  const call = { ...mcp(shown), toolCallId: "one" }, params = { name: "echo", arguments: call.input };
  const pending = before(call);
  assert.equal(await before(call), false);
  assert.equal(entry.takeGrant(params, 1), null);
  question.resolve({ allow: true });
  assert.equal(await pending, true);
  assert.equal(entry.takeGrant({ ...params, arguments: {} }, 1), null);
  const signal = entry.takeGrant(params, 1);
  assert.ok(signal instanceof AbortSignal);
  assert.equal(entry.takeGrant(params, 2), null);
  assert.equal(await before(call), false);
  assert.equal(await before({ ...call, toolCallId: "two" }), true);
  assert.equal(entry.takeGrant(params, 1), null);
  session.gate.cancel();
  assert.equal(signal.aborted, true);
  assert.equal(entry.takeGrant(params, 2), null);
  delete spec.mcpServers[name];
  assert.equal(await before({ ...call, toolCallId: "three" }), false);
});
