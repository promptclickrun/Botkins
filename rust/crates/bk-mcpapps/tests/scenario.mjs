// Runs the views of the real JavaScript host against the scripted server of desktop/test/fixtures and writes what it answered
// (tests/golden/scenario.json), step by step. tests/scenario.rs plays the same steps on the Rust host and compares.
// Run from anywhere: /opt/homebrew/opt/node@24/bin/node rust/crates/bk-mcpapps/tests/scenario.mjs [stdio|http]
// `http` puts a local listener in front of the same program: each POST is one line to it and the line it answers.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop");
const load = (path) => import(pathToFileURL(join(desktop, path)).href);
const { Workspace } = await load("test/starter.mjs");
const { mcpAppHandlers } = await load("desktop/mcp-apps.mjs");
const server = join(desktop, "test/fixtures/mcp-app-server.mjs");

const transport = process.argv[2] === "http" ? "http" : "stdio";
const dir = mkdtempSync(join(tmpdir(), "botkins-views-scenario-"));
const log = join(dir, "calls.log");
const stub = { createSession: async () => ({}), resumeSession: async () => ({}), deleteSession: async () => {}, listModels: async () => [] };
const ws = new Workspace(dir, async () => stub, () => {});
ws.integrations.open = () => ({ BOTKINS_TEST_LOG: log });
let front = null;
let program = null;
if (transport === "http") {
  program = spawn(process.execPath, [server], { env: { ...process.env, BOTKINS_TEST_LOG: log }, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  createInterface({ input: program.stdout }).on("line", (line) => {
    const id = JSON.parse(line).id;
    waiting.get(id)?.(line);
    waiting.delete(id);
  });
  front = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.method !== "POST") return void response.writeHead(405).end();
      const message = JSON.parse(body);
      if (message.id === undefined) return void (program.stdin.write(body + "\n"), response.writeHead(202).end());
      waiting.set(message.id, (line) => response.writeHead(200, { "content-type": "application/json" }).end(line));
      program.stdin.write(body + "\n");
    });
  });
  await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve));
}
const config = transport === "http" ? { type: "http", url: `http://127.0.0.1:${front.address().port}/mcp` } : { type: "stdio", command: process.execPath, args: [server], env: { BOTKINS_TEST_LOG: "ref" } };
ws.state.mcpServers.push({ id: "clock-id", name: "clock", ...config, enabled: true });
const bot = ws.state.bots[0];
const handlers = mcpAppHandlers(ws);

// A turn under way in a new chat, the way the host's own test makes one.
await ws.mcpApps.prepare(bot);
await Promise.all(ws.mcpApps.looking.values());
const chatId = ws.createChat(bot.id);
const other = ws.createChat(bot.id);
const run = { id: "run-" + chatId, chatId, status: "Working" };
ws.state.runs.unshift(run);
const task = { stopped: false };
ws.active.set(chatId, task);
const routed = await ws.mcpApps.prepare(bot);
const tools = Object.fromEntries(ws.mcpApps.tools(bot, ws.chat(chatId), run, task, routed).map((tool) => [tool.name, tool]));
await tools.clock__get_time.handler({ zone: "UTC" });
const card = run.mcpApps[0].id;

// Ids are the only thing that differs from one run to the next: they are named for what they are.
const names = new Map([[chatId, "CHAT"], [other, "OTHER"], [card, "CARD"]]);
const plain = (value) => JSON.parse(JSON.stringify(value ?? null, (_, item) => (typeof item === "string" && names.has(item) ? names.get(item) : item)));
const steps = [];
const step = async (method, args) => {
  const real = args.map((item) => (typeof item === "string" && [...names].find(([, name]) => name === item)?.[0]) || item);
  try {
    steps.push({ method, args, answer: plain(await handlers[method](...real)) });
  } catch (error) {
    steps.push({ method, args, error: String(error?.message ?? error) });
  }
};

await step("mcpApps.view", ["CHAT", "CARD"]);
await step("mcpApps.view", ["CHAT", "CARD", { html: true }]);
await step("mcpApps.view", ["CHAT", "CARD", { html: "yes" }, "  "]);
await step("mcpApps.view", ["OTHER", "CARD"]);
await step("mcpApps.view", ["NOPE", "CARD"]);
await step("mcpApps.view", ["CHAT", "NOPE"]);
await step("mcpApps.view", ["CHAT", "../../etc"]);
await step("mcpApps.callTool", ["CHAT", "CARD", "refresh_time", {}]);
await step("mcpApps.callTool", ["CHAT", "CARD", "get_time", { zone: "Z" }]);
await step("mcpApps.callTool", ["CHAT", "CARD", "no_such_tool", {}]);
await step("mcpApps.callTool", ["CHAT", "CARD", "", {}]);
await step("mcpApps.callTool", ["CHAT", "CARD", 5, {}]);
await step("mcpApps.callTool", ["CHAT", "CARD", "echo", { text: "a" }]);
await step("mcpApps.callTool", ["CHAT", "CARD", "set_alarm", { at: "7:00" }]);
await step("mcpApps.callTool", ["CHAT", "CARD", "set_alarm", { at: "7:00" }, { approved: "yes" }]);
await step("mcpApps.callTool", ["CHAT", "CARD", "set_alarm", { at: "7:00" }, { approved: true }]);
await step("mcpApps.callTool", ["OTHER", "CARD", "refresh_time", {}]);
await step("mcpApps.callTool", ["NOPE", "CARD", "refresh_time", {}]);
await step("mcpApps.callTool", ["CHAT", "NOPE", "refresh_time", {}]);
await step("mcpApps.callTool", ["CHAT", "CARD", "refresh_time", "text"]);
await step("mcpApps.callTool", ["CHAT", "CARD", "refresh_time", [1, 2]]);
await step("mcpApps.callTool", ["CHAT", "CARD", "refresh_time"]);
await step("mcpApps.readResource", ["CHAT", "CARD", "ui://clock/view.html"]);
await step("mcpApps.readResource", ["CHAT", "CARD", "ui://clock/other.html"]);
await step("mcpApps.readResource", ["CHAT", "CARD", "https://example.com/x"]);
await step("mcpApps.readResource", ["CHAT", "CARD", 5]);
await step("mcpApps.readResource", ["CHAT", "CARD", ""]);
await step("mcpApps.readResource", ["OTHER", "CARD", "ui://clock/view.html"]);
// A chat that allows everything sends a change without asking.
ws.chat(chatId).approval = "all";
steps.push({ set: "approval-all" });
await step("mcpApps.callTool", ["CHAT", "CARD", "set_alarm", {}]);
// Access taken away while the card shows: nothing reaches the server.
bot.mcpOff = ["clock-id"];
steps.push({ set: "bot-off" });
await step("mcpApps.callTool", ["CHAT", "CARD", "refresh_time", {}]);
await step("mcpApps.readResource", ["CHAT", "CARD", "ui://clock/view.html"]);
await step("mcpApps.view", ["CHAT", "CARD"]);
bot.mcpOff = [];
steps.push({ set: "bot-on" });
await step("mcpApps.callTool", ["CHAT", "CARD", "refresh_time", {}]);
// The server goes away from the settings: the card says it has changed or is gone.
ws.state.mcpServers.length = 0;
steps.push({ set: "server-removed" });
await step("mcpApps.callTool", ["CHAT", "CARD", "refresh_time", {}]);
await step("mcpApps.readResource", ["CHAT", "CARD", "ui://clock/view.html"]);

ws.mcpApps.close();
ws.connects.close();
await new Promise((resolve) => setTimeout(resolve, 50));
program?.kill();
front?.close();
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(here, "golden"), { recursive: true });
writeFileSync(join(here, `golden/scenario${transport === "http" ? "-http" : ""}.json`), JSON.stringify(steps, null, 1));
for (const item of steps.filter((item) => item.method)) console.log(item.method, JSON.stringify(item.args).slice(0, 70), "=>", JSON.stringify(item.answer ?? item.error).slice(0, 110));
process.exit(0);
