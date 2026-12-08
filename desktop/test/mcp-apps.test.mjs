// MCP Apps in chat (desktop/mcp-apps.mjs) against a real MCP server over stdio
// (test/fixtures/mcp-app-server.mjs), counting the tool calls it really gets.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "./starter.mjs";
import { FIRST_LIST_MS, McpApps, proxyName, resultText, serverKey, Upstream, viewCsp } from "../desktop/mcp-apps.mjs";
import { linkCapabilities } from "../desktop/runtime.mjs";
import { MCP_URL } from "../desktop/composio.mjs";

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
  const client = { createSession: async (config) => make(config.sessionId, config), resumeSession: async (id, config) => make(id, config), deleteSession: async () => {} };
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

test("a server is looked at once, then run by Botkins: the harness doesn't get it, the bot gets its tools for the model", async (t) => {
  const { ws, bot, configs, requests, turn, discovered } = setup(t);
  // The first turn: the server isn't known yet, so it goes to the harness while Botkins looks at it.
  await ws.send(ws.createChat(bot.id), "Hello");
  assert.ok(Object.keys(configs.at(-1).mcp.servers).includes("clock"), "the harness has the server on the first turn");
  assert.ok(!configs.at(-1).tools.definitions.some((tool) => tool.name.startsWith("clock__")));
  await discovered();
  assert.equal(requests()[0].method, "initialize");
  assert.deepEqual(requests()[0].ui, { mimeTypes: ["text/html;profile=mcp-app"] }, "Botkins says it shows views");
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
  assert.deepEqual({ server: card.server, tool: card.tool, summary: card.summary }, { server: "clock", tool: "get_time", summary: "It is 12:01." });

  // What the chat keeps and a phone syncs has nothing of the view's own data.
  assert.ok(!JSON.stringify(ws.state).includes("view-only"), "_meta stays out of the workspace");
  const view = ws.mcpApps.view(chatId, card.id, { html: true });
  assert.deepEqual(view.input, { zone: "UTC" });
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

test("parallel calls of the same tool each get their own card with their own result", async (t) => {
  const { calls, turn, discovered } = setup(t);
  await discovered();
  const { run, tools } = await turn();
  const answers = await Promise.all([tools.clock__get_time.handler({ zone: "A" }), tools.clock__get_time.handler({ zone: "B" })]);
  assert.equal(calls("get_time"), 2);
  assert.equal(new Set(answers).size, 2);
  assert.equal(run.mcpApps.length, 2);
  assert.notEqual(run.mcpApps[0].id, run.mcpApps[1].id);
  assert.deepEqual(run.mcpApps.map((card) => card.summary).sort(), [...answers].sort());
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
  assert.match(csp.header, /script-src 'unsafe-inline' https:\/\/\*\.cdn\.example\.com;/);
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

test("a proactive look-around uses only annotated read tools, without publishing the tool's view", async (t) => {
  const { ws, bot, requests } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  ws.proactive.setBot(bot.id, { enabled: true, setUp: true, people: { owner: { on: true } } });
  const { chat, entry } = ws.proactive.routine(bot.id);
  const check = ws.proactive.wake(bot.id, "manual");
  const run = { id: "reading", proactive: true, chatId: chat.id, scheduleId: entry.id };
  const task = { run };
  ws.active.set(chat.id, task);
  const tools = await ws.proactive.sourceTools(bot, chat, run, task, check);
  assert.deepEqual(tools.map((tool) => tool.name), ["clock__get_time"]);
  const read = await tools[0].handler({ zone: "UTC" });
  assert.match(read, /^live-\w+ \(clock__get_time\)\nIt is 12:01\./);
  assert.equal(check.live[0].id, read.split(" ")[0]);
  assert.equal(requests().some((r) => r.method === "resources/read"), false);
  assert.equal(run.mcpApps, undefined);
  bot.mcpOff = ["clock-id"];
  await assert.rejects(tools[0].handler({}), /no longer enabled/);
  assert.deepEqual(await ws.proactive.sourceTools(bot, chat, run, task, check), []);
});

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

test("a hung routed server is bounded by readyMs, enters backoff, and recovers cleanly once retryMs passes", async (t) => {
  const { ws, bot } = setup(t);
  let clock = 1_000;
  const hung = { id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true, oauth: {} };
  const healthy = { id: "clock-id", name: "clock", type: "stdio", command: process.execPath, args: [SERVER], enabled: true };
  ws.state.mcpServers.splice(0, 1, hung, healthy);
  ws.mcpApps.close();
  ws.mcpApps = new McpApps(ws, { readyMs: 80, retryMs: 500, now: () => clock });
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
  assert.equal(ws.mcpApps.failed.has(hung.id), true);
  assert.equal(ws.mcpApps.failed.has(healthy.id), false);

  // Turn 2 within retryMs: skips the hung server immediately (no second readyMs stall).
  clock += 100;
  const t1 = Date.now();
  const second = await ws.mcpApps.prepare(bot);
  assert.ok(Date.now() - t1 < 40, "in-backoff turn does not stall again");
  assert.equal(second.has("clock"), true);
  assert.equal(second.has("composio"), false);
  assert.equal(hungAttempts, 1);

  // Turn 3 after retryMs: evicts and closes the stuck upstream, connects fresh, and succeeds.
  clock += 500;
  const third = await ws.mcpApps.prepare(bot);
  assert.equal(closedHung, 1, "stale unsettled upstream is closed before retry");
  assert.equal(hungAttempts, 2);
  assert.equal(third.has("composio"), true);
  assert.equal(ws.mcpApps.failed.has(hung.id), false);

  // A late rejection from the evicted first upstream must not poison the healthy replacement.
  rejectFirst(new Error("late failure"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ws.mcpApps.failed.has(hung.id), false);
  assert.equal((await ws.mcpApps.prepare(bot)).has("composio"), true);
});

test("a slow connect that finishes after readyMs never mutates the earlier result and clears backoff for the next turn", async (t) => {
  const { ws, bot } = setup(t);
  let clock = 5_000;
  const composio = { id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true, oauth: {} };
  ws.state.mcpServers.splice(0, 1, composio);
  ws.mcpApps.close();
  ws.mcpApps = new McpApps(ws, { readyMs: 60, retryMs: 60_000, now: () => clock });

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
  assert.equal(ws.mcpApps.failed.has(composio.id), true);

  // Turn 2 while still connecting skips immediately without starting a duplicate tools() pass.
  clock += 80;
  const second = await ws.mcpApps.prepare(bot);
  assert.equal(second.size, 0);
  assert.equal(toolCalls, 1);

  // Background connect finishes: first's map stays untouched, backoff clears immediately.
  finishTools();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(first.size, 0, "timed-out prepare() result is not mutated asynchronously");
  assert.equal(ws.mcpApps.failed.has(composio.id), false);

  // Turn 3 (still inside retryMs) gets the warm tools right away with no second tools() pass.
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
  ws.mcpApps = new McpApps(ws, { readyMs: 5_000, retryMs: 60_000, now: () => clock });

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
  assert.equal(ws.mcpApps.failed.has(composio.id), true);

  // Editing server settings clears backoff immediately instead of waiting retryMs.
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
