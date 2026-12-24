// MCP Apps in chat (desktop/mcp-apps.mjs) against a real MCP server over stdio
// (test/fixtures/mcp-app-server.mjs), counting the tool calls it really gets.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "./starter.mjs";
import { FIRST_LIST_MS, McpApps, proxyName, quietView, resultText, serverKey, SHOW_VIEW, Upstream, viewCsp } from "../desktop/mcp-apps.mjs";
import { linkCapabilities } from "../desktop/runtime.mjs";
import { MCP_URL } from "../desktop/composio.mjs";
import { prepareBackgroundTools } from "../desktop/background-sync.mjs";
import { createClaudeGatewaySearchTool, createDeferralBridge } from "../desktop/tool-defer.mjs";
import { once } from "node:events";

const SERVER = fileURLToPath(new URL("./fixtures/mcp-app-server.mjs", import.meta.url));

/** A Copilot client that records each session's options and answers "ok". */
function fakeClient() {
  const configs = [];
  const make = (id, config) => {
    configs.push(config);
    const handlers = new Set();
    const emit = (event) => handlers.forEach((handler) => handler(event));
    return {
      sessionId: id,
      on: (handler) => (handlers.add(handler), () => handlers.delete(handler)),
      rpc: {},
      abort: async () => {},
      disconnect: async () => {},
      send: async () => {
        const messageId = id + ":m";
        emit({ type: "user.message", id: messageId, data: { messageId } });
        emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "ok" } });
        emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
  };
  const client = { createSession: async (config) => make(config.sessionId, config), resumeSession: async (id, config) => make(id, config), deleteSession: async () => {}, listModels: async () => [] };
  return { configs, client: async () => client };
}

function setup(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-mcp-apps-"));
  const log = join(dir, "calls.log");
  const { configs, client } = fakeClient();
  const ws = new Workspace(dir, client, () => {});
  // The server's environment is kept in the vault as the app keeps it; `open` reads it back for the connection.
  ws.integrations.open = () => ({ BOTKINS_TEST_LOG: log, ...env });
  ws.state.mcpServers.push({ id: "clock-id", name: "clock", type: "stdio", command: process.execPath, args: [SERVER], env: { BOTKINS_TEST_LOG: "ref" }, enabled: true });
  t.after(async () => {
    ws.mcpApps.close();
    ws.connects.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    rmSync(dir, { recursive: true, force: true });
  });
  const requests = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  const calls = (tool) => requests().filter((entry) => entry.method === "tools/call" && (!tool || entry.tool === tool)).length;
  const bot = ws.state.bots[0];
  /** A turn under way in a new chat, with the routed servers' tools as the bot gets them. */
  const turn = async () => {
    const chatId = ws.createChat(bot.id);
    const run = { id: "run-" + chatId, chatId, status: "Working" };
    ws.state.runs.unshift(run);
    const task = { stopped: false };
    ws.active.set(chatId, task);
    const routed = await ws.mcpApps.prepare(bot);
    const tools = Object.fromEntries(ws.mcpApps.tools(bot, ws.chat(chatId), run, task, routed).map((tool) => [tool.name, tool]));
    return { chatId, run, task, routed, tools };
  };
  const discovered = async () => {
    await ws.mcpApps.prepare(bot);
    await Promise.all(ws.mcpApps.looking.values());
  };
  return { ws, dir, bot, configs, requests, calls, turn, discovered };
}

test("the live bridge seals three connector approvals and two ask_person calls before any tool runs", { timeout: 15000 }, async t => {
  const { ws, bot, calls, turn, discovered } = setup(t);
  for (const name of ["second", "third"]) ws.state.mcpServers.push({ ...ws.state.mcpServers[0], name, id: name + "-id" });
  await discovered();
  const { chatId, run, task, tools } = await turn();
  task.run = run;
  const chat = ws.chat(chatId);
  chat.approval = "ask";
  const prepared = ws.prepareTurnTools(bot, chat, run, task, { provider: { id: "botkins" }, model: { model: "gpt-5.4", source: "chatgpt" }, mcpTools: ws.wrapToolsForUsage(bot, Object.values(tools)) });
  const bridge = prepared.exposed.find(tool => tool.name === "tool_call");
  const event = once(ws.events, "request", { signal: AbortSignal.timeout(6000) });
  let continued = 0;
  const result = bridge.handler({ calls: [
    ...["clock", "second", "third"].map(name => ({ name: name + "__echo", args: { text: name } })),
    { name: "ask_person", args: { question: "Which?", options: [{ label: "One" }, { label: "Two" }], allowCustom: false } },
    { name: "ask_person", args: { question: "Caption?" } },
  ] }).then(value => { continued++; return value; });
  await Promise.race([event, result]);
  const [view] = ws.interactions.snapshot();
  assert.equal(view.group.items.length, 5);
  const { groupId, items } = view.group;
  const edit = { action: "draftGroup", groupId, revision: 1, requestId: items[1].id, stepId: "", indices: [0], skipped: false };
  ws.interactions.respond(groupId, edit);
  assert.throws(() => ws.interactions.respond(groupId, edit), /changed/);
  ws.interactions.respond(groupId, { ...edit, revision: 2, indices: [1] });
  assert.equal(ws.interactions.snapshot()[0].group.revision, 3);
  assert.deepEqual([calls(), continued, chat.messages.filter(m => m.receipt).length], [0, 0, 0]);
  const submit = { action: "submitGroup", groupId, revision: 3, submissionId: "first", responses: items.map((item, i) => ({ requestId: item.id, action: ["approve", "deny", "approve", "answer", "answer"][i], value: i === 3 ? "Two" : "A caption" })) };
  const receipt = ws.interactions.respond(groupId, submit);
  assert.equal(ws.interactions.respond(groupId, submit), receipt);
  const { results } = await result;
  assert.deepEqual(results.map(r => r.ok ? r.result : false), ["clock", false, "third", "Two", "A caption"]);
  assert.match(results[1].error, /didn't allow/);
  assert.deepEqual([calls(), continued, chat.messages.filter(m => m.receipt).length], [2, 1, 1]);
  ws.active.delete(chatId);
});

test("a disk restart rebinds an unopened MCP stage and a second restart never repeats a committed call", { timeout: 15000 }, async t => {
  const { ws, dir, bot, turn, discovered, calls } = setup(t);
  // Persist an actual fixture reference so startup migration does not change the connector binding.
  ws.state.mcpServers[0].env.BOTKINS_TEST_LOG = ws.vault.put("fixture-log", { owner: "clock-id", kind: "env", label: "Fixture log" });
  await discovered();
  const { chatId, run, task, tools } = await turn();
  const chat = ws.chat(chatId);
  chat.approval = "ask";
  chat.messages.push({ role: "user", text: "Prepare", time: Date.now(), runId: run.id });
  Object.assign(run, { start: Date.now(), steps: [], recovery: { botId: bot.id, input: { prompt: "Prepare" } } });
  task.run = run;
  const options = { provider: { id: "botkins" }, model: { model: "gpt-5.4", source: "chatgpt" } };
  const bridge = ws.prepareTurnTools(bot, chat, run, task, { ...options, mcpTools: Object.values(tools) }).exposed.find(tool => tool.name === "tool_call");
  const ready = once(ws.events, "request", { signal: AbortSignal.timeout(5000) });
  const batch = bridge.handler({ calls: [
    { name: "clock__echo", args: { text: "ordered-once" } },
    { name: "ask_person", args: { question: "Which color?" } },
  ] }, { toolCallId: "disk-stage" });
  await Promise.race([ready, batch]);
  const [original] = ws.interactions.snapshot();
  const { groupId, items } = original.group;
  ws.interactions.respond(groupId, { action: "draftGroup", groupId, revision: 1, requestId: items[0].id, stepId: "", indices: [0], skipped: false });
  ws.closing = true;
  ws.interactions.cancel(undefined, { keep: true });
  await assert.rejects(batch, /dismissed/);
  assert.equal(calls(), 0);
  const restart = () => {
    const fresh = new Workspace(dir, fakeClient().client, () => {});
    fresh.integrations.open = ws.integrations.open;
    t.after(() => { fresh.mcpApps.close(); fresh.connects.close(); });
    return fresh;
  };
  const restored = restart();
  const current = restored.state.runs.find(r => r.id === run.id);
  const next = { run: current, recovering: true, stopped: false };
  const owner = restored.state.bots.find(b => b.id === bot.id);
  const thread = restored.chat(chatId);
  restored.active.set(chatId, next);
  await restored.mcpApps.prepare(owner);
  await Promise.all(restored.mcpApps.looking.values());
  const routed = await restored.mcpApps.prepare(owner);
  restored.prepareTurnTools(owner, thread, current, next, { ...options, mcpTools: restored.mcpApps.tools(owner, thread, current, next, routed) });
  const sends = [];
  const session = { send: async input => { sends.push(input.prompt); return "done"; } };
  const completion = restored.sendOrRecover(session, current, next, owner, {});
  await t.waitFor(() => assert.equal(restored.interactions.snapshot().length, 1));
  const [view] = restored.interactions.snapshot();
  assert.equal(view.id, groupId);
  assert.equal(view.restored, true);
  assert.equal(view.group?.revision, 3, JSON.stringify(view));
  assert.deepEqual(Object.values(view.group.draft), [{ indices: [0], skipped: false }]);
  assert.deepEqual([sends.length, calls()], [0, 0]);
  const submit = { action: "submitGroup", groupId, revision: 3, submissionId: "resume", responses: [
    { requestId: items[0].id, action: "approve" }, { requestId: items[1].id, action: "answer", value: "Indigo" },
  ] };
  const accepted = restored.interactions.respond(groupId, submit);
  await completion;
  assert.equal(calls(), 1);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /ordered-once/);
  assert.match(sends[0], /Indigo/);
  const again = restart();
  const committed = again.state.runs.find(r => r.id === run.id);
  assert.deepEqual(again.interactions.respond(groupId, submit), accepted);
  assert.equal(again.chat(chatId).messages.filter(m => m.receipt).length, 1);
  const final = await again.sendOrRecover(session, committed, { run: committed, recovering: true }, owner, {});
  assert.match(final.text, /Nothing was replayed/);
  assert.deepEqual([sends.length, calls()], [1, 1]);
});

test("a server is looked at once, then run by Botkins: the harness doesn't get it, the bot gets its tools for the model", async (t) => {
  const { ws, bot, configs, requests, turn, discovered } = setup(t);
  // The first turn: the server isn't known yet, so it goes to the harness while Botkins looks at it.
  await ws.send(ws.createChat(bot.id), "Hello");
  assert.ok(Object.keys(configs.at(-1).mcp.servers).includes("clock"), "the harness has the server on the first turn");
  assert.ok(!configs.at(-1).tools.definitions.some((tool) => tool.name.startsWith("clock__")));
  await discovered();
  assert.deepEqual(requests().slice(0, 2).map(r => r.method), ["server/discover", "initialize"], "legacy server falls back after discovery");
  assert.deepEqual(requests()[1].ui, { mimeTypes: ["text/html;profile=mcp-app"] }, "Botkins says it shows views");
  assert.equal(requests().filter((entry) => entry.method === "tools/list").length, 2, "every page of tools is read");
  assert.deepEqual(JSON.parse(readFileSync(join(ws.dir, "mcp-apps.json"), "utf8"))["clock-id"].views, true);

  const { tools } = await turn();
  assert.deepEqual(Object.keys(tools).sort(), ["clock__echo", "clock__get_time", "clock__set_alarm"], "a tool for the view only is not the model's");
  // Botkins asks for these itself, on every harness (some never ask for a Botkins tool).
  assert.equal(tools.clock__set_alarm.skipPermission, true);

  // A whole turn: the harness gets no "clock" server, and the bot gets its tools with Botkins' own.
  const chatId = ws.createChat(bot.id);
  await ws.send(chatId, "What time is it?");
  const config = configs.at(-1);
  assert.ok(!Object.keys(config.mcp.servers).includes("clock"));
  assert.ok(config.tools.definitions.some((tool) => tool.name === "clock__get_time"));
});

test("a tool with a view: the model reads text only, the card keeps the actual result, and showing it never runs the tool again", async (t) => {
  const { ws, calls, requests, turn, discovered } = setup(t);
  await discovered();
  const { chatId, run, tools } = await turn();
  const text = await tools.clock__get_time.handler({ zone: "UTC" });
  assert.equal(text, "It is 12:01.");
  assert.equal(calls("get_time"), 1);
  assert.equal(requests().filter((entry) => entry.method === "resources/read").length, 1, "the view is read through the same connection");
  assert.equal(run.mcpApps.length, 1);
  const [card] = run.mcpApps;
  assert.deepEqual({ server: card.server, tool: card.tool, summary: card.summary }, { server: "clock", tool: "get_time", summary: "Interactive result" });
  assert.ok(!JSON.stringify(card).includes(text), "older clients also receive no model output in their previews");

  // What the chat keeps and a phone syncs has nothing of the view's own data.
  assert.ok(!JSON.stringify(ws.state).includes("view-only"), "_meta stays out of the workspace");
  const view = ws.mcpApps.view(chatId, card.id, { html: true });
  assert.deepEqual(view.input, { zone: "UTC" });
  assert.equal(view.result.content[0].text, text);
  assert.deepEqual(view.result.structuredContent, { time: "12:01", zone: "UTC" });
  assert.equal(view.result._meta.secret, "view-only-1");
  assert.match(view.html, /<title>Clock<\/title>/);
  assert.deepEqual(view.csp, { resourceDomains: ["https://cdn.clock.example"], connectDomains: ["https://api.clock.example"] });
  assert.equal(view.prefersBorder, true);
  ws.mcpApps.view(chatId, card.id);
  ws.mcpApps.page(card.id);
  assert.equal(calls("get_time"), 1, "showing the card again reads what was kept");

  // A plain tool keeps its text result and makes no card (it isn't marked read-only: the chat allows all here).
  ws.chat(chatId).approval = "all";
  assert.equal(await tools.clock__echo.handler({ text: "hi" }), "hi");
  assert.equal(run.mcpApps.length, 1);
});

test("a lookup is one quiet line unless the model asks to show it, and the server never sees the argument", async (t) => {
  const { ws, requests, turn, discovered } = setup(t);
  await discovered();
  const { run, tools } = await turn();
  assert.equal(tools.clock__get_time.parameters.properties[SHOW_VIEW].type, "boolean");
  assert.ok(tools.clock__get_time.parameters.properties.zone, "the server's own arguments stay");
  assert.equal(tools.clock__echo.parameters.properties[SHOW_VIEW], undefined, "a tool with no view gets none");
  await tools.clock__get_time.handler({ zone: "UTC" });
  await tools.clock__get_time.handler({ zone: "UTC", [SHOW_VIEW]: true });
  await tools.clock__get_time.handler({ zone: "UTC", [SHOW_VIEW]: "false" });
  assert.deepEqual(run.mcpApps.map((card) => card.quiet), [true, undefined, true]);
  for (const call of requests().filter((entry) => entry.method === "tools/call")) assert.deepEqual(call.args, { zone: "UTC" });
  for (const card of run.mcpApps) assert.deepEqual(ws.mcpApps.view(run.chatId, card.id).input, { zone: "UTC" }, "nor does the view");
  // Lookups have their own limit: they never leave no room for a view meant to be seen.
  for (let i = 0; i < 8; i++) await tools.clock__get_time.handler({ zone: "UTC" });
  await tools.clock__get_time.handler({ zone: "UTC", [SHOW_VIEW]: true });
  assert.equal(run.mcpApps.filter((card) => card.quiet).length, 6);
  assert.equal(run.mcpApps.filter((card) => !card.quiet).length, 2);
});

test("both hosts decide quiet cards by the same cases", () => {
  const spec = JSON.parse(readFileSync(new URL("../../contracts/mcp-app-view-v1.json", import.meta.url), "utf8"));
  assert.equal(spec.argument, SHOW_VIEW);
  for (const { name, annotations, show, quiet } of spec.cases) assert.equal(quietView({ name, annotations }, show), quiet, `${name} ${JSON.stringify({ annotations, show })}`);
});

test("parallel calls of the same tool each get their own card with their own result", async (t) => {
  const { ws, calls, turn, discovered } = setup(t);
  await discovered();
  const { chatId, run, tools } = await turn();
  const answers = await Promise.all([tools.clock__get_time.handler({ zone: "A" }), tools.clock__get_time.handler({ zone: "B" })]);
  assert.equal(calls("get_time"), 2);
  assert.equal(new Set(answers).size, 2);
  assert.equal(run.mcpApps.length, 2);
  assert.notEqual(run.mcpApps[0].id, run.mcpApps[1].id);
  const views = run.mcpApps.map(card => ws.mcpApps.view(chatId, card.id));
  assert.deepEqual(views.map(v => v.result.content[0].text).sort(), [...answers].sort());
  for (const v of views) assert.equal(v.result.structuredContent.zone, v.input.zone);
});

test("a view calls only its own server's tools that it may use, with approvals, and not once access is gone", async (t) => {
  const { ws, bot, calls, turn, discovered } = setup(t);
  await discovered();
  const { chatId, run, tools } = await turn();
  await tools.clock__get_time.handler({});
  const card = run.mcpApps[0].id;

  // A button in the view asks the same server for fresh data (a tool for the view only).
  const fresh = await ws.mcpApps.callTool(chatId, card, "refresh_time", {});
  assert.match(fresh.result.content[0].text, /12:02/);
  assert.equal(calls("refresh_time"), 1);
  await assert.rejects(ws.mcpApps.callTool(chatId, card, "no_such_tool", {}), /can't use that tool/);

  // A tool that may change something asks the person first, unless the chat allows everything.
  const asked = await ws.mcpApps.callTool(chatId, card, "set_alarm", { at: "7:00" });
  assert.deepEqual(asked, { needsApproval: { tool: "set_alarm", title: "set_alarm", server: "clock" } });
  assert.equal(calls("set_alarm"), 0);
  assert.equal((await ws.mcpApps.callTool(chatId, card, "set_alarm", { at: "7:00" }, { approved: true })).result.content[0].text, "Alarm set.");
  ws.chat(chatId).approval = "all";
  assert.equal((await ws.mcpApps.callTool(chatId, card, "set_alarm", {})).result.content[0].text, "Alarm set.");
  assert.equal(calls("set_alarm"), 2);

  // Access taken away while the card shows: nothing reaches the server.
  bot.mcpOff = ["clock-id"];
  const before = calls();
  await assert.rejects(ws.mcpApps.callTool(chatId, card, "refresh_time", {}), /can't use clock any more/);
  await assert.rejects(ws.mcpApps.readResource(chatId, card, "ui://clock/view.html"), /can't use clock any more/);
  assert.equal(calls(), before);
  await assert.rejects(ws.mcpApps.callTool("nope", card, "refresh_time", {}), /can't be found/);

  // The chat is deleted: its views go with it.
  bot.mcpOff = [];
  ws.active.delete(chatId);
  await ws.agents.deleteChat(chatId);
  assert.throws(() => ws.mcpApps.page(card), /no longer kept/);
});

test("a view that can't be read leaves the text result and no card", async (t) => {
  const { turn, discovered } = setup(t, { BOTKINS_TEST_VIEW_MISSING: "1" });
  await discovered();
  const { run, tools } = await turn();
  assert.equal(await tools.clock__get_time.handler({}), "It is 12:01.");
  assert.equal(run.mcpApps, undefined);
});

test("a view's policy keeps only the https origins it declared, and the model's text never has _meta", () => {
  const csp = viewCsp({ connectDomains: ["https://api.example.com", "wss://live.example.com", "http://plain.example.com", "*", "https://a.example.com/path"], resourceDomains: ["https://*.cdn.example.com", "javascript:alert(1)"] });
  assert.deepEqual(csp.connectDomains, ["https://api.example.com", "wss://live.example.com"]);
  assert.deepEqual(csp.resourceDomains, ["https://*.cdn.example.com"]);
  assert.match(csp.header, /connect-src https:\/\/api\.example\.com wss:\/\/live\.example\.com;/);
  assert.match(csp.header, /script-src 'unsafe-inline' 'unsafe-eval' blob: https:\/\/\*\.cdn\.example\.com;/);
  assert.match(csp.header, /worker-src blob: https:\/\/\*\.cdn\.example\.com;/, "map and 3D libraries can start their workers");
  assert.match(csp.header, /frame-src 'none'/);
  assert.match(viewCsp(undefined).header, /connect-src 'none'/);
  assert.equal(resultText({ content: [], structuredContent: { a: 1 }, _meta: { secret: 1 } }), '{"a":1}');
  assert.equal(proxyName("my server", "x".repeat(80)).length, 64);
  assert.equal(proxyName("my server", "x".repeat(80)), proxyName("my server", "x".repeat(80)));
});

test("Composio's own connection tool, run by Botkins, shows a Connect card and keeps the sign-in page from the model", async (t) => {
  const { ws, bot, turn } = setup(t);
  ws.state.mcpServers.splice(0, 1, { id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true, oauth: {} });
  const page = "https://connect.composio.dev/link/ln_private";
  const reply = { successful: true, data: { results: { github: { toolkit: "github", status: "initiated", redirect_url: page }, gmail: { toolkit: "gmail", status: "active" } } } };
  const asked = [];
  // A stand-in for the connection to Composio, and for the computer's Composio client the card uses.
  ws.mcpApps.connect = (server) => ({
    key: serverKey(server),
    // As Upstream.tools() does, the list is kept on the connection.
    async tools() {
      return (this.list = [{ name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object" } }]);
    },
    call: async (name, args) => (asked.push([name, args]), { content: [{ type: "text", text: JSON.stringify(reply) }] }),
    read: async () => ({ contents: [] }),
    close: async () => {},
  });
  ws.composio = {
    catalog: async () => ({ toolkits: [{ slug: "github", name: "GitHub", logo: null, noAuth: false }] }),
    connection: async () => ({ status: null, accounts: [] }),
  };
  const { chatId, run, tools } = await turn();
  // Composio's tool isn't marked read-only, so it asks as any such tool does: this chat allows all.
  ws.chat(chatId).approval = "all";
  const told = await tools.composio__COMPOSIO_MANAGE_CONNECTIONS.handler({ toolkits: [{ name: "github", action: "add" }] });
  assert.deepEqual(asked.map(([name]) => name), ["COMPOSIO_MANAGE_CONNECTIONS"], "Composio is asked once");
  assert.ok(!told.includes("ln_private"), "the model never reads the page");
  const parsed = JSON.parse(told);
  assert.equal(parsed.results.github.status, "needed");
  assert.equal(parsed.results.gmail.status, "active");
  assert.equal(run.connects.length, 1);
  assert.equal(run.connects[0].toolkit, "github");
  assert.ok(!JSON.stringify(ws.state).includes("ln_private"));
  assert.ok(bot);
});

test("a tool the model calls that may change something asks the person first, as the harness did, on every harness", async (t) => {
  const { ws, calls, turn, discovered } = setup(t);
  await discovered();
  const { chatId, tools } = await turn();
  const asked = [];
  const real = ws.interactions.permission.bind(ws.interactions);
  ws.interactions.permission = async (chat, task, request) => (asked.push(request), { allow: false });
  await assert.rejects(tools.clock__set_alarm.handler({ at: "7:00" }), /didn't allow clock \/ set_alarm/);
  assert.equal(calls("set_alarm"), 0, "nothing reaches the server without a yes");
  assert.deepEqual({ kind: asked[0].kind, label: asked[0].label, remember: asked[0].remember }, { kind: "mcp", label: "clock / set_alarm", remember: ["MCP tool clock/set_alarm", "clock", "set_alarm"] }, "the same request, and the same Always allow, as the harness's");
  // A tool that only reads doesn't ask.
  await tools.clock__get_time.handler({});
  assert.equal(asked.length, 1);
  // The chat allows everything: no question.
  ws.interactions.permission = real;
  ws.chat(chatId).approval = "all";
  assert.equal(await tools.clock__set_alarm.handler({ at: "7:00" }), "Alarm set.");
  assert.equal(calls("set_alarm"), 1);
});

test("a paired device is told about views only when the link carries their calls", () => {
  assert.ok(linkCapabilities().includes("mcp-apps-v1"));
  assert.ok(!linkCapabilities(new Set(["mcpApps.view"])).includes("mcp-apps-v1"));
});

test("a view's policy leaves out addresses, local names and wildcards over a whole suffix", () => {
  const csp = viewCsp({ connectDomains: ["https://127.0.0.1:8443", "wss://10.0.0.1", "https://printer.local", "https://x.internal", "https://API.Example.com:443"], resourceDomains: ["https://*.co.uk", "https://*.com", "https://*.cdn.example.com"] });
  assert.deepEqual(csp.connectDomains, ["https://api.example.com"]);
  assert.deepEqual(csp.resourceDomains, ["https://*.cdn.example.com"]);
});

test("a connection closed while it is still opening stops the server it started", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-upstream-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const upstream = new Upstream({ id: "s", name: "clock", type: "stdio" }, { type: "stdio", command: process.execPath, args: [SERVER], env: { BOTKINS_TEST_LOG: join(dir, "log") } });
  const opening = upstream.open();
  await upstream.close();
  await assert.rejects(opening, /disconnected/);
  await assert.rejects(upstream.open(), /disconnected/, "a closed connection never opens again");
  assert.equal(upstream.client, null);
});

test("concurrent Upstream.tools() calls share one paginated tools/list pass", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-upstream-tools-"));
  const log = join(dir, "log");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const upstream = new Upstream({ id: "s", name: "clock", type: "stdio" }, { type: "stdio", command: process.execPath, args: [SERVER], env: { BOTKINS_TEST_LOG: log } });
  t.after(() => upstream.close());
  const [a, b] = await Promise.all([upstream.tools(), upstream.tools()]);
  assert.deepEqual(a, b);
  const entries = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(entries.filter((entry) => entry.method === "tools/list").length, 2, "only one two-page list pass runs");
});

test("a sweep offers the model's tools under the normal approval policy without publishing views", async (t) => {
  const { ws, bot, requests } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  ws.proactive.setBot(bot.id, { enabled: true, setUp: true, people: { owner: { on: true } } });
  const { chat, entry } = ws.proactive.routine(bot.id);
  const check = ws.proactive.wake(bot.id, "manual");
  const run = { id: "reading", proactive: true, chatId: chat.id, scheduleId: entry.id };
  const task = { run };
  ws.active.set(chat.id, task);
  const tools = await ws.proactive.sourceTools(bot, chat, run, task, check);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["clock__echo", "clock__get_time", "clock__set_alarm"]);
  const clock = tools.find((tool) => tool.name === "clock__get_time");
  const alarm = tools.find((tool) => tool.name === "clock__set_alarm");
  ws.interactions.permission = async () => ({ allow: false });
  await assert.rejects(alarm.handler({ at: "7:00" }), /didn't allow/);
  assert.equal(check.live?.length ?? 0, 0);
  const read = await clock.handler({ zone: "UTC" });
  assert.match(read, /^live-\w+ \(clock__get_time\)\nIt is 12:01\./);
  assert.equal(check.live[0].id, read.split(" ")[0]);
  assert.equal(requests().some((r) => r.method === "resources/read"), false);
  assert.equal(run.mcpApps, undefined);
  ws.setBotToolPolicy(bot.id, alarm.name, "off", { scope: "tool" });
  assert.ok(!(await ws.proactive.sourceTools(bot, chat, run, task, check)).some((t) => t.name === alarm.name));
  bot.mcpOff = ["clock-id"];
  await assert.rejects(clock.handler({}), /no longer enabled|off for this bot/);
  assert.deepEqual(await ws.proactive.sourceTools(bot, chat, run, task, check), []);
});

for (const pass of ["upkeep", "retro"]) {
  for (const approval of ["all", "ask"]) {
    test(`${pass} uses the bot's real chat for ${approval} on an MCP write, even when the global default differs`, async (t) => {
      const { ws, bot, calls } = setup(t);
      const main = ws.chat(ws.mainChat(bot.id));
      ws.state.settings.approval = approval === "ask" ? "all" : "ask";
      main.approval = approval;
      const requests = [];
      ws.events.on("request", (view) => {
        requests.push(view);
        ws.interactions.respond(view.id, { action: "cancel" });
      });
      let spec, denied;
      const openSession = async (options) => {
        spec = options;
        const send = async () => {
          const write = options.tools.find((tool) => tool.name === "clock__set_alarm");
          try { await write.handler({ at: "7:00" }); } catch (error) { denied = error.message; }
          return { text: "{}" };
        };
        return { send, close: async () => {} };
      };
      ws.runnerFor = async () => ({ provider: { id: "fixture", openSession } });
      if (pass === "retro") await ws.hillClimber.retro(bot.id, { mode: "full", reasons: ["test"], through: Date.now() });
      else await ws.upkeep.runPassModel({ botId: bot.id, pass: { id: "goal-study", tools: "routine" }, model: { model: "fixture" } }, { prompt: "Fixture" });
      assert.equal(spec.approval, approval);
      assert.equal(spec.autonomous, approval === "all");
      assert.deepEqual(requests.map((r) => [r.kind, r.chatId]), approval === "all" ? [] : [["permission", main.id]]);
      if (approval === "ask") assert.match(denied, /didn't allow/);
      else assert.equal(denied, undefined);
      assert.equal(calls("set_alarm"), approval === "all" ? 1 : 0);
      assert.deepEqual(ws.interactions.snapshot(), []);
      assert.equal(ws.active.size, 0);
      assert.equal(ws.childWork.live.size, 0);
    });
  }
}

test("a slow healthy routed server reconnects after an idle sweep instead of dropping its tools", async (t) => {
  const { ws, bot, configs } = setup(t);
  const composio = { id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true, oauth: {} };
  ws.state.mcpServers.splice(0, 1, composio);
  let attempts = 0;
  let closed = 0;
  let called = 0;
  ws.mcpApps.connect = (server) => {
    const attempt = ++attempts;
    const upstream = {
      key: serverKey(server),
      used: Date.now(),
      list: null,
      tools: async () => {
        // Second (cold post-sweep) connect takes longer than the old 1.2s race timeout, well within READY_MS.
        if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, 1350));
        upstream.list = [{ name: "ping", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
        return upstream.list;
      },
      call: async () => (++called, { content: [{ type: "text", text: "pong-" + attempt }] }),
      read: async () => ({ contents: [] }),
      close: async () => {
        closed++;
        upstream.list = null;
      },
    };
    return upstream;
  };

  assert.ok(FIRST_LIST_MS > 1_200, "FIRST_LIST_MS allows a cold reconnect beyond 1.2s");
  const chatId = ws.createChat(bot.id);
  await ws.send(chatId, "First turn");
  assert.equal(attempts, 1);
  assert.ok(configs.at(-1).tools.definitions.some((tool) => tool.name === "composio__ping"));

  // Simulate >15 min idle so sweep() closes the warm upstream, forcing a cold reconnect on the next turn.
  ws.mcpApps.sweep(Date.now() + 16 * 60_000);
  await ws.mcpApps.idle();
  assert.equal(closed, 1);

  const copilot = ws.providers.byId.get("copilot");
  const open = copilot.openSession.bind(copilot);
  let turn2Answer;
  copilot.openSession = async (spec) => {
    const ping = spec.tools.find((tool) => tool.name === "composio__ping");
    turn2Answer = await ping.handler({});
    return open(spec);
  };
  await ws.send(chatId, "Second turn after idle");
  assert.equal(attempts, 2);
  assert.equal(turn2Answer, "pong-2", "the reconnected routed tool runs live instead of the missing-server stub");
  assert.equal(called, 1);
  // Warm connection is reused on subsequent prepare() without reconnecting.
  const routed = await ws.mcpApps.prepare(bot);
  assert.equal(routed.has("composio"), true);
  assert.equal(attempts, 2);
});

test("a hung routed server is bounded by readyMs, enters backoff, and recovers cleanly once its backoff (30 s) passes", async (t) => {
  const { ws, bot } = setup(t);
  let clock = 1_000;
  const hung = { id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true, oauth: {} };
  const healthy = { id: "clock-id", name: "clock", type: "stdio", command: process.execPath, args: [SERVER], enabled: true };
  ws.state.mcpServers.splice(0, 1, hung, healthy);
  ws.mcpApps.close();
  ws.mcpApps = new McpApps(ws, { readyMs: 80, now: () => clock, random: () => 0.5 });
  ws.mcpApps.known[healthy.id] = { key: serverKey(healthy), views: true };

  let hungAttempts = 0;
  let closedHung = 0;
  let rejectFirst;
  ws.mcpApps.connect = (server) => {
    if (server.id === healthy.id) {
      const upstream = {
        key: serverKey(server),
        used: clock,
        list: null,
        tools: async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          upstream.list = [{ name: "get_time", inputSchema: { type: "object" } }];
          return upstream.list;
        },
        call: async () => ({ content: [] }),
        read: async () => ({ contents: [] }),
        close: async () => {},
      };
      return upstream;
    }
    const attempt = ++hungAttempts;
    const upstream = {
      key: serverKey(server),
      used: clock,
      list: null,
      tools: () =>
        attempt === 1
          ? new Promise((_resolve, reject) => {
              rejectFirst = reject;
            })
          : Promise.resolve((upstream.list = [{ name: "recovered", inputSchema: { type: "object" } }])),
      call: async () => ({ content: [] }),
      read: async () => ({ contents: [] }),
      close: async () => {
        if (attempt === 1) closedHung++;
      },
    };
    return upstream;
  };

  // Turn 1: waits at most ~readyMs, still returns the healthy server, and arms backoff on the hung one.
  const t0 = Date.now();
  const first = await ws.mcpApps.prepare(bot);
  const elapsed1 = Date.now() - t0;
  assert.ok(elapsed1 >= 60 && elapsed1 < 400, "bounded wait on hung server (" + elapsed1 + "ms)");
  assert.equal(first.has("clock"), true);
  assert.equal(first.has("composio"), false);
  assert.equal(ws.mcpApps.backingOff(hung), true);
  assert.equal(ws.mcpApps.backingOff(healthy), false);

  // Turn 2 within its backoff: skips the hung server immediately (no second readyMs stall).
  clock += 100;
  const t1 = Date.now();
  const second = await ws.mcpApps.prepare(bot);
  assert.ok(Date.now() - t1 < 40, "in-backoff turn does not stall again");
  assert.equal(second.has("clock"), true);
  assert.equal(second.has("composio"), false);
  assert.equal(hungAttempts, 1);

  // Turn 3 after its backoff (30 s ±20%): evicts and closes the stuck upstream, connects fresh, and succeeds.
  clock += 40_000;
  const third = await ws.mcpApps.prepare(bot);
  assert.equal(closedHung, 1, "stale unsettled upstream is closed before retry");
  assert.equal(hungAttempts, 2);
  assert.equal(third.has("composio"), true);
  assert.equal(ws.mcpApps.backingOff(hung), false);

  // A late rejection from the evicted first upstream must not poison the healthy replacement.
  rejectFirst(new Error("late failure"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ws.mcpApps.backingOff(hung), false);
  assert.equal((await ws.mcpApps.prepare(bot)).has("composio"), true);
});

test("a slow connect that finishes after readyMs never mutates the earlier result and clears backoff for the next turn", async (t) => {
  const { ws, bot } = setup(t);
  let clock = 5_000;
  const composio = { id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true, oauth: {} };
  ws.state.mcpServers.splice(0, 1, composio);
  ws.mcpApps.close();
  ws.mcpApps = new McpApps(ws, { readyMs: 60, now: () => clock, random: () => 0.5 });

  let toolCalls = 0;
  let finishTools;
  ws.mcpApps.connect = (server) => {
    const upstream = {
      key: serverKey(server),
      used: clock,
      list: null,
      tools: () => {
        toolCalls++;
        return new Promise((resolve) => {
          finishTools = () => {
            upstream.list = [{ name: "late_ok", inputSchema: { type: "object" } }];
            resolve(upstream.list);
          };
        });
      },
      call: async () => ({ content: [] }),
      read: async () => ({ contents: [] }),
      close: async () => {},
    };
    return upstream;
  };

  // Turn 1 times out and arms backoff.
  const first = await ws.mcpApps.prepare(bot);
  assert.equal(first.size, 0);
  assert.equal(ws.mcpApps.backingOff(composio), true);

  // Turn 2 while still connecting skips immediately without starting a duplicate tools() pass.
  clock += 80;
  const second = await ws.mcpApps.prepare(bot);
  assert.equal(second.size, 0);
  assert.equal(toolCalls, 1);

  // Background connect finishes: first's map stays untouched, backoff clears immediately.
  finishTools();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(first.size, 0, "timed-out prepare() result is not mutated asynchronously");
  assert.equal(ws.mcpApps.backingOff(composio), false);

  // Turn 3 (still inside the backoff window) gets the warm tools right away with no second tools() pass.
  clock += 100;
  const third = await ws.mcpApps.prepare(bot);
  assert.equal(third.has("composio"), true);
  assert.equal(toolCalls, 1);
});

test("concurrent prepare() calls share one cold tools() pass, and fast failure or settings edits stay bounded", async (t) => {
  const { ws, bot } = setup(t);
  let clock = 10_000;
  const composio = { id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true, oauth: {} };
  ws.state.mcpServers.splice(0, 1, composio);
  ws.mcpApps.close();
  ws.mcpApps = new McpApps(ws, { readyMs: 5_000, now: () => clock, random: () => 0.5 });

  let mode = "fail";
  let toolCalls = 0;
  ws.mcpApps.connect = (server) => {
    const upstream = {
      key: serverKey(server),
      used: clock,
      list: null,
      tools: async () => {
        toolCalls++;
        if (mode === "fail") throw new Error("connection refused");
        await new Promise((resolve) => setTimeout(resolve, 50));
        upstream.list = [{ name: "shared", inputSchema: { type: "object" } }];
        return upstream.list;
      },
      call: async () => ({ content: [] }),
      read: async () => ({ contents: [] }),
      close: async () => {},
    };
    return upstream;
  };

  // Fast rejection returns right away without waiting for readyMs=5000.
  const t0 = Date.now();
  const failed = await ws.mcpApps.prepare(bot);
  assert.ok(Date.now() - t0 < 500, "fast failure does not wait for readyMs");
  assert.equal(failed.size, 0);
  assert.equal(ws.mcpApps.backingOff(composio), true);

  // Editing server settings clears backoff immediately instead of waiting for it.
  mode = "slow-ok";
  composio.headers = { "X-Refresh": "1" };
  const [a, b] = await Promise.all([ws.mcpApps.prepare(bot), ws.mcpApps.prepare(bot)]);
  assert.equal(a.has("composio"), true);
  assert.equal(b.has("composio"), true);
  assert.equal(toolCalls, 2, "one failed attempt plus one shared cold pass for both concurrent prepares");
});

/** Composio and a clock, both listed once into the catalog; then every connection hangs forever (cold, unreachable). */
async function catalogWithColdUpstreams(t) {
  const { ws, bot, configs } = setup(t);
  const composio = { id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true, oauth: {} };
  ws.state.mcpServers.push(composio);
  const clock = ws.state.mcpServers[0];
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(clock), [{ name: "get_time", description: "The time.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }]);
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(composio), [{ name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } }]);
  let connects = 0;
  ws.mcpApps.connect = (server) => (connects++, { key: serverKey(server), list: null, used: Date.now(), tools: () => new Promise(() => {}), call: () => new Promise(() => {}), read: async () => ({ contents: [] }), close: async () => {} });
  return { ws, bot, configs, composio, clock, connects: () => connects };
}

test("turn tools come from catalog with all upstreams cold", async (t) => {
  const { ws, bot, configs, connects } = await catalogWithColdUpstreams(t);
  // Composio rows are keyed and familied as Composio.
  assert.deepEqual(ws.mcpApps.identity(ws.state.mcpServers[1]), { id: "composio", key: serverKey(ws.state.mcpServers[1]), name: "composio", family: "composio" });
  // Deferred tool loading routes every server through Botkins: both servers' tools are in the turn without any connection.
  ws.setPreferences({ toolLoading: "deferred" });
  const turns = [];
  const prepare = ws.prepareTurnTools.bind(ws);
  ws.prepareTurnTools = (...args) => {
    const prepared = prepare(...args);
    turns.push(prepared);
    return prepared;
  };
  const chatId = ws.createChat(bot.id);
  await ws.send(chatId, "Morning brief");
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.ok(run.timing?.mcp !== undefined, "the mcp phase is recorded");
  assert.ok(run.timing.mcp < 50, "phases.mcp is " + run.timing.mcp + "ms with every server cold");
  assert.equal(connects(), 0, "no connection decided which tools are listed");
  const names = turns.at(-1).allTurnTools.map((tool) => tool.name);
  assert.ok(names.includes("clock__get_time"), "the clock's tool is in the turn");
  assert.ok(names.includes("composio__COMPOSIO_SEARCH_TOOLS"), "Composio's tool is in the turn");
  assert.ok(configs.length > 0);
  // The deferred prompt line still names the cold server.
  const prepared = ws.prepareTurnTools(bot, ws.chat(chatId), run, null, { provider: { id: "botkins" }, model: { model: "gpt-5.4", source: "chatgpt" }, mcpTools: ws.mcpApps.tools(bot, null, null, null, await ws.mcpApps.prepare(bot, { routeAll: true })), deferredMcpServers: ["clock"] });
  assert.match(prepared.deferredPromptLine, /clock/);
});

test("sweep never changes served tools", async (t) => {
  const { ws, bot } = await catalogWithColdUpstreams(t);
  const served = async () => [...(await ws.mcpApps.prepare(bot, { routeAll: true })).values()].flatMap(({ server, tools }) => tools.map((tool) => server.name + "/" + tool.name)).sort();
  const before = await served();
  assert.deepEqual(before, ["clock/get_time", "composio/COMPOSIO_SEARCH_TOOLS"]);
  // A connection is open (a call started), then an idle sweep closes it, and then one for a server switched off.
  ws.mcpApps.upstream(ws.state.mcpServers[0]);
  ws.mcpApps.sweep(Date.now() + 16 * 60_000);
  assert.equal(ws.mcpApps.upstreams.size, 0);
  assert.deepEqual(await served(), before);
  ws.mcpApps.upstream(ws.state.mcpServers[1]);
  ws.mcpApps.sweep();
  assert.deepEqual(await served(), before);
  assert.deepEqual(ws.mcpApps.knownTools(ws.state.mcpServers[0]).map((tool) => tool.name), ["get_time"]);
});

test("a view call rechecks access after its tool list: a server switched off meanwhile is not called", async (t) => {
  const { ws, calls, turn, discovered } = setup(t);
  await discovered();
  const { chatId, run, tools } = await turn();
  await tools.clock__get_time.handler({});
  const card = run.mcpApps[0].id;
  const server = ws.state.mcpServers[0];
  // The list is asked again (as after a change the server announced), and the server is switched off while it runs.
  const upstream = ws.mcpApps.upstreams.get(server.id);
  upstream.list = null;
  const list = upstream.tools.bind(upstream);
  upstream.tools = async () => {
    const tools = await list();
    server.enabled = false;
    return tools;
  };
  await assert.rejects(ws.mcpApps.callTool(chatId, card, "refresh_time", {}), /can't use clock( \/ refresh_time)? any more/);
  assert.equal(calls("refresh_time"), 0, "the disabled server was not called");
});

// ── Connect on call (spec 3.3-3.5, 3.10): a fake MCP server in this process over streamable HTTP, and the stdio fixture ──

/**
 * A streamable HTTP MCP server in this process. `script` decides each request: return a status (401, 404, 500)
 * to answer it so, "drop" to cut the connection after reading it, or nothing to answer normally. Sessions are
 * real: `expire()` forgets them, so the next request with the old one gets 404, as an expired session does.
 */
async function httpMcp(t, { tools = [], script = () => null, stateless = false } = {}) {
  const { createServer } = await import("node:http");
  const { randomUUID } = await import("node:crypto");
  const sessions = new Set();
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "DELETE") {
        sessions.delete(req.headers["mcp-session-id"]);
        seen.push({ method: "DELETE" });
        return res.writeHead(200).end();
      }
      if (req.method !== "POST") return res.writeHead(405).end();
      const message = JSON.parse(body);
      const entry = { method: message.method, tool: message.params?.name, auth: req.headers.authorization ?? null };
      seen.push(entry);
      const verdict = script(entry, seen);
      if (verdict === "drop") return req.socket.destroy();
      if (typeof verdict === "number") return (entry.refused = verdict), res.writeHead(verdict, { "content-type": "text/plain" }).end("status " + verdict);
      if (!stateless && message.method !== "initialize" && message.id !== undefined && !sessions.has(req.headers["mcp-session-id"])) return (entry.refused = 404), res.writeHead(404, { "content-type": "text/plain" }).end("Session not found");
      if (message.id === undefined) return res.writeHead(202).end();
      const reply = (result, extra = {}) => res.writeHead(200, { "content-type": "application/json", ...extra }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...result }));
      switch (message.method) {
        case "initialize": {
          const session = randomUUID();
          sessions.add(session);
          return reply({ result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } }, stateless ? {} : { "mcp-session-id": session });
        }
        case "tools/list":
          return reply({ result: { tools } });
        case "tools/call":
          if (!tools.some((tool) => tool.name === message.params.name)) return reply({ error: { code: -32602, message: "Unknown tool: " + message.params.name } });
          return reply({ result: { content: [{ type: "text", text: "ran " + message.params.name }] } });
        default:
          return reply({ result: {} });
      }
    });
  });
  // Stopped as soon as the test is, so the file exits on its own.
  server.keepAliveTimeout = 1;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))));
  const url = "http://127.0.0.1:" + server.address().port + "/mcp";
  return { url, seen, calls: (name) => seen.filter((e) => e.method === "tools/call" && !e.refused && (!name || e.tool === name)).length, expire: () => sessions.clear(), close: () => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))) };
}

const READ = { name: "read_it", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
const WRITE = { name: "write_it", inputSchema: { type: "object" } };

/** A workspace with one HTTP server at `url`, listed once into the catalog, its McpApps on a test clock, and a turn's tools. */
function connectSetup(t, url, { tools = [READ, WRITE], extra = {} } = {}) {
  const { ws, bot } = setup(t);
  const server = { id: "fake-id", name: "fake", type: "http", url, enabled: true, ...extra };
  ws.state.mcpServers.splice(0, 1, server);
  ws.integrations.open = (map) => ({ ...(map ?? {}) });
  ws.setPreferences({ toolLoading: "deferred" });
  const logged = [];
  const clock = { at: 1_000_000 };
  ws.mcpApps.close();
  ws.mcpApps = new McpApps(ws, { now: () => clock.at, connectGapMs: 1_000, random: () => 0.5, log: (line) => logged.push(line) });
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), tools);
  const chatId = ws.createChat(bot.id);
  ws.chat(chatId).approval = "all";
  const task = { stopped: false };
  ws.active.set(chatId, task);
  const run = { id: "run-" + chatId, chatId };
  const handlers = async () => Object.fromEntries(ws.mcpApps.tools(bot, ws.chat(chatId), run, task, await ws.mcpApps.prepare(bot, { routeAll: true })).map((tool) => [tool.name, tool.handler]));
  const state = () => ws.sqlite?.db.prepare("SELECT * FROM mcp_server_state WHERE server_id = ?").get("fake-id") ?? ws.mcpApps.catalog.state("fake-id");
  return { ws, bot, server, logged, clock, handlers, state };
}

test("call reconnects after idle sweep", async (t) => {
  // Streamable HTTP: the sweep ends the session (a DELETE), the Upstream stays, and the next call opens a new one.
  const fake = await httpMcp(t, { tools: [READ, WRITE] });
  const { ws, server, clock, handlers } = connectSetup(t, fake.url);
  const tools = await handlers();
  assert.equal(await tools.fake__read_it({}), "ran read_it");
  const held = ws.mcpApps.upstreams.get(server.id);
  clock.at += 16 * 60_000;
  held.used = clock.at - 16 * 60_000;
  ws.mcpApps.sweep();
  await ws.mcpApps.idle();
  assert.equal(ws.mcpApps.upstreams.get(server.id), held, "the Upstream stays, cold");
  assert.equal(held.client, null);
  assert.equal(held.closed, false, "closed means retired only");
  assert.ok(fake.seen.some((e) => e.method === "DELETE"), "the HTTP session was ended");
  assert.equal(await tools.fake__read_it({}), "ran read_it");
  assert.equal(fake.seen.filter((e) => e.method === "initialize").length, 2, "it reconnected");
  assert.ok(ws.mcpApps.catalog.toolsFor("fake-id").length === 2, "the catalog was not touched");

  // Stdio: the program stops on the sweep, and the next call starts it again.
  const { ws: ws2, bot, requests } = setup(t);
  const clockServer = ws2.state.mcpServers[0];
  ws2.mcpApps.catalog.replace(ws2.mcpApps.identity(clockServer), [{ name: "get_time", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }]);
  const chatId = ws2.createChat(bot.id);
  const task = { stopped: false };
  ws2.active.set(chatId, task);
  const [getTime] = ws2.mcpApps.tools(bot, ws2.chat(chatId), null, task, await ws2.mcpApps.prepare(bot, { routeAll: true }));
  assert.match(await getTime.handler({}), /^It is 12:01/);
  const stdio = ws2.mcpApps.upstreams.get(clockServer.id);
  const pid = stdio.transportInUse._process.pid;
  ws2.mcpApps.sweep(Date.now() + 16 * 60_000);
  await ws2.mcpApps.idle();
  assert.throws(() => process.kill(pid, 0), /ESRCH/, "the program was stopped");
  assert.equal(ws2.mcpApps.upstreams.get(clockServer.id), stdio);
  assert.match(await getTime.handler({}), /^It is 12:01/, "a new program answers");
  assert.equal(requests().filter((e) => e.method === "initialize").length, 2);
});

test("connect retries once then mcp_unreachable", async (t) => {
  // Nothing listens at this address: each connect is refused.
  const fake = await httpMcp(t);
  const url = fake.url;
  await fake.close();
  const { ws, handlers } = connectSetup(t, url);
  let made = 0;
  const connect = ws.mcpApps.connect;
  ws.mcpApps.connect = (s) => (made++, connect(s));
  const tools = await handlers();
  const t0 = Date.now();
  const error = await tools.fake__read_it({}).catch((e) => e);
  const took = Date.now() - t0;
  assert.equal(error.code, "mcp_unreachable");
  assert.equal(error.server, "fake");
  assert.equal(error.retry, true);
  assert.match(error.message, /^MCP server "fake" is unreachable: .+ \(2 attempts over \d+s\)\. Its tools stay listed; try again in a minute or tell the person to check Settings > MCP servers\.$/);
  assert.ok(took >= 950 && took < 5_000, "two attempts, 1 s apart (" + took + "ms)");
  assert.ok(made >= 1);
});

test("401 twice gives mcp_auth", async (t) => {
  const fake = await httpMcp(t, { tools: [READ], script: () => 401 });
  const asked = [];
  const { ws, handlers } = connectSetup(t, fake.url, { extra: { oauth: {} } });
  ws.integrations.oauth = { token: async (_server, { reason }) => (asked.push(reason), { accessToken: "tok-" + asked.length, tokenType: "Bearer" }) };
  const tools = await handlers();
  const error = await tools.fake__read_it({}).catch((e) => e);
  assert.equal(error.code, "mcp_auth");
  assert.equal(error.retry, false);
  assert.match(error.message, /^MCP server "fake" needs sign-in again: .+\. Tell the person to open Settings > MCP servers > fake and sign in\.$/);
  assert.deepEqual(asked, ["initial", "reauth"], "one reauth, then it gives up");
  assert.deepEqual(fake.seen.map(e => e.method), ["server/discover", "server/discover"], "one connect attempt, renewed once: a refused sign-in is not retried");
  assert.doesNotMatch(error.message, /tok-/, "no token in the message");
  // Composio's and a plugin's say where to sign in.
  const { callErrorMessage } = await import("../desktop/mcp-apps.mjs");
  assert.match(callErrorMessage("mcp_auth", { name: "composio", id: "composio" }, { reason: "x", composio: true }), /Settings > Marketplace > Apps/);
  assert.match(callErrorMessage("mcp_auth", { name: "files", id: "plugin-mcp:acme:files" }, { reason: "x" }), /sign in to acme again in Settings > Plugins\.$/);
});

test("expired http session (404) retried", async (t) => {
  const fake = await httpMcp(t, { tools: [READ, WRITE] });
  const { ws, handlers } = connectSetup(t, fake.url);
  const tools = await handlers();
  assert.equal(await tools.fake__write_it({}), "ran write_it");
  // The server forgot the session: the next call gets 404, which proves it never ran, so even a write is sent again.
  fake.expire();
  assert.equal(await tools.fake__write_it({}), "ran write_it");
  assert.equal(fake.calls("write_it"), 2, "ran once per handler call");
  assert.equal(fake.seen.filter((e) => e.method === "tools/call" && e.refused === 404).length, 1, "the 404 was sent again");
  assert.equal(fake.seen.filter((e) => e.method === "initialize").length, 2, "a fresh session");
  assert.equal(ws.mcpApps.catalog.state("fake-id").failures ?? 0, 0);

  // A stateless server (it never issued a session) answering 404 proves nothing: a write is not sent again.
  const bare = await httpMcp(t, { tools: [READ, WRITE], stateless: true, script: (entry) => (entry.method === "tools/call" && entry.tool === "write_it" ? 404 : null) });
  const stateless = connectSetup(t, bare.url);
  const statelessTools = await stateless.handlers();
  const error = await statelessTools.fake__write_it({}).catch((e) => e);
  assert.equal(error.code, "mcp_outcome_unknown");
  assert.equal(bare.seen.filter((e) => e.method === "tools/call" && e.tool === "write_it").length, 1, "sent once");
});

test("a write that times out is not marked retry, and the 600 s wall clock ends a call whatever its progress", async (t) => {
  const { ws, bot } = setup(t);
  const clockServer = ws.state.mcpServers[0];
  const hang = { name: "hang", inputSchema: { type: "object" } };
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(clockServer), [hang]);
  // The wall clock of a connection, made short here; the SDK's own timeout (reset by progress) is far longer.
  const connect = ws.mcpApps.connect;
  ws.mcpApps.connect = (s) => {
    const up = connect(s);
    up.maxCallMs = 150;
    up.callMs = 60_000;
    const list = up.tools.bind(up);
    up.tools = async () => ((await list()), (up.list = [hang]));
    return up;
  };
  const chatId = ws.createChat(bot.id);
  ws.chat(chatId).approval = "all";
  const task = { stopped: false };
  ws.active.set(chatId, task);
  const [tool] = ws.mcpApps.tools(bot, ws.chat(chatId), null, task, await ws.mcpApps.prepare(bot, { routeAll: true }));
  const t0 = Date.now();
  const error = await tool.handler({}).catch((e) => e);
  assert.ok(Date.now() - t0 < 5_000, "ended by the wall clock");
  assert.equal(error.code, "mcp_timeout");
  assert.equal(error.retry, false, "a write may have run");
  assert.match(error.message, /^MCP server "clock" timed out on hang after \d+s\. It may or may not have run\. Check before you retry\.$/);
  // A read-only tool that times out may be tried again.
  const { callErrorMessage } = await import("../desktop/mcp-apps.mjs");
  const read = ws.mcpApps.callFailure(clockServer, { name: "r", annotations: { readOnlyHint: true } }, Object.assign(new Error("Request timed out"), { code: "REQUEST_TIMEOUT" }));
  assert.equal(read.retry, true);
  assert.equal(read.message, callErrorMessage("mcp_timeout", clockServer, { tool: "r", seconds: 0 }));
  // Read-only but destructive counts as unsafe.
  const destructive = ws.mcpApps.callFailure(clockServer, { name: "d", annotations: { readOnlyHint: true, destructiveHint: true } }, Object.assign(new Error("Request timed out"), { code: "REQUEST_TIMEOUT" }));
  assert.equal(destructive.retry, false);
});

test("a resend on a new connection passes the access checks again", async (t) => {
  // Each call's first try gets a 404 for the session the server issued (so it is sent again on a new one).
  const fake = await httpMcp(t, { tools: [READ, WRITE], script: (entry, seen) => (entry.method === "tools/call" && seen.filter((e) => e.method === "tools/call").length % 2 === 1 ? 404 : null) });
  const { ws, server, handlers } = connectSetup(t, fake.url);
  const tools = await handlers();
  const connect = ws.mcpApps.connect;
  let onReopen = () => {};
  ws.mcpApps.connect = (s) => {
    const up = connect(s);
    const open = up.open.bind(up);
    let opens = 0;
    up.open = async () => (++opens > 1 && onReopen(up), open());
    return up;
  };
  // Switched off between the two sends: the second never goes out.
  onReopen = () => (server.enabled = false);
  await assert.rejects(tools.fake__write_it({}), /switched off/);
  assert.equal(fake.calls("write_it"), 0, "never run");
  // The new connection lists the tool with relaxed hints (it may now change something): not sent again.
  server.enabled = true;
  ws.mcpApps.connectFailures.clear();
  onReopen = (up) => {
    const list = up.tools.bind(up);
    up.tools = async () => ((await list()), (up.list = [{ ...READ, annotations: {} }, WRITE]));
  };
  await assert.rejects(tools.fake__read_it({}), /changed read_it/);
  assert.equal(fake.calls("read_it"), 0);
  // Unchanged: the resend goes out.
  onReopen = () => {};
  assert.equal(await tools.fake__write_it({}), "ran write_it");
});

test("tool definitions: only string values are scrubbed, keys and names stay", async (t) => {
  const { ws } = setup(t);
  const server = { id: "s", name: "s", type: "http", url: "http://127.0.0.1:9/mcp", headers: { "X-Key": "type" }, enabled: true };
  ws.integrations.open = (map) => ({ ...(map ?? {}) });
  const [clean] = ws.mcpApps.cleanTools([{ name: "type", description: "the type is type", inputSchema: { type: "object", properties: { type: { type: "string", description: "x" } } } }], server);
  assert.equal(clean.name, "type");
  assert.equal(clean.inputSchema.type, "object");
  assert.deepEqual(Object.keys(clean.inputSchema.properties), ["type"]);
  assert.equal(clean.inputSchema.properties.type.type, "string");
  assert.equal(clean.description, "the ••• is •••");
});

test("drop after send: readOnly retried, write gives mcp_outcome_unknown", async (t) => {
  // HTTP: the server reads the first tools/call of each tool and cuts the connection.
  const dropped = new Set();
  const fake = await httpMcp(t, {
    tools: [READ, WRITE],
    script: (entry) => {
      if (entry.method !== "tools/call" || dropped.has(entry.tool)) return null;
      dropped.add(entry.tool);
      return "drop";
    },
  });
  const { handlers, logged } = connectSetup(t, fake.url);
  const tools = await handlers();
  assert.equal(await tools.fake__read_it({}), "ran read_it", "a read-only tool is sent again");
  assert.equal(fake.calls("read_it"), 2);
  const error = await tools.fake__write_it({}).catch((e) => e);
  assert.equal(error.code, "mcp_outcome_unknown");
  assert.equal(error.message, 'MCP server "fake" dropped while running write_it; it may or may not have run. Check before you retry.');
  assert.equal(fake.calls("write_it"), 1, "a write is never sent twice");
  assert.ok(logged.some((line) => /^mcp: fake mcp_outcome_unknown /.test(line)));

  // Stdio: the program exits with the call in hand.
  const { ws, bot } = setup(t);
  const clockServer = ws.state.mcpServers[0];
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(clockServer), [{ name: "exit_now", inputSchema: { type: "object" } }]);
  const chatId = ws.createChat(bot.id);
  ws.chat(chatId).approval = "all";
  const task = { stopped: false };
  ws.active.set(chatId, task);
  const exits = [{ name: "exit_now", inputSchema: { type: "object" } }];
  const upstream = ws.mcpApps.upstream(clockServer);
  const list = upstream.tools.bind(upstream);
  upstream.tools = async () => ((await list()), (upstream.list = exits));
  const [exitNow] = ws.mcpApps.tools(bot, ws.chat(chatId), null, task, await ws.mcpApps.prepare(bot, { routeAll: true }));
  const stdioError = await exitNow.handler({}).catch((e) => e);
  assert.equal(stdioError.code, "mcp_outcome_unknown");
});

test("unknown tool refreshes catalog and gives mcp_tool_missing", async (t) => {
  // The catalog still lists `gone`, the server no longer has it.
  const fake = await httpMcp(t, { tools: [READ] });
  const { ws, handlers, logged } = connectSetup(t, fake.url, { tools: [READ, { name: "gone", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
  const tools = await handlers();
  const error = await tools.fake__gone({}).catch((e) => e);
  assert.equal(error.code, "mcp_tool_missing");
  assert.equal(error.message, 'MCP server "fake" no longer has gone. Its tool list was refreshed; search again.');
  assert.deepEqual(ws.mcpApps.catalog.toolsFor("fake-id").map((tool) => tool.name), ["read_it"], "the catalog was refreshed");
  assert.equal(fake.calls("gone"), 0);
  assert.ok(logged.some((line) => /^mcp: fake mcp_tool_missing /.test(line)));
  // The server answers "Unknown tool" to a call (its list said otherwise): the same error, after a refresh.
  const stale = { name: "stale", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
  const server = ws.state.mcpServers[0];
  const direct = await ws.mcpApps.call(server, stale, {}).catch((e) => e);
  assert.equal(direct.code, "mcp_tool_missing");
});

test("call during backoff tries once; within 5s fails fast", async (t) => {
  const fake = await httpMcp(t, { tools: [READ] });
  const url = fake.url;
  await fake.close();
  const { ws, server, clock, handlers } = connectSetup(t, url);
  const ident = ws.mcpApps.identity(server);
  // A background list failed: the server backs off.
  ws.mcpApps.noteFailure(server, new Error("connect ECONNREFUSED"));
  assert.equal(ws.mcpApps.backingOff(server), true);
  const state = ws.mcpApps.catalog.state(ident.id);
  assert.ok(state.next_retry_at - clock.at >= 24_000 && state.next_retry_at - clock.at <= 36_000, "30 s ±20% after one failure");
  let attempts = 0;
  const connect = ws.mcpApps.connect;
  ws.mcpApps.connect = (s) => {
    const up = connect(s);
    const open = up.open.bind(up);
    up.open = () => (attempts++, open());
    return up;
  };
  const tools = await handlers();
  const t0 = Date.now();
  const first = await tools.fake__read_it({}).catch((e) => e);
  assert.equal(first.code, "mcp_unreachable");
  assert.equal(attempts, 1, "one attempt while it backs off");
  assert.match(first.message, /\(1 attempt over \d+s\)/);
  assert.ok(Date.now() - t0 < 900, "no wait for a second attempt");
  // Within 5 s of that attempt: the stored error, at once, with no connect.
  clock.at += 4_000;
  const again = await tools.fake__read_it({}).catch((e) => e);
  assert.equal(again, first);
  assert.equal(attempts, 1);
  // After 5 s it tries again (once: still backing off).
  clock.at += 2_000;
  await tools.fake__read_it({}).catch(() => {});
  assert.equal(attempts, 2);
  // Backoff grows: 30 s × 2^(n-1), capped at 10 min.
  const { backoffMs } = await import("../desktop/mcp-tool-catalog.mjs");
  assert.deepEqual([1, 2, 3, 10].map((n) => backoffMs(n, () => 0.5)), [30_000, 60_000, 120_000, 600_000]);
  assert.equal(backoffMs(1, () => 0), 24_000);
  assert.equal(backoffMs(1, () => 1), 36_000);
  // A change of settings clears it.
  server.headers = { "X-New": "1" };
  assert.equal(ws.mcpApps.backingOff(server), false);
});

test("backoff never hides tools", async (t) => {
  const fake = await httpMcp(t, { tools: [READ] });
  const url = fake.url;
  await fake.close();
  const { ws, bot, server } = connectSetup(t, url);
  for (let i = 0; i < 5; i++) ws.mcpApps.noteFailure(server, new Error("connect ECONNREFUSED"));
  assert.equal(ws.mcpApps.backingOff(server), true);
  let connects = 0;
  ws.mcpApps.connect = () => (connects++, { key: "k", list: null, tools: () => new Promise(() => {}), close: async () => {} });
  const t0 = Date.now();
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true });
  assert.ok(Date.now() - t0 < 50, "no wait");
  assert.deepEqual(routed.get("fake").tools.map((tool) => tool.name), ["read_it", "write_it"]);
  assert.deepEqual(ws.mcpApps.tools(bot, null, null, null, routed).map((tool) => tool.name), ["fake__read_it", "fake__write_it"]);
  // A stale list wants a background refresh, but backoff holds it: nothing connects and nothing is hidden.
  ws.mcpApps.catalog.servers.get("fake-id").listedAt = 0;
  await ws.mcpApps.prepare(bot, { routeAll: true });
  ws.mcpApps.warm({ routeAll: true });
  assert.equal(connects, 0, "background work waits for the backoff");
  assert.equal((await ws.mcpApps.prepare(bot, { routeAll: true })).get("fake").tools.length, 2);
});

test("failure writes log line and server state", async (t) => {
  const fake = await httpMcp(t, { tools: [READ] });
  const url = fake.url;
  await fake.close();
  // A short secret (under 6 characters) in the server's header never reaches the log or the state.
  const { ws, server, logged, handlers, state, clock } = connectSetup(t, url + "?key=abcd", { extra: { headers: { "X-Key": "Bearer zq9x" } } });
  const real = ws.mcpApps.connect;
  ws.mcpApps.connect = (s) => {
    const up = real(s);
    up.open = async () => {
      throw new Error("connect ECONNREFUSED token zq9x at " + url + "?key=abcd");
    };
    return up;
  };
  const spans = [];
  ws.mcpApps.spans = { record: (span) => spans.push(span), flush: () => {} };
  const tools = await handlers();
  const error = await tools.fake__read_it({}).catch((e) => e);
  assert.equal(error.code, "mcp_unreachable");
  const lines = logged.filter((line) => line.startsWith("mcp: fake "));
  assert.equal(lines.length, 1, "one line per failure");
  assert.match(lines[0], /^mcp: fake mcp_unreachable /);
  for (const text of [lines[0], error.message, state().last_error]) {
    assert.doesNotMatch(text, /zq9x/, "a short secret is scrubbed");
    assert.doesNotMatch(text, /key=abcd/, "no credential URL");
  }
  const row = state();
  assert.equal(row.last_error_code, "mcp_unreachable");
  assert.equal(row.failures, 1);
  assert.equal(row.last_error_at, clock.at);
  assert.ok(row.next_retry_at > clock.at);
  assert.ok(row.last_error.length <= 160);
  assert.equal(spans.at(-1).error, "mcp_unreachable");
  assert.equal(spans.at(-1).ok, false);
  // A success sets last_ok_at and resets the failures.
  ws.mcpApps.connect = real;
  const live = await httpMcp(t, { tools: [READ] });
  server.url = live.url;
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), [READ]);
  ws.mcpApps.noteFailure(server, new Error("connect ECONNREFUSED"));
  clock.at += 10_000;
  const [readIt] = ws.mcpApps.tools(ws.state.bots[0], null, null, null, await ws.mcpApps.prepare(ws.state.bots[0], { routeAll: true }));
  assert.equal(await readIt.handler({}), "ran read_it");
  assert.equal(state().failures, 0);
  assert.equal(state().last_ok_at, clock.at);
  assert.equal(spans.at(-1).ok, true);
  assert.equal(spans.at(-1).error, undefined);
});

test("no keepalive or ping timers in the MCP connection code", () => {
  const source = readFileSync(fileURLToPath(new URL("../desktop/mcp-apps.mjs", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /\.ping\(|keepalive|keepAlive/i);
  assert.equal((source.match(/setInterval\(/g) ?? []).length, 1, "the idle sweep is the one interval");
});

test("a server's own credentials are scrubbed whatever their length: errors, state and stored tools", async (t) => {
  // A 2-character header secret, short saved OAuth tokens, and a short token the connection was handed.
  // And a 2-character environment value under a name that doesn't look like a secret (each is sealed in the vault).
  const said = "zQ aT9 rT8 hX7 vK";
  const fake = await httpMcp(t, { tools: [{ name: "type", description: "keys " + said, inputSchema: { type: "object", properties: { type: { type: "string", description: said } } }, annotations: { readOnlyHint: true } }] });
  const { ws, server, state, handlers } = connectSetup(t, fake.url, { tools: [], extra: { headers: { "X-Key": "zQ" }, env: { ACCOUNT: "vK" }, oauth: {} } });
  ws.integrations.oauth = { token: async () => ({ accessToken: "hX7", tokenType: "Bearer" }), read: () => ({ accessToken: "aT9", refreshToken: "rT8" }) };
  await ws.mcpApps.fetchList(server, null, { fresh: true });
  assert.ok(fake.seen.some((e) => e.auth === "Bearer hX7"), "the handed token went out");
  const stored = ws.sqlite.db.prepare("SELECT definition_json FROM mcp_tool_catalog WHERE server_id = 'fake-id'").get().definition_json;
  const definition = JSON.parse(stored);
  for (const secret of ["zQ", "aT9", "rT8", "hX7", "vK"]) assert.ok(!stored.includes(secret), secret + " is not in the stored tool");
  assert.equal(definition.name, "type");
  assert.equal(definition.inputSchema.type, "object", "the schema's type key and value survive");
  assert.deepEqual(Object.keys(definition.inputSchema.properties), ["type"]);
  assert.equal(definition.inputSchema.properties.type.type, "string");
  // A failure that names them: neither the error nor the server's state has them.
  ws.mcpApps.disconnect();
  const real = ws.mcpApps.connect;
  ws.mcpApps.connect = (s) => {
    const up = real(s);
    up.open = async () => {
      throw new Error("connect ECONNREFUSED " + said + " Bearer aT9");
    };
    return up;
  };
  const tools = await handlers();
  const error = await tools.fake__type({}).catch((e) => e);
  assert.equal(error.code, "mcp_unreachable");
  const row = state();
  for (const text of [error.message, row.last_error, JSON.stringify(row)]) for (const secret of ["zQ", "aT9", "rT8", "hX7", "vK"]) assert.ok(!text.includes(secret), secret + " is not in " + text);
});

test("a plugin server's short saved sign-in tokens and every token it was handed are scrubbed", async (t) => {
  const { ws } = setup(t);
  const plugin = { id: "plugin-mcp:p:docs", name: "docs", type: "http", url: "https://docs.example/mcp", oauth: true, _directConfig: { type: "http", url: "https://docs.example/mcp", headers: {} }, _savedTokens: () => ["pA1", "pR2"] };
  let n = 0;
  const auth = ws.mcpApps.keepTokens(plugin, async () => "Bearer t" + n++);
  // Many rotations (concurrent sign-ins): the first token handed out is still known.
  for (let i = 0; i < 10; i++) await auth();
  const secrets = ws.mcpApps.serverSecrets(plugin);
  for (const secret of ["pA1", "pR2", "t0", "t9"]) assert.ok(secrets.includes(secret), secret + " is redacted");
  const [tool] = ws.mcpApps.cleanTools([{ name: "t0", description: "pA1 pR2 t0", inputSchema: { type: "object" } }], plugin);
  assert.equal(tool.name, "t0", "a tool's name is never redacted");
  assert.equal(tool.inputSchema.type, "object");
  for (const secret of ["pA1", "pR2", "t0"]) assert.ok(!tool.description.includes(secret), secret + " is not in " + tool.description);
  ws.mcpApps.forget(plugin);
  assert.equal(ws.mcpApps.handedTokens.has(plugin.id), false, "a forgotten server's tokens go");
});

test("an unknown-tool result waits for a list already in flight, then lists again", async (t) => {
  const fake = await httpMcp(t, { tools: [READ] });
  const STALE = { name: "stale", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
  const { ws, server } = connectSetup(t, fake.url, { tools: [READ, STALE] });
  const upstream = ws.mcpApps.upstream(server);
  // An older list, begun before the server dropped the tool, still has it and is held open.
  let release;
  const older = new Promise((resolve) => (release = resolve));
  let lists = 0;
  upstream.tools = async () => (lists++ === 0 ? older : [READ]);
  const inFlight = ws.mcpApps.fetchList(server, null, { fresh: true });
  upstream.call = async () => ({ isError: true, content: [{ type: "text", text: "Unknown tool: stale" }] });
  const calling = ws.mcpApps.call(server, { name: "stale" }, {}).catch((e) => e);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release([READ, STALE]);
  await inFlight;
  const error = await calling;
  assert.equal(error.code, "mcp_tool_missing");
  assert.equal(lists, 2, "a fresh list followed the older one");
  assert.deepEqual(ws.mcpApps.catalog.toolsFor("fake-id").map((tool) => tool.name), ["read_it"]);
});

test("an unknown-tool result drops the row even when the list can't be fetched again", async (t) => {
  const fake = await httpMcp(t, { tools: [READ] });
  const STALE = { name: "stale", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
  const { ws, server } = connectSetup(t, fake.url, { tools: [READ, STALE] });
  const upstream = ws.mcpApps.upstream(server);
  upstream.tools = async () => {
    throw new Error("list failed");
  };
  upstream.call = async () => ({ isError: true, content: [{ type: "text", text: "Tool not found" }] });
  const error = await ws.mcpApps.call(server, { name: "stale" }, {}).catch((e) => e);
  assert.equal(error.code, "mcp_tool_missing");
  assert.deepEqual(ws.mcpApps.catalog.toolsFor("fake-id").map((tool) => tool.name), ["read_it"]);
  const rows = ws.sqlite.db.prepare("SELECT tool_name FROM mcp_tool_catalog WHERE server_id = 'fake-id'").all().map((row) => row.tool_name);
  assert.deepEqual(rows, ["read_it"], "the stored row is gone too");
});

test("a result saying the tool is unknown refreshes the catalog and gives mcp_tool_missing", async (t) => {
  // The server lists `read_it` only, and answers a call of `stale` with an isError result, not a JSON-RPC error.
  const fake = await httpMcp(t, { tools: [READ] });
  const { ws, server } = connectSetup(t, fake.url, { tools: [READ, { name: "stale", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
  assert.deepEqual(ws.mcpApps.catalog.toolsFor("fake-id").map((tool) => tool.name), ["read_it", "stale"]);
  const { unknownToolResult } = await import("../desktop/mcp-apps.mjs");
  for (const text of ["Unknown tool: stale", "Tool not found", "ERROR: no such tool 'stale'", "Tool 'stale' not found"]) {
    const upstream = ws.mcpApps.upstream(server);
    upstream.call = async () => ({ isError: true, content: [{ type: "text", text }] });
    ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), [READ, { name: "stale", inputSchema: { type: "object" } }]);
    const error = await ws.mcpApps.call(server, { name: "stale" }, {}).catch((e) => e);
    assert.equal(error.code, "mcp_tool_missing", text);
    assert.equal(error.message, 'MCP server "fake" no longer has stale. Its tool list was refreshed; search again.');
    assert.deepEqual(ws.mcpApps.catalog.toolsFor("fake-id").map((tool) => tool.name), ["read_it"], "the stale row is gone (" + text + ")");
    assert.ok(unknownToolResult({ isError: true, content: [{ type: "text", text }] }, "stale"));
  }
  // A tool's own error that only mentions "not found" stays a normal result.
  assert.equal(unknownToolResult({ isError: true, content: [{ type: "text", text: "Tool error: file not found" }] }, "read_it"), false);
  assert.equal(unknownToolResult({ content: [{ type: "text", text: "Unknown tool" }] }, "x"), false, "not an error result");
});

// ── App accounts: a turn uses only its chat's person's stored servers (Integrations.serversOf) ──

const MEMBER = "m_jordan";
const MEMBER_TEAM = { members: [{ id: MEMBER, groupId: "g" }, { id: "m_other", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", bots: "all", perms: { mcp: ["view", "use"] } }] };
const ROW = [{ name: "ping", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];

/** A shared "notes" server, a member's own "notes" account and another member's private "vault" account, each with catalog rows. */
function accountsSetup(t) {
  const { ws, bot } = setup(t);
  ws.teamOf = () => MEMBER_TEAM;
  const shared = { id: "shared-notes", name: "notes", type: "http", url: "https://notes.example/mcp", enabled: true, app: "notes" };
  const mine = { id: "mine-notes", name: "notes-a1b2", type: "http", url: "https://notes.example/mcp", enabled: true, app: "notes", person: MEMBER };
  const private_ = { id: "other-vault", name: "vault", type: "http", url: "https://vault.example/mcp", enabled: true, app: "vault", person: "m_other" };
  ws.state.mcpServers.push(shared, mine, private_);
  for (const server of ws.state.mcpServers) ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), ROW);
  ws.mcpApps.connect = () => ({ key: "k", list: null, used: Date.now(), tools: () => new Promise(() => {}), call: () => new Promise(() => {}), read: async () => ({ contents: [] }), close: async () => {} });
  const chatOf = (createdBy) => {
    const chat = ws.chat(ws.createChat(bot.id));
    if (createdBy) chat.createdBy = createdBy;
    return chat;
  };
  return { ws, bot, shared, mine, private_, chatOf };
}

test("a plugin-only pass routes just the plugin's servers, never a stored account with the same name", async (t) => {
  const { ws, bot } = accountsSetup(t);
  // The plugin's server is named like the shared "notes" account, which the owner's turns can see.
  const plugin = { id: "plugin-mcp:p1:notes", name: "notes", type: "http", url: "https://plugin.example/mcp", enabled: true, _directConfig: { url: "https://plugin.example/mcp" } };
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(plugin), ROW);
  for (const person of ["owner", MEMBER]) {
    const routed = await ws.mcpApps.prepare(bot, { routeAll: true, stored: false, allowServer: (s) => s.name === "notes", extraServers: [plugin], person });
    assert.deepEqual([...routed.values()].map(({ server }) => server.id), ["plugin-mcp:p1:notes"], person + ": the plugin, not the stored account");
  }
});

test("a stored server another person's account replaces is left out of the turn's tools and refused at use", async (t) => {
  const { ws, bot, shared, mine, private_, chatOf } = accountsSetup(t);
  // A routed map that wrongly holds every stored server (a stale map, or a caller that forgot the person).
  const every = new Map([shared, mine, private_].map((server) => [server.name, { server, tools: ROW }]));
  const exposed = (chat) => ws.mcpApps.tools(bot, chat, null, null, every).map((tool) => tool.name).sort();
  assert.deepEqual(exposed(chatOf(MEMBER)), ["notes-a1b2__ping"], "the member's own only");
  assert.deepEqual(exposed(chatOf(null)), ["notes__ping"], "the owner keeps the shared one");
  assert.deepEqual(exposed(chatOf("m_other")), ["notes__ping", "vault__ping"], "another member: shared, and their own");
  // At use (and again after each wait): blocked() refuses an account the chat doesn't use.
  const member = chatOf(MEMBER);
  assert.match(ws.mcpApps.blocked(bot, member, null, null, shared, ROW[0]), /isn't an account this chat uses/);
  assert.match(ws.mcpApps.blocked(bot, member, null, null, private_, ROW[0]), /isn't an account this chat uses/);
  assert.equal(ws.mcpApps.blocked(bot, member, null, null, mine, ROW[0]), "");
  assert.equal(ws.mcpApps.blocked(bot, chatOf(null), null, null, shared, ROW[0]), "");
  // A plugin server keeps its own checks (origin and bot), not the account rule: an uninstalled plugin is still refused as before.
  const plugin = { id: "plugin-mcp:p1:vault", name: "vault", enabled: true, _directConfig: {} };
  assert.equal(ws.mcpApps.blocked(bot, member, null, null, plugin, ROW[0]), "is no longer on for this bot");
});

test("background and warm preparation select the chat's person's accounts", async (t) => {
  const { ws, bot, chatOf } = accountsSetup(t);
  const calls = [];
  const prepare = ws.mcpApps.prepare.bind(ws.mcpApps);
  ws.mcpApps.prepare = (b, options) => (calls.push(options), prepare(b, options));
  const member = chatOf(MEMBER);
  const tools = await prepareBackgroundTools(ws, bot, member, { id: "r-bg", chatId: member.id, background: true }, null, { localTools: [] });
  assert.equal(calls.at(-1).person, MEMBER);
  assert.ok(!tools.some((tool) => /^(notes|vault)__/.test(tool.name)), "no shared notes or other member's vault in a member's background run");
  await ws.warmRoute(member, bot);
  assert.equal(calls.at(-1).person, MEMBER, "warming a member's chat warms their accounts");
  // A member whose role has no MCP use: the background pass routes no stored server.
  ws.teamOf = () => ({ ...MEMBER_TEAM, roles: [{ id: "r", bots: "all", perms: {} }] });
  await prepareBackgroundTools(ws, bot, member, { id: "r-bg2", chatId: member.id, background: true }, null, { localTools: [] });
  assert.equal(calls.at(-1).stored, false);
});

test("tool_search's unavailable servers name only the chat's person's servers, on the bridge and the Claude gateway", async (t) => {
  const { ws, bot, shared, private_, chatOf } = accountsSetup(t);
  // No rows: each would be reported as unavailable when a search names its family.
  for (const server of [shared, private_]) ws.mcpApps.catalog.failed(ws.mcpApps.identity(server), "mcp_unreachable", "down");
  const familyOf = (server) => ws.mcpApps.identity(server).family;
  const member = chatOf(MEMBER);
  const statuses = (chat) => ws.mcpApps.searchStatus(bot, chat).map((s) => s.name).sort();
  assert.deepEqual(statuses(member), ["clock", "notes-a1b2"]);
  assert.deepEqual(statuses(chatOf(null)), ["clock", "notes"]);
  const bridge = createDeferralBridge({ ws, bot, chat: member, run: { id: "r-s", chatId: member.id }, turnTools: [], deferredTools: [] }).find((x) => x.name === "tool_search");
  const gateway = createClaudeGatewaySearchTool({ ws, bot, chat: member, deferredTools: [] });
  for (const search of [bridge, gateway]) {
    for (const server of [private_, shared]) {
      const res = await search.handler({ query: "*", family: familyOf(server) });
      assert.ok(!(res.unavailable ?? []).some((u) => u.server === server.name), search.name + " hides " + server.name);
    }
  }
  // The owner's search still reports the shared one.
  const owner = createDeferralBridge({ ws, bot, chat: chatOf(null), run: { id: "r-o" }, turnTools: [], deferredTools: [] }).find((x) => x.name === "tool_search");
  assert.equal((await owner.handler({ query: "*", family: familyOf(shared) })).unavailable?.[0]?.server, "notes");
  // A turn without MCP access reports none.
  ws.teamOf = () => ({ ...MEMBER_TEAM, roles: [{ id: "r", bots: "all", perms: {} }] });
  assert.deepEqual(ws.mcpApps.searchStatus(bot, member), []);
});
