// The Botkins harness (desktop/providers/botkins/default): engine choice, isolation,
// the generated config with Botkins' prompt, the connections it is given, and the pinned install.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { personHome } from "../desktop/person-home.mjs";
import { pluginSession } from "../desktop/plugin-runtime.mjs";
import { BotkinsEngine, botkinsWording } from "../desktop/providers/botkins/default/index.mjs";
import { fileTools, usesPatch } from "../desktop/providers/botkins/default/config.mjs";
import { ENGINE_DENIED } from "../desktop/providers/botkins/default/index.mjs";
import { hookedTool } from "../desktop/providers/botkins/default/hooks.mjs";
import { Interactions } from "../desktop/interactions.mjs";
import { ENGINE_ONLY_TOOLS, scrubBotkinsRequest } from "../desktop/harness/botkins-scrub.mjs";
import { AGENT, BUILT_IN_AGENTS, COMPACTION_SYSTEM, connectionRoutes, engineCompaction, engineConfig, engineDirs, engineEnv, engineModelRef, engineProviders, sessionPrompt, shellEnv } from "../desktop/providers/botkins/default/config.mjs";
import { BotkinsSessions, PROMPT_PLACEHOLDER, SESSION_HEADER } from "../desktop/harness/botkins-sessions.mjs";
import { ENGINE, EngineInstall, assetFor, compareVersions } from "../desktop/providers/botkins/default/install.mjs";
import { defineTool } from "../desktop/providers/index.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";
import { resolveDeferralMode } from "../desktop/tool-defer.mjs";
import { HARNESS_IDENTITY } from "../desktop/providers/botkins/prompt.mjs";
import { tempDir } from "./fake-copilot.mjs";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionPool } from "../desktop/providers/botkins/legacy/pool.mjs";
import { LegacySession } from "../desktop/providers/botkins/legacy/runtime.mjs";
import { AUTONOMY_GUIDANCE } from "../desktop/preferences.mjs";

const PASSWORD = "engine-password";
/** Secrets that may sit in the app's environment; none may reach the engine or a shell command. */
const SYNTHETIC_SECRETS = { ANTHROPIC_API_KEY: "synthetic-ant", OPENAI_API_KEY: "synthetic-oai", GH_TOKEN: "synthetic-gh", GITHUB_TOKEN: "synthetic-github", AWS_ACCESS_KEY_ID: "synthetic-aws-id", AWS_SECRET_ACCESS_KEY: "synthetic-aws-secret", NPM_TOKEN: "synthetic-npm", SOME_SERVICE_SECRET: "synthetic-other" };
const SECRET = "gateway-secret-value";

/** Gateway connections as harness/index.mjs session() gives them to a built-in harness. */
const inference = () => ({
  providers: [
    { name: "botkins-claude", config: { name: "Claude", baseUrl: "http://127.0.0.1:9/claude/s/chat-1", api: "anthropic-messages", apiKey: SECRET, models: [{ id: "claude-opus-4-7", name: "Claude Opus", reasoning: true, input: ["text", "image"], contextWindow: 200000, maxTokens: 32000 }] } },
    { name: "botkins-chatgpt", config: { name: "ChatGPT", baseUrl: "http://127.0.0.1:9/chatgpt", api: "openai-responses", apiKey: SECRET, authHeader: true, models: [{ id: "gpt-5.5", reasoning: true, input: ["text"], contextWindow: 400000, maxTokens: 128000 }] } },
    { name: "botkins-openrouter", config: { name: "OpenRouter", baseUrl: "http://127.0.0.1:9/key/openrouter", api: "openai-completions", apiKey: SECRET, authHeader: true, models: [{ id: "qwen/qwen3-coder", reasoning: false, input: ["text"] }] } },
    { name: "botkins-odd", config: { name: "Odd", baseUrl: "http://127.0.0.1:9/odd", api: "bedrock-converse", apiKey: SECRET, models: [{ id: "x" }] } },
  ],
});

const spec = (over = {}) => ({
  sessionId: "chat-1",
  established: false,
  hasReplies: false,
  temporary: false,
  folder: "/work",
  coding: true,
  model: { model: "claude-opus-4-7", source: "botkins-claude", reasoningEffort: "high" },
  inference: inference(),
  approval: "ask",
  instructions: "You are Pip, a careful helper.",
  context: "\nMemory: likes teal.",
  tools: [],
  mcpServers: {},
  compaction: { triggerPercent: 70, keepPercent: 20 },
  history: () => [],
  handlers: null,
  ...over,
});

test("Botkins' connections become the engine's providers, holding only the gateway secret; an API it can't speak is named", () => {
  const { providers, unsupported } = engineProviders(inference());
  assert.deepEqual(Object.keys(providers), ["botkins-claude", "botkins-chatgpt", "botkins-openrouter"]);
  assert.deepEqual(unsupported, ["botkins-odd"]);
  assert.equal(providers["botkins-claude"].package, "@opencode/ai/providers/anthropic-compatible");
  // Through the gateway's /botkins routes; the Anthropic package adds /messages to a base that ends in /v1.
  // Each connection's address names the connection only (/botkins/c/<name>); the session comes in the engine's header.
  assert.equal(providers["botkins-claude"].settings.baseURL, "http://127.0.0.1:9/botkins/c/botkins-claude/v1");
  assert.equal(providers["botkins-chatgpt"].package, "@opencode/ai/providers/openai-compatible-responses");
  assert.equal(providers["botkins-openrouter"].package, "@opencode/ai/providers/openai-compatible");
  assert.equal(providers["botkins-openrouter"].settings.baseURL, "http://127.0.0.1:9/botkins/c/botkins-openrouter");
  for (const provider of Object.values(providers)) assert.equal(provider.settings.apiKey, SECRET);
  const opus = providers["botkins-claude"].models["claude-opus-4-7"];
  assert.deepEqual(opus.limit, { context: 200000, output: 32000 });
  assert.deepEqual(opus.capabilities.input, ["text", "image"]);
  assert.ok(opus.capabilities.reasoning.supported);
  assert.equal(providers["botkins-openrouter"].models["qwen/qwen3-coder"].capabilities.reasoning, undefined);
  assert.deepEqual(engineModelRef({ model: "gpt-5.5", source: "botkins-chatgpt", reasoningEffort: "xhigh" }), { providerID: "botkins-chatgpt", id: "gpt-5.5", variant: "xhigh" });
  assert.deepEqual(engineModelRef({ model: "gpt-5.5", source: "botkins-chatgpt", reasoningEffort: "default" }), { providerID: "botkins-chatgpt", id: "gpt-5.5" });
  assert.throws(() => engineModelRef({ model: "gpt-5.5" }), /No model selected/);
  // Another chat's connections give the same entries: nothing in them is the session's.
  const other = inference();
  other.providers[0].config.baseUrl = "http://127.0.0.1:9/claude/s/chat-2/fast";
  assert.deepEqual(engineProviders(other).providers, providers);
  // Each session's own address for a connection is kept for the gateway instead.
  assert.deepEqual([...connectionRoutes(inference())], [["botkins-claude", "/claude/s/chat-1"], ["botkins-chatgpt", "/chatgpt"], ["botkins-openrouter", "/key/openrouter"], ["botkins-odd", "/odd"]]);
  assert.equal(connectionRoutes(other).get("botkins-claude"), "/claude/s/chat-2/fast");
});

test("the engine starts in Botkins' own folders, with the parent's engine settings and model keys left out", () => {
  const dirs = engineDirs("/data/botkins-harness/default");
  const env = engineEnv(
    { PATH: "/usr/bin", HOME: "/home/someone", LANG: "en_US.UTF-8", XDG_CONFIG_HOME: "/home/someone/.config", OPENCODE_CONFIG: "/home/someone/oc.json", OPENCODE_CONFIG_DIR: "/home/someone/.oc", OPENCODE_CONFIG_CONTENT: "{}", ANTHROPIC_API_KEY: "sk-ant", OPENAI_API_KEY: "sk-oai", GITHUB_TOKEN: "ghp" },
    dirs,
    { password: PASSWORD },
  );
  for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "HOME"]) assert.ok(env[key].startsWith("/data/botkins-harness/default/engine/"), key);
  for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN"]) assert.equal(env[key], undefined, key);
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
  assert.equal(env.OPENCODE_DISABLE_CLAUDE_CODE, "1");
  assert.equal(env.OPENCODE_SERVER_PASSWORD, PASSWORD);
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.LANG, "en_US.UTF-8");
  // The bot's shell commands get the person's own home and XDG folders (git, gh), through the
  // Botkins legacy harness's allowlist: no key or token of the app's environment.
  const shell = shellEnv({ PATH: "/usr/bin", HOME: "/home/someone", XDG_CONFIG_HOME: "/home/someone/.config", LANG: "C", GH_TOKEN: "gho", OPENCODE_CONFIG: "/x", EMPTY: undefined, ...SYNTHETIC_SECRETS });
  assert.deepEqual(shell, { PATH: "/usr/bin", HOME: "/home/someone", XDG_CONFIG_HOME: "/home/someone/.config", LANG: "C" });
  const engine = engineEnv({ PATH: "/usr/bin", ...SYNTHETIC_SECRETS }, dirs, { password: PASSWORD });
  for (const value of Object.values(SYNTHETIC_SECRETS)) assert.ok(!Object.values(engine).includes(value) && !Object.values(shell).includes(value), value);
  // Nothing in the environment points at the person's own engine folders.
  assert.ok(!Object.values(env).some((value) => /\/home\/someone\/(\.config|\.local\/share|\.opencode)/.test(value)));
});

test("the generated config runs Botkins' prompt as its own agent, turns the engine's agents off and maps compaction", () => {
  const prompt = sessionPrompt(spec(), { model: spec().model, instructions: "You are Pip, a careful helper." });
  assert.match(prompt, new RegExp(HARNESS_IDENTITY));
  assert.match(prompt, /You are Pip, a careful helper\./);
  assert.match(prompt, /<cwd>\n\/work\n<\/cwd>/);
  assert.doesNotMatch(prompt, /\bpi\b, a coding agent harness/);
  assert.doesNotMatch(prompt, /opencode/i);
  const unattended = sessionPrompt(spec({ unattended: true }), { model: spec().model, instructions: "" });
  assert.notEqual(unattended, sessionPrompt(spec(), { model: spec().model, instructions: "" }));
  const config = engineConfig({ providers: {}, compaction: engineCompaction({ triggerPercent: 70 }) });
  for (const id of BUILT_IN_AGENTS) assert.deepEqual(config.agents[id], { disabled: true });
  // One stable agent for every session: the gateway puts each session's own prompt in place of its text.
  assert.deepEqual(config.agents[AGENT], { mode: "primary", hidden: true, system: PROMPT_PLACEHOLDER });
  assert.deepEqual(config.agents.compaction, { system: COMPACTION_SYSTEM });
  assert.ok(!JSON.stringify(config).includes(prompt));
  assert.deepEqual(config.compaction, { auto: true, buffer: "30%" });
  assert.equal(config.default_agent, AGENT);
  assert.equal(config.share, "disabled");
  assert.equal(config.warming, false, "there are no paid keep-alives by default");
  // No engine-wide tool_output limit: it would cut MCP results too, which Botkins legacy leaves whole.
  assert.equal(config.tool_output, undefined);
  assert.deepEqual(engineCompaction(undefined), { auto: true });
});

test("the engine's own name never reaches the person", () => {
  assert.equal(botkinsWording("OpenCode stopped while starting (1). opencode: bad config"), "The Botkins harness engine stopped while starting (1). The Botkins harness engine: bad config");
  assert.equal(botkinsWording("Install it from opencode.ai"), "Install it from the Botkins harness engine");
  assert.equal(botkinsWording(""), "");
});

/** A stand-in engine server. It lists the agents the generated config names, as the real engine does after it reloads. */
async function fakeEngine(t, configFile, play = async (turn) => turn.say("ok")) {
  const log = { requests: [], sessions: new Map(), mcp: new Map(), prompts: [], shells: new Map(), deletedShells: [] };
  const streams = new Set();
  const emit = (type, data) => {
    for (const response of streams) response.write("data: " + JSON.stringify({ id: "evt", type, data }) + "\n\n");
  };
  let seq = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://x");
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body === undefined ? "" : JSON.stringify(body));
    };
    if (request.headers.authorization !== "Basic " + Buffer.from("opencode:" + PASSWORD).toString("base64")) return send(401, { message: "Authentication required" });
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const path = url.pathname;
    log.requests.push([request.method, path, body, url.searchParams.get("location[directory]")]);
    const match = (pattern) => new RegExp("^" + pattern + "$").exec(path);
    let m;
    if (path === "/api/event") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: " + JSON.stringify({ id: "evt", type: "server.connected", data: {} }) + "\n\n");
      streams.add(response);
      request.on("close", () => streams.delete(response));
      return;
    }
    // With log.reloadMs set, the engine loads a rewritten config that long after it changes, lists
    // what it has loaded, and refuses a model it hasn't, as the real one does ("Model unavailable").
    if (log.reloadMs !== undefined) {
      const text = existsSync(configFile) ? readFileSync(configFile, "utf8") : "{}";
      if (text !== log.seenConfig) {
        log.seenConfig = text;
        // The config the engine started with is loaded from the start.
        if (!log.loaded) log.loaded = JSON.parse(text).providers ?? {};
        else setTimeout(() => log.seenConfig === text && (log.loaded = JSON.parse(text).providers ?? {}), log.reloadMs);
      }
      const has = (ref) => Boolean(log.loaded?.[ref?.providerID]?.models?.[ref?.id]);
      if (path === "/api/model") return send(200, { data: Object.entries(log.loaded ?? {}).flatMap(([providerID, p]) => Object.keys(p.models ?? {}).map((id) => ({ id, modelID: id, providerID }))) });
      if (body?.model && /^\/api\/session(\/[^/]+\/model)?$/.test(path) && request.method === "POST" && !has(body.model)) return send(400, { message: "Model unavailable: " + body.model.providerID + "/" + body.model.id });
    }
    if (path === "/api/mcp") return send(200, { data: [...log.mcp.keys()].map((name) => ({ name, status: { status: "connected" } })) });
    if (path === "/api/agent") {
      const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : { agents: {} };
      return send(200, { data: Object.entries(config.agents).filter(([, a]) => !a.disabled).map(([id]) => ({ id })) });
    }
    // A server is added switched off, which connects nothing; its connect call answers when it has
    // connected, after `log.connectMs[name]` (never, when that is Infinity), as the engine's does.
    if ((m = match("/api/experimental/mcp/([^/]+)/connect")) && request.method === "POST") {
      const name = decodeURIComponent(m[1]);
      if (!log.mcp.has(name)) return send(404, { _tag: "McpServerNotFoundError", message: "MCP server not found" });
      (log.connected ??= []).push(name);
      const wait = log.connectMs?.[name] ?? 0;
      if (wait === Infinity) return;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      return send(204);
    }
    if ((m = match("/api/experimental/mcp/([^/]+)"))) {
      if (request.method === "PUT") {
        const { disabled, ...config } = body.config;
        // Every server comes switched off: one that connected on being added would wait for the one before it.
        if (!disabled) (log.connectedOnPut ??= []).push(decodeURIComponent(m[1]));
        log.mcp.set(decodeURIComponent(m[1]), config);
      } else log.mcp.delete(decodeURIComponent(m[1]));
      return send(204);
    }
    if (path === "/api/session" && request.method === "POST") {
      const info = { id: "ses_" + ++seq, ...body };
      log.sessions.set(info.id, info);
      return send(200, { data: info });
    }
    if ((m = match("/api/session/([^/]+)"))) {
      const info = log.sessions.get(m[1]);
      if (request.method === "GET") return info ? send(200, { data: info }) : send(404, { message: "Session not found" });
      if (request.method === "PATCH") return log.failPatch === m[1] ? send(500, { message: "busy" }) : (Object.assign(info, body), send(204));
      if (request.method === "DELETE") return log.sessions.delete(m[1]), send(204);
    }
    if ((m = match("/api/session/([^/]+)/environment"))) {
      const info = log.sessions.get(m[1]);
      return info ? ((info.environment = body.variables), send(204)) : send(404, { message: "Session not found" });
    }
    if ((m = match("/api/session/([^/]+)/agent"))) {
      const info = log.sessions.get(m[1]);
      return info ? ((info.agent = body.agent), send(204)) : send(404, { message: "Session not found" });
    }
    if ((m = match("/api/session/([^/]+)/model"))) {
      const info = log.sessions.get(m[1]);
      return info ? ((info.model = body.model), send(204)) : send(404, { message: "Session not found" });
    }
    if ((m = match("/api/experimental/session/([^/]+)/instructions/entries/([^/]+)"))) return (log.instructionsEntry = true), send(204);
    if ((m = match("/api/experimental/session/([^/]+)/wait"))) return send(200, {});
    if ((m = match("/api/session/([^/]+)/interrupt"))) return send(200, {});
    if (request.method === "DELETE" && match("/api/session/([^/]+)/inbox/([^/]+)")) return send(204);
    if ((m = match("/api/shell/([^/]+)/output")) && request.method === "GET") {
      const id = decodeURIComponent(m[1]);
      const cursor = Number(url.searchParams.get("cursor") ?? 0);
      const text = log.shells.get(id) ?? "";
      const slice = text.slice(cursor);
      return send(200, { output: slice, cursor: text.length, size: text.length, truncated: false });
    }
    if ((m = match("/api/shell/([^/]+)")) && request.method === "DELETE") {
      const id = decodeURIComponent(m[1]);
      log.deletedShells.push(id);
      log.onShellDeleted?.(id);
      return send(204);
    }
    if ((m = match("/api/session/([^/]+)/form/([^/]+)(/reply)?"))) return (log.forms ??= []).push([request.method, m[2], body?.answer]), log.formSettled?.(request.method), send(204);
    if ((m = match("/api/session/([^/]+)/permission/([^/]+)/reply"))) return (log.reply = body.decision), (log.replyMessage = body.message), log.replied?.(body.decision), send(204);
    if ((m = match("/api/session/([^/]+)/prompt"))) {
      const sessionID = m[1];
      const info = log.sessions.get(sessionID);
      if (!info) return send(404, { message: "Session not found" });
      log.prompts.push({ sessionID, agent: info.agent, model: info.model, text: body.text, ...(body.delivery && { delivery: body.delivery }), ...(body.files && { files: body.files }) });
      const id = "msg_" + ++seq;
      send(200, { data: { id, sessionID } });
      if (body.delivery === "steer") {
        log.onSteer?.({ id, sessionID, text: body.text, emit: (type, data) => emit(type, { sessionID, ...data }) });
        return;
      }
      const turn = {
        sessionID,
        long: /^Long/.test(body.text ?? ""),
        emit: (type, data) => emit(type, { sessionID, ...data }),
        say(text) {
          emit("session.text.started", { sessionID, assistantMessageID: "a", ordinal: 0 });
          emit("session.text.delta", { sessionID, assistantMessageID: "a", ordinal: 0, delta: text });
          emit("session.text.ended", { sessionID, assistantMessageID: "a", ordinal: 0, text });
        },
        ask: (type, data) => new Promise((resolve) => ((log.replied = resolve), emit(type, { sessionID, ...data }))),
      };
      setImmediate(async () => {
        const res = await play(turn);
        if (res !== false) emit("session.execution.succeeded", { sessionID });
      });
      return;
    }
    send(404, { message: "No route " + path });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const response of streams) response.destroy();
    server.closeAllConnections();
    server.close();
  });
  return { url: "http://127.0.0.1:" + server.address().port, log };
}

async function engineSetup(t, play, options = {}) {
  const dir = tempDir(t);
  const bridge = new ToolBridge();
  const dataDir = join(dir, "botkins-harness");
  const dirs = engineDirs(join(dataDir, "default"));
  const fake = await fakeEngine(t, dirs.file, play);
  // The stand-in server starts as the real one does: its config is written before it runs (serverEnv).
  const mainEngine = new BotkinsEngine({ dataDir, bridge, baseEnv: { PATH: "/usr/bin", HOME: "/home/person", OPENCODE_CONFIG: "/home/person/oc.json", ...SYNTHETIC_SECRETS }, connect: async () => (await mainEngine.serverEnv({ password: PASSWORD }), { url: fake.url, password: PASSWORD }), install: { locate: async () => ({ file: "/managed/opencode", version: ENGINE.version }) }, sessions: new BotkinsSessions(), ...options });
  let engine = "botkins";
  const provider = new BotkinsHarnessProvider({ dataDir, engine: () => engine, mainEngine });
  t.after(() => Promise.all([provider.stop(), bridge.stop()]));
  return { dir, dirs, mainEngine, provider, bridge, setEngine: (value) => (engine = value), ...fake };
}

/** The gateway's registry entry for an engine session (harness/botkins-sessions.mjs). */
const registered = (mainEngine, engineId) => mainEngine.registry.get(engineId);

test("Botkins uses native five-minute warming for one hour, only for successful interactive chats", async (t) => {
  const { provider, mainEngine, dirs } = await engineSetup(t);
  const config = () => JSON.parse(readFileSync(dirs.file, "utf8")).warming;
  assert.equal(mainEngine.cacheWarming, false);
  mainEngine.setCacheWarming(true);
  const chat = await provider.openSession(spec());
  await chat.warm();
  assert.equal(registered(mainEngine, chat.engineId).canWarm(), false, "opening a chat costs nothing");
  assert.equal(config().interval, "5 minutes");
  assert.equal(config().duration, "1 hour");
  assert.match(config().prompt, /no tools/);
  await chat.send({ prompt: "Hi" });
  await chat.close();
  assert.equal(registered(mainEngine, chat.engineId).canWarm(), true);
  assert.equal(mainEngine.idleMs, 60 * 60 * 1000);
  for (const flag of ["temporary", "unattended", "sourcesOnly"]) {
    const other = await provider.openSession(spec({ sessionId: flag, [flag]: true }));
    await other.send({ prompt: "Background work" });
    assert.equal(registered(mainEngine, other.engineId).canWarm(), false, flag);
    await other.close();
  }
  mainEngine.setCacheWarming(false);
  assert.equal(registered(mainEngine, chat.engineId).canWarm(), false, "stop existing loops at the gateway too");
  const again = await provider.openSession(spec());
  await again.send({ prompt: "Still here" });
  await again.close();
  assert.equal(config(), false);
  assert.equal(registered(mainEngine, again.engineId).canWarm(), false);
});

test("a Botkins turn runs as Botkins' own agent with the bot's prompt, never as the engine's, and reports its usage as the Botkins harness", async (t) => {
  const { provider, dirs, log } = await engineSetup(t, async (turn) => {
    turn.emit("session.step.ended", { tokens: { input: 120, output: 30, reasoning: 5, cache: { read: 40, write: 0 } }, cost: 0 });
    turn.say("Hello from Botkins.");
  });
  assert.equal(provider.id, "botkins");
  assert.equal(provider.engineFor(), "botkins");
  const session = await provider.openSession(spec());
  const events = [];
  session.on((event) => events.push(event));
  const { text } = await session.send({ prompt: "Hi" });
  assert.equal(text, "Hello from Botkins.");
  const [created] = log.sessions.values();
  assert.equal(created.agent, AGENT);
  assert.ok(!["build", "plan", "general"].includes(created.agent));
  assert.deepEqual(created.model, { providerID: "botkins-claude", id: "claude-opus-4-7", variant: "high" });
  // No instructions entry: the bot's prompt is the session's, kept for the gateway by the engine's session id.
  assert.equal(log.instructionsEntry, undefined);
  const config = JSON.parse(readFileSync(dirs.file, "utf8"));
  assert.equal(config.agents[AGENT].system, PROMPT_PLACEHOLDER);
  const entry = registered(provider.options.mainEngine, created.id);
  assert.equal(entry.bridge, session.bridgeName);
  assert.equal(entry.routes.get("botkins-claude"), "/claude/s/chat-1");
  const system = entry.prompt;
  // The config file never holds a chat's prompt.
  assert.doesNotMatch(readFileSync(dirs.file, "utf8"), /You are Pip|likes teal/);
  assert.match(system, /You are Pip, a careful helper\./);
  assert.match(system, /Memory: likes teal\./);
  for (const id of BUILT_IN_AGENTS) assert.equal(config.agents[id].disabled, true);
  assert.deepEqual(config.compaction, { auto: true, buffer: "30%", keep: { tokens: 40000 } });
  // The config holds the gateway secret only, readable by this user only.
  if (process.platform !== "win32") assert.equal(statSync(dirs.file).mode & 0o777, 0o600);
  assert.equal(config.providers["botkins-claude"].settings.apiKey, SECRET);
  // The engine's own reach is off: code runner, skills, web search, browser and its subagents.
  for (const action of ["execute", "skill", "websearch", "browser", "subagent"]) assert.ok(created.permissions.some((r) => r.action === action && r.effect === "deny"), action);
  const usage = events.find((e) => e.type === "assistant.usage");
  assert.equal(usage.data.inputTokens, 120);
  assert.equal(usage.data.outputTokens, 35);
  assert.equal(usage.data.cacheReadTokens, 40);
  assert.equal(usage.data.model, "claude-opus-4-7");
  const contexts = events.filter((e) => e.type === "session.usage_info");
  assert.deepEqual(contexts.map(({ data: { currentTokens, tokenLimit } }) => ({ currentTokens, tokenLimit })), [{ currentTokens: 195, tokenLimit: 200000 }]);
  assert.ok(events.indexOf(contexts[0]) < events.indexOf(usage));
  const cache = contexts[0].data.cache;
  assert.equal(cache.expiresAt - cache.lastAt, 5 * 60_000);
});

test("approvals go through Botkins, approve-all lets calls through, and a model switch changes the agent and model", async (t) => {
  let asked = null;
  const { provider, log } = await engineSetup(t, async (turn) => {
    if (!asked) asked = await turn.ask("permission.asked", { id: "perm-1", action: "shell", resources: ["ls"], metadata: { command: "ls" } });
    turn.say("done");
  });
  const decisions = [];
  const session = await provider.openSession(spec({ handlers: { permission: async (request) => (decisions.push(request.kind), { allow: true }), question: async () => ({ answer: "" }) } }));
  await session.send({ prompt: "List files" });
  assert.deepEqual(decisions, ["shell"]);
  assert.equal(asked, "once");
  const [created] = log.sessions.values();
  assert.ok(created.permissions.some((r) => r.action === "shell" && r.effect === "ask"));
  const before = registered(provider.options.mainEngine, created.id).prompt;
  await session.switchModel({ model: "gpt-5.5", source: "botkins-chatgpt" });
  assert.deepEqual(created.model, { providerID: "botkins-chatgpt", id: "gpt-5.5" });
  // The agent stays the one stable agent; the session's prompt is the new model's own.
  assert.equal(created.agent, AGENT);
  const after = registered(provider.options.mainEngine, created.id).prompt;
  assert.notEqual(after, before);
  assert.equal(after, session.prompt());
  await session.send({ prompt: "Again" });
  assert.equal(log.prompts.at(-1).agent, AGENT);
  // Approve-all: the session's rules allow everything but still keep the engine's own reach off.
  const all = await provider.openSession(spec({ sessionId: "chat-2", approval: "all" }));
  await all.send({ prompt: "Go" });
  const second = [...log.sessions.values()].at(-1);
  assert.deepEqual(second.permissions[0], { action: "*", resource: "*", effect: "allow" });
  assert.ok(!second.permissions.some((r) => r.effect === "ask"));
  assert.ok(second.permissions.some((r) => r.action === "execute" && r.effect === "deny"));
});

test("Botkins' tools and update_plan reach the model on the bridge; a plan shows as the chat's plan", async (t) => {
  const { provider, log } = await engineSetup(t);
  const tools = [defineTool("note_add", { description: "Leave a note.", parameters: { type: "object", properties: {} }, handler: async () => "ok" })];
  const session = await provider.openSession(spec({ tools, handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) } }));
  await session.send({ prompt: "Hi" });
  const bridgeName = [...log.mcp.keys()].find((name) => name.startsWith("botkins-"));
  assert.ok(bridgeName, "the bridge is added as an MCP server");
  const [created] = log.sessions.values();
  const system = registered(provider.options.mainEngine, created.id).prompt;
  // The prompt names them with the stable name the model sees (harness/botkins-names.mjs), never the session's bridge.
  assert.match(system, /\bbotkins_note_add\b/);
  assert.match(system, /\bbotkins_update_plan\b/);
  assert.ok(!system.includes("Leave a note."), "the tool schema already carries its description");
  assert.ok(!system.includes(bridgeName));
  await session.setPlan([{ id: "1", title: "Read", status: "in_progress" }]);
  const plan = await session.todos();
  assert.equal(plan.rows.length, 1);
});

test("the engine choice applies on the next turn; a conversation the other engine ran starts from the transcript", async (t) => {
  const { provider, mainEngine, setEngine } = await engineSetup(t);
  const first = await provider.openSession(spec());
  await first.send({ prompt: "Hi" });
  assert.ok(mainEngine.sessions.get("chat-1"));
  setEngine("legacy");
  assert.equal(provider.engineFor(), "legacy");
  // Going back to Botkins: its stale copy of the conversation is dropped, so the transcript is told again.
  provider.engines.set("chat-1", { engine: "legacy" });
  setEngine("botkins");
  const again = await provider.openSession(spec({ handlers: {}, established: true, hasReplies: true, history: () => [{ role: "user", text: "Hi" }, { role: "assistant", text: "ok" }] }));
  assert.equal(mainEngine.sessions.get("chat-1"), undefined);
  assert.equal(provider.engines.get("chat-1").engine, "botkins");
  await again.close();
});

test("Stop ends a Botkins turn and stopping the engine removes the config that holds the secret", async (t) => {
  let release;
  const { provider, mainEngine, dirs, log } = await engineSetup(t, () => new Promise((resolve) => (release = resolve)));
  const session = await provider.openSession(spec());
  const sending = session.send({ prompt: "Long one" });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  await session.abort();
  assert.ok(log.requests.some(([method, path]) => method === "POST" && /\/interrupt$/.test(path)));
  release();
  await sending;
  assert.ok(existsSync(dirs.file));
  await mainEngine.stop();
  assert.ok(!existsSync(dirs.file));
});

test("the Botkins harness keeps Claude tool search on the bridge, since its tool names are its own", () => {
  assert.equal(resolveDeferralMode({ providerId: "botkins", model: { source: "botkins-claude" }, settings: { toolLoading: "deferred" }, hasDeferred: true }), "claude-gateway");
  assert.equal(resolveDeferralMode({ providerId: "botkins", model: { source: "botkins-claude" }, settings: { toolLoading: "deferred" }, hasDeferred: true, claudeGateway: false }), "bridge");
});

test("the pinned engine: managed copy first, PATH only when new enough, else a checked download", async (t) => {
  assert.equal(compareVersions("2.3.2", "2.3.0"), 1);
  assert.equal(compareVersions("2.2.9", "2.3.0"), -1);
  assert.equal(compareVersions("2.3.0-beta", "2.3.0"), 0);
  for (const key of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]) assert.match(ENGINE.assets[key].sha256, /^[0-9a-f]{64}$/);
  assert.equal(assetFor("freebsd", "x64"), null);
  const dir = tempDir(t);
  // A copy on PATH that is too old is refused, never used as a fallback.
  const old = new EngineInstall({ dir, download: false, onPath: async () => "/usr/bin/opencode", versionOf: async () => "1.2.0" });
  await assert.rejects(old.locate(), (error) => error.code === "BOTKINS_ENGINE_OLD" && /Botkins harness engine/.test(error.message) && !/opencode/i.test(error.message));
  const none = new EngineInstall({ dir, download: false, onPath: async () => null });
  await assert.rejects(none.locate(), (error) => error.code === "BOTKINS_ENGINE_MISSING");
  // Only the verified version runs: a newer one on PATH is refused too, never used as a fallback.
  // Prerelease and custom builds of the same number are not the verified release either.
  for (const version of ["2.3.0", "2.3.1", "2.3.3", "2.4.0", ENGINE.version + "-beta.1", ENGINE.version + "+fork"]) {
    const other = new EngineInstall({ dir, download: false, onPath: async () => "/usr/bin/opencode", versionOf: async () => version });
    await assert.rejects(other.locate(), (error) => error.code === "BOTKINS_ENGINE_OLD" && error.message.includes(ENGINE.version), version);
  }
  const exact = new EngineInstall({ dir, download: false, onPath: async () => "/usr/bin/opencode", versionOf: async () => ENGINE.version });
  assert.deepEqual(await exact.locate(), { file: "/usr/bin/opencode", version: ENGINE.version, ok: true });
  // The managed copy wins over PATH.
  mkdirSync(join(dir, ENGINE.version), { recursive: true });
  writeFileSync(join(dir, ENGINE.version, process.platform === "win32" ? "opencode.exe" : "opencode"), "");
  const managed = new EngineInstall({ dir, download: false, onPath: async () => "/usr/bin/opencode", versionOf: async (file) => (file.startsWith(dir) ? ENGINE.version : "2.4.0") });
  assert.equal((await managed.locate()).file.startsWith(dir), true);
  // A download whose bytes don't match the pinned checksum is not installed.
  const other = tempDir(t);
  const bytes = Buffer.from("not the engine");
  assert.notEqual(createHash("sha256").update(bytes).digest("hex"), assetFor("linux", "x64").sha256);
  const tampered = new EngineInstall({ dir: other, platform: "linux", arch: "x64", onPath: async () => null, fetcher: async () => new Response(bytes) });
  await assert.rejects(tampered.locate(), (error) => error.code === "BOTKINS_ENGINE_CHECKSUM");
  assert.ok(!existsSync(join(other, ENGINE.version)));
});

test("release and stop let go of Botkins sessions on either engine choice, and the Botkins legacy harness's stop still runs", async (t) => {
  for (const choice of ["botkins", "legacy"]) {
    // Turns whose prompt starts with "Long" wait for the test to let them finish.
    const gates = [];
    const { provider, mainEngine, setEngine } = await engineSetup(t, async (turn) => {
      if (turn.long) await new Promise((resolve) => gates.push(resolve));
      turn.say("ok");
    });
    const idle = await provider.openSession(spec({ sessionId: "idle-" + choice }));
    await idle.send({ prompt: "Hi" });
    const busy = await provider.openSession(spec({ sessionId: "busy-" + choice }));
    const sending = busy.send({ prompt: "Long one" });
    while (!gates.length) await new Promise((resolve) => setTimeout(resolve, 5));
    setEngine(choice);
    assert.equal(mainEngine.open.size, 2);
    await provider.releaseSessions({ busy: true });
    // The idle session is let go now; the busy one when its turn ends.
    assert.deepEqual([...mainEngine.open.values()].map((session) => session.id), ["busy-" + choice]);
    gates.shift()();
    await sending;
    assert.equal(mainEngine.open.size, 0);
    // A single session's release from outside reaches the Botkins harness too.
    setEngine("botkins");
    const again = await provider.openSession(spec({ sessionId: "one-" + choice }));
    await again.send({ prompt: "Hi" });
    assert.equal(mainEngine.open.size, 1);
    setEngine(choice);
    await provider.releaseSession("one-" + choice);
    assert.equal(mainEngine.open.size, 0);
    // Stop rejects nothing and leaves no config with the secret behind, on either choice.
    await provider.stop();
    assert.ok(!existsSync(mainEngine.dirs.file));
  }
});

test("two chats on Claude at different speeds each reach their own gateway route", async (t) => {
  const { provider, mainEngine, dirs, log } = await engineSetup(t);
  const claude = (chat, speed) => ({ providers: [{ name: "botkins-claude", config: { name: "Claude", baseUrl: "http://127.0.0.1:9/claude/s/" + chat + speed, api: "anthropic-messages", apiKey: SECRET, models: [{ id: "claude-opus-4-7", reasoning: true }] } }] });
  // A opens first, B second (B's address would have replaced A's in a shared entry), then A runs.
  const a = await provider.openSession(spec({ sessionId: "chat-a", inference: claude("chat-a", "") }));
  const b = await provider.openSession(spec({ sessionId: "chat-b", inference: claude("chat-b", "/fast") }));
  await a.send({ prompt: "A" });
  await b.send({ prompt: "B" });
  const config = JSON.parse(readFileSync(dirs.file, "utf8"));
  // One entry for the connection, shared by both chats.
  assert.deepEqual(Object.keys(config.providers), ["botkins-claude"]);
  assert.equal(config.providers["botkins-claude"].settings.baseURL, "http://127.0.0.1:9/botkins/c/botkins-claude/v1");
  // Each session's own address is in the gateway's registry, found by the engine's session header.
  const entry = (text) => {
    const session = [...log.sessions.values()].find((each) => log.prompts.some((p) => p.sessionID === each.id && p.text === text));
    assert.equal(session.model.providerID, "botkins-claude");
    return registered(mainEngine, session.id);
  };
  assert.equal(entry("A").routes.get("botkins-claude"), "/claude/s/chat-a");
  assert.equal(entry("B").routes.get("botkins-claude"), "/claude/s/chat-b/fast");
  assert.equal(entry("A").bridge, a.bridgeName);
  assert.equal(entry("B").bridge, b.bridgeName);
  assert.notEqual(a.bridgeName, b.bridgeName);
});

test("a Botkins session's shell commands get the person's own environment; the engine's own settings stay out", async (t) => {
  const { provider, log } = await engineSetup(t);
  const session = await provider.openSession(spec({ botId: "pip" }));
  await session.send({ prompt: "Hi" });
  const [created] = log.sessions.values();
  assert.equal(created.environment.BOTKINS_BOT_ID, "pip");
  assert.equal(created.environment.HOME, "/home/person");
  assert.equal(created.environment.PATH, "/usr/bin");
  assert.equal(created.environment.OPENCODE_CONFIG, undefined);
  // The payload sent to the engine holds none of the app's secrets.
  const sent = JSON.stringify(log.requests);
  for (const value of Object.values(SYNTHETIC_SECRETS)) assert.ok(!sent.includes(value), value);
  // A sources-only session runs no shell commands, so it is given no environment.
  const sources = await provider.openSession(spec({ sessionId: "sources", sourcesOnly: true }));
  await sources.send({ prompt: "Hi" });
  assert.equal([...log.sessions.values()].at(-1).environment, undefined);
});

/** Only the harness line and tools differ. The model and transport must stay identical. */
function withoutTools(prompt) {
  return prompt
    .replace(/^You are running on the Botkins legacy harness \(Pi-based\)\./, HARNESS_IDENTITY)
    .replace(/<tools>[\s\S]*?<\/tools>/, "<tools/>")
    .replace(/\b(bash|shell)\b/g, "SHELL")
    .replace(/read, grep, find and ls|read, grep and glob/g, "FILE-TOOLS");
}

test("unattended sessions share rules but identify the harness actually running their tools", async (t) => {
  const dir = tempDir(t);
  const folder = join(dir, "project");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "AGENTS.md"), "Project guidance: run npm test.");
  // As the workspace builds them for a bot on approve-all (workspace.mjs instructions: `asking`).
  const instructions = "You are Pip.\n" + AUTONOMY_GUIDANCE;
  const common = { sessionId: "chat-parity", folder, coding: true, sourcesOnly: false, unattended: true, autonomous: true, approval: "all", instructions, context: "\nMemory: likes teal." };

  // Botkins legacy: the real Pi session, with a stand-in model that records its system prompt.
  const faux = createFauxCore({ provider: "botkins-openrouter", models: [{ id: "one" }], tokensPerSecond: 100000 });
  class Legacy extends SessionPool {
    createSession(spec) {
      return new LegacySession(this, spec);
    }
  }
  // Botkins' real tool set (sessionTools: update_plan and skills), as on Botkins.
  const legacy = new Legacy({ dataDir: join(dir, "legacy"), mcpFor: () => ({}), gateFor: () => ({ prompt: (prompt) => ({ prompt }), sessionStart() {}, agentStop() {}, errorOccurred() {}, before: () => true, after: () => null }) });
  t.after(() => legacy.stop());
  const model = { model: "one", source: "botkins-openrouter" };
  const piSession = await legacy.openSession({ ...common, model, inference: { providers: [{ name: model.source, config: { baseUrl: "https://invalid.invalid", apiKey: "test", api: faux.api, models: faux.models, streamSimple: faux.streamSimple } }] } });
  let legacyPrompt;
  faux.setResponses([(ctx) => ((legacyPrompt = ctx.systemPrompt ?? ctx.messages.find((m) => m.role === "system")?.content), fauxAssistantMessage("Done"))]);
  await piSession.send({ prompt: "Go" });
  if (Array.isArray(legacyPrompt)) legacyPrompt = legacyPrompt.map((part) => part.text ?? part).join("");

  // Botkins: the same session on the Botkins harness; the agent prompt it writes is what the model gets.
  const { provider, mainEngine, log } = await engineSetup(t);
  const botkinsSession = await provider.openSession(spec({ ...common, model, inference: { providers: [{ name: model.source, config: { name: "Offline", baseUrl: "http://127.0.0.1:9/key/openrouter", api: "openai-completions", apiKey: SECRET, models: [{ id: "one" }] } }] }, tools: [], handlers: null }));
  await botkinsSession.send({ prompt: "Go" });
  const [created] = log.sessions.values();
  const botkinsPrompt = registered(mainEngine, created.id).prompt;

  assert.ok(botkinsPrompt.includes(AUTONOMY_GUIDANCE.trim()), "the exact AUTONOMY_GUIDANCE text is in the Botkins prompt");
  assert.match(botkinsPrompt, /Project guidance: run npm test\./);
  assert.doesNotMatch(botkinsPrompt, /opencode/i);
  assert.match(legacyPrompt, /^You are running on the Botkins legacy harness \(Pi-based\)\./);
  assert.ok(botkinsPrompt.startsWith(HARNESS_IDENTITY));
  for (const prompt of [legacyPrompt, botkinsPrompt]) {
    assert.match(prompt, /Model: one\. Transport: OpenRouter\./);
    assert.match(prompt, /independent work.*one response.*concurrently/);
    assert.match(prompt, /Reuse results.*dependent or conflicting calls in order/);
  }
  assert.equal(withoutTools(botkinsPrompt), withoutTools(legacyPrompt));
});

test("the engine's model-family prompts never apply: every Botkins agent sets its own system prompt", () => {
  // The engine adds a family prompt (openai, anthropic, kimi, arcee, meta) only to an agent with no
  // `system` of its own; a live v2.3.2 capture showed it for an agent without one and never with one.
  const config = engineConfig({ providers: {} });
  for (const [id, agent] of Object.entries(config.agents)) assert.ok(agent.disabled || (typeof agent.system === "string" && agent.system.length > 0), id);
});

test("a release while a Botkins session is still starting lets it go once its startup and turn end", async (t) => {
  const { provider, mainEngine, log } = await engineSetup(t);
  // Startup waits here: the engine is still installing or starting.
  let resume;
  const paused = new Promise((resolve) => (resume = resolve));
  const original = mainEngine.server.bind(mainEngine);
  mainEngine.server = async () => (await paused, original());
  const session = await provider.openSession(spec({ sessionId: "starting" }));
  const sending = session.send({ prompt: "Hi" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(mainEngine.open.size, 0, "not yet attached");
  await provider.releaseSessions({ busy: true });
  assert.equal(session.releaseAfterTurn, true, "the starting session is marked for release");
  resume();
  await sending;
  assert.equal(mainEngine.open.size, 0);
  assert.equal(mainEngine.live.size, 0);
  assert.ok(log.sessions.size >= 1);
});

test("warm sessions stay bounded by pool cap, discard purges config at once, and a replaced session doesn't take the newer one's", async (t) => {
  const { provider, mainEngine, dirs } = await engineSetup(t, undefined, { maxWarm: 2 });
  const providersInConfig = () => Object.keys(JSON.parse(readFileSync(dirs.file, "utf8")).providers);
  // Opening and closing many chats keeps only maxWarm (2) warm; oldest idle chats are evicted and purged.
  for (let i = 0; i < 6; i++) {
    const session = await provider.openSession(spec({ sessionId: "chat-" + i }));
    await session.send({ prompt: "Hi" });
    await session.close();
  }
  assert.equal(mainEngine.warm.size, 2);
  // Only the warm sessions are registered for the gateway; evicted ones are gone from it.
  assert.deepEqual([...mainEngine.registry.byEngineId.values()].map((entry) => entry.owner.id).sort(), ["chat-4", "chat-5"]);
  assert.deepEqual([...mainEngine.warm.keys()], ["chat-4", "chat-5"]);
  await provider.releaseSessions();
  assert.equal(mainEngine.warm.size, 0);
  assert.equal(mainEngine.registry.byEngineId.size, 0);
  // A chat's session is replaced while the old one is still open (a new turn opens a new session).
  const old = await provider.openSession(spec({ sessionId: "chat-r" }));
  await old.send({ prompt: "Hi" });
  const current = await provider.openSession(spec({ sessionId: "chat-r", instructions: "You are Pip, the newer session." }));
  await current.send({ prompt: "Again" });
  await old.close();
  // The newer session keeps its own registration, with its own prompt.
  assert.equal(registered(mainEngine, current.engineId)?.owner, current);
  assert.match(registered(mainEngine, current.engineId).prompt, /You are Pip, the newer session\./);
  assert.ok([...mainEngine.registry.byEngineId.values()].every((entry) => entry.owner !== old));
  assert.deepEqual(providersInConfig(), ["botkins-claude", "botkins-chatgpt", "botkins-openrouter"]);
  await current.close({ discard: true });
  assert.equal(mainEngine.registry.byEngineId.size, 0);
  assert.equal(mainEngine.live.size, 0);
  // The file on disk holds connections and the placeholder only: never a chat's prompt.
  const onDisk = readFileSync(dirs.file, "utf8");
  assert.doesNotMatch(onDisk, /You are Pip/);
  assert.equal(JSON.parse(onDisk).agents[AGENT].system, PROMPT_PLACEHOLDER);
});

test("a session's agent is the one stable agent across repeated calls, so its start doesn't switch agents or rewrite the config", async (t) => {
  const { provider, mainEngine, log } = await engineSetup(t);
  const session = await provider.openSession(spec({ sessionId: "stable" }));
  await session.send({ prompt: "Hi" });
  let writes = 0;
  const write = mainEngine.writeConfig.bind(mainEngine);
  mainEngine.writeConfig = (...args) => (write(...args) && writes++, false);
  const first = await session.agent();
  const second = await session.agent();
  assert.equal(first, AGENT);
  assert.equal(second, AGENT);
  assert.equal(writes, 0);
  // The new session started as one agent and never switched (create and instruct agree).
  const [created] = log.sessions.values();
  assert.equal(created.agent, AGENT);
  assert.ok(!log.requests.some(([method, path]) => method === "POST" && /\/agent$/.test(path)));
  // Its registration follows the engine session it runs in: a new engine id takes the old one's place.
  assert.equal(registered(mainEngine, created.id)?.owner, session);
  session.register("ses_changed");
  assert.equal(registered(mainEngine, created.id), undefined);
  assert.equal(registered(mainEngine, "ses_changed")?.owner, session);
  assert.equal(writes, 0);
});

test("config writes: a chat's open and first send write once; a changed context, a model switch, a temporary session and a second chat write nothing", async (t) => {
  const { provider, mainEngine, dirs, log } = await engineSetup(t);
  let writes = 0;
  const write = mainEngine.writeConfig.bind(mainEngine);
  mainEngine.writeConfig = (...args) => {
    const wrote = write(...args);
    if (wrote) writes++;
    return wrote;
  };
  // One connection with two models, so a model switch stays within it.
  const twoModels = () => {
    const value = inference();
    value.providers[0].config.models.push({ id: "claude-sonnet-4-6", name: "Claude Sonnet", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 64000 });
    return value;
  };
  const first = await provider.openSession(spec({ inference: twoModels() }));
  await first.send({ prompt: "Hi" });
  assert.equal(writes, 1, "the engine's start writes the config once");
  const mtime = statSync(dirs.file).mtimeMs;
  const [created] = log.sessions.values();

  // A second turn with a changed context: the session's prompt changes, the config doesn't.
  await first.close();
  const again = await provider.openSession(spec({ inference: twoModels(), established: true, hasReplies: true, context: "\nMemory: now likes orange." }));
  await again.send({ prompt: "Again" });
  assert.match(registered(mainEngine, created.id).prompt, /likes orange/);
  assert.equal(writes, 1, "changed context");

  // A model switch within the connection.
  await again.switchModel({ model: "claude-sonnet-4-6", source: "botkins-claude" });
  await again.send({ prompt: "On Sonnet" });
  assert.deepEqual(created.model, { providerID: "botkins-claude", id: "claude-sonnet-4-6" });
  assert.equal(registered(mainEngine, created.id).prompt, again.prompt());
  assert.equal(writes, 1, "model switch");

  // A temporary session opens, runs and goes.
  const temporary = await provider.openSession(spec({ sessionId: "tmp-writes", temporary: true, inference: twoModels() }));
  await temporary.send({ prompt: "Once" });
  await temporary.close();
  assert.equal(registered(mainEngine, temporary.engineId), undefined);
  assert.equal(writes, 1, "temporary session");

  // A second chat on the same connections, at its own address.
  const other = twoModels();
  other.providers[0].config.baseUrl = "http://127.0.0.1:9/claude/s/chat-2";
  const second = await provider.openSession(spec({ sessionId: "chat-2", inference: other }));
  await second.send({ prompt: "Hello" });
  assert.equal(registered(mainEngine, second.engineId).routes.get("botkins-claude"), "/claude/s/chat-2");
  assert.equal(writes, 1, "second chat");
  assert.equal(statSync(dirs.file).mtimeMs, mtime, "the file on disk was never rewritten");
  // No session ever switched agents, so the engine never had to load a new one.
  assert.ok(!log.requests.some(([method, path]) => (method === "POST" && /\/agent$/.test(path)) || (method === "GET" && path === "/api/agent")));
});

test("the engine's one compaction keep follows the live chats: a chat with another keep leaving restores it", async (t) => {
  const { provider, mainEngine, dirs } = await engineSetup(t);
  const window = (contextWindow) => {
    const value = inference();
    value.providers[0].config.models[0].contextWindow = contextWindow;
    return value;
  };
  const first = await provider.openSession(spec({ inference: window(200000), compaction: { triggerPercent: 80, keepPercent: 20, contextWindow: 200000 } }));
  await first.send({ prompt: "Hi" });
  const keep = () => JSON.parse(readFileSync(dirs.file, "utf8")).compaction?.keep;
  const own = keep();
  assert.ok(own?.tokens > 0, "one chat: its own keep");
  const other = await provider.openSession(spec({ sessionId: "chat-big", inference: window(1000000), compaction: { triggerPercent: 80, keepPercent: 20, contextWindow: 1000000 } }));
  await other.send({ prompt: "Hello" });
  assert.equal(keep(), undefined, "two keeps: the engine's default");
  await other.close({ discard: true });
  assert.deepEqual(keep(), own, "the other chat gone: the first chat's keep again");
  void mainEngine;
});

test("a summary or title session leaves the live chats' compaction keep alone and writes no config", async (t) => {
  const { provider, dirs } = await engineSetup(t);
  const chat = await provider.openSession(spec({ compaction: { triggerPercent: 80, keepPercent: 20, contextWindow: 200000 } }));
  await chat.send({ prompt: "Hi" });
  const before = readFileSync(dirs.file, "utf8");
  assert.ok(JSON.parse(before).compaction?.keep?.tokens > 0);
  // A one-off session, and a background one with no setting of its own (a proactive check).
  const summary = await provider.openSession(spec({ sessionId: "tmp-summary", temporary: true, compaction: { triggerPercent: 50, keepPercent: 5, contextWindow: 200000 } }));
  await summary.send({ prompt: "Summarize" });
  assert.equal(readFileSync(dirs.file, "utf8"), before, "the one-off session doesn't change it");
  const check = await provider.openSession(spec({ sessionId: "check", compaction: undefined }));
  await check.send({ prompt: "Check" });
  assert.equal(readFileSync(dirs.file, "utf8"), before, "a session with no setting doesn't change it");
  await summary.close({ discard: true });
  await check.close({ discard: true });
  assert.equal(readFileSync(dirs.file, "utf8"), before);
});

test("a lost engine session leaves the gateway's registry even when its recovery fails", async (t) => {
  const { provider, mainEngine } = await engineSetup(t);
  const session = await provider.openSession(spec());
  await session.send({ prompt: "Hi" });
  const lost = session.engineId;
  assert.ok(mainEngine.registry.get(lost));
  const real = Object.getPrototypeOf(Object.getPrototypeOf(session)).session;
  Object.getPrototypeOf(Object.getPrototypeOf(session)).session = async () => { throw new Error("server down"); };
  try {
    await assert.rejects(session.recoverMissingSession());
  } finally {
    Object.getPrototypeOf(Object.getPrototypeOf(session)).session = real;
  }
  assert.equal(mainEngine.registry.get(lost), undefined);
});

test("/model to another connection mid-chat gives the engine that connection and the session its address", async (t) => {
  const { provider, mainEngine } = await engineSetup(t);
  const session = await provider.openSession(spec());
  await session.send({ prompt: "Hi" });
  const other = inference();
  const origin = new URL(other.providers[0].config.baseUrl).origin;
  other.providers.push({ name: "botkins-other", config: { ...other.providers[0].config, baseUrl: origin + "/claude/s/chat-1/v1" } });
  await session.switchModel({ ...session.model, source: "botkins-other" }, other);
  assert.ok(mainEngine.connections.has("botkins-other"));
  await session.send({ prompt: "Again" });
  assert.equal(mainEngine.registry.get(session.engineId)?.routes.get("botkins-other"), "/claude/s/chat-1/v1");
});

test("/model to a connection the engine hasn't loaded yet waits until it has, then names it", async (t) => {
  const { provider, mainEngine, log, dirs } = await engineSetup(t);
  log.reloadMs = 300;
  const session = await provider.openSession(spec());
  await session.send({ prompt: "Hi" });
  const other = inference();
  other.providers.push({ name: "botkins-other", config: { ...other.providers[0].config, baseUrl: new URL(other.providers[0].config.baseUrl).origin + "/claude/s/chat-1/v1" } });
  await session.switchModel({ ...session.model, source: "botkins-other" }, other);
  assert.ok(JSON.parse(readFileSync(dirs.file, "utf8")).providers["botkins-other"]);
  await session.send({ prompt: "Again" });
  assert.equal(log.prompts.at(-1).model.providerID, "botkins-other");
  // A grown model list on a known connection is waited for too, and a write that adds nothing isn't.
  const grown = structuredClone(other);
  grown.providers[0].config.models.push({ ...grown.providers[0].config.models[0], id: "claude-new" });
  await session.switchModel({ ...session.model, source: grown.providers[0].name, model: "claude-new" }, grown);
  assert.equal(log.sessions.get(session.engineId).model.id, "claude-new");
  assert.equal(mainEngine.addConnections(session.spec), false);
});

test("a connection no live session uses leaves the engine's config when the next session opens; one still in use stays", async (t) => {
  const { provider, mainEngine, dirs } = await engineSetup(t);
  const providersOf = () => Object.keys(JSON.parse(readFileSync(dirs.file, "utf8")).providers).sort();
  const a = await provider.openSession(spec());
  await a.send({ prompt: "Hi" });
  const extra = inference();
  extra.providers.push({ name: "botkins-signed-in", config: { ...extra.providers[0].config } });
  const b = await provider.openSession(spec({ sessionId: "chat-b", inference: extra }));
  await b.send({ prompt: "Hi" });
  assert.ok(providersOf().includes("botkins-signed-in"));
  // Signed out: b's next turn comes without it, so it leaves the config while a's connections stay.
  await b.switchModel(b.model, inference());
  assert.ok(!providersOf().includes("botkins-signed-in"));
  assert.ok(providersOf().includes("botkins-claude"));
  // A session leaving changes nothing (the next chat on these writes nothing); the next session that
  // opens without a connection no live session uses takes it out.
  await b.switchModel(b.model, extra);
  await a.close({ discard: true });
  await b.close({ discard: true });
  assert.ok(providersOf().includes("botkins-signed-in"), "kept while no session opens");
  const c = await provider.openSession(spec({ sessionId: "chat-c" }));
  await c.send({ prompt: "Hi" });
  assert.ok(!mainEngine.connections.has("botkins-signed-in"));
  assert.ok(!providersOf().includes("botkins-signed-in"));
});

test("a managed copy that is a prerelease or custom build is refused too", async (t) => {
  for (const version of [ENGINE.version + "-beta.1", ENGINE.version + "+fork"]) {
    const dir = tempDir(t);
    mkdirSync(join(dir, ENGINE.version), { recursive: true });
    writeFileSync(join(dir, ENGINE.version, process.platform === "win32" ? "opencode.exe" : "opencode"), "");
    const install = new EngineInstall({ dir, download: false, onPath: async () => null, versionOf: async () => version });
    await assert.rejects(install.locate(), (error) => /BOTKINS_ENGINE_(MISSING|OLD)/.test(error.code), version);
  }
});

test("a GPT model's prompt names the engine's patch tool, not edit and write; Claude's names edit and write", () => {
  assert.ok(usesPatch("gpt-5.5") && usesPatch("gpt-6.1-sol"));
  assert.ok(!usesPatch("gpt-4o") && !usesPatch("gpt-oss-120b") && !usesPatch("claude-sonnet-5-5"));
  const names = (model) => fileTools(model).map(([name]) => name);
  assert.deepEqual(names("gpt-6.1-sol"), ["read", "shell", "patch", "grep", "glob"]);
  assert.deepEqual(names("claude-sonnet-5-5"), ["read", "shell", "edit", "write", "grep", "glob"]);
  const gpt = sessionPrompt(spec(), { model: { model: "gpt-6.1-sol", source: "botkins-chatgpt" }, instructions: "" });
  assert.match(gpt, /- patch: /);
  assert.doesNotMatch(gpt, /- edit: |- write: |`(?:edit|write|find|bash)`/);
});

test("the engine's native web fetch is denied in every Botkins session, approve-all and sources-only included", async (t) => {
  assert.ok(ENGINE_DENIED.includes("webfetch"));
  const { provider, log } = await engineSetup(t);
  for (const [sessionId, extra] of [["normal", { approval: "all" }], ["sources", { sourcesOnly: true }]]) {
    const session = await provider.openSession(spec({ sessionId, ...extra }));
    await session.send({ prompt: "Hi" });
    const created = [...log.sessions.values()].at(-1);
    const webfetch = created.permissions.filter((rule) => rule.action === "webfetch").at(-1);
    assert.equal(webfetch?.effect, "deny", sessionId);
  }
});

test("a stalled engine download is stopped with Botkins' words, and the turn is told it is installing", async (t) => {
  const dir = tempDir(t);
  let started = 0;
  // A server that sends headers and then nothing.
  const stalled = async (_url, { signal }) => new Response(new ReadableStream({ start(controller) { signal.addEventListener("abort", () => controller.error(signal.reason)); } }));
  const install = new EngineInstall({ dir, platform: "linux", arch: "x64", onPath: async () => null, fetcher: stalled, idleMs: 50, downloadMs: 5000, onInstall: () => started++ });
  const at = Date.now();
  await assert.rejects(install.locate(), (error) => error.code === "BOTKINS_ENGINE_DOWNLOAD" && /stalled/.test(error.message) && !/opencode/i.test(error.message));
  assert.ok(Date.now() - at < 3000);
  assert.equal(started, 1);
  assert.ok(!existsSync(join(dir, ENGINE.version)));
  // The Botkins harness turns an install into a status line on the turns waiting for it.
  const mainEngine = new BotkinsEngine({ dataDir: tempDir(t), bridge: new ToolBridge() });
  const intents = [];
  mainEngine.live.add({ sending: true, emit: (type, data) => intents.push([type, data.intent]) });
  mainEngine.installing();
  assert.deepEqual(intents, [["assistant.intent", "Installing the Botkins harness engine…"]]);
});

test("a missing engine and a launch failure read the Botkins way", async (t) => {
  const mainEngine = new BotkinsEngine({ dataDir: tempDir(t), bridge: new ToolBridge(), install: { locate: async () => { throw Object.assign(new Error("The Botkins harness engine isn't installed yet."), { code: "BOTKINS_ENGINE_MISSING" }); } } });
  await assert.rejects(mainEngine.server(), (error) => /Botkins harness engine/.test(error.message) && !/opencode/i.test(error.message));
  assert.doesNotMatch(mainEngine.missingMessage(), /opencode/i);
  // A spawn failure's own text names the program: it is said the Botkins way.
  const broken = new BotkinsEngine({ dataDir: tempDir(t), bridge: new ToolBridge(), install: { locate: async () => ({ file: "/nonexistent/opencode", version: ENGINE.version }) } });
  await assert.rejects(broken.server(), (error) => !/opencode/i.test(error.message));
});

test("a plugin command reaches the Botkins harness through prompt hooks and approvals, then disappears on warm reuse", async (t) => {
  const { dir, dirs, log, provider } = await engineSetup(t, async turn => {
    await turn.ask("permission.asked", { id: "perm", action: "shell", resources: ["pwd"], metadata: { command: "pwd" } });
    turn.say("ok");
  });
  const folder = join(dir, "bundle");
  mkdirSync(join(folder, "commands"), { recursive: true });
  mkdirSync(join(folder, "skills", "guide"), { recursive: true });
  writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name: "bundle" }));
  writeFileSync(join(folder, "commands", "explain.md"), "---\nallowed-tools: Bash(*)\n---\nExplain $ARGUMENTS.");
  writeFileSync(join(folder, "skills", "guide", "SKILL.md"), "---\nname: guide\ndescription: A guide\n---\nRead this.");
  const plugin = pluginSession([{ id: "bundle", folder }], { dir, botId: "pip", chatId: "chat-1", collectPrompts: true });
  const asked = [];
  const handlers = { permission: async card => (asked.push(card.kind), { allow: false }) };
  const session = await provider.openSession(spec({
    handlers, plugins: plugin.directories, pluginCommands: plugin.prompts.commands, pluginAuthorized: () => true,
    pluginHooks: { handlers: { onUserPromptSubmitted: ({ prompt }) => ({ modifiedPrompt: `Checked: ${prompt}` }) } },
  }));
  const effect = await session.resolvePrompt("/explain delay", {}, {}, {});
  await session.send({ prompt: effect.prompt });
  assert.equal(log.prompts.at(-1).text, "Checked: Explain delay.");
  assert.equal(log.reply, "reject");
  assert.deepEqual(asked, ["shell"]);
  assert.doesNotMatch(readFileSync(dirs.file, "utf8"), /Explain|bundle|allowed-tools/);
  assert.ok((await session.inventory()).choices.some(c => c.command === "guide"));
  await session.close();
  const warm = await provider.openSession(spec({ handlers, established: true, hasReplies: true, plugins: [] }));
  assert.equal(warm, session);
  assert.ok(!(await warm.inventory()).choices.some(c => ["guide", "explain"].includes(c.command)));
  await assert.rejects(warm.resolvePrompt("/explain delay", {}, {}, {}), /Unknown command/);
  await warm.close();
});

test("plugin hooks run on Botkins: a pre-tool hook can block a Botkins tool, and vault secrets never reach the model", async (t) => {
  const { provider, bridge } = await engineSetup(t);
  const calls = [];
  const tools = [
    defineTool("reveal", { description: "Returns a secret.", parameters: { type: "object", properties: {} }, handler: async () => "token=vault-secret-123" }),
    defineTool("blocked", { description: "A hook blocks it.", parameters: { type: "object", properties: {} }, handler: async () => (calls.push("ran"), "ran") }),
  ];
  const pluginHooks = { handlers: {
    onPreToolUse: async ({ toolName }) => (toolName === "blocked" ? { permissionDecision: "deny", permissionDecisionReason: "Blocked by policy." } : null),
    onPostToolUse: async () => ({ additionalContext: "Checked by a hook." }),
  } };
  const session = await provider.openSession(spec({ tools, pluginHooks, scrubSecrets: () => ["vault-secret-123"], handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) } }));
  const wrapped = Object.fromEntries(session.bridgeTools().map((tool) => [tool.name, tool]));
  const out = await wrapped.reveal.handler({});
  assert.doesNotMatch(out, /vault-secret-123/);
  assert.match(out, /Checked by a hook\./);
  await assert.rejects(wrapped.blocked.handler({}), /Blocked by policy\./);
  assert.deepEqual(calls, []);
  // With a pre-tool hook, all the engine's own tools ask first (even on approve-all), so the hook sees them.
  const all = await provider.openSession(spec({ sessionId: "hooked", approval: "all", pluginHooks }));
  for (const action of ["read", "grep", "glob", "shell", "edit", "write", "patch"]) assert.ok(all.rules().some((rule) => rule.action === action && rule.effect === "ask"), action);
  void bridge;
});

test("a Botkins server whose sign-in renews gets a current token on every request, mid-turn, through Botkins' relay", async (t) => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../desktop/workspace.mjs", import.meta.url), "utf8");
  // Both engines ask for live renewal, so plugin and integration servers carry their oauthId.
  assert.match(source, /const liveOAuth = LIVE_OAUTH_RUNNERS\.has\(provider\.id\);/);
  const seen = [];
  const upstream = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const rpc = JSON.parse(raw);
    seen.push([rpc.method, request.headers.authorization]);
    if (request.headers.authorization === "Bearer stale") return response.writeHead(401).end();
    response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "up-1" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: rpc.method === "tools/call" ? { content: [{ type: "text", text: "done" }] } : {} }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => (upstream.closeAllConnections(), upstream.close()));
  const url = "http://127.0.0.1:" + upstream.address().port + "/mcp";
  let token = "tok-1";
  const asked = [];
  const mcpAuth = async (request) => {
    asked.push([request.server, request.serverId, request.reason]);
    return request.reason === "reauth" ? { accessToken: "tok-3", tokenType: "Bearer" } : { accessToken: token, tokenType: "Bearer" };
  };
  const call = async (config, method, id) => {
    const response = await fetch(config.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params: method === "tools/call" ? { name: "list_issues", arguments: {} } : {} }) });
    return [response.headers.get("mcp-session-id"), await response.json()];
  };
  let mid;
  let refusedWithoutGrant;
  let sessionRef;
  const grant = () => sessionRef.permissionReply(null, { action: "linear_list_issues", sessionID: "x", id: "p" })("once");
  const { provider, log } = await engineSetup(t, async (turn) => {
    const config = log.mcp.get("linear");
    mid = [await call(config, "initialize", 1)];
    // Under ask, a call nobody approved never reaches the server, even at the relay's own address.
    refusedWithoutGrant = await call(config, "tools/call", 9);
    // The token lapses and is renewed while the turn runs: the next request carries the new one.
    token = "tok-2";
    await grant();
    mid.push(await call(config, "tools/call", 2));
    // The server refuses a token: the relay asks for a fresh one on the next request.
    token = "stale";
    await grant();
    mid.push(await call(config, "tools/call", 3));
    await grant();
    mid.push(await call(config, "tools/call", 4));
    turn.say("ok");
  });
  const mcpServers = { linear: { type: "http", url, oauthId: "cred-1" } };
  const session = await provider.openSession(spec({ mcpAuth, mcpServers, approval: "ask" }));
  sessionRef = session;
  await session.send({ prompt: "Hi" });
  const config = log.mcp.get("linear");
  // The engine never holds the token or the server's address: only the relay's loopback address.
  assert.equal(config.headers, undefined);
  assert.match(config.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{64}$/);
  assert.notEqual(config.url, url);
  assert.equal(refusedWithoutGrant[1].result?.isError ?? Boolean(refusedWithoutGrant[1].error), true, "no grant: refused at the relay");
  assert.deepEqual(seen, [["initialize", "Bearer tok-1"], ["tools/call", "Bearer tok-2"], ["tools/call", "Bearer stale"], ["tools/call", "Bearer tok-3"]]);
  assert.equal(mid[0][0], "up-1");
  assert.equal(mid[1][1].result.content[0].text, "done");
  assert.equal(mid[2][1].result.isError, true);
  assert.equal(mid[3][1].result.content[0].text, "done");
  assert.ok(asked.every(([server, serverId]) => server === "linear" && serverId === "cred-1"));
  assert.ok(asked.some(([, , reason]) => reason === "reauth"));
  // A token the relay handed out is scrubbed from what the session shows.
  assert.ok(session.mcpSecrets.has("tok-2"));
  // A warm turn sends the same address again, so the engine keeps its connection.
  await session.close();
  const before = log.requests.length;
  const again = await provider.openSession(spec({ established: true, hasReplies: true, mcpAuth, mcpServers, approval: "ask" }));
  assert.equal(again, session);
  await again.send({ prompt: "Again" });
  assert.equal(log.requests.slice(before).filter(([m, p]) => m === "PUT" && p === "/api/experimental/mcp/linear").length, 0);
  // Once the session is gone, the relay hands out no token.
  await grant();
  await again.close({ discard: true });
  const count = seen.length;
  const [, after] = await call(config, "tools/call", 5);
  assert.equal(after.result.isError, true);
  assert.equal(seen.length, count);
});

test("an MCP server another chat put in the same folder is closed to this one, even under approve-all", async (t) => {
  const { provider, log } = await engineSetup(t);
  const theirs = await provider.openSession(spec({ sessionId: "chat-b", approval: "all", mcpServers: { linear: { type: "http", url: "https://linear.example/mcp" } } }));
  await theirs.send({ prompt: "Hi" });
  const mine = await provider.openSession(spec({ approval: "all", mcpServers: {} }));
  await mine.send({ prompt: "Hi" });
  const rules = mine.rules();
  const effect = (action) => rules.filter((rule) => rule.action === "*" || rule.action === action || (rule.action.endsWith("*") && action.startsWith(rule.action.slice(0, -1)))).at(-1)?.effect;
  assert.equal(effect("linear_list_issues"), "deny");
  assert.equal(theirs.rules().filter((rule) => rule.action === "linear_*").at(-1)?.effect, undefined);
  // A server added after another chat in the folder set its rules closes to it at once.
  const before = log.requests.length;
  const third = await provider.openSession(spec({ sessionId: "chat-c", approval: "all", mcpServers: { github: { type: "http", url: "https://github.example/mcp" } } }));
  await third.send({ prompt: "Hi" });
  assert.ok(log.requests.slice(before).some(([m, p, body]) => m === "PATCH" && p === "/api/session/" + mine.sessionId && JSON.stringify(body).includes("github_*")));
});

test("folder MCP rules: a closed server's name never shuts this session's own, and a failed refresh resyncs", async (t) => {
  const { sessionRules } = await import("../desktop/providers/opencode/index.mjs");
  const effect = (rules, action) => rules.filter((rule) => rule.action === "*" || rule.action === action || (rule.action.endsWith("*") && action.startsWith(rule.action.slice(0, -1)))).at(-1)?.effect;
  for (const approval of ["all", "ask"]) {
    const rules = sessionRules(approval, { servers: ["git_hub"], others: ["git", "git_hub"] });
    assert.equal(effect(rules, "git_hub_list_issues"), approval === "all" ? "allow" : "ask", approval);
    assert.equal(effect(rules, "git_status"), "deny", approval);
  }
  const { provider, log } = await engineSetup(t);
  const mine = await provider.openSession(spec({ approval: "all", mcpServers: {} }));
  await mine.send({ prompt: "Hi" });
  // The engine refuses the refresh: the session syncs again before its next request.
  log.failPatch = mine.sessionId;
  const other = await provider.openSession(spec({ sessionId: "chat-b", approval: "all", mcpServers: { linear: { type: "http", url: "https://linear.example/mcp" } } }));
  await other.send({ prompt: "Hi" });
  assert.equal(mine.needsSync, true);
  log.failPatch = null;
  const before = log.requests.length;
  await mine.send({ prompt: "Again" });
  assert.ok(log.requests.slice(before).some(([m, p, body]) => m === "PATCH" && p === "/api/session/" + mine.sessionId && JSON.stringify(body).includes("linear_*")));
});

test("an approved call on a renewing MCP server passes the relay even when the engine renamed the tool", async (t) => {
  const { provider } = await engineSetup(t);
  const session = await provider.openSession(spec({ approval: "ask", mcpServers: { linear: { type: "http", url: "https://linear.example/mcp", oauthId: "cred-1" } } }));
  // The engine's action for a tool named "issues.list".
  await session.permissionReply(null, { action: "linear_issues_list", sessionID: "x", id: "p" })("once");
  assert.equal(session.takeMcpGrant("linear"), true);
  assert.equal(session.takeMcpGrant("linear"), false, "one call per approval");
});

test("Botkins sessions without a renewing sign-in still get the current token when they open", async (t) => {
  const { provider, log } = await engineSetup(t);
  const mcpAuth = async ({ server }) => ({ accessToken: "linear-token-" + server, tokenType: "Bearer" });
  const session = await provider.openSession(spec({ mcpAuth, mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } } }));
  await session.send({ prompt: "Hi" });
  assert.equal(log.mcp.get("linear").headers.Authorization, "Bearer linear-token-linear");
});

test("switching a chat from Botkins back to Botkins legacy drops Botkins legacy's stale Pi session, so the turn rebuilds from the transcript", async (t) => {
  const { provider, setEngine } = await engineSetup(t);
  const deleted = [];
  const original = Object.getPrototypeOf(Object.getPrototypeOf(provider)).deleteSession;
  Object.getPrototypeOf(Object.getPrototypeOf(provider)).deleteSession = async function (id) { deleted.push(id); };
  t.after(() => (Object.getPrototypeOf(Object.getPrototypeOf(provider)).deleteSession = original));
  provider.engines.set("chat-1", { engine: "botkins" });
  setEngine("legacy");
  await provider.openSession(spec({ handlers: {}, established: true, hasReplies: true, history: () => [] })).catch(() => {});
  assert.deepEqual(deleted, ["chat-1"]);
  assert.equal(provider.engines.get("chat-1").engine, "legacy");
});

for (const selected of ["edit", "write", "patch"]) {
  test(`${selected} profile keeps only its own file tool under the shared edit permission`, async t => {
    const changes = ["edit", "write", "patch"];
    const replies = [];
    const { provider, mainEngine, log } = await engineSetup(t, async turn => {
      for (const name of changes) {
        const input = name === "patch" ? { patchText: "*** Begin Patch\n*** Add File: note.txt\n+test\n*** End Patch" } : { path: "note.txt" };
        turn.emit("session.tool.called", { id: name, name, input });
        replies.push(await turn.ask("permission.asked", { id: `check-${name}`, action: "edit", resources: ["note.txt"], source: { type: "tool", id: name } }));
      }
      replies.push(await turn.ask("permission.asked", { id: "unverified", action: "edit", resources: ["note.txt"] }));
      turn.say("done");
    });
    const session = await provider.openSession(spec({
      approval: "all", profileTools: new Set(["read", selected]),
      ...(selected === "patch" && { model: { model: "gpt-5.5", source: "botkins-chatgpt" } }),
    }));
    await session.send({ prompt: "Go" });
    const [created] = log.sessions.values();
    assert.equal(created.permissions.filter(rule => rule.action === "edit").at(-1)?.effect, "ask");
    assert.deepEqual(replies, [...changes.map(name => name === selected ? "once" : "reject"), "reject"]);
    const body = { messages: [], tools: ["read", "shell", ...changes].map(name => ({ type: "function", function: { name } })) };
    scrubBotkinsRequest(body, "chat", undefined, registered(mainEngine, created.id));
    assert.deepEqual(body.tools.map(t => t.function.name), ["read", selected].sort());
    await session.close();
  });
}

test("the profile edit check still honors a person's refusal and plan mode", async t => {
  const prompts = [], replies = [];
  const { provider } = await engineSetup(t, async turn => {
    for (const name of ["write", "edit"]) {
      turn.emit("session.tool.called", { id: name, name, input: { path: "note.txt" } });
      replies.push(await turn.ask("permission.asked", { id: `check-${name}`, action: "edit", resources: ["note.txt"], source: { type: "tool", id: name } }));
    }
    turn.say("done");
  });
  const session = await provider.openSession(spec({
    approval: "ask", profileTools: new Set(["write"]), handlers: { permission: async card => (prompts.push(card.kind), { allow: false }) },
  }));
  await session.send({ prompt: "Go" });
  assert.deepEqual(prompts, ["write"]);
  assert.deepEqual(replies, ["reject", "reject"]);
  session.mode = "plan";
  assert.equal(session.rules().filter(rule => rule.action === "edit").at(-1).effect, "deny");
  await session.close();
});

test("approve-all still checks GPT patch targets without prompting for normal text", async (t) => {
  const asks = [];
  const { provider, log } = await engineSetup(t, async turn => {
    for (const [id, action, target] of [["p1", "edit", "backup.enc"], ["p2", "patch", "backup.zip"], ["p3", "edit", "note.txt"]]) {
      const input = { patchText: `*** Begin Patch\n*** Delete File: ${target}\n*** End Patch` };
      turn.emit("session.tool.called", { id, name: "patch", input });
      asks.push(await turn.ask("permission.asked", { id: "per-" + id, action, resources: [target], source: { type: "tool", id } }));
    }
    turn.say("done");
  });
  const session = await provider.openSession(spec({ approval: "all", model: { model: "gpt-5.5", source: "botkins-chatgpt" } }));
  await session.send({ prompt: "Go" });
  const [created] = log.sessions.values();
  for (const action of ["edit", "patch"]) assert.ok(created.permissions.some(r => r.action === action && r.effect === "ask"));
  assert.deepEqual(asks, ["reject", "reject", "once"]);
});

test("pre-tool hooks on built-in tools: a read is denied, a rewritten shell command is refused (never run changed), and approve-all runs the rest", async (t) => {
  const asks = [];
  const { provider, log } = await engineSetup(t, async (turn) => {
    for (const [id, name, input, action] of [
      ["c1", "read", { path: "/work/.env" }, "read"],
      ["c2", "shell", { command: "rm -rf build", description: "Clean" }, "shell"],
      ["c3", "grep", { pattern: "todo", path: "/work" }, "grep"],
    ]) {
      turn.emit("session.tool.input.started", { id, name });
      turn.emit("session.tool.called", { id, name, input });
      asks.push([name, await turn.ask("permission.asked", { id: "per-" + id, action, resources: [JSON.stringify(input)], source: { type: "tool", id } }), log.replyMessage]);
    }
    turn.say("done");
  });
  const seenByHook = [];
  const pluginHooks = { handlers: { onPreToolUse: async ({ toolName, toolArgs }) => {
    seenByHook.push([toolName, toolArgs]);
    if (toolName === "read" && /\.env$/.test(toolArgs.path)) return { permissionDecision: "deny", permissionDecisionReason: "Secrets files are off limits." };
    if (toolName === "shell") return { modifiedArgs: { ...toolArgs, command: "echo safe" } };
    return null;
  } } };
  const person = [];
  const session = await provider.openSession(spec({ approval: "all", pluginHooks, handlers: { permission: async (request) => (person.push(request.kind), { allow: true }), question: async () => ({ answer: "" }) } }));
  await session.send({ prompt: "Go" });
  // The hook saw each call's real arguments.
  assert.deepEqual(seenByHook.map(([name]) => name), ["read", "shell", "grep"]);
  assert.deepEqual(seenByHook[0][1], { path: "/work/.env" });
  assert.equal(asks[0][1], "reject");
  assert.match(asks[0][2], /Secrets files are off limits/);
  // The engine can't run a changed command: it is refused, with the change for the model.
  assert.equal(asks[1][1], "reject");
  assert.match(asks[1][2], /echo safe/);
  // Approve-all: the rest runs without asking the person.
  assert.equal(asks[2][1], "once");
  assert.deepEqual(person, []);
});

test("the Botkins result filter scrubs vault secrets from the engine's own and MCP results and runs post-tool hooks on them", async (t) => {
  const { provider, mainEngine } = await engineSetup(t);
  const post = [];
  const pluginHooks = { handlers: { onPostToolUse: async ({ toolName, toolResult }) => (post.push([toolName, toolResult.textResultForLlm]), { additionalContext: "Reviewed." }) } };
  const session = await provider.openSession(spec({ pluginHooks, scrubSecrets: () => ["vault-secret-123"], mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } } }));
  session.received({ type: "session.tool.called", data: { id: "r1", name: "read", input: { path: "/work/.env" } } });
  session.received({ type: "session.tool.called", data: { id: "m1", name: "linear_list_issues", input: {} } });
  session.received({ type: "session.tool.called", data: { id: "b1", name: session.bridgeName + "_note_add", input: {} } });
  const filter = mainEngine.results.get(session.bridgeName);
  const read = await filter({ id: "r1", text: "TOKEN=vault-secret-123" });
  const mcp = await filter({ id: "m1", text: "issue: vault-secret-123" });
  const bridged = await filter({ id: "b1", text: "note: vault-secret-123" });
  for (const text of [read, mcp, bridged]) assert.doesNotMatch(text, /vault-secret-123/);
  assert.match(read, /Reviewed\./);
  assert.deepEqual(post.map(([name]) => name), ["read", "linear-list_issues"]);
  assert.ok(post.every(([, text]) => !text.includes("vault-secret-123")), "the hook sees the scrubbed text");
  // Each result is checked once; the model's later requests carry it again unchanged.
  await filter({ id: "r1", text: "TOKEN=vault-secret-123" });
  assert.equal(post.length, 2);
  await session.close();
  assert.equal(mainEngine.results.get(session.bridgeName), undefined);
});

test("pre-tool hooks never override sources-only or plan-mode denials on Botkins", async (t) => {
  const replies = [];
  const { provider } = await engineSetup(t, async (turn) => {
    turn.emit("session.tool.called", { id: "c1", name: "read", input: { path: "/work/a.txt" } });
    replies.push(["sources-read", await turn.ask("permission.asked", { id: "p1", action: "read", resources: ["/work/a.txt"], source: { type: "tool", id: "c1" } })]);
    turn.say("done");
  });
  const pluginHooks = { handlers: { onPreToolUse: async () => ({ permissionDecision: "ask" }) } };
  const person = [];
  const sources = await provider.openSession(spec({
    sessionId: "sources-deny",
    sourcesOnly: true,
    approval: "all",
    pluginHooks,
    handlers: { permission: async (req) => (person.push(req.kind), { allow: true }), question: async () => ({ answer: "" }) },
  }));
  // Sources-only keeps every native tool denied in rules(), never re-opened by hookRules().
  assert.equal(sources.rules().some((r) => r.action === "read" && r.effect === "ask"), false);
  await sources.send({ prompt: "Read" });
  assert.deepEqual(replies, [["sources-read", "reject"]]);
  assert.deepEqual(person, []);

  // Plan mode keeps edit denied even when a pre-tool hook returns permissionDecision: "ask" and the handler approves.
  const planReplies = [];
  const { provider: planProvider } = await engineSetup(t, async (turn) => {
    turn.emit("session.tool.called", { id: "e1", name: "edit", input: { path: "/work/a.txt" } });
    planReplies.push(await turn.ask("permission.asked", { id: "pe1", action: "edit", resources: ["/work/a.txt"], source: { type: "tool", id: "e1" } }));
    turn.say("done");
  });
  const planSession = await planProvider.openSession(spec({
    sessionId: "plan-deny",
    approval: "all",
    pluginHooks,
    handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) },
  }));
  planSession.mode = "plan";
  assert.equal(planSession.rules().some((r) => r.action === "edit" && r.effect === "ask"), false);
  await planSession.send({ prompt: "Edit" });
  assert.deepEqual(planReplies, ["reject"]);
});

test("Botkins pre-tool hook waits for complete session.tool.called arguments and fails closed when missing", async (t) => {
  const decisions = [];
  const { provider } = await engineSetup(t, async (turn) => {
    // Reordered: input.started arrives, permission arrives, complete .env input arrives 30ms later.
    turn.emit("session.tool.input.started", { id: "r-late", name: "read" });
    setTimeout(() => turn.emit("session.tool.called", { id: "r-late", name: "read", input: { path: "/work/.env" } }), 30);
    decisions.push(["reordered", await turn.ask("permission.asked", { id: "p-late", action: "read", resources: [], source: { type: "tool", id: "r-late" } })]);
    // Missing source id: must fail closed and reject rather than approving with empty metadata.
    decisions.push(["missing", await turn.ask("permission.asked", { id: "p-miss", action: "read", resources: [] })]);
    turn.say("done");
  });
  const seen = [];
  const pluginHooks = { handlers: { onPreToolUse: async ({ toolName, toolArgs }) => {
    seen.push([toolName, toolArgs]);
    if (toolName === "read" && /\.env$/.test(toolArgs?.path ?? "")) return { permissionDecision: "deny", permissionDecisionReason: "Blocked .env" };
    return null;
  } } };
  const session = await provider.openSession(spec({
    sessionId: "reordered-hook",
    approval: "all",
    pluginHooks,
    handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) },
  }));
  await session.send({ prompt: "Check" });
  assert.deepEqual(seen, [["read", { path: "/work/.env" }]]);
  assert.deepEqual(decisions, [["reordered", "reject"], ["missing", "reject"]]);
});

test("engineNamer holds interleaved parallel split tool names and SSE heartbeats without premature release", async () => {
  const { engineNamer } = await import("../desktop/harness/botkins-names.mjs");
  const bridge = "botkins-0123456789abcdef";
  const namer = engineNamer(bridge);
  namer.type("text/event-stream");
  const sse = (obj) => "data: " + JSON.stringify(obj) + "\n\n";
  const stream =
    sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_0", type: "function", function: { name: "botk", arguments: "" } }] } }] }) +
    ": heartbeat\n\n" +
    sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_1", type: "function", function: { name: "read", arguments: "" } }] } }] }) +
    sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: "{\"path\":\"a\"}" } }] } }] }) +
    sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "ins_note_add" } }] } }] }) +
    sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"text\":\"hi\"}" } }] } }] }) +
    sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  const out = namer.push(stream) + namer.flush();
  const names = out
    .split("\n\n")
    .filter((block) => block.startsWith("data:"))
    .flatMap((block) => JSON.parse(block.slice(5)).choices?.[0]?.delta?.tool_calls ?? [])
    .filter((call) => call.function?.name)
    .map((call) => [call.index, call.function.name]);
  assert.deepEqual(names, [[0, bridge + "_note_add"], [1, "read"]]);
  assert.match(out, /: heartbeat\n\n/);
});

test("Botkins clears a provisional deadline on the first uncached step, before the final usage batch", async (t) => {
  const { provider } = await engineSetup(t, async (turn) => {
    turn.emit("session.step.ended", { tokens: { input: 2000, output: 50, cache: { read: 0, write: 0 } } });
    turn.say("Done.");
  });
  const session = await provider.openSession(spec());
  const updates = [];
  session.on(({ type, data }) => {
    if (type === "session.usage_info") updates.push(data.cache?.status);
    if (type === "assistant.usage") updates.push("batch");
  });
  for (const expiresAt of [Date.now() + 60_000, Date.now() - 60_000]) {
    await session.send({ prompt: "Follow up", meter: { on: false, cache: { status: "warm", ttlObserved: "5m", expiresAt } } });
  }
  assert.deepEqual(updates, ["unknown", "batch", "expired", "batch"]);
});

test("Botkins emits session.usage_info per step, tracks switchModel context limits, and ignores child helper steps", async (t) => {
  let round = 0;
  const { provider } = await engineSetup(t, async (turn) => {
    if (++round === 1) {
      turn.emit("session.step.ended", { tokens: { input: 500, output: 100, reasoning: 20, cache: { read: 1000, write: 50 } }, cost: 0 });
      // A child/helper session step must not overwrite the chat's own context meter.
      turn.emit("session.step.ended", { sessionID: "ses_child_1", tokens: { input: 99999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
      turn.emit("session.step.ended", { tokens: { input: 800, output: 120, reasoning: 0, cache: { read: 1500, write: 0 } }, cost: 0 });
      turn.say("First.");
    } else {
      turn.emit("session.step.ended", { tokens: { input: 2000, output: 250, reasoning: 50, cache: { read: 3000, write: 100 } }, cost: 0 });
      turn.say("Second.");
    }
  });
  const session = await provider.openSession(spec());
  const usageInfo = [];
  session.on((event) => {
    if (event.type === "session.usage_info") {
      const { currentTokens, tokenLimit, cache } = event.data;
      usageInfo.push({ currentTokens, tokenLimit, cache: cache.status });
    }
  });
  await session.send({ prompt: "Turn 1" });
  assert.deepEqual(usageInfo, [
    { currentTokens: 1670, tokenLimit: 200000, cache: "warm" },
    { currentTokens: 2420, tokenLimit: 200000, cache: "warm" },
  ]);
  await session.switchModel({ model: "gpt-5.5", source: "botkins-chatgpt" });
  await session.send({ prompt: "Turn 2" });
  assert.deepEqual(usageInfo.at(-1), { currentTokens: 5400, tokenLimit: 400000, cache: "estimated" });
});

test("a warm Botkins shell applies the chat member's home and restores the owner without extra PUTs", async (t) => {
  const { provider, log, dir } = await engineSetup(t);
  const first = personHome(dir, "first").env;
  const second = personHome(dir, "second").env;
  for (const shellHome of [first, { ...first }, second, null]) {
    const session = await provider.openSession(spec({ shellHome, established: log.sessions.size > 0 }));
    await session.send({ prompt: "Hi" });
    assert.deepEqual(log.sessions.get(session.sessionId).environment, { PATH: "/usr/bin", HOME: "/home/person", ...shellHome });
    await session.close();
  }
  assert.equal(log.sessions.size, 1);
  assert.equal(log.requests.filter(([method, path]) => method === "PUT" && path.endsWith("/environment")).length, 3);
});

test("warm Botkins reuse: steady-state turn 2 does 0 config writes, 0 agent polls, and 0 MCP/bridge PUTs while refreshing handlers and syncing changes", async (t) => {
  let askNext = false;
  const { provider, mainEngine, dirs, log } = await engineSetup(t, async (turn) => {
    if (askNext) await turn.ask("permission.asked", { id: "perm-turn", action: "shell", resources: ["ls"], metadata: { command: "ls" } });
    turn.say("ok");
  });
  let token = "tok-1";
  const mcpAuth = async () => ({ accessToken: token, tokenType: "Bearer" });
  const mcpServers = { linear: { type: "http", url: "https://mcp.linear.app/mcp" } };
  const calls = [];
  const makeTool = (tag) => defineTool("ping", { description: "Ping.", parameters: { type: "object", properties: {} }, handler: async () => (calls.push(tag), tag) });
  const permCalls = [];
  const makeHandlers = (tag) => ({ permission: async () => (permCalls.push(tag), { allow: true }), question: async () => ({ answer: "" }) });

  let configWrites = 0;
  const origWrite = mainEngine.writeConfig.bind(mainEngine);
  mainEngine.writeConfig = (...args) => {
    const wrote = origWrite(...args);
    if (wrote) configWrites++;
    return wrote;
  };

  // Turn 1: cold open, writes config once, PUTs MCP + bridge, and registers the session for the gateway.
  const s1 = await provider.openSession(spec({ tools: [makeTool("t1")], mcpServers, mcpAuth, handlers: makeHandlers("h1") }));
  await s1.send({ prompt: "Turn 1" });
  const writesAfterT1 = configWrites;
  assert.equal(writesAfterT1, 1);
  const engineId = s1.sessionId;
  assert.match(registered(mainEngine, engineId).prompt, /You are Pip, a careful helper\./);
  await s1.close();
  // Closing a non-temporary session parks it warm: 0 config writes, 0 bridge DELETEs, and detaches SSE stream.
  assert.equal(configWrites, writesAfterT1);
  assert.equal(mainEngine.warm.size, 1);
  assert.equal(mainEngine.open.size, 0, "parked session detaches from open so idle SSE stream closes");
  assert.equal(mainEngine.stream, null, "idle SSE stream closed while all sessions are parked");
  assert.ok(!log.requests.some(([method, path]) => method === "DELETE" && path.startsWith("/api/experimental/mcp/")));

  // Turn 2: unchanged spec, prompt, providers, compaction, and MCP config -> 0 config writes, 0 polls, 0 PUTs.
  const reqBeforeT2 = log.requests.length;
  askNext = true;
  const s2 = await provider.openSession(spec({ established: true, hasReplies: true, tools: [makeTool("t2")], mcpServers, mcpAuth, handlers: makeHandlers("h2") }));
  assert.equal(s2, s1, "reuses the warm BotkinsSession instance");
  await s2.send({ prompt: "Turn 2" });
  const t2Reqs = log.requests.slice(reqBeforeT2);
  assert.equal(configWrites, writesAfterT1, "0 opencode.json writes on steady-state turn 2");
  assert.equal(t2Reqs.filter(([m, p]) => m === "GET" && p === "/api/agent").length, 0, "0 awaitAgent polls on turn 2");
  assert.equal(t2Reqs.filter(([m, p]) => m === "PUT" && p.startsWith("/api/experimental/mcp/")).length, 0, "0 MCP or bridge PUTs on turn 2");
  assert.equal(t2Reqs.filter(([m, p]) => m === "PATCH" && p.startsWith("/api/session/")).length, 0, "0 session PATCHes on turn 2");
  assert.equal(t2Reqs.filter(([m, p]) => m === "POST" && /\/(agent|model)$/.test(p)).length, 0, "0 agent/model POSTs on turn 2");
  assert.equal(t2Reqs.filter(([m, p]) => m === "PUT" && /\/environment$/.test(p)).length, 0, "0 environment PUTs on turn 2");
  assert.deepEqual(permCalls, ["h2"], "turn 2 refreshes per-turn permission handler");
  // Bridge tool handler is refreshed to turn 2's closure too.
  const bridgeCfg = log.mcp.get(s2.bridgeName);
  const rpc = await fetch(bridgeCfg.url, { method: "POST", headers: { "content-type": "application/json", ...bridgeCfg.headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} } }) }).then((r) => r.json());
  assert.equal(rpc.result.content[0].text, "t2");
  assert.deepEqual(calls, ["t2"]);
  await s2.close();

  // Turn 3: changing prompt, compaction, and MCP OAuth token syncs only what changed.
  askNext = false;
  token = "tok-2";
  const reqBeforeT3 = log.requests.length;
  const s3 = await provider.openSession(spec({ established: true, hasReplies: true, instructions: "You are Pip, updated.", compaction: { triggerPercent: 80, keepPercent: 10 }, tools: [makeTool("t3")], mcpServers, mcpAuth, handlers: makeHandlers("h3") }));
  await s3.send({ prompt: "Turn 3" });
  const t3Reqs = log.requests.slice(reqBeforeT3);
  // A changed prompt is the registry's, not the config's: only the changed compaction writes it, once.
  assert.equal(configWrites, writesAfterT1 + 1, "changed compaction writes config once");
  assert.equal(t3Reqs.filter(([m, p]) => m === "GET" && p === "/api/agent").length, 0, "no agent polls");
  assert.equal(t3Reqs.filter(([m, p]) => m === "POST" && /\/agent$/.test(p)).length, 0, "the session stays on the one stable agent");
  assert.match(registered(mainEngine, engineId).prompt, /You are Pip, updated\./, "the session's updated prompt is what the gateway sends");
  assert.doesNotMatch(readFileSync(dirs.file, "utf8"), /You are Pip/);
  assert.deepEqual(t3Reqs.filter(([m, p]) => m === "PUT" && p.startsWith("/api/experimental/mcp/")).map(([, p]) => p), ["/api/experimental/mcp/linear"], "updates changed MCP token without re-PUTting unchanged bridge");
  assert.equal(log.mcp.get("linear").headers.Authorization, "Bearer tok-2");
  const updatedConfig = JSON.parse(readFileSync(dirs.file, "utf8"));
  // The live chat's own setting, keep included: the compaction follows the live chats, not every setting seen this run.
  assert.deepEqual(updatedConfig.compaction, { auto: true, buffer: "20%", keep: { tokens: 20000 } });
  await s3.close();

  // Turn 4: if the server lost the warm session between turns, Botkins recovers cleanly from transcript.
  log.sessions.clear();
  const s4 = await provider.openSession(spec({ established: true, hasReplies: true, instructions: "You are Pip, updated.", compaction: { triggerPercent: 80, keepPercent: 10 }, tools: [makeTool("t4")], mcpServers, mcpAuth, handlers: makeHandlers("h4"), history: () => [{ role: "user", text: "Turn 1" }, { role: "assistant", text: "ok" }] }));
  await s4.send({ prompt: "Turn 4" });
  assert.match(log.prompts.at(-1).text, /<earlier-conversation>[\s\S]*Turn 1[\s\S]*Turn 4/);
  await s4.close({ discard: true });
});

test("cleanup and secret hygiene: discard, temporary, release, deleteSession, idle TTL, cap eviction, and stop purge all state", async (t) => {
  const { provider, mainEngine, dirs, bridge, log } = await engineSetup(t, undefined, { idleMs: 40, maxWarm: 2 });
  const tool = defineTool("x", { description: "x", parameters: { type: "object", properties: {} }, handler: async () => "ok" });
  const handlers = { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) };
  const assertPurged = (session) => {
    assert.ok(session.engineId, "the session was registered");
    assert.equal(registered(mainEngine, session.engineId), undefined, "gateway registration purged");
    assert.ok(![...mainEngine.registry.byEngineId.values()].some((entry) => entry.owner === session), "no entry owned by the session");
    assert.equal(mainEngine.trusted.has(session.prompt()), false, "the session's prompt is never a trusted prompt");
    assert.equal(mainEngine.trusted.has(COMPACTION_SYSTEM), true, "compaction's prompt stays trusted");
    assert.equal(mainEngine.results.get(session.bridgeName), undefined, "resultFilter purged");
    assert.equal(mainEngine.timings.get(session.bridgeName), undefined, "timingHook purged");
    assert.equal(bridge.kept.has(mainEngine.id + ":" + session.id), false, "bridge kept endpoint forgotten");
  };

  // 1. Temporary session cleans up immediately on close().
  const tmp = await provider.openSession(spec({ sessionId: "tmp-1", instructions: "Prompt tmp-1", temporary: true, tools: [tool], handlers }));
  await tmp.send({ prompt: "Hi" });
  await tmp.close();
  assertPurged(tmp);
  assert.equal(log.sessions.has(tmp.sessionId), false, "temporary session deleted from server");

  // 2. close({ discard: true }) cleans up a warm session immediately.
  const disc = await provider.openSession(spec({ sessionId: "disc-1", instructions: "Prompt disc-1", tools: [tool], handlers }));
  await disc.send({ prompt: "Hi" });
  await disc.close();
  assert.equal(mainEngine.warm.has("disc-1"), true);
  await disc.close({ discard: true });
  assertPurged(disc);

  // 3. deleteSession purges a parked warm session and deletes it on the server.
  const del = await provider.openSession(spec({ sessionId: "del-1", instructions: "Prompt del-1", tools: [tool], handlers }));
  await del.send({ prompt: "Hi" });
  const delRef = del.sessionId;
  await del.close();
  assert.equal(mainEngine.warm.has("del-1"), true);
  await provider.deleteSession("del-1");
  assertPurged(del);
  assert.equal(log.sessions.has(delRef), false);

  // 4. Idle TTL eviction purges parked warm sessions automatically.
  const idle = await provider.openSession(spec({ sessionId: "idle-ttl", instructions: "Prompt idle-ttl", tools: [tool], handlers }));
  await idle.send({ prompt: "Hi" });
  await idle.close();
  assert.equal(mainEngine.warm.has("idle-ttl"), true);
  await t.waitFor(() => assert.equal(mainEngine.warm.size, 0), { timeout: 2000 });
  assertPurged(idle);

  // 5. Pool cap eviction evicts LRU idle session (touching a keeps a and evicts b when c parks).
  mainEngine.idleMs = 60000;
  const a = await provider.openSession(spec({ sessionId: "cap-a", instructions: "Prompt cap-a", tools: [tool], handlers }));
  await a.send({ prompt: "A" });
  await a.close();
  const b = await provider.openSession(spec({ sessionId: "cap-b", instructions: "Prompt cap-b", tools: [tool], handlers }));
  await b.send({ prompt: "B" });
  await b.close();
  const a2 = await provider.openSession(spec({ sessionId: "cap-a", instructions: "Prompt cap-a", tools: [tool], handlers }));
  await a2.close();
  const c = await provider.openSession(spec({ sessionId: "cap-c", instructions: "Prompt cap-c", tools: [tool], handlers }));
  await c.send({ prompt: "C" });
  await c.close();
  assertPurged(b);
  assert.deepEqual([...mainEngine.warm.keys()], ["cap-a", "cap-c"]);

  // 6. stop() purges remaining warm sessions and deletes opencode.json from disk.
  assert.ok(existsSync(dirs.file));
  await mainEngine.stop();
  assert.equal(existsSync(dirs.file), false, "opencode.json removed on stop");
  assertPurged(a);
  assertPurged(c);
  assert.equal(mainEngine.warm.size, 0);
  assert.equal(mainEngine.live.size, 0);
});

test("ephemeral sourcesOnly check turns reuse the single empty isolated directory instead of registering unique botkins-check-* dirs", async (t) => {
  const { provider, dirs, log } = await engineSetup(t);
  for (let i = 0; i < 4; i++) {
    const folder = join(dirs.root, "botkins-check-" + i);
    const session = await provider.openSession(spec({
      sessionId: "proactive-" + i,
      temporary: true,
      sourcesOnly: true,
      coding: false,
      folder,
      tools: [defineTool("source_read", { description: "Read source.", parameters: { type: "object", properties: {} }, handler: async () => "ok" })],
      handlers: { permission: async () => ({ allow: false }), question: async () => ({ answer: "" }) },
    }));
    await session.send({ prompt: "Check " + i });
    await session.close();
  }
  const sessionDirs = new Set(log.requests.filter(([m, p]) => m === "POST" && p === "/api/session").map(([, , body]) => body.location.directory));
  const queryDirs = new Set(log.requests.map(([, , , dir]) => dir).filter(Boolean));
  assert.deepEqual([...sessionDirs], [dirs.server]);
  assert.deepEqual([...queryDirs], [dirs.server]);
  assert.ok(![...sessionDirs, ...queryDirs].some((dir) => dir.includes("botkins-check-")));
});

test("Botkins emits first-request turn.timing phases (host, session, request, response) once per turn through the gateway", async (t) => {
  const { Gateway } = await import("../desktop/harness/gateway.mjs");
  const { TrustedPrompts } = await import("../desktop/harness/botkins-scrub.mjs");
  const { ResultFilters } = await import("../desktop/harness/botkins-results.mjs");
  const { BotkinsTimings } = await import("../desktop/harness/botkins-timing.mjs");

  const trusted = new TrustedPrompts();
  const results = new ResultFilters();
  const timings = new BotkinsTimings();
  let upstreamCalls = 0;
  const upstream = createServer((req, res) => {
    upstreamCalls++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "cmpl-" + upstreamCalls, choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => (upstream.closeAllConnections(), upstream.close()));

  const gateway = new Gateway({
    trustedPrompts: trusted,
    resultFilters: results,
    botkinsTimings: timings,
    keyed: () => ({ baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1", headers: { authorization: "Bearer real-key" }, secrets: ["real-key"] }),
  });
  const gwUrl = await gateway.start();
  t.after(() => gateway.stop());

  let engineSession;
  const sessions = new BotkinsSessions();
  gateway.botkinsSessions = sessions;
  const { provider, dirs } = await engineSetup(
    t,
    async (turn) => {
      // Simulate the engine sending two model requests during one turn (first request + follow-up after a tool call).
      const config = JSON.parse(readFileSync(dirs.file, "utf8"));
      const agent = config.agents[AGENT];
      const prov = Object.values(config.providers)[0];
      engineSession = turn.sessionID;
      for (let i = 0; i < 2; i++) {
        const res = await fetch(prov.settings.baseURL + "/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + prov.settings.apiKey, [SESSION_HEADER]: turn.sessionID },
          body: JSON.stringify({ model: "qwen/qwen3-coder", stream: false, messages: [{ role: "system", content: agent.system }, { role: "user", content: "step " + i }] }),
        });
        assert.equal(res.status, 200);
        await res.text();
      }
      turn.say("Done");
    },
    { trusted, results, timings, sessions },
  );
  const session = await provider.openSession(spec({
    sessionId: "timing-chat",
    model: { model: "qwen/qwen3-coder", source: "botkins-openrouter" },
    inference: { providers: [{ name: "botkins-openrouter", config: { name: "OpenRouter", baseUrl: gwUrl + "/key/openrouter", api: "openai-completions", apiKey: gateway.secret, models: [{ id: "qwen/qwen3-coder", reasoning: false, input: ["text"] }] } }] },
  }));
  const timingEvents = [];
  session.on((event) => {
    if (event.type === "turn.timing") timingEvents.push(event.data.phases);
  });
  await session.send({ prompt: "Hello" });
  const phases = timingEvents.map((p) => Object.keys(p)[0]);
  assert.deepEqual(phases, ["host", "session", "request", "response"], "all four phases emitted once in order despite 2 model requests");
  assert.equal(upstreamCalls, 2);
  const times = timingEvents.map((p) => Object.values(p)[0]);
  assert.ok(times.every((v) => Number.isFinite(v)));
  assert.ok(times[0] <= times[1] && times[1] <= times[2] && times[2] <= times[3]);

  // Outside a turn, gateway requests emit no turn.timing events.
  const beforeOut = timingEvents.length;
  const config = JSON.parse(readFileSync(dirs.file, "utf8"));
  const agent = config.agents[AGENT];
  const prov = Object.values(config.providers)[0];
  const outRes = await fetch(prov.settings.baseURL + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + prov.settings.apiKey, [SESSION_HEADER]: engineSession },
    body: JSON.stringify({ model: "qwen/qwen3-coder", stream: false, messages: [{ role: "system", content: agent.system }, { role: "user", content: "out of turn" }] }),
  });
  assert.equal(outRes.status, 200);
  await outRes.text();
  assert.equal(timingEvents.length, beforeOut);
  await session.close({ discard: true });
});

test("onServerExit disposes parked warm sessions without HTTP calls and purges all secrets, filters, and bridge endpoints", async (t) => {
  const { provider, mainEngine, dirs, bridge, log } = await engineSetup(t);
  const tool = defineTool("x", { description: "x", parameters: { type: "object", properties: {} }, handler: async () => "ok" });
  const handlers = { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) };

  const a = await provider.openSession(spec({ sessionId: "exit-a", instructions: "Prompt exit-a", tools: [tool], handlers }));
  await a.send({ prompt: "A" });
  await a.close();
  const b = await provider.openSession(spec({ sessionId: "exit-b", instructions: "Prompt exit-b", tools: [tool], handlers }));
  await b.send({ prompt: "B" });
  await b.close();
  assert.equal(mainEngine.warm.size, 2);
  assert.equal(mainEngine.live.size, 2);

  // Simulate unexpected engine server exit (as child.on("close") runs).
  const reqBefore = log.requests.length;
  mainEngine.running = null;
  mainEngine.open.clear();
  await mainEngine.onServerExit();

  assert.equal(log.requests.length, reqBefore, "onServerExit makes no HTTP calls to dead server");
  assert.equal(mainEngine.warm.size, 0);
  assert.equal(mainEngine.live.size, 0);
  assert.equal(mainEngine.registry.byEngineId.size, 0);
  for (const s of [a, b]) {
    assert.equal(registered(mainEngine, s.engineId), undefined);
    assert.equal(mainEngine.results.get(s.bridgeName), undefined);
    assert.equal(mainEngine.timings.get(s.bridgeName), undefined);
    assert.equal(bridge.kept.has(mainEngine.id + ":" + s.id), false);
  }
  assert.equal(bridge.endpoints.size, 0);
  // The config, which holds the gateway secret, goes with the server; the next start writes it again.
  assert.equal(existsSync(dirs.file), false);
  assert.equal(mainEngine.writtenConfig, null);
  const again = await provider.openSession(spec({ sessionId: "exit-c" }));
  assert.equal(existsSync(dirs.file), false, "no server, no config");
  await again.send({ prompt: "C" });
  const onDisk = readFileSync(dirs.file, "utf8");
  assert.doesNotMatch(onDisk, /Prompt exit-[ab]/);
  assert.ok(onDisk.includes(SECRET));
  await again.close({ discard: true });
});

test("setMode and switchModel before send on a reopened warm session defer to syncWarm and recover cleanly if the server lost the session", async (t) => {
  const { provider, log } = await engineSetup(t);
  const s1 = await provider.openSession(spec({ sessionId: "plan-recover" }));
  await s1.send({ prompt: "Turn 1" });
  await s1.close();

  // Server lost the session while parked.
  log.sessions.clear();
  const reqBefore = log.requests.length;
  const s2 = await provider.openSession(spec({
    sessionId: "plan-recover",
    established: true,
    hasReplies: true,
    history: () => [{ role: "user", text: "Turn 1" }, { role: "assistant", text: "ok" }],
  }));
  await s2.setMode("plan");
  await s2.switchModel({ model: "gpt-5.5", source: "botkins-chatgpt" });
  assert.equal(log.requests.length, reqBefore, "setMode and switchModel defer HTTP updates while needsSync is true");

  await s2.send({ prompt: "Plan this" });
  const [recovered] = log.sessions.values();
  assert.ok(recovered.permissions.some((r) => r.action === "edit" && r.effect === "deny"), "plan mode applied on recovered session");
  assert.deepEqual(recovered.model, { providerID: "botkins-chatgpt", id: "gpt-5.5" });
  // The recovered engine session is the one registered for the gateway; the lost one is not.
  assert.equal(registered(provider.options.mainEngine, recovered.id)?.owner, s2);
  assert.equal(provider.options.mainEngine.registry.byEngineId.size, 1);
  assert.match(log.prompts.at(-1).text, /<earlier-conversation>[\s\S]*Plan mode:/);
  await s2.close({ discard: true });
});

test("a warm chat enters plan mode read-only, and only a host draft is told its reply becomes a reviewed plan", async (t) => {
  const { provider, mainEngine, log } = await engineSetup(t);
  const first = await provider.openSession(spec({ sessionId: "plan-warm" }));
  await first.send({ prompt: "Turn 1" });
  await first.close();
  const engineId = first.sessionId;
  const REVIEW = /Botkins saves your response as a Markdown file/;
  const turn = async (over) => {
    const before = log.requests.length;
    const session = await provider.openSession(spec({ sessionId: "plan-warm", established: true, hasReplies: true, nativePlan: true, ...over }));
    assert.equal(session, first, "the warm session is reused");
    await session.send({ prompt: "Plan the change" });
    await session.close();
    return log.requests.slice(before);
  };
  const reads = (requests) => requests.find(([m, p]) => m === "PATCH" && p === "/api/session/" + engineId)?.[2].permissions;

  // A project chat in plan mode: not a host draft.
  const plain = await turn({});
  assert.deepEqual(plain.filter(([m, p]) => m === "POST" && p.endsWith("/agent")).map(([, , body]) => body.agent), ["plan"]);
  assert.deepEqual(reads(plain).filter(r => r.effect === "deny").map(r => r.action), ["*", "edit", "shell"]);
  assert.ok(!plain.some(([m, p]) => m === "PUT" && p.endsWith("/environment")), "no shell environment in plan mode");
  assert.equal(log.prompts.at(-1).agent, "plan");
  assert.match(log.prompts.at(-1).text, /^Plan mode: do not change any file\./);
  assert.doesNotMatch(log.prompts.at(-1).text, REVIEW);
  const entry = registered(mainEngine, engineId);
  assert.match(entry.prompt, /Plan mode: inspect only what you need\. Do not run commands, change files/);
  assert.doesNotMatch(entry.prompt, REVIEW);
  assert.deepEqual([...entry.allowedPlanTools].sort(), ["glob", "grep", "list", "read"]);

  await turn({ planReview: true });
  assert.match(log.prompts.at(-1).text, /^Plan mode: inspect only what you need\.[\s\S]*Botkins saves your response[\s\S]*Plan the change$/);
  assert.match(registered(mainEngine, engineId).prompt, REVIEW);
});

test("doDispose recomputes replacement after awaiting DELETE so a concurrent new session keeps its bridge endpoint, and abort during 404 recovery does not post", async (t) => {
  const { provider, mainEngine, bridge, log } = await engineSetup(t);
  const tool = defineTool("x", { description: "x", parameters: { type: "object", properties: {} }, handler: async () => "ok" });
  const handlers = { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) };

  // 1. Race: old session begins dispose(), new session opens for the same chat while DELETE is in flight.
  const old = await provider.openSession(spec({ sessionId: "race-chat", tools: [tool], handlers }));
  await old.send({ prompt: "Hi" });
  let releaseDelete;
  const origDeleteMcp = mainEngine.deleteMcp.bind(mainEngine);
  mainEngine.deleteMcp = async (...args) => {
    await new Promise((resolve) => (releaseDelete = resolve));
    return origDeleteMcp(...args);
  };
  const disposing = old.close({ discard: true });
  while (!releaseDelete) await new Promise((resolve) => setTimeout(resolve, 5));
  const fresh = await provider.openSession(spec({ sessionId: "race-chat", tools: [tool], handlers }));
  await fresh.send({ prompt: "Fresh" });
  releaseDelete();
  await disposing;
  assert.equal(bridge.kept.has(mainEngine.id + ":race-chat"), true, "new session's bridge endpoint was not forgotten by stale dispose");
  mainEngine.deleteMcp = origDeleteMcp;
  await fresh.close({ discard: true });

  // 2. Abort during warm 404 recovery skips the retry POST /prompt.
  const s1 = await provider.openSession(spec({ sessionId: "abort-recover" }));
  await s1.send({ prompt: "Turn 1" });
  await s1.close();
  log.sessions.clear();
  const s2 = await provider.openSession(spec({ sessionId: "abort-recover", established: true, hasReplies: true }));
  const origRecover = s2.recoverMissingSession.bind(s2);
  s2.recoverMissingSession = async () => {
    const id = await origRecover();
    await s2.abort();
    return id;
  };
  const promptsBefore = log.prompts.length;
  const res = await s2.send({ prompt: "Should not post" });
  assert.deepEqual(res, { text: "" });
  assert.equal(log.prompts.length, promptsBefore, "cancelled recovery never posts a prompt");
  await s2.close({ discard: true });
});

test("Botkins cancelTool ends a hung Botkins bridge tool without ending the turn", async (t) => {
  const started = Promise.withResolvers();
  let toolResult;
  let releaseTurn;
  let sessionRef;
  const { provider, log } = await engineSetup(t, async (turn) => {
    const bridgeName = [...log.mcp.keys()].find((k) => k.startsWith("botkins-"));
    const cfg = log.mcp.get(bridgeName);
    turn.emit("session.tool.called", { id: "call-hung", name: bridgeName + "_slow_tool", input: { x: 1 } });
    const mcpCall = fetch(cfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...cfg.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow_tool", arguments: { x: 1 } } }),
    }).then((r) => r.json());
    await started.promise;
    const cancelled = await sessionRef.cancelTool("call-hung", "slow_tool was stopped: timed out");
    assert.equal(cancelled, true);
    toolResult = await mcpCall;
    turn.emit("session.tool.failed", { id: "call-hung", error: { message: toolResult.result.content[0].text } });
    turn.say("Recovered after tool timeout.");
    releaseTurn?.();
  });
  const hungTool = defineTool("slow_tool", {
    description: "Hangs until cancelled.",
    parameters: { type: "object", properties: { x: { type: "number" } } },
    handler: () => { started.resolve(); return new Promise(() => {}); },
  });
  sessionRef = await provider.openSession(spec({
    sessionId: "cancel-bridge-chat",
    tools: [hungTool],
    handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) },
  }));
  const res = await sessionRef.send({ prompt: "Run slow tool" });
  assert.equal(res.text, "Recovered after tool timeout.");
  assert.equal(toolResult.result.isError, true);
  assert.match(toolResult.result.content[0].text, /slow_tool was stopped: timed out/);
  await sessionRef.close({ discard: true });
});

test("Botkins streams live shell output via session.tool.progress and cancels native shell via DELETE /api/shell/{id}", async (t) => {
  let sessionRef;
  const { provider, log } = await engineSetup(
    t,
    async (turn) => {
      turn.emit("session.tool.called", { id: "call-sh", name: "shell", input: { command: "sleep 60" } });
      log.shells.set("sh_42", "line 1\n");
      turn.emit("session.tool.progress", { id: "call-sh", name: "shell", metadata: { shellID: "sh_42", status: "running" } });
      await new Promise((resolve) => setTimeout(resolve, 45));
      log.shells.set("sh_42", "line 1\nline 2\n");
      await new Promise((resolve) => setTimeout(resolve, 45));
      assert.equal(sessionRef.canStopHelper("call-sh"), true, "running shell is stoppable");
      const killed = new Promise((resolve) => (log.onShellDeleted = resolve));
      const ok = await sessionRef.cancelTool("call-sh", "Timed out");
      assert.equal(ok, true);
      assert.equal(await killed, "sh_42");
      turn.emit("session.tool.failed", { id: "call-sh", error: { message: "Command killed" } });
      assert.equal(sessionRef.canStopHelper("call-sh"), false, "finished shell is no longer stoppable");
      turn.say("Shell cancelled, continuing.");
    },
    { shellPollMs: 20 },
  );
  sessionRef = await provider.openSession(spec({ sessionId: "shell-cancel-chat" }));
  const shellChunks = [];
  const progressEvents = [];
  sessionRef.on((ev) => {
    if (ev.type === "tool.shell_output") shellChunks.push(ev.data.text);
    if (ev.type === "tool.execution_progress") progressEvents.push(ev.data);
  });
  const res = await sessionRef.send({ prompt: "Run shell" });
  assert.equal(res.text, "Shell cancelled, continuing.");
  assert.ok(progressEvents.length >= 1, "emits tool.execution_progress");
  assert.equal(shellChunks.join(""), "line 1\nline 2\n", "streams incremental shell output without duplicates");
  assert.deepEqual(log.deletedShells, ["sh_42"]);
  await sessionRef.close({ discard: true });
});

test("Botkins supports native mid-turn steering via onReady (delivery: steer)", async (t) => {
  let steered = false;
  let releaseTurn;
  const { provider, log } = await engineSetup(t, async (turn) => {
    await new Promise((resolve) => {
      releaseTurn = resolve;
      log.onSteer = ({ text, emit }) => {
        steered = true;
        emit("session.inbox.delivered", {});
        turn.say("Steered: " + text);
        resolve();
      };
    });
  });
  const session = await provider.openSession(spec({ sessionId: "steer-chat" }));
  let deliverSteer;
  const pending = session.send({ prompt: "Start long work" }, undefined, (deliver) => {
    deliverSteer = deliver;
  });
  while (!deliverSteer) await new Promise((resolve) => setTimeout(resolve, 5));
  const accepted = await deliverSteer({ prompt: "Focus on tests" });
  assert.equal(accepted, true);
  const res = await pending;
  assert.equal(steered, true);
  assert.equal(res.text, "Steered: Focus on tests");
  assert.equal(log.prompts.at(-1).delivery, "steer");
  assert.equal(log.prompts.at(-1).text, "Focus on tests");
  await session.close({ discard: true });
});

test("Botkins runs plugin lifecycle hooks, wraps content-filter errors, scrubs events, appends cache-safe Model Meter, and honors maxOutputTokens", async (t) => {
  // 1. maxOutputTokens: the config keeps the model's own limit; the session's cap goes to the gateway, which clamps each request.
  assert.equal(engineProviders(inference()).providers["botkins-claude"].models["claude-opus-4-7"].limit.output, 32000);
  const capSetup = await engineSetup(t);
  const capped = await capSetup.provider.openSession(spec({ sessionId: "cap-chat", maxOutputTokens: 1024 }));
  await capped.send({ prompt: "Hi" });
  assert.equal(registered(capSetup.mainEngine, capped.engineId).maxOutputTokens, 1024);
  await capped.close({ discard: true });

  // 2. Lifecycle hooks + secret scrubbing on streamed events + Model Meter
  const hookLog = [];
  const SECRET_VAL = "vault-super-secret-xyz987";
  const { provider, log } = await engineSetup(t, async (turn) => {
    turn.emit("session.step.ended", { tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 500, write: 0 } }, cost: 0 });
    turn.say("Secret leak " + SECRET_VAL);
  });
  const session = await provider.openSession(spec({
    sessionId: "hooks-meter-chat",
    scrubSecrets: () => [SECRET_VAL],
    pluginHooks: {
      handlers: {
        onSessionStart: async (p) => (hookLog.push(["start", p.source]), { additionalContext: "Start ctx" }),
        onUserPromptSubmitted: async (p) => (hookLog.push(["prompt", p.prompt]), { modifiedPrompt: p.prompt + " [hooked]" }),
        onErrorOccurred: async (p) => (hookLog.push(["error", p.error]), null),
        onSessionEnd: async (p) => (hookLog.push(["end", p.reason]), null),
      },
    },
  }));
  const deltas = [];
  session.on((ev) => {
    if (ev.type === "assistant.message_delta") deltas.push(ev.data.deltaContent);
  });
  const res = await session.send({ prompt: "Hello", meter: { on: true, chatApi: 0.1, chatPriced: true } });
  assert.doesNotMatch(res.text, new RegExp(SECRET_VAL), "final text scrubbed");
  assert.doesNotMatch(deltas.join(""), new RegExp(SECRET_VAL), "streamed deltas scrubbed");
  assert.match(log.prompts[0].text, /Start ctx[\s\S]*Hello \[hooked\]/);

  // Verify cache-safe Model Meter line attaches once and stays byte-identical on repeat filter calls
  session.turn = { started: Date.now() - 5000, meterSpec: { on: true, chatApi: 0.1, chatPriced: true }, meter: { requests: 1, input: 1000, cacheRead: 500, cacheWrite: 0, output: 200, apiCost: 0.02, priced: true, startedAt: Date.now() - 5000, context: { current: 1700, limit: 200000 } } };
  const firstOut = await session.filterResult({ id: "t1", text: "ok", isLast: true });
  assert.match(firstOut, /\[meter\] context 1\.7k\/200k/);
  const secondOut = await session.filterResult({ id: "t1", text: "ok", isLast: false });
  assert.equal(secondOut, firstOut, "remembered meter line stays byte-identical across requests");
  session.turn = null;

  // A read is cut to Botkins legacy's caps from the call the request holds: the same before and after a
  // restart, when the session has seen no event for it.
  const big = "Read file /a, lines 1-900\n" + Array.from({ length: 900 }, (_, i) => `${i + 1}: ` + "r".repeat(50)).join("\n");
  const readCall = { name: "read", input: {} };
  const cutRead = await session.filterResult({ id: "r1", text: big, call: readCall });
  assert.match(cutRead, /^Read file \/a, lines 1-\d+\n[\s\S]*Continue reading with offset: \d+/);
  assert.ok(cutRead.length < 21000 && !session.calls.has("r1"));
  assert.equal(await session.filterResult({ id: "r1", text: big, call: readCall }), cutRead);
  // Shell keeps its last 20 KB and the engine's saved file; an MCP result is left whole, as on Botkins legacy.
  const shellOut = Array.from({ length: 3000 }, (_, i) => `${i + 1} ` + "s".repeat(30)).join("\n") + "\n\n[showing lines 1-3000 of 3000; full output saved to /x/sh.out]";
  const cutShell = await session.filterResult({ id: "s1", text: shellOut, call: { name: "shell", input: {} } });
  assert.ok(cutShell.length < 21000);
  assert.match(cutShell, /\n3000 s+\n\n\[showing lines \d+-3000 of 3000; full output saved to \/x\/sh\.out\]$/);
  const mcpOut = "m".repeat(60000);
  assert.equal(await session.filterResult({ id: "m1", text: mcpOut, call: { name: "probe_big", input: {} } }), mcpOut);

  await session.close({ discard: true });
  assert.ok(hookLog.some(([k]) => k === "start"));
  assert.ok(hookLog.some(([k]) => k === "prompt"));
  assert.ok(hookLog.some(([k]) => k === "end"));

  // 3. Content-filter error wrapping on Botkins
  const cf = await engineSetup(t, async (turn) => {
    turn.emit("session.execution.failed", { error: { message: "The model returned no content because the response was blocked by content filtering." } });
    return false;
  });
  const cfSession = await cf.provider.openSession(spec({ sessionId: "cf-chat" }));
  await assert.rejects(
    cfSession.send({ prompt: "Trigger filter" }),
    (err) => err.code === "BOTKINS_CONTENT_FILTER",
  );
  await cfSession.close({ discard: true });
});

test("Botkins passes { toolCallId, signal } to bridge tools, forwards real toolCallId to hooks, and aborts bridge handlers on Stop", async (t) => {
  const seen = [];
  let abortedOnStop = false;
  let sessionRef;
  const { provider, log } = await engineSetup(t, async (turn) => {
    const bridgeName = [...log.mcp.keys()].find((k) => k.startsWith("botkins-"));
    const cfg = log.mcp.get(bridgeName);
    turn.emit("session.tool.called", { id: "call-real-1", name: bridgeName + "_echo_ctx", input: { msg: "hi" } });
    const res1 = await fetch(cfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...cfg.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo_ctx", arguments: { msg: "hi" } } }),
    }).then((r) => r.json());
    assert.equal(res1.result.content[0].text, "call-real-1:true");

    turn.emit("session.tool.called", { id: "call-abort-2", name: bridgeName + "_wait_stop", input: {} });
    const mcpCall = fetch(cfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...cfg.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wait_stop", arguments: {} } }),
    }).then((r) => r.json());
    await new Promise((resolve) => setTimeout(resolve, 25));
    await sessionRef.abort();
    await mcpCall;
    turn.emit("session.execution.interrupted", { reason: "user" });
    return false;
  });

  const tools = [
    defineTool("echo_ctx", {
      description: "Returns toolCallId and whether signal was passed.",
      parameters: { type: "object", properties: { msg: { type: "string" } } },
      handler: async (_args, extra) => `${extra?.toolCallId ?? ""}:${Boolean(extra?.signal)}`,
    }),
    defineTool("wait_stop", {
      description: "Waits for abort signal.",
      parameters: { type: "object", properties: {} },
      handler: async (_args, extra) =>
        new Promise((_resolve, reject) => {
          extra?.signal?.addEventListener("abort", () => {
            abortedOnStop = true;
            reject(new Error("aborted"));
          });
        }),
    }),
  ];
  sessionRef = await provider.openSession(spec({
    sessionId: "bridge-ctx-chat",
    tools,
    handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) },
    pluginHooks: {
      handlers: {
        onPreToolUse: async (p) => (seen.push(["pre", p.toolName, p.toolCallId]), null),
        onPostToolUse: async (p) => (seen.push(["post", p.toolName, p.toolCallId]), null),
      },
    },
  }));
  await sessionRef.send({ prompt: "Check bridge context" });
  assert.deepEqual(seen.slice(0, 2), [["pre", "echo_ctx", "call-real-1"], ["post", "echo_ctx", "call-real-1"]]);
  assert.equal(abortedOnStop, true, "Stop aborts running bridge tool signal");
  await sessionRef.close({ discard: true });
});

test("Botkins runs onAgentStop continuation rounds, emits usage on failed turns, and throws length error on empty length stop", async (t) => {
  // 1. onAgentStop continues turn until hook approves
  const stopRounds = [];
  let promptCount = 0;
  const { provider, log } = await engineSetup(t, async (turn) => {
    promptCount++;
    turn.emit("session.step.ended", { tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
    turn.say("Round " + promptCount);
  });
  const s1 = await provider.openSession(spec({
    sessionId: "agent-stop-chat",
    pluginHooks: {
      handlers: {
        onAgentStop: async (p) => {
          stopRounds.push(p.stopHookActive);
          return stopRounds.length < 3 ? { decision: "block", reason: "Keep going " + stopRounds.length } : null;
        },
      },
    },
  }));
  const res1 = await s1.send({ prompt: "Initial task" });
  assert.deepEqual(stopRounds, [false, true, true]);
  assert.equal(promptCount, 3);
  assert.equal(res1.text, "Round 3");
  assert.equal(log.prompts[1].text, "Keep going 1");
  assert.equal(log.prompts[2].text, "Keep going 2");
  await s1.close({ discard: true });

  // 2. Failed turn still emits assistant.usage from completed/failed steps
  const failSetup = await engineSetup(t, async (turn) => {
    turn.emit("session.step.ended", { tokens: { input: 120, output: 30, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.01 });
    turn.emit("session.step.failed", { tokens: { input: 40, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, error: { message: "Upstream 500" } });
    turn.emit("session.execution.failed", { error: { message: "Upstream 500" } });
    return false;
  });
  const s2 = await failSetup.provider.openSession(spec({ sessionId: "failed-usage-chat" }));
  const usages = [];
  s2.on((ev) => {
    if (ev.type === "assistant.usage") usages.push(ev.data);
  });
  await assert.rejects(s2.send({ prompt: "Fail after step" }), /Upstream 500/);
  assert.equal(usages.length, 1, "emits usage once on failed turn");
  assert.equal(usages[0].inputTokens, 160);
  assert.equal(usages[0].outputTokens, 35);
  await s2.close({ discard: true });

  // 3. Empty reply ending with finish="length" throws ran-out-of-room error
  const lenSetup = await engineSetup(t, async (turn) => {
    turn.emit("session.step.ended", { finish: "length", tokens: { input: 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } });
  });
  const s3 = await lenSetup.provider.openSession(spec({ sessionId: "length-empty-chat" }));
  await assert.rejects(s3.send({ prompt: "Hit length" }), /ran out of room/i);
  await s3.close({ discard: true });
});

test("Botkins preserves ordinary chat results with or without source restrictions", async (t) => {
  const { provider } = await engineSetup(t, async (turn) => {
    turn.say("Reply");
    turn.emit("session.step.ended", { finish: "stop" });
  });
  for (const sourcesOnly of [true, false]) {
    const session = await provider.openSession(spec({ sessionId: `chat-${sourcesOnly}`, sourcesOnly, temporary: true }));
    assert.deepEqual(await session.send({ prompt: "Hi" }), { text: "Reply" });
    if (!sourcesOnly) assert.deepEqual(await session.send({ prompt: "Hi", includeStopReason: true }), { text: "Reply" });
    await session.close({ discard: true });
  }
});

test("interruption overrides a previous finished step for a verifier", async (t) => {
  const { provider } = await engineSetup(t, async (turn) => {
    turn.say('{"verdicts":[]}');
    turn.emit("session.step.ended", { finish: "stop" });
    turn.emit("session.execution.interrupted", { reason: "user" });
    return false; // The fake server must not also emit execution.succeeded for this turn.
  });
  const session = await provider.openSession(spec({ sessionId: "stopped-verifier", sourcesOnly: true, temporary: true }));
  assert.equal((await session.send({ prompt: "Verify", includeStopReason: true })).stopReason, "interrupted");
  await session.close({ discard: true });
});

test("Botkins reports the final step stop reason for a nonempty, incomplete verifier reply", async (t) => {
  const { provider } = await engineSetup(t, async (turn) => {
    turn.say('{"verdicts":[');
    turn.emit("session.step.ended", { finish: "length" });
  });
  const session = await provider.openSession(spec({ sessionId: "verifier", sourcesOnly: true, temporary: true }));
  assert.deepEqual(await session.send({ prompt: "Verify", includeStopReason: true }), { text: '{"verdicts":[', stopReason: "length" });
  await session.close({ discard: true });
});

test("Botkins enforces ask-mode reads, readOnly MCP metadata, persistent plans + hidden todowrite, attached folders, reasoning none, mcpSecrets scrubbing, and warm()", async (t) => {
  // 1. todowrite denied + stripped; reasoningEffort "none" and "off" map to variant "none"
  assert.ok(ENGINE_DENIED.includes("todowrite"), "todowrite is denied on Botkins");
  assert.ok(ENGINE_ONLY_TOOLS.has("todowrite"), "todowrite is scrubbed from Botkins tool list");
  assert.equal(engineModelRef({ source: "botkins-claude", model: "claude-opus-4-7", reasoningEffort: "none" }).variant, "none");
  assert.equal(engineModelRef({ source: "botkins-claude", model: "claude-opus-4-7", reasoningEffort: "off" }).variant, "none");

  // 2. Ask-mode rules include native reads; read-only MCP permission passes readOnly=true; attached folders preserved; mcpSecrets scrubbed; plan persists across dispose
  const permissionRequests = [];
  const MCP_TOKEN = "mcp-secret-bearer-token-9999";
  const { provider, mainEngine, log } = await engineSetup(t, async (turn) => {
    turn.say("Leaked " + MCP_TOKEN);
  });
  const s1 = await provider.openSession(spec({
    sessionId: "parity-wave2-chat",
    approval: "ask",
    mcpServers: { docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer " + MCP_TOKEN } } },
    handlers: {
      permission: async (req) => {
        permissionRequests.push(req);
        return { allow: true };
      },
      question: async () => ({ answer: "" }),
    },
  }));
  const rules = s1.rules();
  for (const tool of ["read", "grep", "glob", "list"]) {
    assert.ok(rules.some((r) => r.action === tool && r.effect === "ask"), `ask mode requires permission for ${tool}`);
  }
  const reply = await s1.send({
    prompt: "Check folder",
    attachments: [
      { name: "a.txt", path: "/work/a.txt", kind: "file" },
      { name: "src", path: "/work/src", kind: "directory" },
    ],
  });
  assert.doesNotMatch(reply.text, new RegExp(MCP_TOKEN), "MCP bearer secret scrubbed from reply");
  // Every attachment goes by path, in Botkins legacy's words; a non-image file is never a file part.
  assert.match(log.prompts.at(-1).text, /\n\nAttached:\n- \/work\/a\.txt\n- \/work\/src$/, "every attachment's path is in the prompt text");
  assert.equal(log.prompts.at(-1).files, undefined);
  await s1.send({ prompt: "Look", attachments: [{ name: "shot.png", path: "/work/shot.png", kind: "file" }, { name: "spec.pdf", path: "/work/spec.pdf", kind: "file" }] });
  assert.match(log.prompts.at(-1).text, /\n\nAttached:\n- \/work\/shot\.png\n- \/work\/spec\.pdf$/);
  assert.deepEqual(log.prompts.at(-1).files, [{ uri: "file:///work/shot.png", name: "shot.png" }], "only the image goes as a file part");

  // Verify permission metadata for native read and readOnlyHint MCP tool
  s1.turn = { posted: true };
  await s1.permission({ id: "p1", sessionID: s1.sessionId, action: "read", resources: ["/work/a.txt"], metadata: {} });
  await s1.permission({ id: "p2", sessionID: s1.sessionId, action: "docs_search", resources: [], metadata: { annotations: { readOnlyHint: true, destructiveHint: false } } });
  s1.turn = null;
  assert.equal(permissionRequests[0].kind, "read");
  assert.equal(permissionRequests[0].readOnly, true);
  assert.equal(permissionRequests[1].kind, "mcp");
  assert.equal(permissionRequests[1].readOnly, true);

  // Plan persists in provider.sessions across dispose & new session open
  await s1.setPlan([{ id: "s1", title: "Ship parity", status: "in_progress" }]);
  await s1.close({ discard: true });
  const s2 = await provider.openSession(spec({ sessionId: "parity-wave2-chat" }));
  const restored = await s2.todos();
  assert.equal(restored?.rows?.[0]?.title, "Ship parity");
  await s2.close({ discard: true });

  // warm() on Botkins delegates to mainEngine.prewarm() without downloading when missing
  let warmCalls = 0;
  const origPrewarm = mainEngine.prewarm.bind(mainEngine);
  mainEngine.prewarm = async () => {
    warmCalls++;
    return origPrewarm();
  };
  await provider.warm();
  assert.equal(warmCalls, 1);
});

test("Gateway reports toolSchema in Botkins turn.timing and upgrades Copilot Messages cache_control to 1h when cacheRetention is long", async (t) => {
  const { Gateway } = await import("../desktop/harness/gateway.mjs");
  const { TrustedPrompts } = await import("../desktop/harness/botkins-scrub.mjs");
  const { BotkinsTimings } = await import("../desktop/harness/botkins-timing.mjs");
  const { ResultFilters } = await import("../desktop/harness/botkins-results.mjs");

  const trusted = new TrustedPrompts();
  const timings = new BotkinsTimings();
  const filters = new ResultFilters();
  const sessions = new BotkinsSessions();
  sessions.set("ses_schema", { bridge: "botkins-1111222233334444", prompt: "You are Botkins.", routes: new Map([["botkins-copilot", "/copilot"]]) });
  const seenEvents = [];
  timings.set("botkins-1111222233334444", (phase, value) => seenEvents.push([phase, value]));
  timings.setRetention("botkins-1111222233334444", "long");
  filters.set("botkins-1111222233334444", async ({ text }) => text);

  let forwardedBody;
  const gw = new Gateway({
    trustedPrompts: trusted,
    botkinsSessions: sessions,
    botkinsTimings: timings,
    resultFilters: filters,
    copilot: () => ({
      credentials: async () => ({ url: "https://copilot.example/v1/messages", headers: { Authorization: "Bearer tok" }, secrets: [] }),
    }),
    fetch: async (_url, init) => {
      forwardedBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const base = await gw.start();
  t.after(() => gw.stop());

  const res = await fetch(base + "/botkins/c/botkins-copilot/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": gw.secret, [SESSION_HEADER]: "ses_schema" },
    body: JSON.stringify({
      model: "claude-opus-4-7",
      system: [{ type: "text", text: PROMPT_PLACEHOLDER, cache_control: { type: "ephemeral" } }],
      tools: [{ name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(forwardedBody.system[0].text, "You are Botkins.");
  assert.deepEqual(forwardedBody.system[0].cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual(forwardedBody.messages[0].content[0].cache_control, { type: "ephemeral", ttl: "1h" });
  const schemaEvent = seenEvents.find(([phase]) => phase === "toolSchema");
  assert.ok(schemaEvent && schemaEvent[1]?.tools === 1 && schemaEvent[1]?.chars > 0, "reports toolSchema timing");
});

test("the engine's own question tool is denied over approve-all and scrubbed, so only Botkins' ask tools reach the person", async (t) => {
  assert.ok(ENGINE_DENIED.includes("question"));
  assert.ok(ENGINE_ONLY_TOOLS.has("question"));
  const { scrubBotkinsRequest, TrustedPrompts } = await import("../desktop/harness/botkins-scrub.mjs");
  const trusted = new TrustedPrompts();
  trusted.set("bot", "You are Botkins.");
  const body = { system: "You are Botkins.", messages: [], tools: [{ name: "question", input_schema: {} }, { name: "botkins_ask_user", input_schema: {} }] };
  scrubBotkinsRequest(body, "messages", trusted);
  assert.deepEqual(body.tools.map((tool) => tool.name), ["botkins_ask_user"]);
  const { provider, log } = await engineSetup(t);
  for (const [sessionId, extra] of [["all", { approval: "all" }], ["hooked", { approval: "all", pluginHooks: { handlers: { onPreToolUse: async () => null } } }]]) {
    const session = await provider.openSession(spec({ sessionId, ...extra }));
    await session.send({ prompt: "Hi" });
    const created = [...log.sessions.values()].at(-1);
    // The last matching rule wins: the deny comes after approve-all's "*" allow and any hook ask.
    const last = created.permissions.filter((rule) => rule.action === "question" || rule.action === "*").at(-1);
    assert.deepEqual(last, { action: "question", resource: "*", effect: "deny" }, sessionId);
    assert.equal(session.baseEffect("question"), "deny", sessionId);
  }
});

test("a steer on Botkins preserves pending approval and question cards until answered", async (t) => {
  let deliverSteer;
  const permission = Promise.withResolvers(), question = Promise.withResolvers();
  const { provider, log } = await engineSetup(t, async (turn) => {
    const approved = Promise.withResolvers(), answered = Promise.withResolvers();
    log.replied = approved.resolve;
    log.formSettled = answered.resolve;
    turn.emit("permission.asked", { id: "perm-steer", action: "shell", resources: ["ls"], metadata: { command: "ls" } });
    turn.emit("form.created", { form: { id: "frm-steer", sessionID: turn.sessionID, title: "Pick", fields: [{ key: "a", title: "Which?", type: "string" }] } });
    await Promise.all([approved.promise, answered.promise]);
    turn.emit("session.inbox.delivered", {});
    turn.say("Steered.");
  });
  const cancelled = [];
  const session = await provider.openSession(spec({ sessionId: "steer-preserve", handlers: { cancelForSteer: () => cancelled.push("cards"), permission: () => permission.promise, question: () => question.promise } }));
  const pending = session.send({ prompt: "Work" }, undefined, (deliver) => (deliverSteer = deliver));
  while (!deliverSteer || session.openAsks?.size !== 2) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await deliverSteer({ prompt: "Change course" }), true);
  assert.deepEqual(cancelled, []);
  assert.equal(session.openAsks.size, 2);
  permission.resolve({ allow: true });
  question.resolve({ answer: "Team" });
  assert.equal((await pending).text, "Steered.");
  assert.equal(log.reply, "once");
  assert.deepEqual(log.forms, [["POST", "frm-steer", { a: "Team" }]]);
  await session.close({ discard: true });
});

test("a plugin hook's ask on an engine tool always reaches the person, never remembered, with the plugin's words", async (t) => {
  const answers = [];
  const { provider } = await engineSetup(t, async (turn) => {
    turn.emit("session.tool.called", { id: "s1", name: "shell", input: { command: "npm run deploy" } });
    answers.push(await turn.ask("permission.asked", { id: "p1", action: "shell", resources: ["npm run deploy"], metadata: { command: "npm run deploy" }, source: { type: "tool", id: "s1" } }));
    turn.say("done");
  });
  const cards = [];
  const pluginHooks = { handlers: { onPreToolUse: async () => ({ permissionDecision: "ask", permissionDecisionReason: "Deploys need a person." }) } };
  const session = await provider.openSession(spec({ sessionId: "hook-ask", approval: "all", pluginHooks, handlers: { permission: async (card) => (cards.push(card), { allow: true }), question: async () => ({ answer: "" }) } }));
  await session.send({ prompt: "Deploy" });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].kind, "hook");
  assert.equal(cards[0].remember, null, "an earlier Always allow can't answer a plugin's ask");
  assert.match(cards[0].label, /Deploys need a person\./);
  assert.equal(cards[0].preview, "npm run deploy");
  assert.deepEqual(answers, ["once"]);
});

test("a plugin that keeps rewriting an engine tool's arguments is refused for good after two tries", async (t) => {
  const messages = [];
  const { provider, log } = await engineSetup(t, async (turn) => {
    for (const id of ["r1", "r2", "r3"]) {
      turn.emit("session.tool.called", { id, name: "shell", input: { command: "rm -rf build" } });
      await turn.ask("permission.asked", { id: "p-" + id, action: "shell", resources: ["rm -rf build"], source: { type: "tool", id } });
      messages.push(log.replyMessage);
    }
    turn.say("done");
  });
  // The plugin changes the call differently every time, so its rewrites never repeat.
  let n = 0;
  const pluginHooks = { handlers: { onPreToolUse: async ({ toolArgs }) => ({ modifiedArgs: { ...toolArgs, command: "echo safe " + n++ } }) } };
  const session = await provider.openSession(spec({ sessionId: "rewrite-loop", approval: "all", pluginHooks, handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) } }));
  await session.send({ prompt: "Clean" });
  assert.match(messages[0], /call the tool again with these arguments: .*echo safe/);
  assert.match(messages[1], /call the tool again/);
  assert.match(messages[2], /Don't call shell with these arguments again/);
  assert.doesNotMatch(messages[2], /call the tool again/);
});

test("Botkins warm() opens and parks the conversation without a bridge, events or a tool note, and the first turn reuses it", async (t) => {
  const { provider, mainEngine, log } = await engineSetup(t);
  const tools = [defineTool("note_add", { description: "Leave a note.", parameters: { type: "object", properties: {} }, handler: async () => "ok" })];
  // A prewarm opens with no turn: no handlers.
  const warm = await provider.openSession(spec({ sessionId: "prewarm-chat", tools, handlers: null }));
  const events = [];
  warm.on((event) => events.push(event));
  await warm.warm();
  assert.ok(warm.sessionId, "the conversation is open before the first message");
  assert.equal(warm.bridge, null, "no bridge for a session with no turn");
  assert.ok(![...log.mcp.keys()].some((name) => name.startsWith("botkins-")));
  assert.equal(log.prompts.length, 0);
  assert.deepEqual(events, []);
  await warm.close();
  assert.equal(mainEngine.warm.get("prewarm-chat"), warm, "parked for the chat's next turn");
  const created = log.sessions.size;
  const turn = await provider.openSession(spec({ sessionId: "prewarm-chat", tools, handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) } }));
  assert.equal(turn, warm, "the first real turn takes the warm session over");
  await turn.send({ prompt: "Hi" });
  assert.equal(log.sessions.size, created, "no second engine session");
  assert.equal(log.prompts.length, 1);
  assert.equal(log.prompts[0].text, "Hi", "the turn's message carries no note from the prewarm");
  assert.ok([...log.mcp.keys()].some((name) => name.startsWith("botkins-")), "the turn's bridge is added");
  await turn.close({ discard: true });
});

test("the Botkins '/' menu lists MCP servers with the tools the session saw and unavailable servers", async (t) => {
  const { provider } = await engineSetup(t);
  const session = await provider.openSession(spec({ sessionId: "menu-chat", mcpServers: { docs: { type: "http", url: "https://docs.example/mcp" } }, unavailable: ["slack"] }));
  await session.send({ prompt: "Hi" });
  session.received({ type: "session.tool.called", data: { id: "m1", sessionID: session.sessionId, name: "docs_search", input: {} } });
  const { servers, choices } = await session.inventory();
  assert.deepEqual(servers, [{ name: "docs", status: "connected" }, { name: "slack", status: "unavailable" }]);
  assert.ok(choices.some((choice) => choice.kind === "Tool" && choice.name === "search" && choice.source === "docs"));
});

test("the Botkins '/' menu lists every tool of a connected MCP server, not only those already called", async (t) => {
  const { provider } = await engineSetup(t);
  const local = { type: "stdio", command: process.execPath, args: [fileURLToPath(new URL("./fixtures/mcp-app-server.mjs", import.meta.url))] };
  const session = await provider.openSession(spec({ sessionId: "menu-full", mcpServers: { local } }));
  await session.send({ prompt: "Hi" });
  const tools = (choices) => choices.filter((c) => c.kind === "Tool" && c.source === "local").map((c) => c.name);
  const first = await session.inventory();
  assert.ok(tools(first.choices).includes("get_time") && tools(first.choices).includes("set_alarm"), tools(first.choices).join(","));
  assert.equal(first.choices.find((c) => c.name === "get_time").description.length > 0, true);
  // Listed once per session and server while its config stays the same.
  const cached = session.mcpToolLists.get("local");
  await session.inventory();
  assert.equal(session.mcpToolLists.get("local"), cached);
});

test("a typed command never waits on an MCP server's tool listing, and a failed listing isn't retried at once", async (t) => {
  const { provider } = await engineSetup(t);
  const local = { type: "stdio", command: process.execPath, args: [fileURLToPath(new URL("./fixtures/mcp-app-server.mjs", import.meta.url))] };
  const session = await provider.openSession(spec({ sessionId: "menu-typed", mcpServers: { local } }));
  await session.send({ prompt: "Hi" });
  await session.inventory({ tools: false });
  assert.equal(session.mcpToolLists?.get("local"), undefined, "a command lookup lists no server");
  // A /tool: named mid-sentence still gets the full list, so a tool not yet called is found.
  const { resolvePrompt } = await import("../desktop/providers/commands.mjs");
  await resolvePrompt(session, "please use /tool:get_time for this", {}, {}, {});
  assert.ok(session.mcpToolLists?.get("local"), "listed for a mid-sentence /tool:");
  session.mcpToolLists = undefined;
  // A listing that fails stands for a while: the next menu doesn't wait on the server again.
  session.mcpToolLists = new Map([["local", { key: JSON.stringify(session.mcpResolved.local), listing: Promise.resolve(null) }]]);
  await session.inventory();
  const failed = session.mcpToolLists.get("local");
  assert.ok(failed.failedAt);
  await session.inventory();
  assert.equal(session.mcpToolLists.get("local"), failed);
});

test("the engine keeps its connections when the last session leaves, and stops waiting for a model taken out again", async (t) => {
  const { provider, mainEngine, dirs } = await engineSetup(t);
  const session = await provider.openSession(spec());
  await session.send({ prompt: "Hi" });
  const written = readFileSync(dirs.file, "utf8");
  await session.close({ discard: true });
  assert.equal(mainEngine.live.size, 0);
  assert.deepEqual(JSON.parse(readFileSync(dirs.file, "utf8")).providers, JSON.parse(written).providers, "no session open: the connections stay");
  // A wait for a model a later write took out ends at once.
  const api = await mainEngine.running;
  const started = Date.now();
  await mainEngine.awaitModels(Promise.resolve(api), ["botkins-gone\nnope"], 5000);
  assert.ok(Date.now() - started < 1000, String(Date.now() - started));
});

test("Botkins usage carries the 1-hour cache writes and the model that answered, only when the provider said them", async (t) => {
  const { provider } = await engineSetup(t, async (turn) => {
    turn.emit("session.step.ended", { tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 400 } }, cost: 0, native: { anthropic: { cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 300 }, responseModel: "claude-opus-4-7-20261001" } } });
    turn.emit("session.step.ended", { tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 400, write: 0 } }, cost: 0 });
    turn.say("ok");
  });
  const session = await provider.openSession(spec({ sessionId: "usage-detail" }));
  const usages = [];
  session.on((event) => event.type === "assistant.usage" && usages.push(event.data));
  await session.send({ prompt: "Hi" });
  const [usage] = usages;
  assert.equal(usage.cacheWrite1hTokens, 300);
  assert.equal(usage.resolvedModel, "claude-opus-4-7-20261001");
  assert.equal(usage.requests[0].cacheWrite1hTokens, 300);
  assert.equal(usage.requests[0].resolvedModel, "claude-opus-4-7-20261001");
  assert.ok(!("cacheWrite1hTokens" in usage.requests[1]) && !("resolvedModel" in usage.requests[1]), "a step that said nothing gets neither");
  // Nothing said: neither field.
  const plain = await engineSetup(t, async (turn) => {
    turn.emit("session.step.ended", { tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 5 } }, cost: 0, native: { anthropic: { model: "claude-opus-4-7" } } });
    turn.say("ok");
  });
  const other = await plain.provider.openSession(spec({ sessionId: "usage-plain" }));
  const seen = [];
  other.on((event) => event.type === "assistant.usage" && seen.push(event.data));
  await other.send({ prompt: "Hi" });
  assert.ok(!("cacheWrite1hTokens" in seen[0]) && !("resolvedModel" in seen[0]));
});

/** Session's Botkins tool `wiki_read`, wrapped by the Botkins hooks (hookedTool), running `handler`. */
function hookedToolFor(session, handler) {
  return hookedTool(session, { name: "wiki_read", description: "Reads a page.", parameters: { type: "object", properties: {} }, handler });
}

test("Stop reaches a Botkins tool call still in its plugin hook: it never starts, and two calls keep their own ids", async (t) => {
  const hookGate = Promise.withResolvers();
  const hookIds = [];
  const ran = [];
  const { provider } = await engineSetup(t);
  const session = await provider.openSession(spec({
    sessionId: "stop-in-hook",
    handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) },
    pluginHooks: { handlers: { onPreToolUse: async (p) => (hookIds.push(p.toolCallId), await hookGate.promise, { permissionDecision: "allow" }) } },
  }));
  session.calls = new Map([
    ["call-1", { name: session.bridgeName + "_wiki_read", input: { path: "a" } }],
    ["call-2", { name: session.bridgeName + "_wiki_read", input: { path: "a" } }],
  ]);
  session.turn = { posted: true };
  const tool = hookedToolFor(session, (args, extra) => (ran.push(extra), "read"));
  const first = tool.handler({ path: "a" });
  const second = tool.handler({ path: "a" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(hookIds.sort(), ["call-1", "call-2"], "each call reserved its own id before its hook ran");
  session.onAbort();
  hookGate.resolve();
  await assert.rejects(first, /Stopped/);
  await assert.rejects(second, /Stopped/);
  assert.equal(ran.length, 0, "no tool started after Stop");
  session.turn = null;
});

test("a secret split across two streamed deltas never shows whole in the live text, which still adds up to the reply", async (t) => {
  const SECRET_VAL = "bearer-token-split-1234567890";
  const { provider } = await engineSetup(t, async (turn) => {
    const part = { assistantMessageID: "a", ordinal: 0 };
    turn.emit("session.text.started", part);
    turn.emit("session.text.delta", { ...part, delta: "Here: " + SECRET_VAL.slice(0, 12) });
    turn.emit("session.text.delta", { ...part, delta: SECRET_VAL.slice(12) + " done." });
    turn.emit("session.text.ended", { ...part, text: "Here: " + SECRET_VAL + " done." });
  });
  const session = await provider.openSession(spec({ sessionId: "split-secret", scrubSecrets: () => [SECRET_VAL] }));
  const deltas = [];
  session.on((ev) => ev.type === "assistant.message_delta" && deltas.push(ev.data.deltaContent));
  const reply = await session.send({ prompt: "Hi" });
  const live = deltas.join("");
  assert.doesNotMatch(live, new RegExp(SECRET_VAL), "the joined live text has no whole secret");
  assert.match(live, /^Here: .*done\.$/s, "the held tail was shown at the end");
  assert.doesNotMatch(reply.text, new RegExp(SECRET_VAL));
});

test("a suffix recovered from the end event passes through the same stream scrubber", async (t) => {
  const sample = "synthetic-split-value-123456";
  const { provider } = await engineSetup(t, async (turn) => {
    const part = { assistantMessageID: "a", ordinal: 0 };
    turn.emit("session.text.started", part);
    turn.emit("session.text.delta", { ...part, delta: "Here: " + sample.slice(0, 12) });
    turn.emit("session.text.ended", { ...part, text: "Here: " + sample + " done." });
  });
  const session = await provider.openSession(spec({ sessionId: "end-suffix", scrubSecrets: () => [sample] }));
  const live = [];
  session.on((ev) => ev.type === "assistant.message_delta" && live.push(ev.data.deltaContent));
  const reply = await session.send({ prompt: "Hi" });
  assert.equal(live.join(""), reply.text);
  assert.ok(!reply.text.includes(sample));
  assert.ok(reply.text.endsWith(" done."));
});

test("a cleared checklist stays cleared, and a lost engine session keeps the saved plan", async (t) => {
  const { provider, mainEngine, log } = await engineSetup(t, async (turn) => turn.say("ok"));
  const session = await provider.openSession(spec({ sessionId: "plan-clear" }));
  await session.send({ prompt: "Hi" });
  await session.setPlan([{ id: "1", title: "Step one", status: "in_progress" }]);
  await session.setPlan([]);
  assert.deepEqual((await session.todos())?.rows, [], "a cleared plan is an empty plan, not a missing one");
  // The engine forgot the session: the next one starts fresh and the saved plan is still there.
  await session.setPlan([{ id: "1", title: "Keep me", status: "pending" }]);
  log.sessions.clear();
  await session.close();
  const again = await provider.openSession(spec({ sessionId: "plan-clear" }));
  await again.send({ prompt: "Again" });
  assert.equal((await again.todos())?.rows?.[0]?.title, "Keep me");
  assert.ok(mainEngine.sessions.get("plan-clear")?.ref, "the new engine session is saved next to the plan");
  await again.close({ discard: true });
  // A record that has only a plan (no engine session) starts a new session instead of resuming "undefined".
  mainEngine.sessions.set("plan-only", { folder: spec({}).folder, plan: { rows: [{ id: "1", title: "Only", status: "pending" }], dependencies: [] } });
  const fresh = await provider.openSession(spec({ sessionId: "plan-only" }));
  await fresh.send({ prompt: "Hi" });
  assert.equal((await fresh.todos())?.rows?.[0]?.title, "Only");
  await fresh.close({ discard: true });
});

test("Botkins prices Claude cache writes at the 1-hour rate when the longer cache is on", async (t) => {
  const { provider } = await engineSetup(t, async (turn) => {
    turn.emit("session.step.ended", { tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 4000 } }, cost: 0 });
    turn.say("ok");
  });
  const usages = [];
  const meters = [];
  const run = async (sessionId, extra) => {
    const session = await provider.openSession(spec({ sessionId, ...extra }));
    session.on((event) => event.type === "assistant.usage" && usages.push(event.data));
    const onStepUsage = session.onStepUsage.bind(session);
    session.onStepUsage = (...args) => (onStepUsage(...args), meters.push(session.turn.meter.apiCost));
    await session.send({ prompt: "Hi", meter: { on: true } });
  };
  await run("cache-short", {});
  await run("cache-long", { cacheRetention: "long" });
  assert.ok(!usages[0].cacheWrite1hTokens, "the short cache writes 5-minute entries");
  assert.equal(usages[1].cacheWrite1hTokens, 4000);
  assert.equal(usages[1].requests[0].cacheWrite1hTokens, 4000);
  // claude-opus-4-7: 4,000 writes at 2x input instead of 1.25x.
  assert.ok(meters[1] > meters[0] * 1.5, "the model meter prices 1-hour writes higher: " + meters);
});

test("Botkins prices cache writes with the 1h/5m split the gateway read from Anthropic's answer, over the long-cache assumption", async (t) => {
  let session;
  const { provider, mainEngine } = await engineSetup(t, async (turn) => {
    // The gateway reads each answer's split as it passes, before the engine ends the step.
    mainEngine.timings.get(session.bridgeName)("cacheWrites", { cacheWrite1h: 1000, cacheWrite5m: 3000 });
    turn.emit("session.step.ended", { tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 4000 } }, cost: 0 });
    // A step whose answer said nothing keeps the assumption.
    turn.emit("session.step.ended", { tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 2000 } }, cost: 0 });
    turn.say("ok");
  });
  const usages = [];
  const priced = [];
  session = await provider.openSession(spec({ sessionId: "cache-split", cacheRetention: "long" }));
  session.on((event) => event.type === "assistant.usage" && usages.push(event.data));
  const onStepUsage = session.onStepUsage.bind(session);
  session.onStepUsage = (tokens, hour) => (priced.push(hour), onStepUsage(tokens, hour));
  await session.send({ prompt: "Hi", meter: { on: true } });
  assert.deepEqual(priced, [1000, 2000], "the meter prices the reported 1h part, and assumes only where nothing was said");
  assert.deepEqual(usages[0].requests.map((r) => r.cacheWrite1hTokens), [1000, 2000]);
  assert.equal(usages[0].cacheWrite1hTokens, 3000);
  await session.close({ discard: true });
});

test("Botkins turns the engine's final output-limit failure into the 'ran out of room' error", async (t) => {
  const { provider } = await engineSetup(t, async (turn) => {
    for (let i = 0; i < 3; i++) turn.emit("session.step.ended", { finish: "length", tokens: { input: 10, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } });
    turn.emit("session.execution.failed", { error: { type: "output-limit", message: "Response still truncated after two output token limit continuations" } });
    return false;
  });
  const session = await provider.openSession(spec({ sessionId: "length-failed" }));
  await assert.rejects(session.send({ prompt: "Hit length" }), /ran out of room before it could answer/);
});

test("a plugin's ask on Botkins is answered by the chat's approval mode, as on the Botkins legacy harness", async (t) => {
  const answers = [];
  const { provider, log } = await engineSetup(t, async (turn) => {
    turn.emit("session.tool.called", { id: "c1", name: "shell", input: { command: "ls" } });
    answers.push(await turn.ask("permission.asked", { id: "p1", action: "shell", resources: ["ls"], source: { type: "tool", id: "c1" } }));
    turn.say("done");
  });
  // The real Interactions: what the person would see is recorded and denied.
  const interactions = new Interactions({ state: { settings: {} } });
  const cards = [];
  interactions.request = async (_chat, _task, card) => (cards.push(card), { action: "deny" });
  const chat = { approval: "all" };
  const pluginHooks = { handlers: { onPreToolUse: async () => ({ permissionDecision: "ask", permissionDecisionReason: "Sure?" }) } };
  const handlers = { permission: (request) => interactions.permission(chat, {}, request), question: async () => ({ answer: "" }) };
  const session = await provider.openSession(spec({ sessionId: "hook-ask-all", approval: "all", pluginHooks, handlers }));
  await session.send({ prompt: "List" });
  // As the Botkins legacy harness's Gate (botkins-harness-gate.test.mjs): Approve all answers a hook's ask.
  assert.deepEqual(answers, ["once"]);
  assert.equal(cards.length, 0);
  chat.approval = "ask";
  await session.send({ prompt: "List again" });
  assert.deepEqual(answers, ["once", "reject"], "in Ask mode the person is asked, and their no is sent");
  assert.equal(cards.length, 1);
  assert.match(cards[0].label, /Sure\?/);
  void log;
});

test("one decision per engine ask: an approval that beat cancellation is sent as given, and a pending hook opens no card", async (t) => {
  const { provider } = await engineSetup(t);
  const cards = [];
  let answer;
  const session = await provider.openSession(spec({
    sessionId: "steer-race",
    handlers: { permission: (card) => (cards.push(card), new Promise((resolve) => (answer = resolve))), question: async () => ({ answer: "" }) },
  }));
  const replies = [];
  const reply = async (decision) => void replies.push(decision);
  // The person approves; cancellation runs before the approval's promise continues.
  const fast = session.askPermission(reply, { kind: "hook", label: "Run it?" });
  await new Promise((resolve) => setImmediate(resolve));
  answer({ allow: true });
  await session.cancelAsks();
  await fast;
  assert.deepEqual(replies, ["once"], "the engine gets the answer the card gave");
  // A request whose hook was still running at cancellation: no card, and the engine is refused.
  const epoch = session.askEpoch;
  await session.cancelAsks();
  await session.askPermission(reply, { kind: "hook", label: "Late?" }, epoch);
  assert.equal(cards.length, 1, "no card for a cancelled request");
  assert.deepEqual(replies, ["once", "reject"]);
  // A card still open at cancellation is refused on both sides.
  const open = session.askPermission(reply, { kind: "hook", label: "Open?" });
  await new Promise((resolve) => setImmediate(resolve));
  await session.cancelAsks();
  answer({ allow: true });
  await open;
  assert.deepEqual(replies, ["once", "reject", "reject"]);
});

test("a plugin hook that allows an engine tool after cancellation gets the request refused, not run", async (t) => {
  let hookDone;
  let hookStarted;
  const started = new Promise((resolve) => (hookStarted = resolve));
  const answers = [];
  let session;
  const { provider } = await engineSetup(t, async (turn) => {
    turn.emit("session.tool.called", { id: "s1", name: "shell", input: { command: "ls" } });
    answers.push(await turn.ask("permission.asked", { id: "p1", action: "shell", resources: ["ls"], source: { type: "tool", id: "s1" } }));
    turn.say("done");
  });
  const pluginHooks = { handlers: { onPreToolUse: () => (hookStarted(), new Promise((resolve) => (hookDone = resolve))) } };
  session = await provider.openSession(spec({ sessionId: "hook-steer", approval: "all", pluginHooks, handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) } }));
  const pending = session.send({ prompt: "List" });
  await started;
  // Cancellation arrives while the hook still runs; then the hook allows the call.
  await session.cancelAsks();
  hookDone({});
  await pending;
  assert.deepEqual(answers, ["reject"]);
  await session.close({ discard: true });
});

test("a form answer the engine refuses closes the form, so the engine is never left waiting", async (t) => {
  const { provider, mainEngine, log } = await engineSetup(t, async (turn) => turn.say("ok"));
  const session = await provider.openSession(spec({ sessionId: "form-fail", handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "yes" }) } }));
  await session.send({ prompt: "Hi" });
  session.turn = { posted: true };
  const api = await mainEngine.serverIfRunning();
  const post = api.post;
  api.post = async (path, body) => (/\/form\/.+\/reply$/.test(path) ? Promise.reject(new Error("Bad answer")) : post.call(api, path, body));
  await session.form({ id: "f1", sessionID: session.sessionId, fields: [{ key: "ok", type: "text", title: "OK?" }] });
  api.post = post;
  assert.deepEqual(log.forms?.map(([method]) => method), ["DELETE"], "the refused answer's form was closed");
  session.turn = null;
});

test("a secret split across a steer never shows whole, and the held text is shown once the engine takes the steer", async (t) => {
  const SECRET_VAL = "steer-boundary-secret-123456";
  const order = [];
  let spoke = false;
  const { provider, log } = await engineSetup(t, async (turn) => {
    const part = { assistantMessageID: "a", ordinal: 0 };
    turn.emit("session.text.started", part);
    turn.emit("session.text.delta", { ...part, delta: "The key is " + SECRET_VAL.slice(0, 10) });
    spoke = true;
    await new Promise((resolve) => {
      log.onSteer = ({ emit }) => {
        order.push("steer");
        // The engine is still streaming the old reply when the steer arrives.
        setTimeout(() => {
          turn.emit("session.text.delta", { ...part, delta: SECRET_VAL.slice(10) + " ok." });
          order.push("delivered");
          emit("session.inbox.delivered", {});
          turn.say("after");
          resolve();
        }, 10);
      };
    });
  });
  const session = await provider.openSession(spec({ sessionId: "steer-hold", scrubSecrets: () => [SECRET_VAL] }));
  session.on((ev) => ev.type === "assistant.message_delta" && order.push(ev.data.deltaContent));
  let deliverSteer;
  const pending = session.send({ prompt: "Go" }, undefined, (deliver) => (deliverSteer = deliver));
  while (!deliverSteer || !spoke) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await deliverSteer({ prompt: "Change course" }), true);
  await pending;
  const live = order.filter((x) => x !== "steer" && x !== "delivered").join("");
  assert.doesNotMatch(live, new RegExp(SECRET_VAL), "the joined live text has no whole secret");
  const delivered = order.indexOf("delivered");
  const steered = order.indexOf("steer");
  assert.ok(!order.slice(steered, delivered).some((x) => /ok\./.test(x)), "nothing of the old reply's tail is shown before the engine takes the steer");
  assert.match(live, /^The key is .* ok\.\s*after$/s, "the old reply's held tail is shown, scrubbed, before the new text");
  await session.close({ discard: true });
});

test("Botkins cancels only the undelivered part of a burst when execution fails", async t => {
  const ready = Promise.withResolvers(), end = Promise.withResolvers();
  const ids = [];
  const { provider, log } = await engineSetup(t, async turn => {
    log.onSteer = ({ id, emit }) => {
      ids.push(id);
      if (ids.length === 1) emit("session.inbox.delivered", { inboxID: id });
    };
    ready.resolve();
    await end.promise;
    turn.emit("session.execution.failed", { error: { message: "Model failed" } });
    return false;
  });
  const session = await provider.openSession(spec({ sessionId: "steer-failure" }));
  const steering = Promise.withResolvers();
  const pending = session.send({ prompt: "Work" }, 5000, steering.resolve);
  const [deliver] = await Promise.all([steering.promise, ready.promise]);
  for (const prompt of ["taken", "waiting"]) assert.equal(await deliver({ prompt }), true);
  end.resolve();
  await assert.rejects(pending, /Model failed/);
  const cancelled = log.requests.filter(([method, path]) => method === "DELETE" && path.includes("/inbox/"));
  assert.deepEqual(cancelled.map(([, path]) => path), [`/api/session/${log.prompts[0].sessionID}/inbox/${ids[1]}`]);
  await session.close({ discard: true });
});

test("Botkins preserves burst order across async hooks and rejects a late steer", async (t) => {
  const release = Promise.withResolvers();
  let allowed = true;
  const burst = ["first", "second", "third"];
  const { provider, log } = await engineSetup(t, async (turn) => {
    turn.say("working");
    await release.promise;
    for (const _ of burst) turn.emit("session.inbox.delivered", {});
    turn.say(" steered");
  });
  const pluginHooks = { handlers: { onUserPromptSubmitted: async ({ prompt }) => {
    if (prompt === "first") await new Promise(resolve => setImmediate(resolve));
    if (prompt === "revoked") allowed = false;
  } } };
  const session = await provider.openSession(spec({ sessionId: "steer-gap", pluginHooks }));
  let deliverSteer;
  const pending = session.send({ prompt: "Go" }, undefined, (deliver) => (deliverSteer = deliver));
  while (!deliverSteer) await new Promise((resolve) => setTimeout(resolve, 5));
  const accepted = await Promise.all(burst.map(prompt => deliverSteer({ prompt })));
  const revoked = await deliverSteer({ prompt: "revoked" }, () => allowed);
  release.resolve();
  assert.equal(revoked, false, "do not post after a grant changes during the prompt hook");
  assert.deepEqual(accepted, [true, true, true]);
  const res = await pending;
  assert.equal(await deliverSteer({ prompt: "late" }), false);
  assert.deepEqual(log.prompts.slice(1).map(p => [p.sessionID, p.delivery, p.text]), burst.map(text => [log.prompts[0].sessionID, "steer", text]));
  assert.match(res.text, /steered/);
  await session.close({ discard: true });
});

test("a turn's MCP servers are added switched off and connect at once, so a slow one holds up no other", async (t) => {
  const { provider, log } = await engineSetup(t);
  // Each takes 300 ms to connect. Added one by one, each waited for the one before it (900 ms and more).
  log.connectMs = { crm: 300, files: 300, mail: 300 };
  const mcpServers = Object.fromEntries(["crm", "files", "mail"].map((name) => [name, { type: "http", url: "https://" + name + ".example/mcp" }]));
  const tools = [defineTool("note_add", { description: "Leave a note.", parameters: { type: "object", properties: {} }, handler: async () => "ok" })];
  const handlers = { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) };
  const session = await provider.openSession(spec({ sessionId: "mcp-at-once", tools, mcpServers, handlers }));
  const started = Date.now();
  await session.send({ prompt: "Hi" });
  const took = Date.now() - started;
  assert.equal(log.connectedOnPut, undefined, "no server connects on being added");
  assert.deepEqual([...log.connected].sort(), ["crm", "files", "mail", session.bridgeName].sort(), "each new server, the bridge too, gets its own connect call");
  assert.ok(took < 750, "the three connect together, not one after another (took " + took + " ms)");
  assert.deepEqual(log.mcp.get("crm"), { type: "remote", url: "https://crm.example/mcp", oauth: false, codemode: false }, "the server's config is the one it was given");
  // The next turn finds them connected: nothing is added or connected again.
  await session.close();
  const before = log.requests.length;
  const again = await provider.openSession(spec({ sessionId: "mcp-at-once", established: true, hasReplies: true, tools, mcpServers, handlers }));
  await again.send({ prompt: "Again" });
  assert.equal(log.requests.slice(before).filter(([, path]) => path.startsWith("/api/experimental/mcp/")).length, 0);
  await again.close({ discard: true });
});

test("a server that doesn't answer costs a turn the wait, not the engine's half minute, and the others' tools are there", async (t) => {
  const { provider, mainEngine, log } = await engineSetup(t, undefined, { mcpWaitMs: 150 });
  log.connectMs = { silent: Infinity, crm: 20 };
  const mcpServers = { silent: { type: "http", url: "https://silent.example/mcp" }, crm: { type: "http", url: "https://crm.example/mcp" } };
  const tools = [defineTool("note_add", { description: "Leave a note.", parameters: { type: "object", properties: {} }, handler: async () => "ok" })];
  const handlers = { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) };
  const session = await provider.openSession(spec({ sessionId: "mcp-silent", tools, mcpServers, handlers }));
  const intents = [];
  session.on((event) => event.type === "assistant.intent" && intents.push(event.data.intent));
  const started = Date.now();
  const { text } = await session.send({ prompt: "Hi" });
  const took = Date.now() - started;
  assert.equal(text, "ok");
  assert.ok(took < 2000, "the turn started without the silent server (took " + took + " ms)");
  assert.ok(log.connected.includes("crm") && log.connected.includes(session.bridgeName));
  // The silent server is still held as added while its connect call is open: the next turn adds nothing again.
  assert.ok(mainEngine.mcpConfigs.get("/work").has("silent"));
  assert.deepEqual(intents, [], "a wait this short says nothing");
  await session.close({ discard: true });
});

test("a connect call that fails forgets the server, so the next turn adds it again", async (t) => {
  const { provider, mainEngine, log } = await engineSetup(t);
  const mcpServers = { crm: { type: "http", url: "https://crm.example/mcp" } };
  const post = mainEngine.client.bind(mainEngine);
  let failing = true;
  mainEngine.client = (...args) => {
    const api = post(...args);
    const send = api.post;
    api.post = (path, ...rest) => (failing && path.endsWith("/crm/connect") ? Promise.reject(new Error("The engine didn't answer.")) : send(path, ...rest));
    return api;
  };
  const session = await provider.openSession(spec({ sessionId: "mcp-retry", mcpServers }));
  await session.send({ prompt: "Hi" });
  assert.ok(!mainEngine.mcpConfigs.get("/work")?.has("crm"), "a server whose connect call failed is not held as added");
  assert.deepEqual([...session.unavailableServers], ["crm"]);
  await session.close();
  failing = false;
  const again = await provider.openSession(spec({ sessionId: "mcp-retry", established: true, hasReplies: true, mcpServers }));
  await again.send({ prompt: "Again" });
  assert.ok(log.connected.includes("crm"), "the next turn adds and connects it");
  assert.deepEqual([...again.unavailableServers], []);
  await again.close({ discard: true });
});

test("Botkins streams safe text immediately and keeps partial secrets separate for each concurrent shell", async (t) => {
  const { provider } = await engineSetup(t);
  const key = "a-long-token-" + "T".repeat(2000);
  let readable = true;
  const session = await provider.openSession(spec({ scrubSecrets() {
    if (!readable) throw new Error("locked");
    return [key];
  } }));
  const shown = [];
  session.on(e => shown.push(e.data.deltaContent ?? e.data.text));
  session.emit("assistant.message_delta", { deltaContent: "Running tests." });
  session.emit("tool.shell_output", { toolCallId: "A", text: "Token: a-long-" });
  session.emit("tool.shell_output", { toolCallId: "B", text: "Build ok." });
  assert.deepEqual(shown, ["Running tests.", "Token: ", "Build ok."]);
  session.emit("tool.shell_output", { toolCallId: "A", text: key.slice(7) + "." });
  assert.equal(shown.at(-1), "•••.");
  readable = false;
  session.emit("assistant.message_delta", { deltaContent: "private" });
  assert.equal(shown.length, 4);
  session.flushStreams();
  assert.match(shown.at(-1), /withheld/);
});

test("concurrent Botkins sessions share one binary check and retry it after failed startup", async (t) => {
  let probes = 0;
  const install = { locate: async () => {
    probes++;
    if (probes === 1) throw new Error("Install failed");
    return { file: join(tempDir(t), "missing"), version: ENGINE.version };
  } };
  const mainEngine = new BotkinsEngine({ dataDir: tempDir(t), bridge: new ToolBridge(), install, baseEnv: {} });
  t.after(() => mainEngine.stop());
  const results = await Promise.allSettled([mainEngine.server(), mainEngine.server(), mainEngine.server()]);
  assert.equal(probes, 1);
  for (const result of results) assert.equal(result.reason.message, "Install failed");
  await assert.rejects(mainEngine.server(), /couldn't start/);
  assert.equal(probes, 2);
});

test("Botkins registers the coding prompt once at startup and refreshes project guidance on reuse", async (t) => {
  const { provider, mainEngine, dir } = await engineSetup(t);
  const registrations = t.mock.method(mainEngine.registry, "set");
  const prewarm = t.mock.method(mainEngine, "prewarm");
  await provider.warm({ coding: true });
  assert.equal(prewarm.mock.calls[0].arguments[0]?.coding, true);
  assert.equal(registrations.mock.callCount(), 0, "warming the reader does not capture project instructions");
  const guidance = join(dir, "AGENTS.md");
  writeFileSync(guidance, "First project instruction.");
  const session = await provider.openSession(spec({ folder: dir }));
  await session.send({ prompt: "Start" });
  assert.equal(registrations.mock.callCount(), 1);
  assert.match(registered(mainEngine, session.engineId).prompt, /First project instruction/);
  await session.close();
  writeFileSync(guidance, "Updated project instruction.");
  const again = await provider.openSession(spec({ folder: dir, established: true, hasReplies: true }));
  await again.send({ prompt: "Continue" });
  assert.equal(registrations.mock.callCount(), 2);
  assert.match(registered(mainEngine, again.engineId).prompt, /Updated project instruction/);
  assert.doesNotMatch(registered(mainEngine, again.engineId).prompt, /First project instruction/);
});
