import { providerEnvironment } from "../../compute/launch.mjs";
// Any agent that speaks the Agent Client Protocol (ACP) as a Botkins model provider.
//
// ACP is a JSON-RPC protocol over an agent's standard input and output that several coding
// agents implement (see agentclientprotocol.com). One adapter therefore serves all of them: each
// is this class with the command that starts it (desktop/providers/acp/agents.mjs lists the ones
// Botkins knows). The agent keeps its own sign-in, which the person does in a terminal with
// the agent's own command; Botkins says which.
//
// A Botkins session is an ACP session; sessions.json remembers which. ACP has no place for a
// system prompt, so a bot's instructions are sent ahead of the first message of a session, and
// again when they change. Botkins' own tools reach the agent through the tool bridge
// (desktop/providers/toolbridge.mjs), as an MCP server named "botkins".
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ModelProvider, ProviderSession, usageData } from "../provider.mjs";
import { StdioRpc, versionOf } from "../cli.mjs";
import { ProviderCli } from "../cli-resolver.mjs";
import { buildInventory, resolvePrompt } from "../commands.mjs";
import { SessionStore, missingConversation, resumeOrRecover, serversWithTokens } from "../sessions.mjs";
import { skillChoices, skillSupport } from "../skills.mjs";
import { displayValue } from "../../display.mjs";
import { ReportedLimits, modelDetails } from "../../modeldetails.mjs";

/** The bridge's name among a session's MCP servers. */
export const BRIDGE = "botkins";
// How an ACP tool kind counts in Botkins' work summary (desktop/canvas.mjs).
const TOOL_NAMES = { read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", execute: "shell", think: "think", fetch: "web_fetch", switch_mode: "task_complete" };
const PERMISSION_KINDS = { execute: "shell", edit: "write", delete: "write", move: "write", read: "read", search: "read", fetch: "url" };
// Kinds an agent gives its own built-in tools. A call of one of these is never an MCP server's,
// whatever its title says: for a shell call the title is the command line, which the model writes.
const BUILT_IN = new Set(Object.keys(PERMISSION_KINDS));
/** True when an error says nobody is signed in. -32000 is ACP's "authentication required". */
const signedOut = (error) => error?.code === -32000 || /auth(entication|orization)? required|not (logged|signed) in|(log|sign) ?in (first|required)|unauthenticated|please (log|sign) ?in/i.test(String(error?.message ?? ""));

const pairs = (object) => Object.entries(object ?? {}).map(([name, value]) => ({ name, value: String(value) }));
/**
 * A prompt turn's usage (ACP's `Usage`) as an assistant.usage event. ACP's schema counts each kind
 * of token apart (input, output, thought, cache read, cache write), its total being their sum, so
 * `inputTokens` leaves the cache out. An agent that passes on its model's own count (Gemini's
 * promptTokenCount holds the cached input) reports a total smaller than that sum: its input then
 * has the cached part taken out.
 */
export function acpUsage(usage, model) {
  const input = usage.inputTokens ?? 0;
  const read = usage.cachedReadTokens ?? 0;
  const write = usage.cachedWriteTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const thought = usage.thoughtTokens ?? 0;
  const includesCache = Number.isFinite(usage.totalTokens) && read + write > 0 && usage.totalTokens < input + output + thought + read + write;
  return usageData({ input, output, cacheRead: read, cacheWrite: write, includesCache, model });
}
/** A Botkins MCP server record as ACP's, or null when the agent can't connect to that kind. */
function acpServer(name, server, capabilities) {
  if (server.type === "stdio") return { name, command: server.command, args: server.args ?? [], env: pairs(server.env) };
  const type = server.type === "sse" ? "sse" : "http";
  if (!capabilities?.[type]) return null;
  return { type, name, url: server.url, headers: pairs(server.headers) };
}
const textOf = (content) =>
  (Array.isArray(content) ? content : content ? [content] : [])
    .map((part) => part?.text ?? part?.content?.text ?? (part?.type === "diff" ? (part.path ?? "") + "\n" + (part.newText ?? "") : ""))
    .filter(Boolean)
    .join("\n");
/** Matches a tool call's title when the tool is one of `server`'s, and captures the tool's own name. */
const ofServer = (server) => new RegExp("^(?:mcp__)?" + server.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:__|_|-|: ?|\\/|\\.)(.+)$", "i");
/** The session's thinking-level choice, when the agent offers one as a setting. */
const effortOption = (options) => (options ?? []).find((o) => o.type === "select" && /reason|effort|thought|thinking/i.test(o.id + " " + (o.category ?? "")));

class AcpSession extends ProviderSession {
  constructor(provider, spec) {
    super();
    this.provider = provider;
    this.spec = spec;
    this.id = spec.sessionId;
    this.model = { ...spec.model };
    this.skills = skillSupport(spec);
    this.handlers = new Set();
    this.mode = "interactive";
    this.turn = null;
    this.calls = new Map();
    this.plan = null;
    // The names of Botkins' own tools on this session's bridge. Only an exact name is trusted.
    this.own = new Set();
  }
  on(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  emit(type, data, id) {
    for (const handler of this.handlers) handler({ type, data, ...(id && { id }) });
  }
  /** Everything the agent is told once per session, since ACP has no system prompt. */
  preamble() {
    return this.spec.instructions + this.skills.instructions + (this.spec.context ?? "");
  }
  session() {
    this.starting ??= this.start().catch((error) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }
  async start() {
    const { provider, spec } = this;
    this.agent = await provider.agent(spec.botId, spec.shellHome);
    const { rpc, capabilities, live, open } = this.agent;
    const tools = spec.handlers ? [...spec.tools, ...this.skills.tools] : [];
    // An agent that can't connect to an HTTP MCP server gets no Botkins tools (its status says so).
    this.bridge = capabilities.mcpCapabilities?.http ? await provider.bridge.open(tools, spec.temporary ? {} : { key: provider.id + ":" + spec.sessionId }) : null;
    this.own = new Set(this.bridge ? tools.map((tool) => tool.name) : []);
    const servers = Object.entries(await serversWithTokens(spec))
      .filter(([name]) => name !== BRIDGE)
      .map(([name, server]) => acpServer(name, server, capabilities.mcpCapabilities))
      .filter(Boolean);
    if (this.bridge) servers.push({ type: "http", name: BRIDGE, url: this.bridge.url, headers: pairs(this.bridge.headers) });
    const agentKey = spec.shellHome ? this.agent.key : undefined;
    const known = spec.established && provider.sessions.get(spec.sessionId);
    const { value: loaded, recovered, lost } = await resumeOrRecover({
      spec,
      hasRef: !!(known && known.agentKey === agentKey && (live.has(known.ref) || capabilities.loadSession)),
      isMissing: (error) => missingConversation(error) || error?.code === -32002,
      resume: async () => {
        if (live.has(known.ref)) {
          // The agent still has the session from an earlier turn: it goes on, with the servers it was given then.
          return { sessionId: known.ref, opened: live.get(known.ref) };
        }
        // Loading replays the conversation as updates; they are the past, not this turn.
        this.replaying = true;
        try {
          const opened = await rpc.request("session/load", { sessionId: known.ref, cwd: spec.folder, mcpServers: servers }, 120000);
          return { sessionId: known.ref, opened };
        } catch (error) {
          if (/already loaded/i.test(error.message)) return { sessionId: known.ref, opened: undefined };
          throw error;
        } finally {
          this.replaying = false;
        }
      },
      onMissing: () => {
        if (!spec.temporary) provider.sessions.delete(spec.sessionId);
      },
      create: async () => {
        const opened = await rpc.request("session/new", { cwd: spec.folder, mcpServers: servers }, 120000);
        return { sessionId: opened.sessionId, opened };
      },
    });
    const opened = loaded.opened;
    this.sessionId = loaded.sessionId;
    if (recovered) {
      // A conversation the agent doesn't hold continues from Botkins' own transcript.
      this.lost = spec.established ? lost : "";
      if (!spec.temporary) provider.sessions.set(spec.sessionId, { ref: this.sessionId, told: "", botId: spec.botId, ...(agentKey && { agentKey }) });
    }
    this.options = opened?.configOptions ?? [];
    provider.learn(opened);
    // What the agent's session is on now: kept up to date as the model and thinking level are set.
    if (!live.has(this.sessionId)) live.set(this.sessionId, { configOptions: this.options, models: opened?.models, model: opened?.models?.currentModelId });
    open.set(this.sessionId, this);
    provider.open.add(this);
    await this.applyModel();
    return this.sessionId;
  }
  /** Puts the session on this chat's model and thinking level, where the agent lets a client choose. */
  async applyModel() {
    const { rpc } = this.agent;
    const live = this.agent.live.get(this.sessionId);
    const wanted = this.model.model;
    if (wanted && wanted !== "default" && live && wanted !== live.model) {
      await rpc.request("session/set_model", { sessionId: this.sessionId, modelId: wanted }, 30000);
      live.model = wanted;
    }
    const option = effortOption(this.options);
    const effort = this.model.reasoningEffort;
    if (option && effort && option.currentValue !== effort && option.options?.some((o) => o.value === effort))
      await rpc.request("session/set_config_option", { sessionId: this.sessionId, configId: option.id, value: effort }, 30000).then(
        () => (option.currentValue = effort),
        () => {},
      );
  }

  /**
   * Sends one message. There is no time limit: the person stops a turn that runs long, and the
   * agent's process ending ends the turn (the request fails). `timeoutMs` is for a caller with
   * nobody to stop it, such as a background summary; 0 is no limit.
   */
  async send(message, timeoutMs = 0) {
    if (this.turn || this.sending) throw new Error("This conversation is already working.");
    this.sending = true;
    this.stopRequested = false;
    try {
      const sessionId = await this.session();
      const { provider, spec } = this;
      const { rpc } = this.agent;
      // Stop was pressed while the agent was still starting: the turn never begins.
      if (this.stopRequested || this.closed) return { text: "" };
      const turn = (this.turn = { text: [], thinking: null, gap: false });
      // The bot's instructions go ahead of the first message, and again whenever they changed.
      const preamble = this.preamble();
      const told = createHash("sha256").update(preamble).digest("hex");
      const record = provider.sessions.get(spec.sessionId);
      const fresh = spec.temporary || record?.told !== told;
      const text =
        (fresh && (preamble || this.lost) ? "<instructions>\n" + [preamble.trim(), this.lost].filter(Boolean).join("\n\n") + "\n</instructions>\n\n" : "") +
        (this.mode === "plan" ? "Plan mode: do not change any file. Work out a plan, show it, and ask before carrying it out.\n\n" : "") +
        message.prompt;
      const prompt = [
        { type: "text", text },
        ...(message.attachments ?? []).map((a) => ({ type: "resource_link", uri: "file://" + a.path, name: a.name })),
      ];
      this.emit("user.message", {});
      let result;
      try {
        result = await rpc.request("session/prompt", { sessionId, prompt }, timeoutMs);
      } catch (error) {
        // Whatever went wrong here, the agent must not go on working on a turn nobody is waiting for.
        this.interrupt();
        throw signedOut(error) ? new Error(provider.signedOutMessage()) : error;
      }
      if (!spec.temporary) provider.sessions.update(spec.sessionId, (r) => (r.told = told));
      this.lost = "";
      if (result?.usage) this.emit("assistant.usage", acpUsage(result.usage, this.model.model));
      const reply = turn.text.join("").trim();
      if (result?.stopReason === "refusal" && !reply) throw new Error(provider.name + " declined to answer this.");
      if (result?.stopReason === "max_tokens" && !reply) throw new Error(provider.name + " ran out of room before it could answer.");
      return this.textReply(message, reply, result?.stopReason);
    } finally {
      this.turn = null;
      this.sending = false;
    }
  }
  /** One session/update notification. */
  updated(update) {
    if (this.replaying) return;
    const turn = this.turn;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = update.content?.text;
        if (!turn || !text) return;
        // Text after a tool call is a new paragraph of the same reply.
        if (turn.gap && turn.text.length) {
          turn.text.push("\n\n");
          this.emit("assistant.message_delta", { deltaContent: "\n\n" });
        }
        turn.gap = false;
        turn.text.push(text);
        this.emit("assistant.message_delta", { deltaContent: text });
        return;
      }
      case "agent_thought_chunk": {
        const text = update.content?.text;
        if (!turn || !text) return;
        turn.thinking ??= "thought-" + Date.now();
        this.emit("assistant.reasoning_delta", { reasoningId: turn.thinking, deltaContent: text });
        return;
      }
      case "tool_call": {
        if (turn) Object.assign(turn, { thinking: null, gap: true });
        this.toolCall(update);
        return;
      }
      case "tool_call_update": {
        const call = this.toolCall(update);
        if (update.status !== "completed" && update.status !== "failed") return;
        if (call.done) return;
        call.done = true;
        const output = textOf(update.content) || (typeof update.rawOutput === "string" ? update.rawOutput : update.rawOutput ? displayValue(update.rawOutput, 12000) : "");
        const success = update.status === "completed";
        this.emit("tool.execution_complete", { toolCallId: update.toolCallId, success, ...(output && { result: { content: output } }), ...(!success && { error: { message: output || "Failed" } }) });
        return;
      }
      case "plan":
        this.plan = (update.entries ?? []).map((entry, i) => ({ id: String(i + 1), title: entry.content, status: entry.status }));
        this.emit("session.todos_changed", {});
        return;
      case "usage_update":
        if (update.size) {
          this.emit("session.usage_info", { currentTokens: update.used ?? 0, tokenLimit: update.size });
          // An ACP agent's model list has no numbers: the window it reports for a turn is kept for the list.
          if (this.model.model) this.provider.reported.note(this.model.model, { contextWindow: update.size });
        }
        return;
      case "config_option_update":
        this.options = update.configOptions ?? this.options;
        if (this.agent.live.has(this.sessionId)) this.agent.live.get(this.sessionId).configOptions = this.options;
        return;
    }
  }
  /** Records a tool call the first time it is seen, with whatever the agent has said about it so far. */
  toolCall(update) {
    let call = this.calls.get(update.toolCallId);
    if (!call) {
      call = { done: false };
      this.calls.set(update.toolCallId, call);
      const [name, server] = this.toolName(update);
      this.emit("tool.execution_start", {
        toolCallId: update.toolCallId,
        toolName: name,
        arguments: update.rawInput && typeof update.rawInput === "object" ? update.rawInput : { description: update.title ?? name },
        ...(server && { mcpServerName: server, mcpToolName: name }),
      });
    }
    return call;
  }
  /**
   * [name, MCP server or undefined, whether it is one of Botkins' own tools] for a tool call.
   * Agents name MCP tools "server: tool", "server__tool", "server-tool" and so on. Only a call
   * that isn't one of the agent's built-in kinds can be an MCP server's, and it is Botkins'
   * own only when what follows the bridge's name is exactly a tool this session offers.
   */
  toolName(update) {
    const title = String(update.title ?? "");
    if (!BUILT_IN.has(update.kind)) {
      const own = ofServer(BRIDGE).exec(title)?.[1].trim();
      if (own && this.own.has(own)) return [own, undefined, true];
      for (const server of Object.keys(this.spec.mcpServers ?? {})) {
        const match = ofServer(server).exec(title);
        if (match) return [match[1].trim(), server, false];
      }
    }
    return [TOOL_NAMES[update.kind] ?? (title.split(/[\s(:]/)[0] || "tool"), undefined, false];
  }
  /** session/request_permission: Botkins' rules and the person decide; the answer picks one of the agent's options. */
  async permission(request) {
    const options = request.options ?? [];
    const pick = (...kinds) => kinds.map((kind) => options.find((o) => o.kind === kind)).find(Boolean);
    const allowed = { outcome: { outcome: "selected", optionId: (pick("allow_once", "allow_always") ?? options[0])?.optionId } };
    const refused = pick("reject_once", "reject_always") ? { outcome: { outcome: "selected", optionId: pick("reject_once", "reject_always").optionId } } : { outcome: { outcome: "cancelled" } };
    const handlers = this.spec.handlers;
    if (!handlers || !this.turn) return refused;
    const call = request.toolCall ?? {};
    const [name, server, own] = this.toolName(call);
    // Botkins' own tools never ask.
    if (own) return allowed;
    const kind = server ? "mcp" : (PERMISSION_KINDS[call.kind] ?? "custom-tool");
    const preview = call.rawInput?.command ?? call.rawInput?.path ?? call.rawInput?.url ?? (textOf(call.content) || displayValue(call.rawInput ?? {}, Infinity));
    try {
      const answer = await handlers.permission({
        kind,
        toolName: name,
        title: call.title || "Allow this?",
        label: kind === "shell" ? "Shell command" : server ? server + " / " + name : (call.locations?.[0]?.path ?? name),
        preview: String(preview),
        detail: displayValue(call, Infinity),
        remember: typeof preview === "string" && preview && kind !== "custom-tool" ? ["this exact request", kind, preview] : null,
        readOnly: kind === "read",
        sandboxEscape: false,
        managed: false,
      });
      return answer?.allow ? allowed : refused;
    } catch {
      return refused;
    }
  }

  /** Tells the agent to stop this session's turn. Never starts the agent. */
  interrupt() {
    if (!this.sessionId) return;
    try {
      this.agent?.rpc.notify("session/cancel", { sessionId: this.sessionId });
    } catch {
      // The agent has stopped: there is nothing left to cancel.
    }
  }
  async abort() {
    // Remembered too, for a Stop that arrives while the agent is still starting (see send).
    this.stopRequested = true;
    if (this.turn) this.interrupt();
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.handlers.clear();
    // A turn nobody waits for any more is not left running.
    if (this.turn) this.interrupt();
    this.bridge?.close();
    if (this.agent?.open.get(this.sessionId) === this) this.agent.open.delete(this.sessionId);
    this.provider.open.delete(this);
  }
  async currentModel() {
    return { model: this.model.model, reasoningEffort: this.model.reasoningEffort };
  }
  async switchModel(selection) {
    this.model = { ...selection };
    if (this.sessionId) await this.applyModel();
  }
  async setMode(mode) {
    this.mode = mode === "plan" ? "plan" : "interactive";
    return true;
  }
  async todos() {
    return this.plan ? { rows: this.plan, dependencies: [] } : null;
  }
  async inventory() {
    const servers = Object.keys(this.spec.mcpServers ?? {}).map((name) => ({ name, status: "not started" }));
    return buildInventory({ name: this.provider.name, tools: this.spec.tools, servers, native: skillChoices(this.skills.list) });
  }
  resolvePrompt(prompt, run, chat, host) {
    return resolvePrompt(this, prompt, run, chat, host);
  }
}

export class AcpProvider extends ModelProvider {
  nativeCompact = false; // ACP has no session compaction method.
  defaultEnabled = false;
  /**
   * @param options.id, name, description  How the provider appears in Botkins.
   * @param options.command   The agent's command-line tool, such as "grok".
   * @param options.args      What starts it in ACP mode, such as ["agent", "stdio"].
   * @param options.signIn    The command the person runs in a terminal to sign in, such as "grok login".
   * @param options.install   { url?, command? }: where to get the tool.
   * @param options.dataDir   Where the session records are kept. Omit to keep them in memory.
   * @param options.bridge    The tool bridge Botkins' tools are offered through.
   * @param options.spawn     For tests: async (botId, env) => a StdioRpc-shaped peer instead of the real tool.
   */
  constructor({ id, name, description = "", command, args = [], signIn, authUsesXdgData = false, install, dataDir, bridge, binary, spawn, version = "0" } = {}) {
    super();
    if (typeof dataDir !== "string" || !dataDir) throw new Error((name || id) + " needs a dataDir: Botkins keeps harness data only in its data folder, never in the temporary folder.");
    Object.assign(this, { id, name, description, command, args, signInCommand: signIn, authUsesXdgData, install, dataDir, bridge, binary, spawn, appVersion: version });
    this.cliResolver = new ProviderCli({ command, id, dataDir, acpArgs: args, override: () => this.binary });
    this.sessions = new SessionStore(join(dataDir, "sessions.json"));
    this.reported = new ReportedLimits(join(dataDir, "model-limits.json"));
    this.open = new Set();
    this.connections = new Map();
    this.known = { models: [], efforts: [] };
    this.spawnedBinary = null;
    this.cliVersion = "";
  }
  locate() {
    return this.cliResolver.locate();
  }
  isBusy() {
    return [...this.open].some((session) => session.turn || session.sending);
  }
  cliInfo() {
    return {
      command: this.command,
      install: this.install ?? null,
      binary: async () => this.spawnedBinary || (this.binary ? this.binary : this.spawn ? null : await this.locate()),
      versionFromProcess: () => this.cliVersion || "",
    };
  }
  signedOutMessage() {
    return this.name + " isn't signed in. " + (this.signInCommand ? "Run `" + this.signInCommand + "` in a terminal, then try again." : "Sign in with its own command in a terminal, then try again.");
  }
  /** ACP has no per-tool environment. Separate processes keep member XDG folders apart. */
  agent(botId, shellHome) {
    const caller = process.env.BOTKINS_SOCKET ? botId : undefined;
    const key = JSON.stringify([caller, shellHome?.HOME]);
    if (!this.connections.has(key)) {
      const pending = this.connect(key, caller, shellHome).catch(error => {
        if (this.connections.get(key) === pending) this.connections.delete(key);
        throw error;
      });
      this.connections.set(key, pending);
    }
    return this.connections.get(key);
  }
  async connect(key, botId, shellHome) {
    const file = this.spawn ? null : await this.locate();
    if (!this.spawn && !file) throw Object.assign(new Error(this.name + " isn't installed."), { code: "ENOENT" });
    // HOME and USERPROFILE must still lead the CLI to the host's model account.
    const env = await this.cliResolver.environment({ BOTKINS_BOT_ID: botId });
    for (const [key, value] of Object.entries(shellHome ?? {})) {
      if (key.startsWith("XDG_") && !(this.authUsesXdgData && key === "XDG_DATA_HOME")) env[key] = value;
    }
    let rpc;
    if (this.spawn) rpc = await this.spawn(botId, env);
    else {
      this.spawnedBinary = file;
      rpc = new StdioRpc(file, this.args, { jsonrpc: true, env: providerEnvironment(this.compute, env) });
    }
    const pending = this.connections.get(key);
    // Session identifiers are local to the agent process.
    const open = new Map(), live = new Map();
    rpc.exited?.then(() => {
      if (this.connections.get(key) !== pending) return;
      this.connections.delete(key);
      if (!this.connections.size) {
        this.spawnedBinary = null;
        this.cliVersion = "";
      }
      for (const session of open.values()) this.open.delete(session);
      open.clear();
      live.clear();
    });
    rpc.onNotification((method, params) => {
      if (method === "session/update") open.get(params?.sessionId)?.updated(params.update ?? {});
    });
    rpc.onRequest((method, params) => {
      const session = open.get(params?.sessionId);
      if (method === "session/request_permission") return session ? session.permission(params) : { outcome: { outcome: "cancelled" } };
      // Botkins offers the agent no file or terminal access of its own: the agent uses its own tools.
      throw Object.assign(new Error("Botkins doesn't support " + method + "."), { code: -32601 });
    });
    let started;
    try {
      started = await rpc.request(
        "initialize",
        { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "botkins", title: "Botkins", version: this.appVersion } },
        60000,
      );
    } catch (error) {
      // A tool that started but doesn't speak ACP is not left running.
      await rpc.close().catch(() => {});
      throw error;
    }
    this.cliVersion = versionOf(started?.agentInfo?.version ?? "");
    return { key, rpc, open, live, capabilities: started?.agentCapabilities ?? {}, authMethods: started?.authMethods ?? [], info: started?.agentInfo ?? {} };
  }
  /** Remembers the models and thinking levels a session reported, for the catalog. */
  learn(opened) {
    const models = opened?.models?.availableModels;
    if (models?.length) {
      const seen = new Set();
      this.known.models = models.filter((m) => m.modelId && !seen.has(m.modelId) && seen.add(m.modelId)).map((m) => ({ id: m.modelId, name: m.name || m.modelId, description: m.description, current: m.modelId === opened.models.currentModelId }));
    }
    const option = effortOption(opened?.configOptions);
    if (option) this.known.efforts = (option.options ?? []).map((o) => o.value).filter((v) => typeof v === "string");
  }
  /**
   * A session the agent holds keeps the MCP servers (and their sign-in tokens) it was opened with.
   * With no session in a turn, the agent's process is let go, so every conversation is loaded
   * again with what is current; the next use starts it.
   */
  async releaseSessions() {
    if (!this.isBusy()) await this.stop();
  }
  suspend() {
    return this.stop();
  }
  async stop() {
    const connections = [...this.connections.values()];
    this.connections.clear();
    this.spawnedBinary = null;
    this.cliVersion = "";
    this.open.clear();
    await Promise.allSettled(connections.map(connection => connection.then(({ rpc }) => rpc.close())));
  }
  /** A folder of the provider's own, for the session that only asks what the agent offers. */
  home() {
    const dir = join(this.dataDir, "home");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Whether the agent is installed and signed in. ACP has no "who am I": the agent is asked for
   * a session, which it refuses when nobody is signed in, and which also says what models it has.
   */
  async status() {
    const install = this.install;
    if (!this.spawn && !(await this.locate()))
      return { installed: false, connected: false, signIn: null, signOut: false, message: "Install " + this.name + " (the `" + this.command + "` command) to use it here.", ...(install && { install }) };
    const { rpc, info, capabilities } = await this.agent();
    let opened;
    try {
      opened = await rpc.request("session/new", { cwd: this.home(), mcpServers: [] }, 60000);
    } catch (error) {
      // Only "nobody is signed in" is an answer. Anything else is a failure, reported as one.
      if (!signedOut(error)) throw new Error(this.name + " couldn't start a session: " + String(error.message).slice(0, 300));
      return { installed: true, version: info.version, connected: false, signIn: null, signOut: false, message: this.signedOutMessage() };
    }
    this.learn(opened);
    rpc.request("session/close", { sessionId: opened.sessionId }, 5000).catch(() => {});
    return {
      installed: true,
      version: info.version,
      connected: true,
      signIn: null,
      signOut: false,
      ...(!capabilities.mcpCapabilities?.http && { message: this.name + " can't connect to Botkins' tools, so its bots can chat but can't use panels, the wiki, memory or tasks." }),
    };
  }
  async auth() {
    const status = await this.status();
    return { connected: status.connected };
  }
  refreshModels() {
    this.known.models = [];
    this.known.efforts = [];
  }
  async models() {
    if (!this.known.models.length) await this.status();
    const list = this.known.models.length ? this.known.models : [{ id: "default", name: this.name + " default", current: true }];
    return list.map((m) => ({
      id: m.id,
      name: m.name,
      provider: this.id,
      efforts: [...this.known.efforts],
      // The agent's own line about the model, and the window it reported after a turn on it.
      ...modelDetails({ description: m.description, ...this.reported.for(m.id) }),
      ...(m.current && { recommended: true }),
      available: true,
    }));
  }
  async version() {
    const { info } = await this.agent();
    return [info.title || info.name || this.name, info.version, "· ACP"].filter(Boolean).join(" ");
  }

  async openSession(spec) {
    return new AcpSession(this, spec);
  }
  async deleteSession(sessionId) {
    const record = this.sessions.get(sessionId);
    this.bridge?.forget(this.id + ":" + sessionId);
    if (!record) return;
    this.sessions.delete(sessionId);
    const connection = record.agentKey ? this.connections.get(record.agentKey) : this.agent(record.botId);
    const agent = await connection?.catch(() => null);
    agent?.live.delete(record.ref);
    await agent?.rpc.request("session/close", { sessionId: record.ref }, 5000).catch(() => {});
  }
}
