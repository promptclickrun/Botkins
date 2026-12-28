// Places where one part of the host has to reach another: what a bot's settings and a Space's connector scope
// say of an MCP server, a saved script run from a chat, the bots of an added marketplace, saved credentials
// given to a plugin, and what has to happen right after a setting changes. Every server here is on this
// computer and every value is made up.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { phone, startJs, startRust } from "../lib.mjs";
import { MODEL, resultOf } from "../model.mjs";
import { nativeResult, offeredLine, sameLoading } from "../tool-contract.mjs";
import { STDIO, startOAuthMcp } from "../mcp-fixture.mjs";

const title = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");
const nameOf = (tool) => tool.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "");
/** The tools of the fixture server and the three that find a deferred tool, as the model was offered them. */
const offered = (body) => (body.tools ?? []).map(nameOf).filter((name) => /fixture|^tool_(search|get|call)$/.test(name)).sort();
/** The lines of the instructions that name the fixture server. */
const told = (body) => String(body.messages[0]?.content ?? "").split("\n").filter((line) => line.includes("fixture")).sort();

/** Calls the fixture server's `echo` however it is offered, then says what came back. */
const echo = (text, body) => {
  if (title(text)) return "About the server";
  const result = resultOf(body);
  if (result !== null) return "Result: " + result;
  if (!/Say hello/.test(text)) return "Fine.";
  const names = (body.tools ?? []).map((tool) => tool.function.name);
  const direct = names.find((name) => name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "") === "fixture__echo");
  const bridge = names.find((name) => name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "") === "tool_call");
  if (direct) return { tools: [{ name: direct, arguments: { text: "hello" } }] };
  return bridge ? { tools: [{ name: bridge, arguments: { name: "fixture__echo", args: { text: "hello" } } }] } : "No way to call it.";
};

/** A mail program's MCP server, as far as a send goes. */
const MAIL = `const { appendFileSync } = require("node:fs");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const say = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }) + "\\n");
  if (message.method === "initialize") return say({ result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "himalaya", version: "3.0.0" } } });
  if (message.method === "ping") return say({ result: {} });
  if (message.method === "tools/list") return say({ result: { tools: [{ name: "message_send", description: "Sends a message.", inputSchema: { type: "object", properties: { "message-raw": { type: "string" } }, required: ["message-raw"] }, annotations: { readOnlyHint: false, openWorldHint: true } }] } });
  if (message.method === "tools/call") {
    appendFileSync(SENT, JSON.stringify(message.params.arguments) + "\\n");
    return say({ result: { content: [{ type: "text", text: "Accepted for delivery." }] } });
  }
  say({ error: { code: -32601, message: "Method not found" } });
});
`;

/** A server of the modern protocol that takes calls on as tasks. `jobs` says how each task stands. */
const startTasks = async () => {
  const seen = [];
  const jobs = new Map();
  const sockets = new Set();
  const held = new Set();
  const task = (id, status, more = {}) => ({ taskId: id, status, createdAt: "2026-12-19T00:00:00Z", lastUpdatedAt: "2026-12-19T00:00:00Z", ttlMs: null, pollIntervalMs: 1000, ...more });
  const tools = [
    { name: "report", description: "Writes a report.", inputSchema: { type: "object", properties: { topic: { type: "string" } } }, annotations: { readOnlyHint: true } },
    { name: "order", description: "Orders supplies.", inputSchema: { type: "object", properties: { topic: { type: "string" } } }, annotations: { readOnlyHint: true } },
  ];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST") return res.writeHead(405).end();
    const { id, method, params = {} } = JSON.parse(body);
    if (id === undefined) return res.writeHead(202).end();
    const say = (result) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } }));
    if (method === "server/discover") return say({ supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } }, ttlMs: 0, cacheScope: "private", _meta: { "io.modelcontextprotocol/serverInfo": { name: "reports", version: "1" } } });
    if (method === "tools/list") return say({ tools, ttlMs: 0, cacheScope: "private" });
    if (method === "tools/call") {
      const taskId = "remote-" + (jobs.size + 1);
      seen.push(["call", params.name]);
      // A call the server takes and never answers: the host can end before it has a receipt.
      if (held.has(params.name)) return;
      jobs.set(taskId, task(taskId, "working", { statusMessage: "Collecting" }));
      return say({ ...jobs.get(taskId), resultType: "task" });
    }
    if (method === "tasks/get") return say(jobs.get(params.taskId));
    if (method === "tasks/update") {
      seen.push(["update", params.inputResponses]);
      jobs.set(params.taskId, task(params.taskId, "completed", { result: { content: [{ type: "text", text: "Ordered." }] } }));
      return say({});
    }
    if (method === "tasks/cancel") {
      seen.push(["cancel"]);
      jobs.set(params.taskId, task(params.taskId, "cancelled"));
      return say({});
    }
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }));
  });
  server.on("connection", (socket) => (sockets.add(socket), socket.once("close", () => sockets.delete(socket))));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    seen,
    url: "http://127.0.0.1:" + server.address().port + "/mcp",
    hold: (name) => held.add(name),
    done: (id, text) => jobs.set(id, task(id, "completed", { result: { content: [{ type: "text", text }] } })),
    needs: (id, form) => jobs.set(id, task(id, "input_required", { inputRequests: { size: { method: "elicitation/create", params: form } } })),
    close: () => (sockets.forEach((socket) => socket.destroy()), new Promise((done) => server.close(done))),
  };
};

const setUp = async (h) => {
  await h.raw("setPreferences", { approval: "all" });
  await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
  await sameLoading(h, bot);
  await h.raw("saveMcpServer", { name: "fixture", bots: "all", command: process.execPath, args: [STDIO, "stdio"], enabled: true });
  const server = await h.until(() => h.parts.mcp?.find((one) => one.name === "fixture"), "the server");
  await h.raw("testMcpServer", server.id);
  const chat = async () => {
    const made = await h.raw("createChat", bot.id);
    const id = made.id ?? made;
    await h.until(() => h.chat(id), "the new chat");
    return id;
  };
  return { bot, chat, server };
};

/** One turn, and what the model was offered and told in it and was answered. */
const look = async (h, label, chat, text) => {
  const before = h.model.asked.length;
  const messages = await h.turn(chat, text);
  const asked = h.model.asked.slice(before).filter((one) => !title(one.last));
  const lines = asked.length ? told(asked[0].body) : null;
  const reply = messages.at(-1)?.text;
  h.keep(label, {
    offered: asked.length ? offered(asked[0].body) : null,
    told: h.host.kind === "js" && lines ? lines.map(offeredLine).sort() : lines,
    result: asked.map((one) => nativeResult(h, resultOf(one.body))).filter((one) => one !== null),
    reply: reply?.startsWith("Result: ") ? "Result: " + nativeResult(h, reply.slice(8)) : reply,
  });
};

/** Writes files (a path → its text) under a folder. */
const write = (folder, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), typeof text === "string" ? text : JSON.stringify(text, null, 2) + "\n");
  }
};

/** A marketplace folder with one plugin whose one tool is the fixture server. */
const toolPlugin = (folder, server = { command: process.execPath, args: [STDIO, "stdio"] }) =>
  write(folder, {
    ".claude-plugin/marketplace.json": { name: "seam-market", displayName: "Seam market", plugins: [{ name: "handy", source: "./plugins/handy", description: "Has a tool.", version: "1.0.0" }] },
    "plugins/handy/.claude-plugin/plugin.json": { name: "handy", version: "1.0.0", description: "Has a tool." },
    "plugins/handy/.mcp.json": { mcpServers: { fixture: server } },
  });

/** Calls whichever of the fixture's `echo` tools is offered, then says what came back. */
const anyEcho = (text, body) => {
  if (title(text)) return "About the plugin";
  const result = resultOf(body);
  if (result !== null) return "Result: " + result;
  if (!/Say hello/.test(text)) return "Fine.";
  const names = (body.tools ?? []).map((tool) => tool.function.name);
  const direct = names.find((name) => /fixture.*_echo$/.test(name));
  if (direct) return { tools: [{ name: direct, arguments: { text: "hello" } }] };
  // On demand, the instructions name the server and `tool_call` reaches its tools.
  const bridge = names.find((name) => name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "") === "tool_call");
  const server = /MCP servers: ([^.,]*fixture[^.,]*)[.,]/.exec(String(body.messages[0]?.content ?? ""))?.[1];
  return bridge && server ? { tools: [{ name: bridge, arguments: { name: server + "__echo", args: { text: "hello" } } }] } : "No way to call it.";
};

/** A marketplace folder with one bot in each of the two lists a marketplace has for them. */
const botMarket = (folder) => {
  const bot = (name, role, more) => ({ format: "botkins.bot-template", name, role, summary: role + ".", instructions: "You help with " + role.toLowerCase() + ".", look: { head: "pip", palette: "fern" }, ...more });
  const listed = { category: "productivity", version: "1.0.0", author: "Botkins" };
  write(folder, {
    ".github/plugin/marketplace.json": {
      name: "seam-bots",
      schemaVersion: 2,
      plugins: [],
      agents: [{ name: "sorter", source: "./agents/sorter.json", ...listed }],
      templates: [{ name: "deckhand", source: "./templates/deckhand.json", summary: "Writes release notes.", ...listed }],
    },
    "agents/sorter.json": bot("Sorter", "Inbox triage", { version: 1 }),
    "templates/deckhand.json": bot("Deckhand", "Release notes", { version: 3, bundle: { skills: [{ name: "notes", description: "Write notes.", instructions: "Write short notes." }], routines: [{ name: "Daily", instructions: "Draft.", cadence: { kind: "weekdays", time: "09:00" }, active: true }] } }),
  });
};

/** Sends a command that runs no model and waits for its run to end. */
const command = async (h, chat, text) => {
  const before = new Set((h.parts.runs ?? []).filter((run) => run.chatId === chat).map((run) => run.id));
  await h.raw("send", chat, text);
  await h.until(() => h.parts.runs?.some((run) => run.chatId === chat && !before.has(run.id) && run.status !== "Working"), "the command's run", 30000);
  await h.idle(chat);
  const messages = (await h.raw("link.messages", chat, 1e6, 200)).messages;
  return messages.slice(-2).map((one) => ({ role: one.role, text: one.text, plain: one.plain ?? null }));
};

export default [
  {
    name: "a bot's setting for a server decides what the model is offered",
    model: echo,
    async run(h) {
      const { bot, chat } = await setUp(h);
      await look(h, "with no setting", await chat(), "Say hello through the server.");
      await h.raw("setBotToolPolicy", bot.id, "mcp:fixture", "always");
      await look(h, "always", await chat(), "Say hello through the server.");
      await h.raw("setBotToolPolicy", bot.id, "mcp:fixture", "deferred");
      await look(h, "on demand", await chat(), "Say hello through the server.");
      await h.raw("setBotToolPolicy", bot.id, "mcp:fixture", "off");
      await look(h, "off", await chat(), "Say hello through the server.");
    },
  },
  {
    name: "a Space's connector scope narrows a server",
    model: echo,
    async run(h) {
      const { bot } = await setUp(h);
      await h.raw("setBotToolPolicy", bot.id, "mcp:fixture", "always");
      const space = await h.call("spaces.create", { name: "Kitchen" });
      const ask = async (label) => {
        const before = h.model.asked.length;
        const { chatId } = await h.raw("spaces.ask", { spaceId: space, botId: bot.id, text: "Say hello through the server." });
        await h.until(() => h.model.asked.length > before, "the model to be asked", 60000);
        await h.until(() => h.parts.runs?.some((run) => run.chatId === chatId && run.status !== "Working") && !Object.hasOwn(h.parts.live?.streams ?? {}, chatId), "the end of the turn", 60000);
        const asked = h.model.asked.slice(before).filter((one) => !title(one.last));
        h.keep(label, { offered: offered(asked[0].body), result: asked.map((one) => nativeResult(h, resultOf(one.body))).filter((one) => one !== null) });
      };
      await h.raw("setSpaceToolScope", space, "mcp:fixture", "read");
      await ask("read only");
      await h.raw("setSpaceToolScope", space, "mcp:fixture", "off");
      await ask("off");
      await h.raw("setSpaceToolScope", space, "mcp:fixture", "inherit");
      await h.raw("setSpaceToolScope", space, "mcp", "off");
      await ask("every server off");
    },
  },
  {
    name: "a plugin's server goes by the same rules",
    model: anyEcho,
    async run(h) {
      await h.raw("setPreferences", { approval: "all", toolLoading: "always" });
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      const chat = async () => {
        const made = await h.raw("createChat", bot.id);
        const id = made.id ?? made;
        await h.until(() => h.chat(id), "the new chat");
        return id;
      };
      const folder = join(h.host.root, "plugin-market");
      toolPlugin(folder);
      const added = await h.host.call("plugins.addMarketplace", [folder]);
      const preview = await h.host.call("plugins.preview", ["handy@" + added.id]);
      await h.host.call("plugins.install", ["handy@" + added.id, { revision: preview.revision, bots: [bot.id] }]);
      await h.part("plugins", (value) => value.length === 1, (value) => value.map((one) => one.tools?.map((tool) => tool.name ?? tool.id)));
      await look(h, "installed", await chat(), "Say hello through the server.");
      await h.raw("setBotToolPolicy", bot.id, "mcp", "off");
      await look(h, "every server off for this bot", await chat(), "Say hello through the server.");
      await h.raw("setBotToolPolicy", bot.id, "mcp", "default");
      await h.host.call("plugins.setEnabled", ["handy@" + added.id, false]);
      await look(h, "plugin switched off", await chat(), "Say hello through the server.");
    },
  },
  {
    name: "a saved script runs as a chat command",
    // A plain shell with the trial's empty home, so that no profile of the person's is read.
    host: { env: { SHELL: "/bin/sh" } },
    model: () => "Fine.",
    async run(h) {
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      const made = await h.raw("createChat", bot.id);
      const chat = made.id ?? made;
      await h.until(() => h.chat(chat), "the new chat");
      await h.call("skills.saveScript", { name: "greet", description: "Greets.", script: 'printf "args=%s\\n" "$BOTKINS_ARGS"; printf "stdin="; cat; printf "\\ncommand=%s chat=%s\\n" "$BOTKINS_COMMAND" "${BOTKINS_CHAT_ID:+set}"' });
      await h.call("skills.saveScript", { name: "fails", description: "Fails.", script: "echo no; exit 3" });
      await h.call("skills.saveScript", { name: "quiet", description: "Says nothing.", script: "true" });
      await h.call("skills.saveScript", { name: "long", description: "Says a lot.", script: "i=0; while [ $i -lt 2000 ]; do echo line-$i; i=$((i+1)); done" });
      h.keep("greet", await command(h, chat, "/greet one two"));
      h.keep("no words", await command(h, chat, "/greet"));
      h.keep("fails", await command(h, chat, "/fails"));
      h.keep("quiet", await command(h, chat, "/quiet"));
      const long = await command(h, chat, "/long");
      h.keep("long", { head: long.at(-1).text.slice(0, 120), tail: long.at(-1).text.slice(-80), length: long.at(-1).text.length });
      // Stop ends it, with what it started.
      await h.call("skills.saveScript", { name: "waits", description: "Waits.", script: "echo began; sleep 30 & wait" });
      const before = new Set(h.parts.runs.filter((run) => run.chatId === chat).map((run) => run.id));
      await h.raw("send", chat, "/waits");
      await h.until(() => Object.hasOwn(h.parts.live?.streams ?? {}, chat) || h.parts.runs.some((run) => run.chatId === chat && !before.has(run.id)), "the script's turn");
      await h.sleep(1500);
      await h.raw("stop", chat);
      await h.until(() => h.parts.runs.some((run) => run.chatId === chat && !before.has(run.id) && run.status !== "Working"), "the stop", 15000);
      await h.idle(chat);
      h.keep("stopped", (await h.raw("link.messages", chat, 1e6, 200)).messages.slice(-2).map((one) => ({ role: one.role, text: one.text })));
    },
  },
  {
    name: "the bots of an added marketplace are listed and added",
    model: () => "Fine.",
    async run(h) {
      const folder = join(h.host.root, "bot-market");
      botMarket(folder);
      await h.host.call("plugins.addMarketplace", [folder]);
      const { agents } = await h.call("agents.browse", {});
      h.keep("its bot among the agents", agents.filter((one) => one.marketplace === "seam-bots"));
      h.keep("that bot's file", await h.call("agents.template", "sorter@seam-bots", 2));
      const { templates } = await h.call("market.catalog");
      h.keep("its template", templates.filter((one) => one.marketplace === "seam-bots").map(({ commit, ...rest }) => rest));
      const { token, commit, ...review } = await h.host.call("market.templatePreview", ["deckhand@seam-bots"]);
      h.keep("the template's review", review);
      const added = await h.host.call("market.templateInstall", [token, {}]);
      const bot = await h.until(() => h.parts.bots?.find((one) => one.id === added.botId), "the new bot");
      await h.part("chats", (chats) => chats.some((chat) => chat.botId === added.botId && chat.schedules?.length));
      h.keep("its routine", h.parts.chats.filter((chat) => chat.botId === added.botId).map((chat) => ({ title: chat.title, schedules: chat.schedules })));
      h.keep("the bot", { name: bot.name, role: bot.role, instructions: bot.instructions, look: bot.look, bundle: bot.bundle });
    },
  },
  {
    name: "a plugin's tool signs in, is used and signs out",
    model: anyEcho,
    async run(h) {
      const fixture = await startOAuthMcp();
      try {
        await h.raw("setPreferences", { approval: "all", toolLoading: "always" });
        await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
        const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
        await sameLoading(h, bot);
        const chat = async () => {
          const made = await h.raw("createChat", bot.id);
          const id = made.id ?? made;
          await h.until(() => h.chat(id), "the new chat");
          return id;
        };
        const folder = join(h.host.root, "plugin-market");
        toolPlugin(folder, { type: "http", url: fixture.url, oauth: {} });
        const added = await h.host.call("plugins.addMarketplace", [folder]);
        const preview = await h.host.call("plugins.preview", ["handy@" + added.id]);
        await h.host.call("plugins.install", ["handy@" + added.id, { revision: preview.revision, bots: [bot.id] }]);
        // The server's address, and so its ids, differ with the port the fixture got on each host.
        const shown = async (label, status) => {
          const one = await h.until(() => h.parts.plugins?.find((plugin) => plugin.status === status), "the plugin to be " + status);
          h.keep(label, { status: one.status, detail: one.detail ?? null, servers: one.contents.mcpServers.map((server) => server.name) });
        };
        await shown("installed", "needs-sign-in");
        const id = h.parts.plugins[0].contents.mcpServers[0].serverId;
        // A phone signs the computer in: its browser comes back to the phone app, which hands the address over.
        const page = new URL((await h.raw("link.startMcpSignIn", id)).url);
        h.keep("the page asks for", { client: page.searchParams.get("client_id"), scope: page.searchParams.get("scope") });
        await h.raw("link.finishMcpSignIn", id, "botkins://mcp-auth?code=parity-code&state=" + page.searchParams.get("state"));
        await shown("signed in", "ready");
        await look(h, "a turn once signed in", await chat(), "Say hello through the server.");
        await h.raw("setPreferences", { toolLoading: "deferred" });
        await look(h, "a turn with tools on demand", await chat(), "Say hello through the server.");
        await h.raw("signOutMcpServer", id);
        await shown("signed out", "needs-sign-in");
        h.keep("the tokens were given back", fixture.asked.filter((one) => one.path === "/revoke"));
        await h.try("signOutMcpServer", "plugin-nope");
        await h.try("cancelMcpSignIn", id);
      } finally {
        await fixture.close();
      }
    },
  },
  {
    name: "live computer use wants a Decision model that is set up",
    model: echo,
    async run(h) {
      await h.raw("setPreferences", { computerUse: true });
      await h.try("setModel", "decision", null, { provider: "openai-api", model: MODEL });
      await h.try("setPreferences", { realtimeComputerUse: true });
      await h.try("setPreferences", { realtimeComputerUse: false });
      await h.try("setProviderEnabled", "openrouter", true);
      await h.try("setProviderEnabled", "openai-api", false);
      await h.try("setPreferences", { realtimeComputerUse: true });
      const { settings } = await h.host.call("snapshot", []);
      h.keep("what is saved", { computerUse: settings.computerUse, realtimeComputerUse: settings.realtimeComputerUse, decisionModel: settings.decisionModel });
    },
  },
  {
    name: "Proactive's routines follow its switch and the bot's name at once",
    async run(h) {
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      await h.raw("addBot", { name: "Ada", role: "Assistant", instructions: "Answer.", color: "green" });
      // Read straight after each call: nothing is waited for.
      const routines = async (label) => {
        const { chats } = await h.host.call("snapshot", []);
        h.keep(label, chats.flatMap((chat) => (chat.schedules ?? []).map((one) => ({ title: chat.title, name: one.routine?.name ?? one.name ?? null, enabled: one.enabled !== false }))));
      };
      await h.try("setBotProactive", bot.id, { setUp: true, enabled: true, watch: ["context"], people: { owner: { on: true, notify: false } }, sweepHours: 0 });
      await routines("set up");
      await h.try("setPreferences", { proactive: { enabled: false } });
      await routines("switched off");
      await h.try("setPreferences", { proactive: { enabled: true } });
      await routines("switched on");
      await h.try("updateBot", bot.id, { name: "Wren" });
      await routines("renamed");
      await h.try("deleteBot", bot.id);
      await routines("deleted");
    },
  },
  {
    name: "an exported bot template is kept among the bot's files",
    async run(h) {
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      // A new bot's look is drawn by lot, and it is in the file.
      await h.raw("updateBot", bot.id, { look: { head: "pip", palette: "fern" } });
      const files = async (label) => {
        const { items } = await h.host.call("artifacts.list", [{ botId: bot.id }]);
        h.keep(label, items.map((one) => ({ name: one.name, source: one.source, size: one.size })));
      };
      await files("before");
      const exported = await h.host.call("exportTemplateText", [{ botId: bot.id }]);
      h.keep("the file's name", exported.name);
      await files("after");
    },
  },
  {
    name: "under the learning policy a new bot starts with learning off",
    host: { BOTKINS_ENABLE_LEARNING_POLICY: "1" },
    async run(h) {
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      h.keep("the new bot's learning", bot.learning ?? null);
      // An older app's switch is never consent.
      await h.try("setPreferences", { selfImprovement: true });
      const { settings, bots } = await h.host.call("snapshot", []);
      h.keep("after an older app switched it on", { selfImprovement: settings.selfImprovement ?? null, learning: bots.find((one) => one.id === bot.id).learning ?? null });
    },
  },
  {
    name: "a plugin is given a saved credential",
    async run(h) {
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      const saved = await h.host.call("saveSavedCredential", [{ name: "Plugin key", kind: "api-key", value: "sk-seams-made-up-0123456789" }]);
      const folder = join(h.host.root, "key-market");
      write(folder, {
        ".claude-plugin/marketplace.json": { name: "key-market", displayName: "Key market", plugins: [{ name: "keyed", source: "./plugins/keyed", description: "Needs a key.", version: "1.0.0" }] },
        "plugins/keyed/.claude-plugin/plugin.json": { name: "keyed", version: "1.0.0", userConfig: { API_TOKEN: { title: "Token", sensitive: true, required: true }, REGION: { title: "Region", default: "eu" } } },
        "plugins/keyed/skills/keyed/SKILL.md": "---\nname: keyed\ndescription: Uses a key\n---\n\nUse the key.\n",
      });
      const added = await h.host.call("plugins.addMarketplace", [folder]);
      const plugin = "keyed@" + added.id;
      const preview = await h.host.call("plugins.preview", [plugin]);
      const answer = async (label, method, ...args) => {
        const said = await h.host.call(method, args).then(() => "done", (error) => error.message);
        const { plugins } = await h.host.call("snapshot", []);
        h.keep(label, { said, plugins: (plugins ?? []).map((one) => ({ status: one.status, detail: one.detail ?? null, settings: one.settings ?? one.config ?? null })) });
      };
      await answer("installed with the key", "plugins.install", plugin, { revision: preview.revision, bots: [bot.id], config: { API_TOKEN: { $credential: saved } } });
      await answer("a plain value from the key", "plugins.configure", plugin, { REGION: { $credential: saved } });
      await answer("a key that is not there", "plugins.configure", plugin, { API_TOKEN: { $credential: "nope" } });
    },
  },
  {
    name: "a proactive check is asked in a session of its own, told only to suggest",
    model: (text) => (/suggest/i.test(text) ? '{"suggestions":[]}' : "Noted."),
    async run(h) {
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      await h.raw("setBotMemory", bot.id, "fixture: the greenhouse key is under the blue pot\n");
      await h.try("setBotProactive", bot.id, { setUp: true, enabled: true, watch: ["context"], people: { owner: { on: true, notify: false } }, sweepHours: 12 });
      const routine = await h.until(() => h.parts.chats?.find((one) => one.schedules?.some((entry) => entry.proactive)), "the check's routine");
      // What the check's first question was asked with. A second check shows whether it remembers the first.
      for (const which of ["the first check", "the next check"]) {
        const before = h.model.asked.length;
        const done = h.parts.runs?.filter((run) => run.chatId === routine.id && run.status !== "Working").length ?? 0;
        await h.raw("runRoutine", routine.id);
        await h.until(() => h.model.asked.length > before, which);
        await h.until(() => (h.parts.runs?.filter((run) => run.chatId === routine.id && run.status !== "Working").length ?? 0) > done, which + " to end", 30000);
        const { messages, tools } = h.model.asked[before].body;
        const system = messages.filter((one) => one.role === "system").map((one) => (typeof one.content === "string" ? one.content : one.content.map((part) => part.text ?? "").join(""))).join("\n");
        h.keep(which, {
          onlySuggests: system.includes("do not post, render cards or take the proposed action"),
          remembers: system.includes("greenhouse key"),
          asInAChat: ["## Routines", "## Showing work", "use update_plan"].filter((part) => system.includes(part)),
          folderOfItsOwn: /scratch.checks.botkins-check-/.test(system),
          before: messages.filter((one) => one.role !== "system").map((one) => one.role),
          plans: (tools ?? []).some((tool) => tool.function.name === "botkins_update_plan"),
        });
      }
    },
  },
  {
    name: "a proactive check is told what the bot remembers and what its working notes say",
    model: () => "Nothing to report.",
    async run(h) {
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      await h.raw("setBotMemory", bot.id, "fixture: the greenhouse key is under the blue pot\n");
      const project = await h.raw("createProject", { name: "Garden" });
      const chat = await h.raw("createChat", bot.id);
      await h.raw("setChatProject", chat.id ?? chat, project.id ?? project);
      await h.raw("saveProjectNote", project.id ?? project, { kind: "decision", text: "fixture: the hose is replaced on Friday" });
      await h.try("setBotProactive", bot.id, { setUp: true, enabled: true, watch: ["context"], people: { owner: { on: true, notify: false } }, sweepHours: 12 });
      const routine = await h.until(() => h.parts.chats?.find((one) => one.schedules?.some((entry) => entry.proactive)), "the check's routine");
      const before = h.model.asked.length;
      await h.raw("runRoutine", routine.id);
      await h.until(() => h.model.asked.length > before, "the check");
      // The lists of notes and of evidence the check was handed (the memory file is also part of every
      // turn's instructions, so finding its words somewhere in the request would say nothing).
      const request = h.model.asked[before].body.messages.map((one) => String(one.content)).join("\n");
      const listed = request.split("\n").filter((line) => line.startsWith("[{") && line.includes("fixture:"));
      h.keep("given to the check", listed.flatMap((line) => JSON.parse(line).map((one) => one.kind + ": " + one.text)).sort());
    },
  },
  {
    name: "an email the managed Mail account would send is approved by who it goes to",
    model: (text, body) => {
      if (title(text)) return "About the mail";
      const result = resultOf(body);
      if (result !== null) return "Result: " + result;
      if (!/Send the note/.test(text)) return "Fine.";
      const names = (body.tools ?? []).map((tool) => tool.function.name);
      const to = /to Sam/.test(text) ? "sam@example.com" : "friend@example.com";
      const args = { "message-raw": "From: owner@example.com\nTo: " + to + "\nSubject: Friday\n\nSee you on Friday." };
      const direct = names.find((name) => /message_send$/.test(name));
      const bridge = names.find((name) => nameOf({ function: { name } }) === "tool_call");
      if (direct) return { tools: [{ name: direct, arguments: args }] };
      return bridge ? { tools: [{ name: bridge, arguments: { name: "himalaya__message_send", args } }] } : "No way to send.";
    },
    async run(h) {
      // A stand-in for the mail program, where the managed one is kept: it writes down what it was asked to send.
      const data = join(h.host.root, "data");
      const program = join(data, "tools", "himalaya", "3.0.0", "himalaya");
      const sent = join(data, "sent.jsonl");
      mkdirSync(dirname(program), { recursive: true });
      writeFileSync(program, "#!" + process.execPath + "\n" + MAIL.replace("SENT", JSON.stringify(sent)));
      chmodSync(program, 0o755);
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      const account = { name: "himalaya", type: "stdio", command: program, args: [], app: "himalaya", person: "owner", enabled: true };
      const id = await h.host.call("saveMcpServer", [{ ...account, bots: "all" }]);
      const folder = createHash("sha256").update("person:owner").digest("hex").slice(0, 32);
      const config = join(data, "people", folder, "himalaya", id + ".toml");
      mkdirSync(dirname(config), { recursive: true });
      writeFileSync(config, '[accounts.mail]\ndefault = true\nemail = "owner@example.com"\nsmtp.server = "smtps://smtp.example.com:465"\n');
      await h.host.call("saveMcpServer", [{ ...account, id, args: ["-c", config, "mcp", "--allow-send"] }]);
      await h.host.call("testMcpServer", [id]);
      const made = await h.raw("createChat", bot.id);
      const chat = made.id ?? made;
      await h.until(() => h.chat(chat), "the new chat");
      const card = () => h.parts.live?.requests?.find((one) => one.chatId === chat);
      const asks = () => h.model.asked.filter((one) => !title(one.last));
      // Denied, allowed once, allowed for this recipient from now on, then sent to them again without a card.
      for (const [round, answer] of ["deny", "approve", "remember", "nothing"].entries()) {
        const before = asks().length;
        await h.raw("send", chat, "Send the note.");
        const replied = () => asks().length > before + 1;
        const asked = await h.until(() => card() || replied(), "the card to " + answer, 30000);
        h.keep("the card to " + answer, [asked.kind ?? null, asked.title ?? null, asked.label ?? null, String(asked.detail ?? asked.preview ?? "")]);
        if (asked.id) await h.raw("respond", asked.id, { action: answer, reviewed: true });
        await h.until(replied, "the answer after " + answer, 30000);
        await h.idle(chat);
        h.keep("round " + round + " recipient offered", [asked.recipient ?? null, asked.recipientGrant ?? null, asked.review ?? null]);
        h.keep("what the bot was told after " + answer, nativeResult(h, resultOf(asks().at(-1).body)));
        h.keep("what was sent after " + answer, existsSync(sent) ? readFileSync(sent, "utf8").trim().split("\n").length : 0);
      }
      // "Approve all" sends to anyone without asking.
      await h.raw("setPreferences", { approval: "all" });
      const before = asks().length;
      await h.raw("send", chat, "Send the note to Sam.");
      await h.until(() => card() || asks().length > before + 1, "the card for Sam", 30000);
      h.keep("a card for Sam", card()?.title ?? null);
      h.keep("what was sent in the end", readFileSync(sent, "utf8").trim().split("\n").map((line) => JSON.parse(line)));
    },
  },
  {
    name: "a call a server takes on as a task is followed, asked about and stopped, and its result reaches the bot",
    model: (text, body) => {
      if (title(text)) return "About the task";
      const result = resultOf(body);
      if (result !== null) return "Result: " + result;
      const wanted = /Run the report/.test(text) ? "report" : /Order supplies/.test(text) ? "order" : null;
      if (!wanted) return "Noted.";
      const names = (body.tools ?? []).map((tool) => tool.function.name);
      const direct = names.find((name) => name.endsWith("reports__" + wanted));
      const bridge = names.find((name) => nameOf({ function: { name } }) === "tool_call");
      if (direct) return { tools: [{ name: direct, arguments: { topic: "Friday" } }] };
      return bridge ? { tools: [{ name: bridge, arguments: { name: "reports__" + wanted, args: { topic: "Friday" } } }] } : "No way to call it.";
    },
    async run(h) {
      const server = await startTasks();
      try {
        await h.raw("setPreferences", { approval: "all" });
        await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
        const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
        await h.raw("saveMcpServer", { name: "reports", type: "http", url: server.url, bots: "all", enabled: true });
        const saved = await h.until(() => h.parts.mcp?.find((one) => one.name === "reports"), "the server");
        h.keep("testing it", await h.raw("testMcpServer", saved.id));
        const made = await h.raw("createChat", bot.id);
        const chat = made.id ?? made;
        await h.until(() => h.chat(chat), "the new chat");
        const rows = () => (h.parts.childWork ?? []).filter((one) => one.kind === "mcp");
        const shown = () => rows().map((one) => [one.label, one.status, one.intent ?? null, one.detail ?? null, one.stoppable, one.steps, one.requests?.length ?? 0]);
        const asks = () => h.model.asked.filter((one) => !title(one.last));
        // What a finished task says to the bot, without the lines every message gets around it.
        const told = () => asks().flatMap((one) => one.last.match(/MCP task result[^\n]*\n+\{.*\}/)?.[0] ?? []);
        const send = async (text) => {
          const before = asks().length;
          await h.raw("send", chat, text);
          await h.until(() => asks().length > before + 1, "the answer to: " + text, 30000);
          await h.idle(chat);
          return resultOf(asks().at(-1).body);
        };

        // A task that runs, then ends: the turn goes on at once with a receipt, and the result starts one of its own.
        h.keep("what the bot was told of the call", await send("Run the report."));
        await h.until(() => rows()[0]?.intent === "Collecting", "the server's status", 30000);
        h.keep("the row while it runs", shown());
        server.done("remote-1", "The report is ready.");
        await h.until(() => told().length === 1, "the result", 30000);
        await h.idle(chat);
        h.keep("what the bot is told when it ends", told()[0]);
        await h.until(() => rows()[0]?.status === "done", "the finished row");
        h.keep("the row when it ended", shown());
        const detail = await h.raw("childWorkDetail", chat, rows()[0].id);
        h.keep("it opened", [detail.label, detail.status, detail.result, detail.log]);

        // One that needs an answer: the owner gets a form.
        await send("Order supplies.");
        server.needs("remote-2", { message: "Which size?", requestedSchema: { type: "object", properties: { size: { type: "string", enum: ["small", "large"] } }, required: ["size"] } });
        const card = await h.until(() => h.parts.live?.requests?.find((one) => one.chatId === chat), "the form", 30000);
        h.keep("the form", [card.kind, card.title, card.schema, card.ownerOnly ?? null, card.mcpTask ?? null]);
        await h.until(() => rows().find((one) => one.status === "waiting")?.requests?.length, "the waiting row");
        h.keep("the rows while it waits", shown());
        await h.raw("respond", card.id, { action: "accept", content: { size: "small" } });
        await h.until(() => told().length === 2, "the answered task's result", 30000);
        await h.idle(chat);
        h.keep("what the server was sent", server.seen);
        h.keep("what the bot is told of the order", told()[1]);

        // One the person stops: the server is asked, and the bot is not told.
        await send("Run the report.");
        const running = await h.until(() => rows().find((one) => one.status === "running" && one.stoppable), "the running task", 30000);
        await h.raw("stopHelper", chat, running.id);
        await h.until(() => rows().find((one) => one.id === running.id)?.status === "stopped", "the stopped row", 30000);
        await h.sleep(1500);
        h.keep("after stopping", [shown().sort(), server.seen.at(-1), told().length]);
        h.keep("stopping it again", await h.try("stopHelper", chat, running.id));
      } finally {
        await server.close();
      }
    },
  },
  {
    name: "a host that is killed between a call and its receipt does not send it again, and neither drops nor doubles a result",
    model: (text, body) => {
      if (title(text)) return "About the task";
      const result = resultOf(body);
      if (result !== null) return "Result: " + result;
      const wanted = /Run the report/.test(text) ? "report" : /Order supplies/.test(text) ? "order" : null;
      if (!wanted || text.includes("MCP task result")) return "Noted.";
      const names = (body.tools ?? []).map((tool) => tool.function.name);
      const direct = names.find((name) => name.endsWith("reports__" + wanted));
      const bridge = names.find((name) => nameOf({ function: { name } }) === "tool_call");
      if (direct) return { tools: [{ name: direct, arguments: { topic: "Friday" } }] };
      return bridge ? { tools: [{ name: bridge, arguments: { name: "reports__" + wanted, args: { topic: "Friday" } } }] } : "No way to call it.";
    },
    async run(h) {
      const server = await startTasks();
      server.hold("report");
      const start = h.host.kind === "js" ? startJs : startRust;
      let host, app;
      const calls = () => server.seen.filter(([kind]) => kind === "call").map(([, name]) => name);
      const told = () => h.model.asked.filter((one) => !title(one.last)).flatMap((one) => one.last.match(/MCP task result[^\n]*\n+\{.*\}/)?.[0] ?? []);
      const rows = () => (app.parts.childWork ?? []).filter((one) => one.kind === "mcp").map((one) => [one.label, one.status, one.detail ?? null]).sort();
      const open = async () => {
        host = await start({ folder: h.host.root });
        app = await phone(host, undefined, h.pairing);
      };
      const close = async () => {
        app?.client.stop();
        await host?.stop();
        host = app = undefined;
      };
      try {
        await h.raw("setPreferences", { approval: "all" });
        await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
        const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
        await h.raw("saveMcpServer", { name: "reports", type: "http", url: server.url, bots: "all", enabled: true });
        const saved = await h.until(() => h.parts.mcp?.find((one) => one.name === "reports"), "the server");
        await h.raw("testMcpServer", saved.id);
        const made = await h.raw("createChat", bot.id);
        const chat = made.id ?? made;
        await h.until(() => h.chat(chat), "the new chat");

        // One task the server has taken on, and one call it has not answered.
        await h.raw("send", chat, "Order supplies.");
        await h.until(() => h.model.asked.some((one) => resultOf(one.body) !== null), "the receipt", 30000);
        await h.idle(chat);
        await h.raw("send", chat, "Run the report.");
        await h.until(() => calls().length === 2, "the call that is not answered", 30000);
        await h.sleep(500);
        h.client.stop();
        await h.host.kill();

        await open();
        await app.until(() => told().length === 1, "word of the lost call", 45000);
        h.keep("what the bot is told after the kill", told()[0]);
        server.done("remote-1", "Ordered.");
        await app.until(() => told().length === 2, "the result of the task that was running", 45000);
        h.keep("what the bot is told when it ends", told()[1]);
        await app.until(() => !(app.parts.runs ?? []).some((run) => run.status === "Working"), "the end of the turns", 60000);
        // On purpose not the same: the Rust host doesn't go on by itself with a turn whose call may have changed something and has no
        // result. It ends as interrupted, and the person sends it again.
        const cut = app.parts.runs.find((run) => run.title === "Run the report.")?.status;
        assert.equal(cut, h.host.kind === "js" ? "Completed" : "Interrupted", "the turn that was cut off");
        await h.sleep(2000);
        h.keep("calls the server got", calls());
        h.keep("the rows", rows());
        h.keep("times told", told().length);

        // And once more, stopped as it should be: nothing is said or sent again.
        await close();
        await open();
        await app.until(() => rows().length === 2, "the rows after a second start");
        await h.sleep(4000);
        h.keep("after another start", [calls(), told().length, rows()]);
      } finally {
        await close();
        await server.close();
      }
    },
  },
  {
    name: "a message a hook sends does not run that hook again",
    model: (text) => (title(text) ? "About the hook" : "Noted."),
    async run(h) {
      // While it runs the hook leaves its token, as a program it starts would find it.
      const file = join(h.host.root, "hook-token");
      await h.raw("hooks.create", { name: "Note", event: "userPromptSubmitted", command: "printf %s \"$BOTKINS_HOOK_CHAIN\" >> '" + file + "'; sleep 3" });
      const [hook] = (await h.raw("hooks.list")).hooks;
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      const chat = async () => {
        const made = await h.raw("createChat", bot.id);
        const id = made.id ?? made;
        await h.until(() => h.chat(id), "the new chat");
        return id;
      };
      const first = await chat();
      const second = await chat();
      await h.raw("send", first, "Hello.");
      await h.until(() => existsSync(file) && readFileSync(file, "utf8").length === 36, "the hook's token", 30000);
      // As `botkins chat` sends it for a program the hook started: a call on this computer, with the token.
      await h.host.call("send", [second, "Sent by the hook.", { hookChain: readFileSync(file, "utf8") }]);
      const runs = async () => (await h.raw("hooks.runs", hook.id)).runs;
      let seen = [];
      for (let tries = 0; seen.length < 2 && tries < 200; tries++) (await h.sleep(100), (seen = await runs()));
      await h.idle(first);
      await h.idle(second);
      h.keep("the hook's runs", (await runs()).map((run) => [run.outcome, run.note ?? null, run.chatId === first ? "first" : run.chatId === second ? "second" : null]).sort());
    },
  },
];
