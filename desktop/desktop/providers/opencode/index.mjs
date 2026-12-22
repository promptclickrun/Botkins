import { providerEnvironment } from "../../compute/launch.mjs";
// OpenCode as a Botkins model provider.
//
// Botkins starts `opencode serve` on this computer and talks to its HTTP API; replies arrive on
// its event stream. OpenCode keeps the sign-ins itself: the person connects model services (an
// OpenCode account, an API key, a subscription OpenCode can use) and every model those services
// offer appears in Botkins. Connecting a service from Settings goes through OpenCode's own
// "integration" calls, so a key or a token is handed to OpenCode and never kept by Botkins.
//
// A Botkins session is an OpenCode session; sessions.json remembers which. Botkins' own
// tools reach OpenCode through the tool bridge (desktop/providers/toolbridge.mjs). OpenCode keeps
// MCP servers per folder, not per session, so each session's bridge has a name of its own and the
// session's rules allow that one and no other session's.
import { spawnAgent } from "../../agent-work.mjs";
import { missingText, readEvents, responseText } from "./stream.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { writeFileAtomicIfChanged } from "../../atomic-write.mjs";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { sdkPrompt } from "../botkins/prompt.mjs";
import { ModelProvider, ProviderSession, usageData } from "../provider.mjs";
import { cliLaunch, run, versionOf } from "../cli.mjs";
import { ProviderCli } from "../cli-resolver.mjs";
import { buildInventory, resolvePrompt } from "../commands.mjs";
import { QUIET_CHECK_MS, watchQuiet } from "../liveness.mjs";
import { SessionStore, missingConversation, resumeOrRecover, serversWithTokens } from "../sessions.mjs";
import { skillChoices, skillSupport } from "../skills.mjs";
import { displayValue } from "../../display.mjs";
import { modelDetails } from "../../modeldetails.mjs";
import { resolveContextBreakdown } from "../../tool-schema-size.mjs";

/** Every session's bridge is named with this prefix, so one rule can close them all to a session. */
/** How long a failed MCP tool listing for the '/' menu stands before it is tried again. */
const MCP_LIST_RETRY_MS = 60000;
export const BRIDGE_PREFIX = "botkins-";
const INSTRUCTIONS_KEY = "botkins";
// A server that has just started loads its plugins and model catalog before its first answers.
const SLOW = 180000;
// How long the person's own OpenCode server stays up with no session, request or sign-in using
// it. While it is stopped, the catalog is answered from its last listing (OpenCodeProvider.remembered).
export const SERVER_IDLE_MS = 10 * 60 * 1000;
// How long a kept status or model list answers for a stopped server before OpenCode is asked again.
export const LISTING_FRESH_MS = 6 * 60 * 60 * 1000;
// An unchanged listing is written again at most this often, to carry its newer time across restarts.
const LISTING_REWRITE_MS = 60 * 60 * 1000;
const LISTING_FILE = "listing.json";
// Services shown first when the person looks for one to connect.
const FEATURED = ["opencode", "opencode-go", "openai", "anthropic", "google", "github-copilot", "xai", "openrouter", "groq", "mistral", "deepseek", "ollama-cloud"];

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/**
 * The rules an OpenCode session runs under. The last matching rule wins.
 *   others  MCP servers other sessions put in the same folder: closed to this one, even under
 *           approve-all, so a bot never uses a server (and its sign-in) it wasn't given.
 */
export function sessionRules(approval, { plan = false, bridge, servers = [], others = [] } = {}) {
  const rule = (action, effect) => ({ action, resource: "*", effect });
  const own = new Set(servers);
  const closed = others.filter((name) => !own.has(name) && !name.startsWith(BRIDGE_PREFIX));
  const ownRule = (name) => rule(name + "_*", approval === "all" ? "allow" : "ask");
  return [
    ...(approval === "all" ? [rule("*", "allow")] : [rule("shell", "ask"), rule("edit", "ask"), rule("external_directory", "ask"), ...servers.map((name) => rule(name + "_*", "ask"))]),
    ...closed.map((name) => rule(name + "_*", "deny")),
    // A closed server's name can begin one of this session's own (git, git_hub): its own come after.
    ...(closed.length ? servers.filter((name) => closed.some((other) => name.startsWith(other + "_"))).map(ownRule) : []),
    ...(plan ? [rule("edit", "deny")] : []),
    // Other sessions' bridges are in the same folder: closed to this one. Its own never asks.
    rule(BRIDGE_PREFIX + "*", "deny"),
    ...(bridge ? [rule(bridge + "_*", "allow")] : []),
  ];
}

/**
 * A Botkins MCP server record as OpenCode's. `codemode` is off: OpenCode would otherwise wrap
 * the server's tools in one "run this code" tool, and a step would no longer say which tool ran
 * or ask for it by name.
 */
export function openCodeServer(server) {
  if (server.type === "stdio")
    return {
      type: "local",
      command: [server.command, ...(server.args ?? [])],
      ...(server.env && Object.keys(server.env).length && { environment: server.env }),
      ...(server.workingDirectory && { cwd: server.workingDirectory }),
      codemode: false,
    };
  return { type: "remote", url: server.url, ...(server.headers && Object.keys(server.headers).length && { headers: server.headers }), oauth: false, codemode: false };
}

/** How long listing an MCP server's tools for their annotations may take before its tools count as unknown. */
const MCP_HINTS_MS = 5000;
/**
 * How long a turn waits for an MCP server to connect before it starts without it (the server goes
 * on connecting, and its tools join when it has). The same as the first contact Botkins' own MCP
 * client allows (mcp-apps.mjs FIRST_LIST_MS).
 */
export const MCP_WAIT_MS = 10000;
/** How long one connect call may take: longer than the 30 s the engine gives a server that doesn't answer. */
const MCP_CONNECT_MS = 45000;
/** After this long a waiting turn says that it is connecting tools. */
const MCP_TELL_MS = 1500;

/**
 * The names of an MCP server's read-only tools (readOnlyHint, no destructiveHint), listed with
 * Botkins' own MCP client. Empty when the server can't be listed in time: every tool stays gated.
 */
async function listReadOnlyTools(name, config) {
  const tools = (await listMcpTools(name, config)) ?? [];
  return new Set(tools.filter((t) => t.annotations?.readOnlyHint === true && t.annotations.destructiveHint !== true).map((t) => t.name));
}

/** An MCP server's tools (tools/list), listed with Botkins' own MCP client. Null when it can't be listed in time. */
async function listMcpTools(name, config) {
  const { Upstream } = await import("../../mcp-apps.mjs");
  const upstream = new Upstream({ id: "opencode-hints:" + name, name, ...config }, config);
  let timer;
  try {
    const tools = await Promise.race([upstream.tools(), new Promise((resolve) => (timer = setTimeout(resolve, MCP_HINTS_MS, null)))]);
    return Array.isArray(tools) ? tools : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    void upstream.close().catch(() => {});
  }
}

/**
 * What a step's `native` metadata (the provider's own usage record, keyed by provider) says beyond
 * the engine's token counts: the 1-hour part of the cache writes (Anthropic's
 * cache_creation.ephemeral_1h_input_tokens) and the model that answered, when it differs from
 * `model`. Each is left out when the record doesn't say it.
 */
export function nativeUsage(native, model) {
  const records = native && typeof native === "object" ? [native, ...Object.values(native).filter((v) => v && typeof v === "object" && !Array.isArray(v))] : [];
  let cacheWrite1h = 0;
  let cacheWrite5m = 0;
  let hasCacheCreation = false;
  let resolvedModel;
  for (const record of records) {
    const creation = record.cache_creation ?? record.usage?.cache_creation;
    if (creation && typeof creation === "object") {
      if (Number.isFinite(creation.ephemeral_1h_input_tokens) || Number.isFinite(creation.ephemeral_5m_input_tokens)) {
        hasCacheCreation = true;
      }
      const hour = creation.ephemeral_1h_input_tokens;
      const five = creation.ephemeral_5m_input_tokens;
      if (!cacheWrite1h && Number.isFinite(hour) && hour > 0) cacheWrite1h = hour;
      if (!cacheWrite5m && Number.isFinite(five) && five > 0) cacheWrite5m = five;
    }
    const said = [record.responseModel, record.modelId, record.response?.model].find((v) => typeof v === "string" && v);
    resolvedModel ??= said;
  }
  const bare = String(model ?? "").split("/").at(-1);
  return {
    cacheWrite1h,
    ...(cacheWrite5m > 0 && { cacheWrite5m }),
    ...(hasCacheCreation && { hasCacheCreation: true }),
    ...(resolvedModel && resolvedModel !== model && resolvedModel !== bare && { resolvedModel }),
  };
}

/** An engine ask's one decision (OpenCodeSession.openAsk). */
const ALLOWED = "allowed";
const REFUSED = "refused";
const CANCELLED = "cancelled";

const contentText = (content) =>
  (Array.isArray(content) ? content : [])
    .map((part) => (typeof part?.text === "string" ? part.text : part?.type ? "[" + part.type + "]" : ""))
    .filter(Boolean)
    .join("\n");

export class OpenCodeSession extends ProviderSession {
  constructor(provider, spec) {
    super();
    this.provider = provider;
    this.spec = spec;
    this.id = spec.sessionId;
    this.model = { ...spec.model };
    // Botkins' skills: listed in the instructions, read through a tool on the bridge.
    this.skills = skillSupport(spec);
    this.handlers = new Set();
    this.mode = "interactive";
    this.turn = null;
    this.tools = new Map();
    this.shellPollers = new Map();
    this.children = new Set();
    this.todoList = null;
    this.bridgeName = BRIDGE_PREFIX + createHash("sha256").update(spec.sessionId).digest("hex").slice(0, 16);
  }
  on(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  emit(type, data, id, agentId) {
    for (const handler of this.handlers) handler({ type, data, ...(id && { id }), ...(agentId && { agentId }) });
  }
  /** Scrubs secrets from output before it reaches the UI or model (overridden by BotkinsSession). */
  scrubOutput(text) {
    return text;
  }
  /** A turn that hit the model's output limit before it wrote any reply. */
  outOfRoom() {
    return new Error(this.provider.brand + " ran out of room before it could answer.");
  }
  /** Formats a turn failure error (overridden by BotkinsSession for content-filter & error hooks). */
  async formatFailure(raw) {
    return new Error(this.provider.say(raw) || this.provider.brand + " couldn't finish this reply.");
  }
  /** Runs session-start / prompt hooks before sending (overridden by BotkinsSession). */
  async preparePrompt(message) {
    return { message, block: false };
  }
  postInitial(api, sessionId, message) {
    return api.post("/api/session/" + sessionId + "/prompt", this.promptPayload(message, { includeLost: true, includePlan: true }));
  }
  finishExecution(turn) {
    turn.ended = true;
    turn.resolve();
  }
  /** Runs prompt hooks before a mid-turn steer (overridden by BotkinsSession). */
  async prepareSteer(message) {
    return { message, block: false };
  }
  /** The standalone provider closes asks before steering. Botkins keeps the active tool running. */
  async postSteer(api, sessionId, turn, message) {
    this.spec.handlers?.cancelForSteer?.();
    await this.cancelAsks();
    if (this.turn !== turn || this.stopRequested || this.closed) return false;
    await api.post("/api/session/" + sessionId + "/prompt", { ...this.promptPayload(message), delivery: "steer" });
    return true;
  }
  /** Runs stop hooks when a turn completes cleanly (overridden by BotkinsSession for onAgentStop). */
  async afterTurnStop(_turn) {
    return null;
  }
  /** Resolves MCP servers with current tokens (overridden by BotkinsSession to record MCP secrets). */
  async resolveServers() {
    return this.spec.sourcesOnly ? {} : await serversWithTokens(this.spec);
  }
  /**
   * True when an MCP tool is known to be read-only: readOnlyHint and no destructiveHint, as the
   * Botkins legacy harness reads them from tools/list. The engine's asks carry only the call's input, so
   * Botkins lists the server's tools itself for each ask (not under Approve all, which never reads
   * it). Unknown tools, and a server that can't be listed, stay gated.
   */
  async isReadOnlyMcpTool(server, tool, request) {
    const hinted = (ann) => ann?.readOnlyHint === true && ann.destructiveHint !== true;
    if (hinted(request?.metadata?.annotations) || hinted(request?.metadata)) return true;
    if (this.spec.approval === "all") return false;
    const config = this.mcpResolved?.[server];
    if (!config) return false;
    // Listed fresh for each ask (sharing only a listing already on its way), so a tool its server
    // has since made writable is never auto-approved from an old answer.
    const index = (this.mcpToolReadOnly ??= new Map());
    const key = server + "\n" + JSON.stringify(config);
    let listing = index.get(key);
    if (!listing) {
      listing = listReadOnlyTools(server, config);
      index.set(key, listing);
      void listing.finally(() => index.get(key) === listing && index.delete(key));
    }
    return (await listing).has(tool);
  }
  /** Emits accumulated turn usage at most once (including on failed or interrupted turns). */
  emitUsage(turn) {
    if (!turn || turn.usageEmitted) return;
    const { usage } = turn;
    if (!(usage.input || usage.output || usage.cacheRead)) return;
    turn.usageEmitted = true;
    // OpenCode's tokens.input is the uncached input already: it takes the cache out of the providers that count it in.
    this.emit("assistant.usage", usageData({
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      ...(usage.cacheWrite1h > 0 && { cacheWrite1h: usage.cacheWrite1h }),
      ...(usage.cost > 0 && { cost: usage.cost }),
      model: this.model.model,
      ...(turn.resolvedModel && { resolvedModel: turn.resolvedModel }),
      ...(turn.requests?.length && { requests: turn.requests }),
    }));
  }
  /**
   * One step's usage, added to the turn: its tokens, and from the provider's own usage record
   * (the step's `native` metadata) the 1-hour part of the cache writes and the model that really
   * answered, when the provider said them.
   */
  addStepUsage(turn, data, child) {
    const input = data.tokens.input ?? 0;
    const output = (data.tokens.output ?? 0) + (data.tokens.reasoning ?? 0);
    const cacheRead = data.tokens.cache?.read ?? 0;
    const cacheWrite = data.tokens.cache?.write ?? 0;
    const said = nativeUsage(data.native, this.model.model);
    const { resolvedModel } = said;
    // When the provider explicitly sent `cache_creation`, trust its 1h/5m split (including 0 for 1h);
    // otherwise ask the session (which checks tapped gateway headers before falling back).
    const cacheWrite1h = said.hasCacheCreation
      ? Math.min(said.cacheWrite1h, cacheWrite)
      : Math.min(said.cacheWrite1h || this.cacheWrite1h(cacheWrite), cacheWrite);
    const cacheWrite5m = said.cacheWrite5m > 0 ? Math.min(said.cacheWrite5m, cacheWrite) : 0;
    // Each step is one model request, priced on its own (pricing/index.mjs).
    if ((turn.requests ??= []).length < 1000)
      turn.requests.push({
        ...usageData({ input, output, cacheRead, cacheWrite, cacheWrite1h, ...(cacheWrite5m > 0 && { cacheWrite5m }) }),
        model: this.model.model,
        ...(resolvedModel && { resolvedModel }),
        ...(child && { agentId: data.sessionID }),
        at: Date.now(),
      });
    turn.usage.input += input;
    turn.usage.output += output;
    turn.usage.cacheRead += cacheRead;
    turn.usage.cacheWrite += cacheWrite;
    turn.usage.cacheWrite1h = (turn.usage.cacheWrite1h ?? 0) + cacheWrite1h;
    turn.usage.cost += data.cost ?? 0;
    if (resolvedModel && !child) turn.resolvedModel = resolvedModel;
    if (!child) {
      const cache = this.onStepUsage?.(data.tokens, cacheWrite1h);
      this.reportContext(data.tokens, cache);
    }
  }
  /**
   * The 1-hour part of a step's cache writes when the provider's record didn't say it. The engine
   * keeps only the total (it reads Anthropic's cache_creation_input_tokens, not the
   * cache_creation split), so a session that knows every mark it sends is 1h says so (BotkinsSession).
   */
  cacheWrite1h(_cacheWrite) {
    return 0;
  }
  /**
   * An engine permission or form the person is being asked, decided once: by the person's answer,
   * or as CANCELLED by a steer that comes first (cancelAsks), so the model sees the steer instead
   * of a wait. The first `decide` wins and `settled` gives it, so the engine's reply always matches
   * the card's result. `epoch` is the steer count when the request arrived: a request a steer has
   * passed since (a plugin hook still running then) is decided as CANCELLED before it opens a card.
   */
  openAsk(epoch = this.askEpoch ?? 0) {
    const asks = (this.openAsks ??= new Set());
    const settled = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const ask = {
      decided: undefined,
      settled: settled.promise,
      // Resolved by its owner once the engine has its reply (askPermission, form).
      finished: finished.promise,
      finish: finished.resolve,
      get done() {
        return ask.decided !== undefined;
      },
      decide: (value) => {
        if (ask.decided !== undefined) return ask.decided;
        ask.decided = value;
        asks.delete(ask);
        settled.resolve(value);
        return value;
      },
    };
    if (epoch !== (this.askEpoch ?? 0)) ask.decide(CANCELLED);
    else asks.add(ask);
    return ask;
  }
  /**
   * A steer: requests still on their way are voided now, and every open engine permission and
   * form is decided as CANCELLED once the answers already given have landed (their promises run
   * before the next turn of the event loop), so an approval that came first still wins. Resolves
   * when the engine has every reply, so the steer reaches it after them.
   */
  async cancelAsks() {
    this.askEpoch = (this.askEpoch ?? 0) + 1;
    const open = [...(this.openAsks ?? [])];
    if (!open.length) return;
    await new Promise((resolve) => setImmediate(resolve));
    for (const ask of open) ask.decide(CANCELLED);
    await Promise.all(open.map((ask) => ask.finished));
  }
  /** Builds the engine's /prompt request payload. */
  promptPayload(message, { includeLost = false, includePlan = false } = {}) {
    const attachments = message?.attachments ?? [];
    const files = attachments.filter((a) => a.kind !== "directory" && a.path).map((a) => ({ uri: pathToFileURL(a.path).href, name: a.name }));
    const text = (includeLost && this.lost ? this.lost + "\n\n" : "") + (includePlan && this.mode === "plan" ? "Plan mode: do not change any file. Work out a plan, show it, and ask before carrying it out.\n\n" + message.prompt : message.prompt);
    return { text, ...(files.length && { files }) };
  }
  /** Polls a running native shell command's output stream so live output and step.lastActivity stay fresh. */
  startShellPoller(toolCallId, shellId, agentId) {
    if (!toolCallId || !shellId || this.shellPollers.has(toolCallId)) return;
    const intervalMs = this.provider.shellPollMs ?? 1500;
    const state = { shellId, cursor: 0, timer: null, stopped: false, inFlight: false };
    this.shellPollers.set(toolCallId, state);
    const tick = async () => {
      if (state.stopped || state.inFlight || this.closed || !this.turn) return;
      state.inFlight = true;
      try {
        const api = await this.provider.serverIfRunning();
        if (!api || state.stopped || this.closed || !this.turn) return;
        const res = await api.get("/api/shell/" + encodeURIComponent(shellId) + "/output?cursor=" + state.cursor + "&limit=32768", this.location, 10000).catch(() => null);
        const payload = res?.data ?? res;
        if (!payload || state.stopped) return;
        if (typeof payload.cursor === "number" && payload.cursor > state.cursor) state.cursor = payload.cursor;
        if (typeof payload.output === "string" && payload.output.length > 0) {
          this.emit("tool.shell_output", { toolCallId, text: this.scrubOutput(payload.output) }, undefined, agentId);
        }
      } finally {
        state.inFlight = false;
      }
    };
    state.timer = setInterval(() => void tick(), intervalMs);
    state.timer.unref?.();
    void tick();
  }
  stopShellPoller(toolCallId) {
    const state = this.shellPollers.get(toolCallId);
    if (!state) return;
    state.stopped = true;
    clearInterval(state.timer);
    this.shellPollers.delete(toolCallId);
  }
  stopAllShellPollers() {
    for (const id of [...this.shellPollers.keys()]) this.stopShellPoller(id);
  }
  get location() {
    if (this.spec.sourcesOnly) return { directory: this.provider.isolatedDir() };
    return { directory: this.spec.folder };
  }
  /** The active model's context window (or prompt limit), when known. */
  contextLimit() {
    return this.provider.modelLimits?.get(this.model?.model);
  }
  /** Latest measured outgoing-request context breakdown, when the gateway recorded one. */
  contextBreakdown() {
    return this.turn?.contextBreakdown ?? this.lastContextBreakdown ?? null;
  }
  /** Reports one step's context fill for the chat's context window meter. */
  reportContext(tokens, cache) {
    if (!tokens) return;
    const currentTokens = (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);
    if (!(currentTokens > 0)) return;
    const tokenLimit = this.contextLimit();
    const rawBreakdown = this.contextBreakdown();
    const resolved = rawBreakdown ? resolveContextBreakdown({ currentTokens, ...rawBreakdown }) : null;
    this.emit("session.usage_info", {
      currentTokens,
      ...(cache && { cache }),
      ...(tokenLimit > 0 && { tokenLimit }),
      ...(resolved && {
        systemTokens: resolved.system,
        toolDefinitionsTokens: resolved.tools,
        subagentDefinitionsTokens: resolved.subagents,
        conversationTokens: resolved.conversation,
        ...(resolved.toolCount !== undefined && { toolCount: resolved.toolCount }),
        ...(resolved.subagentCount !== undefined && { subagentCount: resolved.subagentCount }),
        ...(resolved.messagesLength !== undefined && { messagesLength: resolved.messagesLength }),
      }),
    });
    if (this.turn) this.turn.reportedContext = true;
  }
  bridgeConfig() {
    // Botkins' own toolCallTimeoutMinutes + cancelTool governs per-tool limits; never cap bridge MCP calls at 15m.
    return { type: "remote", url: this.bridge.url, headers: this.bridge.headers, oauth: false, codemode: false, timeout: { execution: 86_400_000 } };
  }
  modelRef() {
    const [providerID, ...rest] = this.model.model.split("/");
    return { providerID, id: rest.join("/"), ...(this.model.reasoningEffort && { variant: this.model.reasoningEffort }) };
  }
  rules() {
    if (this.spec.sourcesOnly) return [
      { action: "*", resource: "*", effect: "deny" },
      ...(this.bridge ? [{ action: this.bridgeName + "_*", resource: "*", effect: "allow" }] : []),
    ];
    const others = [...(this.provider.mcpConfigs?.get(this.location?.directory ?? "")?.keys() ?? [])];
    return sessionRules(this.spec.approval, { plan: this.mode === "plan", bridge: this.bridge && this.bridgeName, servers: Object.keys(this.spec.mcpServers ?? {}), others });
  }
  /** Creates or finds the OpenCode session on first need: a session that is only opened costs nothing. */
  session() {
    this.starting ??= this.start().catch((error) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }
  /** Drops the engine session this conversation was in, keeping the rest of its record (a saved plan). */
  forgetRef() {
    const { sessions } = this.provider;
    const { ref: _gone, ...rest } = sessions.get(this.spec.sessionId) ?? {};
    if (Object.keys(rest).length) sessions.set(this.spec.sessionId, rest);
    else sessions.delete(this.spec.sessionId);
  }
  async start() {
    const { provider, spec } = this;
    const api = await provider.server();
    const known = provider.sessions.get(spec.sessionId);
    // Servers and the bridge are added to the folder before the session, so its first turn sees their tools.
    // The address stays with the conversation, so OpenCode keeps one connection to it from turn to turn.
    const tools = this.bridgeTools();
    this.bridge = spec.handlers && tools.length ? await provider.bridge.open(tools, spec.temporary ? {} : { key: provider.id + ":" + spec.sessionId }) : null;
    await this.putServers(api, await this.resolveServers());
    const rules = this.rules();
    const wanted = this.modelRef();
    // Only "not found" (404 / missing conversation) means OpenCode no longer has the session. A
    // timeout or a server error is a failure: starting a new session over it would leave the real
    // conversation behind.
    // A record can hold only a saved plan (BotkinsSession.setPlan): with no engine session to resume.
    const { value: info, recovered, lost } = await resumeOrRecover({
      spec,
      hasRef: typeof known?.ref === "string" && !!known.ref,
      isMissing: (error) => error?.status === 404 || missingConversation(error),
      resume: async () => (await api.get("/api/session/" + known.ref)).data,
      onMissing: () => {
        if (!spec.temporary) this.forgetRef();
      },
      create: async () => {
        const agent = await this.agent();
        const { data } = await api.post("/api/session", {
          location: this.location,
          model: wanted,
          ...(agent && { agent }),
          permissions: rules,
          title: "Botkins",
        });
        return data;
      },
    });
    // A conversation OpenCode doesn't hold continues from Botkins' own transcript, told once with the
    // first message: the instructions entry is written on every turn and stays the same.
    this.resumed = !recovered;
    this.lost = recovered && spec.established ? lost : "";
    if (!recovered) {
      await api.patch("/api/session/" + info.id, { permissions: rules });
      if (info.model?.id !== wanted.id || info.model?.providerID !== wanted.providerID || (info.model?.variant ?? "default") !== (wanted.variant ?? "default"))
        await api.post("/api/session/" + info.id + "/model", { model: wanted });
    } else if (!spec.temporary) {
      const prev = provider.sessions.get(spec.sessionId);
      provider.sessions.set(spec.sessionId, { ...(prev && typeof prev === "object" ? prev : {}), ref: info.id });
    }
    this.sessionId = info.id;
    this.appliedModel = structuredClone(wanted);
    this.appliedRules = structuredClone(rules);
    this.appliedAgent = info.agent;
    await this.instruct(api, info);
    provider.attach(this);
    // Another session may have added a server to the folder while this one started: its rules close it now.
    const settled = this.rules();
    if (!isDeepStrictEqual(this.appliedRules, settled)) {
      await api.patch("/api/session/" + info.id, { permissions: settled });
      this.appliedRules = structuredClone(settled);
    }
    return info.id;
  }
  /**
   * Adds the MCP servers and the bridge to the folder; a server the engine refuses is listed as unavailable.
   * Where the engine connects a server apart from adding it (provider.connectsApart), every new
   * server is added first, which waits for nothing, and then all of them connect at once. Added
   * one by one, each waited for the one before it: a slow server held up the bridge and the turn,
   * and a silent one did for the engine's whole 30 seconds. The bridge is waited for; another
   * server gets `mcpWaitMs`, and one that needs longer goes on connecting while the turn starts.
   */
  async putServers(api, servers) {
    const { provider } = this;
    this.mcpResolved = servers;
    const failed = new Set();
    const dir = this.location?.directory ?? "";
    const before = new Set(provider.mcpConfigs.get(dir)?.keys() ?? []);
    const refused = (name) => (error) => {
      failed.add(name);
      console.error(provider.brand + " MCP server " + name + ":", error.message);
    };
    const added = [];
    await Promise.all([
      ...Object.entries(servers).map(([name, server]) => provider.putMcp(api, this.location, name, openCodeServer(server)).then((sent) => sent && added.push(name), refused(name))),
      ...(this.bridge ? [provider.putMcp(api, this.location, this.bridgeName, this.bridgeConfig()).then((sent) => sent && added.push(this.bridgeName))] : []),
    ]);
    const own = [];
    const others = [];
    for (const name of added) {
      const connected = provider.connectMcp(api, this.location, name);
      if (name === this.bridgeName) own.push(connected);
      else others.push(connected.catch(refused(name)));
    }
    if (own.length || others.length) {
      // A wait the person can see: the turn says what it is doing instead of showing nothing.
      const telling = this.sending ? setTimeout(() => this.emit("assistant.intent", { intent: "Connecting tools…" }), MCP_TELL_MS) : undefined;
      telling?.unref?.();
      let giveUp;
      try {
        await Promise.all([
          ...own,
          Promise.race([Promise.all(others), new Promise((resolve) => {
            giveUp = setTimeout(resolve, provider.mcpWaitMs ?? MCP_WAIT_MS);
            giveUp.unref?.();
          })]),
        ]);
      } finally {
        clearTimeout(giveUp);
        clearTimeout(telling);
      }
    }
    this.unavailableServers = failed;
    // A server new to the folder is closed at once to the other sessions there (sessionRules `others`).
    if ([...(provider.mcpConfigs.get(dir)?.keys() ?? [])].some((name) => !before.has(name))) await provider.refreshRules(api, dir, this);
  }
  /** Botkins' own tools and the skill tools, offered on the session's bridge. */
  bridgeTools() {
    return [...(this.spec.tools ?? []), ...this.skills.tools];
  }
  /** The agent a new session runs as. The person's own default agent has a role of its own; a bot brings its own instructions. */
  async agent() {
    return (await this.provider.agents(this.location)).includes("build") ? "build" : undefined;
  }
  /** Gives the session the bot's instructions: OpenCode's instructions entry, written on every turn. */
  async instruct(api, info) {
    const { botId, shellHome, sourcesOnly, sessionId, temporary } = this.spec;
    const bindBot = botId && process.env.BOTKINS_SOCKET;
    const record = !temporary && this.provider.sessions.get(sessionId);
    // A resumed owner's session may need to clear a previous member's overrides, even without a socket.
    if (!sourcesOnly && (bindBot || shellHome || record?.memberHome)) {
      const variables = { ...(bindBot && { BOTKINS_BOT_ID: botId }), ...shellHome };
      // A lost PUT response can still mean the engine applied the member's home.
      if (record && shellHome && !record.memberHome) this.provider.sessions.set(sessionId, { ...record, memberHome: true });
      try {
        await api.put("/api/session/" + info.id + "/environment", { variables });
      } catch (error) {
        if (error.status !== 404 && error.status !== 405) throw error;
        if (record && shellHome && !record.memberHome) this.provider.sessions.set(sessionId, record);
        if (shellHome || record?.memberHome) throw new Error("This harness can't set the chat's home folder. Update it and try again.", { cause: error });
        // Older servers can still run owner commands with an explicit --bot.
        console.warn("OpenCode doesn't support a session environment. Use --bot for Botkins installs.");
      }
      if (record?.memberHome && !shellHome) this.provider.sessions.update(sessionId, current => { delete current.memberHome; });
    }
    await api.put("/api/experimental/session/" + info.id + "/instructions/entries/" + INSTRUCTIONS_KEY, { value: this.spec.instructions + this.skills.instructions + (this.spec.context ?? "") });
  }

  /**
   * Sends one message. There is no time limit: the person stops a turn that runs long, and the
   * turn ends by itself when OpenCode's server stops, its session is gone, or it ended unheard
   * (see alive). `timeoutMs` is for a caller with nobody to stop it, such as a background summary.
   */
  async send(message, timeoutMs, onReady) {
    if (this.turn || this.sending) throw new Error("This conversation is already working.");
    this.sending = true;
    this.stopRequested = false;
    let timer;
    let watching;
    try {
      const api = await this.provider.server();
      if (this.stopRequested || this.closed) return { text: "" };
      this.onHostReady?.();
      let sessionId = await this.session();
      await this.provider.listen();
      // Stop was pressed while OpenCode was still starting: the turn never begins.
      if (this.stopRequested || this.closed) return { text: "" };
      this.onSessionReady?.();
      const prepared = await this.preparePrompt(message);
      if (prepared.block || this.stopRequested || this.closed) return { text: "" };
      const initialMessage = prepared.message;
      // The turn before this one was given up on (it timed out, or its session was closed) before
      // OpenCode said it had ended. It is waited out, so its last events are not taken for this turn's.
      if (this.provider.unsettled.delete(sessionId)) await api.post("/api/experimental/session/" + sessionId + "/wait", undefined, undefined, 20000).catch(() => {});
      const turn = (this.turn = {
        text: [],
        sectionText: "",
        any: false,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        failure: "",
        started: Date.now(),
        posted: false,
        ended: false,
        pendingSteers: 0,
        ...(initialMessage.meter && { meterSpec: initialMessage.meter }),
      });
      const finished = new Promise((resolve, reject) => Object.assign(turn, { resolve, reject }));
      finished.catch(() => {});
      if (timeoutMs > 0) {
        timer = setTimeout(() => turn.reject(Object.assign(new Error(this.provider.brand + " didn't finish in time."), {code:"BOTKINS_TURN_TIMEOUT"})), timeoutMs);
        timer.unref?.();
      }
      watching = turn.quiet = watchQuiet({
        every: this.provider.quietCheckMs,
        probe: () => this.alive(),
        onCheck: this.spec.handlers?.liveCheck,
        onDead: (error) => turn.reject(error),
      });
      try {
        let admitted;
        try {
          admitted = await this.postInitial(api, sessionId, initialMessage);
        } catch (error) {
          if (!(this.reusedWarm && (error?.status === 404 || missingConversation(error)) && this.recoverMissingSession)) throw error;
          sessionId = await this.recoverMissingSession();
          await this.provider.listen();
          if (this.stopRequested || this.closed) {
            turn.ended = true;
            return { text: "" };
          }
          admitted = await this.postInitial(api, sessionId, initialMessage);
        }
        // Cancelled before scheduling: an idle engine will never emit an execution ending.
        if (admitted === null) {
          turn.ended = true;
          return { text: "" };
        }
        // Only an ending that comes after the message was handed over is this turn's.
        turn.posted = true;
        this.lost = "";
        // The message's id is the fork boundary (see OpenCodeProvider.forkSession).
        this.emit("user.message", {}, admitted.data?.id);
        onReady?.(async (next, allowed) => {
          if (this.turn !== turn || turn.ended || this.stopRequested || this.closed) return false;
          const steered = await this.prepareSteer(next);
          if (steered.block || this.turn !== turn || turn.ended || this.stopRequested || this.closed || (allowed && !allowed())) return false;
          // Reserved before waiting on the cards' replies, so the turn can't end in that gap
          // without this steer; rechecked before it goes out. A steer that doesn't go out lets
          // an ending the engine already sent through.
          turn.pendingSteers = (turn.pendingSteers ?? 0) + 1;
          const releaseSteer = () => {
            turn.pendingSteers = Math.max(0, (turn.pendingSteers ?? 1) - 1);
            if (!turn.pendingSteers && turn.endedWhileSteering && !turn.ended) {
              turn.stopReason = "end_turn";
              this.finishExecution(turn);
            }
          };
          try {
            if (!await this.postSteer(api, sessionId, turn, steered.message)) {
              releaseSteer();
              return false;
            }
            // The engine takes the steer and goes on: an ending it sent before is not this turn's end.
            turn.endedWhileSteering = false;
            return true;
          } catch (error) {
            releaseSteer();
            throw error;
          }
        });
        if (this.stopRequested) this.interrupt();
        await finished;
        while (!this.stopRequested && !this.closed && turn.stopReason !== "interrupted") {
          const cont = await this.afterTurnStop(turn);
          if (!cont || this.stopRequested || this.closed) break;
          turn.ended = false;
          turn.text = [];
          turn.any = false;
          turn.sectionText = "";
          turn.finish = null;
          turn.stopReason = null;
          const nextFinished = new Promise((resolve, reject) => Object.assign(turn, { resolve, reject }));
          nextFinished.catch(() => {});
          await api.post("/api/session/" + sessionId + "/prompt", { text: cont });
          if (this.stopRequested) this.interrupt();
          await nextFinished;
        }
      } catch (error) {
        // Timed out or failed on this side: OpenCode must not go on with a turn nobody is waiting for.
        if (!turn.ended) {
          this.provider.unsettled.add(sessionId);
          await this.interrupt();
        }
        this.emitUsage(turn);
        if (error?._formatted || error?.code === "BOTKINS_TURN_TIMEOUT" || error?.code === "BOTKINS_PROVIDER_EXIT" || error?.code === "BOTKINS_SESSION_LOST") throw error;
        throw await this.formatFailure(error?.message || turn.failure);
      }
      const text = this.scrubOutput(turn.text.map((t) => t.trim()).filter(Boolean).join("\n\n"));
      this.emitUsage(turn);
      if (!text && !this.stopRequested && turn.finish === "length") throw this.outOfRoom();
      const stopReason = turn.stopReason === "interrupted" ? turn.stopReason : turn.finish;
      return this.textReply(message, text, stopReason);
    } finally {
      clearTimeout(timer);
      watching?.stop();
      this.stopAllShellPollers();
      this.emitUsage(this.turn);
      this.turn = null;
      this.sending = false;
    }
  }
  /**
   * What a quiet spell asks of OpenCode. Rejects only when the turn can't go on: the server
   * stopped, or it no longer holds the session. A turn that ended without its events reaching us
   * is finished from what OpenCode stored (resync). A check that fails or gets no answer is no news.
   */
  async alive() {
    if (!(await this.provider.serverIfRunning?.())) throw Object.assign(new Error(this.provider.brand + " stopped."), { code: "BOTKINS_PROVIDER_EXIT" });
    return this.resync({ strict: true });
  }
  async idleMessages(api, _turn, _info) {
    return api.get("/api/session/" + this.sessionId + "/message?order=desc&limit=20&type=assistant", undefined, 15000).then((r) => r.data ?? [], () => []);
  }
  /**
   * Looks at the session after the event stream was lost and found again: a turn that ended
   * meanwhile is finished from what OpenCode has stored, so it doesn't wait for an event that
   * already went by. `strict` (a quiet spell's check) also says when OpenCode no longer has the session.
   * An idle time alone is not an ending: a steer's own interruption leaves one, and the session goes
   * on at once. OpenCode keeps that time while the session is busy again, with a later `time.busy`.
   */
  async resync({ strict = false } = {}) {
    const turn = this.turn;
    const shellRevision = turn?.shellRevision;
    const api = this.provider.serverIfRunning && (await this.provider.serverIfRunning());
    if (!turn || !api || !this.sessionId) return;
    const info = await api.get("/api/session/" + this.sessionId, undefined, 15000).then((r) => r.data, (error) => {
      if (strict && error.status === 404) throw Object.assign(new Error(this.provider.brand + " no longer has this conversation."), { code: "BOTKINS_SESSION_LOST" });
      return null;
    });
    if (this.turn !== turn || !turn.posted) return;
    if (turn.shellRevision !== shellRevision || turn.ended || turn.pendingSteers) return true;
    if (!info?.time?.idle || info.time.idle < turn.started || info.time.busy >= info.time.idle) return info?.id === this.sessionId;
    if (info.outcome === "failed") {
      turn.ended = true;
      void this.formatFailure(turn.failure).then((err) => turn.reject(Object.assign(err, { _formatted: true })));
      return;
    }
    const messages = await this.idleMessages(api, turn, info);
    if (!messages || this.turn !== turn || turn.ended || turn.pendingSteers || turn.shellRevision !== shellRevision) return true;
    const latest = messages.find((m) => (m.time?.created ?? 0) >= turn.started - 1000);
    // An OpenCode that doesn't say when it was last busy still shows the tool it is running.
    if (latest?.content?.some((part) => part.type === "tool" && part.state?.status === "running")) return true;
    const text = (latest?.content ?? []).filter((part) => part.type === "text" && part.text).map((part) => part.text);
    if (text.length) turn.text = text;
    if (!turn.reportedContext && latest?.tokens) this.reportContext(latest.tokens);
    this.finishExecution(turn);
  }
  /** One event from OpenCode's stream for this session, or for a helper session it started. */
  received(event) {
    const { type, data } = event;
    this.turn?.quiet?.touch();
    const child = data.sessionID !== this.sessionId;
    // A helper asks the person through the session that started it.
    if (type === "permission.asked") return void this.permission(data);
    if (type === "form.created") return void this.form(data.form ?? data);
    const turn = this.turn;
    const agentId = child ? data.sessionID : undefined;
    // OpenCode compacted the session: the workspace begins the next turn from the current prompt (desktop/session-prompts.mjs).
    if (!child && /^session\.compact(?:ed|ion\.(?:ended|completed?))$/.test(type)) this.emit("session.compaction_complete", {});
    if (!child && type === "session.compaction.started") this.emit("session.compaction_start", {});
    switch (type) {
      case "session.inbox.delivered":
        if (!child && turn && turn.pendingSteers > 0) turn.pendingSteers--;
        if (!child) this.steerDelivered?.();
        return;
      case "session.status":
        if (!child && data?.status?.type === "retry") {
          const msg = this.provider.say(data.status.message);
          this.emit("assistant.intent", { intent: msg ? "Retrying: " + msg : "Retrying…" });
        }
        return;
      case "session.text.started":
        if (turn && !child) turn.sectionText = "";
        if (turn && !child && turn.any) this.emit("assistant.message_delta", { deltaContent: "\n\n" });
        return;
      case "session.text.delta":
        if (turn && !child && data.delta) {
          turn.sectionText += data.delta;
          turn.any = true;
        }
        if (data.delta) this.emit("assistant.message_delta", { deltaContent: data.delta }, undefined, agentId);
        return;
      case "session.text.ended":
        if (turn && !child) {
          const suffix = missingText(turn.sectionText, data.text);
          turn.sectionText = "";
          if (!data.text) return;
          turn.text.push(data.text);
          if (suffix) this.emit("assistant.message_delta", { deltaContent: suffix });
          turn.any = true;
        }
        return;
      case "session.reasoning.delta":
        if (data.delta) this.emit("assistant.reasoning_delta", { reasoningId: data.assistantMessageID + ":" + data.ordinal, deltaContent: data.delta }, undefined, agentId);
        return;
      case "session.reasoning.ended":
        this.emit("assistant.reasoning", { reasoningId: data.assistantMessageID + ":" + data.ordinal, content: data.text }, undefined, agentId);
        return;
      case "session.tool.input.started":
        this.tools.set(data.id, { name: data.name, started: false });
        return;
      case "session.tool.called": {
        const tool = this.tools.get(data.id) ?? { name: data.name ?? "tool" };
        this.tools.set(data.id, tool);
        if (tool.started) return;
        tool.started = true;
        const [name, server] = this.toolName(tool.name);
        this.emit("tool.execution_start", { toolCallId: data.id, toolName: name, arguments: data.input ?? {}, ...(server && { mcpServerName: server, mcpToolName: name }) }, undefined, agentId);
        if (!child && tool.name === "task") this.emit("subagent.started", {
          toolCallId:data.id, agentName:data.input?.subagent_type, agentDescription:data.input?.description, prompt:data.input?.prompt,
        });
        return;
      }
      case "session.tool.progress": {
        if (!data?.id) return;
        const tool = this.tools.get(data.id) ?? { name: data.name ?? "tool", started: true };
        this.tools.set(data.id, tool);
        const meta = data.metadata ?? {};
        const shellId = typeof meta.shellID === "string" && meta.shellID ? meta.shellID : null;
        if (shellId && tool.shellId !== shellId && !tool.done) {
          tool.shellId = shellId;
          this.emit("task.changed", { toolCallId: data.id });
          this.startShellPoller(data.id, shellId, agentId);
        }
        const progressMessage = typeof meta.message === "string" && meta.message ? meta.message : typeof meta.status === "string" && meta.status ? meta.status : undefined;
        this.emit("tool.execution_progress", { toolCallId: data.id, ...(progressMessage && { progressMessage }) }, undefined, agentId);
        return;
      }
      case "session.tool.success": {
        const tool = this.tools.get(data.id);
        if (tool) {
          tool.done = true;
          this.stopShellPoller(data.id);
          if (tool.shellId) this.emit("task.changed", { toolCallId: data.id });
        }
        const text = this.scrubOutput(contentText(data.content));
        if (tool?.name === "todowrite" && Array.isArray(data.metadata?.todos) && !child) {
          this.todoList = data.metadata.todos.map((t, i) => ({ id: String(t.id ?? i + 1), title: t.content, status: t.status }));
          this.emit("session.todos_changed", {});
        }
        if (!child && tool?.name === "task") {
          const instanceId = data.metadata?.sessionId ?? data.metadata?.sessionID;
          if (instanceId) this.emit("subagent.started", { toolCallId:data.id, instanceId });
          this.emit("subagent.completed", { toolCallId:data.id, result:text });
        }
        this.emit("tool.execution_complete", { toolCallId: data.id, success: true, ...(text && { result: { content: text } }) }, undefined, agentId);
        return;
      }
      case "session.tool.failed": {
        const tool = this.tools.get(data.id);
        if (tool) {
          tool.done = true;
          this.stopShellPoller(data.id);
          if (tool.shellId) this.emit("task.changed", { toolCallId: data.id });
        }
        const rawErr = data.error?.message ?? (typeof data.error === "string" ? data.error : "Failed");
        const message = this.scrubOutput(rawErr);
        if (!child && tool?.name === "task") this.emit("subagent.failed", {toolCallId:data.id, error:message});
        this.emit("tool.execution_complete", { toolCallId: data.id, success: false, error: { message } }, undefined, agentId);
        return;
      }
      case "session.step.ended":
        if (turn && !child && (data.finish || data.rawFinish)) turn.finish = data.finish ?? data.rawFinish;
        if (turn && data.tokens) this.addStepUsage(turn, data, child);
        return;
      case "session.step.failed":
        if (turn && data.tokens) this.addStepUsage(turn, data, child);
        if (child || !turn) return;
        turn.failure = data.error?.message ?? data.message ?? turn.failure;
        return;
      case "session.execution.failed":
        if (child || !turn) return;
        turn.failure = data.error?.message ?? data.message ?? turn.failure;
        turn.stopReason = "error";
        if (turn.posted) {
          turn.ended = true;
          // The engine continues a reply cut off at its output limit twice, then fails it as
          // "output-limit": with no reply that is the same "ran out of room" as a length stop.
          const outOfRoom = data.error?.type === "output-limit" && !turn.text.some((t) => t.trim());
          const failed = outOfRoom ? Promise.resolve(this.outOfRoom()) : this.formatFailure(turn.failure);
          void failed.then((err) => turn.reject(Object.assign(err, { _formatted: true })));
        }
        return;
      case "session.execution.succeeded":
      case "session.execution.interrupted":
        if (child || !turn?.posted) return;
        if (type === "session.execution.succeeded" && (turn.pendingSteers ?? 0) > 0) {
          turn.endedWhileSteering = true;
          return;
        }
        turn.stopReason = type === "session.execution.interrupted" ? "interrupted" : "end_turn";
        this.finishExecution(turn);
        return;
    }
  }
  /** A tool's name as the person should read it: [name, MCP server or undefined]. Botkins' own tools lose the bridge's name. */
  toolName(raw) {
    const name = String(raw ?? "tool");
    if (name.startsWith(this.bridgeName + "_")) return [name.slice(this.bridgeName.length + 1)];
    // The longest server name that begins the action (git_hub before git).
    const server = Object.keys(this.spec.mcpServers ?? {}).filter((s) => name.startsWith(s + "_")).sort((a, b) => b.length - a.length)[0];
    return server ? [name.slice(server.length + 1), server] : [name];
  }
  /** Answers one engine permission request: "once" or "reject", with an optional message for the model. */
  permissionReply(api, request) {
    return (decision, message) => api?.post("/api/session/" + request.sessionID + "/permission/" + request.id + "/reply", { decision, ...(message && { message }) }).catch(() => {});
  }
  /**
   * Asks the person through Botkins and replies once, with the ask's one decision: a steer that
   * comes first refuses it (cancelAsks). `epoch` is the steer count when the request arrived.
   */
  async askPermission(reply, card, epoch) {
    const ask = this.openAsk(epoch);
    // A request a steer already passed opens no card.
    if (!ask.done) {
      const answered = Promise.resolve()
        .then(() => this.spec.handlers.permission(card))
        .then((answer) => ask.decide(answer?.allow === true ? ALLOWED : REFUSED), () => ask.decide(REFUSED));
      await Promise.race([answered, ask.settled]);
    }
    try {
      await reply(ask.decided === ALLOWED ? "once" : "reject");
    } finally {
      ask.finish();
    }
  }
  async permission(request, epoch = this.askEpoch ?? 0) {
    const api = await this.provider.serverIfRunning();
    if (!api) return;
    const reply = this.permissionReply(api, request);
    const handlers = this.spec.handlers;
    if (!handlers || !this.turn) return reply("reject");
    const resources = (request.resources ?? []).filter((r) => r && r !== "*");
    const [tool, server] = this.toolName(request.action);
    const shell = request.action === "shell";
    const edit = request.action === "edit";
    const read = request.action === "read" || request.action === "grep" || request.action === "glob" || request.action === "list";
    const mcpReadOnly = Boolean(server) && (await this.isReadOnlyMcpTool(server, tool, request));
    await this.askPermission(reply, {
        kind: shell ? "shell" : edit ? "write" : server ? "mcp" : (request.action === "external_directory" || read) ? "read" : "custom-tool",
        toolName: tool,
        title: request.message || (shell ? "Run this command?" : edit ? "Change this file?" : read ? "Read " + (resources[0] ?? tool) + "?" : "Allow " + tool + "?"),
        label: shell ? "Shell command" : edit ? (resources[0] ?? "File change") : server ? server + " / " + tool : read ? (resources[0] ?? tool) : tool,
        preview: String(request.metadata?.command ?? request.metadata?.diff ?? resources.join("\n")),
        detail: displayValue(request, Infinity),
        remember: resources.length ? [shell ? "this exact command" : edit ? "writes to this path" : server ? "MCP tool " + server + "/" + tool : read ? "reads of this path" : "this request", request.action, ...resources] : null,
        readOnly: read || mcpReadOnly,
        sandboxEscape: request.action === "external_directory",
        managed: false,
    }, epoch);
  }
  /**
   * A question from the model: each field is asked in turn, then the answers go back together.
   * The form is decided once (openAsk): answered, or dismissed by a steer or a failed answer, and
   * a dismissed form, or an answer the engine wouldn't take, is closed so the engine never waits on it.
   */
  async form(form) {
    const epoch = this.askEpoch ?? 0;
    const ask = this.openAsk(epoch);
    const api = await this.provider.serverIfRunning();
    if (!api) return ask.finish();
    const path = "/api/session/" + form.sessionID + "/form/" + form.id;
    const handlers = this.spec.handlers;
    const dismiss = () => api.delete(path).catch(() => {});
    if (!handlers || !this.turn) ask.decide(CANCELLED);
    // The one decision's engine side, whoever made it (this form or a steer): an answer the engine
    // wouldn't take leaves it waiting, so it is closed like a dismissed form.
    void ask.settled
      .then((decided) => (decided === ALLOWED ? api.post(path + "/reply", { answer: ask.answer }).catch(dismiss) : dismiss()))
      .finally(ask.finish);
    if (ask.done) return;
    try {
      const answer = {};
      for (const field of form.fields ?? []) {
        if (ask.done) return;
        // A steer since the form came in closes it, even between two of its questions.
        if (epoch !== (this.askEpoch ?? 0)) return void ask.decide(CANCELLED);
        if (field.hidden) {
          if (field.default !== undefined) answer[field.key] = field.default;
          continue;
        }
        const options = (field.options ?? []).map((o) => (typeof o === "string" ? { value: o, label: o } : o));
        const reply = await handlers.question({
          question: [form.title, field.title ?? field.label ?? field.key].filter(Boolean).join(": "),
          choices: options.map((o) => o.label ?? o.value),
          allowFreeform: !options.length || field.custom !== false,
        });
        const picked = options.find((o) => (o.label ?? o.value) === reply.answer);
        const value = picked ? picked.value : reply.answer;
        answer[field.key] = field.type === "multiselect" ? [value] : field.type === "boolean" ? /^(y|yes|true)$/i.test(String(value)) : field.type === "number" || field.type === "integer" ? Number(value) : value;
      }
      if (!ask.done) ask.answer = answer;
      ask.decide(ALLOWED);
    } catch {
      ask.decide(CANCELLED);
    }
    await ask.finished;
  }

  /** Asks OpenCode to stop this session's turn. Never starts the server. */
  async interrupt() {
    const api = await this.provider.serverIfRunning();
    if (!api || !this.sessionId) return;
    // Once per turn: Stop, a timeout and a close can all ask for the same thing.
    if (this.turn) {
      if (this.turn.interrupted) return;
      this.turn.interrupted = true;
    }
    await api.post("/api/session/" + this.sessionId + "/interrupt", undefined, undefined, 10000).catch(() => {});
  }
  async abort() {
    // Remembered too, for a Stop that arrives while OpenCode is still starting (see send).
    this.stopRequested = true;
    this.stopAllShellPollers();
    this.onAbort?.();
    if (this.turn) await this.interrupt();
  }
  canStopHelper(id) {
    const tool = this.tools.get(id);
    return Boolean(this.turn && tool?.shellId && !tool.done && !tool.cancelled);
  }
  async stopHelper(id) {
    const ok = await this.cancelTool(id, "Stopped by the user.");
    if (!ok) throw new Error("That command is no longer running.");
  }
  /** Ends one running native shell call via DELETE /api/shell/{id} so only that call fails and the turn continues. */
  async cancelTool(id, _reason) {
    const tool = this.tools.get(id);
    if (!this.turn || !tool?.shellId || tool.done) return false;
    const api = await this.provider.serverIfRunning();
    if (!api) return false;
    tool.cancelled = true;
    this.stopShellPoller(id);
    try {
      await api.delete("/api/shell/" + encodeURIComponent(tool.shellId), this.location);
      return true;
    } catch {
      return false;
    }
  }
  async close({ keepBridge = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    this.stopAllShellPollers();
    this.handlers.clear();
    // A turn nobody waits for any more is not left running.
    if (this.turn) {
      await this.interrupt();
      this.turn?.reject(new Error("The conversation was closed."));
    }
    this.provider.detach(this);
    if (!keepBridge) this.bridge?.close();
    // Nothing here starts the server again: at shutdown it would outlive the app.
    const api = await this.provider.serverIfRunning();
    if (!api) return;
    // The bridge leaves the folder with the session, so other sessions there never list it.
    if (!keepBridge && this.bridge) await this.provider.deleteMcp(api, this.location, this.bridgeName);
    // A session made only to look (a server test) is not left in OpenCode's list.
    if (this.spec.temporary && this.sessionId) await api.delete("/api/session/" + this.sessionId).catch(() => {});
  }
  async currentModel() {
    return { model: this.model.model, reasoningEffort: this.model.reasoningEffort };
  }
  async switchModel(selection) {
    this.model = { ...selection };
    if (!this.sessionId || this.needsSync) return;
    const wanted = this.modelRef();
    await (await this.provider.server()).post("/api/session/" + this.sessionId + "/model", { model: wanted });
    this.appliedModel = structuredClone(wanted);
  }
  async setMode(mode) {
    const next = mode === "plan" ? "plan" : "interactive";
    if (next === this.mode) return true;
    this.mode = next;
    if (this.sessionId && !this.needsSync) {
      const rules = this.rules();
      await (await this.provider.server()).patch("/api/session/" + this.sessionId, { permissions: rules });
      this.appliedRules = structuredClone(rules);
    }
    return true;
  }
  /** OpenCode answers from the conversation's context without adding to it. */
  async sideQuestion(question) {
    const sessionId = await this.session();
    const { data } = await (await this.provider.server()).post("/api/session/" + sessionId + "/generate", { prompt: question }, undefined, 180000);
    if (!data?.text?.trim()) throw new Error(this.provider.brand + " returned an empty side answer.");
    return data.text.trim();
  }
  async compact() {
    const sessionId = await this.session();
    const api = await this.provider.server();
    await api.post("/api/session/" + sessionId + "/compact", {});
    await api.post("/api/experimental/session/" + sessionId + "/wait", undefined, undefined, 300000).catch(() => {});
  }
  async todos() {
    return this.todoList ? { rows: this.todoList, dependencies: [] } : null;
  }
  /**
   * One MCP server's tools this session knows: the engine's server list says no tool names, so
   * these are the ones its steps have named (tool.input.started / tool.called), by their own names.
   */
  seenMcpTools(server) {
    const out = new Map();
    for (const { name } of this.tools.values()) {
      const [tool, from] = this.toolName(name);
      if (from === server && !out.has(tool)) out.set(tool, { name: tool, description: "" });
    }
    return [...out.values()];
  }
  /**
   * One MCP server's tools for the '/' menu: its own tools/list, through Botkins' MCP client (the
   * engine's server list names none), as on the Botkins legacy harness. Kept for the session while the
   * server's config stays the same; the tools its steps have named when it can't be listed.
   */
  async mcpTools(server) {
    const config = this.mcpResolved?.[server];
    if (!config) return this.seenMcpTools(server);
    const cache = (this.mcpToolLists ??= new Map());
    const key = JSON.stringify(config);
    let entry = cache.get(server);
    // A failed listing is tried again only after a minute, so a slow server doesn't hold every menu.
    if (entry?.key !== key || (entry.failedAt && Date.now() - entry.failedAt > MCP_LIST_RETRY_MS)) {
      entry = { key, listing: listMcpTools(server, config) };
      cache.set(server, entry);
    }
    const tools = await entry.listing;
    if (!tools) {
      entry.failedAt ??= Date.now();
      return this.seenMcpTools(server);
    }
    return tools.filter((tool) => tool?.name).map((tool) => ({ name: tool.name, description: tool.description ?? "" }));
  }
  /**
   * The '/' menu. `tools: false` (a typed command's lookup) lists servers' tools only as already
   * seen, so resolving a message never waits on a server.
   */
  async inventory({ tools: listTools = true } = {}) {
    // A server the engine refused when it was added, or one Botkins couldn't set up for the session
    // (spec.unavailable), is listed as unavailable, as on the Botkins legacy harness.
    const unavailable = [...new Set([...(this.spec.unavailable ?? []), ...(this.unavailableServers ?? [])])];
    const wanted = Object.keys(this.spec.mcpServers ?? {}).filter((name) => !unavailable.includes(name));
    let servers = wanted.map((name) => ({ name, status: "not started", tools: this.seenMcpTools(name) }));
    // Only a session that is running (or a test of one server) connects its servers.
    if (wanted.length && (this.sessionId || this.spec.temporary)) {
      await this.session();
      const api = await this.provider.server();
      const read = async () => (await api.get("/api/mcp", this.location)).data ?? [];
      let list = await read();
      for (let tries = 0; tries < 30 && list.some((s) => wanted.includes(s.name) && s.status?.status === "pending"); tries++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        list = await read();
      }
      servers = await Promise.all(
        wanted.map(async (name) => {
          const status = list.find((s) => s.name === name)?.status?.status;
          const tools = status === "connected" && listTools ? await this.mcpTools(name) : this.seenMcpTools(name);
          return { name, status: status === "needs_auth" ? "needs-auth" : (status ?? "failed"), tools };
        }),
      );
    }
    for (const name of unavailable) servers.push({ name, status: "unavailable", tools: [] });
    return buildInventory({ name: this.provider.name, tools: this.spec.tools, servers, native: skillChoices(this.skills.list), compact: true });
  }
  resolvePrompt(prompt, run, chat, host) {
    return resolvePrompt(this, prompt, run, chat, host);
  }
}

/** A small client for the OpenCode server's HTTP API. `location` is sent the way the API reads it. */
export function client(base, password, { brand = "OpenCode", say = (text) => text, fetcher = fetch } = {}) {
  const headers = { authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") };
  const call = async (method, path, body, location, timeoutMs = 60000) => {
    const url = new URL(base + path);
    if (location?.directory) url.searchParams.set("location[directory]", location.directory);
    const response = await fetcher(url, {
      method,
      headers: { ...headers, ...(body !== undefined && { "content-type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await responseText(response);
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) throw Object.assign(new Error(say(data?.message) || brand + " answered " + response.status + "."), { status: response.status, tag: data?._tag });
    return data;
  };
  // A server that has just started answers "not ready yet" while a folder's plugins load. Reads wait for it.
  const patient = async (path, location, timeoutMs = 60000) => {
    const deadline = Date.now() + timeoutMs;
    for (let wait = 1000; ; wait = Math.min(wait * 2, 8000)) {
      try {
        return await call("GET", path, undefined, location, Math.max(5000, deadline - Date.now()));
      } catch (error) {
        const starting = error.status === 503 || error.tag === "ServiceUnavailableError" || /did not finish activating/i.test(error.message);
        if (!starting || Date.now() + wait > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  };
  return {
    base,
    headers,
    get: patient,
    post: (path, body, location, timeoutMs) => call("POST", path, body, location, timeoutMs),
    put: (path, body, location) => call("PUT", path, body, location),
    patch: (path, body, location) => call("PATCH", path, body, location),
    delete: (path, location) => call("DELETE", path, undefined, location),
  };
}

const OPENCODE_INSTALL = {
  url: "https://opencode.ai",
  command: "curl -fsSL https://opencode.ai/install | bash",
  npmPackage: "opencode-ai",
  channel: { kind: "github-release", repo: "anomalyco/opencode" },
};

export class OpenCodeProvider extends ModelProvider {
  id = "opencode";
  name = "OpenCode";
  /** How errors and timeouts name the program. A provider that runs the program under another name changes it. */
  brand = "OpenCode";
  // The person adds OpenCode themselves: it starts a server of its own, and its list of models can be long.
  defaultEnabled = false;
  description = "Any model you connect in OpenCode: its own free and paid models, API keys and other plans.";
  /**
   * Whether an MCP server is added switched off and connected with a call of its own (putMcp,
   * connectMcp), so several connect at once. The person's own OpenCode can be any version, so it
   * keeps the one call every version has; the Botkins harness's pinned engine has both (BotkinsEngine).
   */
  connectsApart = false;
  /**
   * @param options.dataDir  Where the session records are kept. Omit to keep them in memory.
   * @param options.bridge   The tool bridge Botkins' tools are offered through.
   * @param options.binary   A path to the OpenCode CLI, instead of looking for `opencode`.
   * @param options.connect  For tests: async () => ({ url, password }) of a server that is already running.
   * @param options.pollMs   How often a sign-in that is waiting for the browser is asked about.
   * @param options.quietCheckMs  How long a turn is quiet before OpenCode is asked whether it still has the session.
   * @param options.serverIdleMs  How long the server stays up with nothing using it; 0 keeps it up
   *                              until it is switched off (the Botkins harness runs its own lifecycle).
   * @param options.listingFreshMs  How long a kept listing answers for a stopped server.
   */
  constructor({ dataDir, bridge, binary, connect, pollMs = 1500, quietCheckMs = QUIET_CHECK_MS, shellPollMs = 1500, serverIdleMs = SERVER_IDLE_MS, listingFreshMs = LISTING_FRESH_MS } = {}) {
    super();
    if (typeof dataDir !== "string" || !dataDir) throw new Error("OpenCode needs a dataDir: Botkins keeps harness data only in its data folder, never in the temporary folder.");
    Object.assign(this, { dataDir, bridge, binary, connect, pollMs, quietCheckMs, shellPollMs, serverIdleMs, listingFreshMs });
    this.cliResolver = new ProviderCli({ command: "opencode", dataDir, npmPackage: OPENCODE_INSTALL.npmPackage, override: () => this.binary });
    // Requests to the server that haven't answered yet, and the timer that stops an idle server.
    this.inflight = 0;
    this.serverIdleTimer = null;
    // The last status and models OpenCode gave (listing.json), read on first use.
    this.listingCache = undefined;
    this.sessions = new SessionStore(join(dataDir, "sessions.json"));
    this.open = new Map();
    this.modelLimits = new Map();
    // MCP configs already registered on the running server, keyed by directory -> Map(name -> config).
    this.mcpConfigs = new Map();
    // OpenCode sessions whose last turn was given up on before OpenCode said it had ended.
    this.unsettled = new Set();
    this.attempts = new Map();
    this.running = null;
    this.stream = null;
    this.spawnedBinary = null;
  }
  isBusy() {
    return [...this.open.values()].some((session) => session.turn || session.sending);
  }
  cliInfo() {
    return {
      command: "opencode",
      install: OPENCODE_INSTALL,
      binary: async () => this.spawnedBinary || (this.binary ? this.binary : this.connect ? null : await this.locate()),
    };
  }
  /** One empty isolated folder reused by sources-only turns so ephemeral checks don't register unique dirs. */
  isolatedDir() {
    const dir = join(this.dataDir, "server");
    if (!this._isolatedReady) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      this._isolatedReady = true;
    }
    return dir;
  }
  /**
   * Sends an MCP PUT only when this directory's registered config differs on the running server.
   * True when it was sent. With `connectsApart` the server is added switched off, so the PUT waits
   * for no connection, and connectMcp connects it.
   */
  async putMcp(api, location, name, config) {
    const dir = location?.directory ?? "";
    const existing = this.mcpConfigs.get(dir);
    if (existing && isDeepStrictEqual(existing.get(name), config)) return false;
    await api.put("/api/experimental/mcp/" + encodeURIComponent(name), { config: this.connectsApart ? { ...config, disabled: true } : config }, location);
    let entries = this.mcpConfigs.get(dir);
    if (!entries) this.mcpConfigs.set(dir, (entries = new Map()));
    entries.set(name, structuredClone(config));
    return true;
  }
  /**
   * Connects a server putMcp added (nothing to do where adding one connects it). Resolves when the
   * engine has connected it or given up on it; a server it gave up on has no tools, as before.
   * When the call itself fails the server is forgotten here, so the next turn adds it again.
   */
  async connectMcp(api, location, name) {
    if (!this.connectsApart) return;
    try {
      await api.post("/api/experimental/mcp/" + encodeURIComponent(name) + "/connect", undefined, location, MCP_CONNECT_MS);
    } catch (error) {
      this.mcpConfigs.get(location?.directory ?? "")?.delete(name);
      throw error;
    }
  }
  async deleteMcp(api, location, name) {
    const dir = location?.directory ?? "";
    this.mcpConfigs.get(dir)?.delete(name);
    await api.delete("/api/experimental/mcp/" + encodeURIComponent(name), location).catch(() => {});
  }
  onServerExit() {
    this.mcpConfigs.clear();
    this.spawnedBinary = null;
  }
  locate() {
    return this.cliResolver.locate();
  }
  /** A message from the program, as the person reads it. */
  say(text) {
    return text;
  }
  /** What the person reads when the program isn't on this computer. */
  missingMessage() {
    return "OpenCode isn't installed. Install it from https://opencode.ai and try again.";
  }
  /** The folder the server starts in, and its environment. */
  async serverEnv({ password }) {
    const home = join(this.dataDir, "server");
    mkdirSync(home, { recursive: true });
    const env = providerEnvironment(this.compute, await this.cliResolver.environment({ OPENCODE_SERVER_PASSWORD: password }));
    // The native adapter uses build. Override its preset only in the child
    // server. The bot's private instructions still go to its session alone.
    let config;
    try { config = JSON.parse(env.OPENCODE_CONFIG_CONTENT || "{}"); }
    catch { return { cwd: home, env }; } // Let OpenCode handle non-JSON config.
    if (!config || typeof config !== "object" || Array.isArray(config) ||
        (config.agents != null && (typeof config.agents !== "object" || Array.isArray(config.agents)))) return { cwd: home, env };
    config.agents ??= {};
    config.agents.build = { ...config.agents.build, system: sdkPrompt() };
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
    return { cwd: home, env };
  }
  /** Builds the API client for a server address. */
  client(base, password) {
    return client(base, password, { brand: this.brand, say: (text) => this.say(text) });
  }
  /** The API client of the running server. The server starts on first use and again after it stops. */
  server() {
    this.running ??= this.start().catch((error) => {
      this.running = null;
      throw error;
    });
    this.touch();
    return this.running;
  }
  /** The API client when the server is running (or starting), else null. Unlike server(), it starts nothing. */
  serverIfRunning() {
    if (!this.running) return Promise.resolve(null);
    this.touch();
    return this.running.catch(() => null);
  }
  /**
   * The client with each request counted while it is out, so an idle stop never cuts one off.
   * Unchanged when the server has no idle stop.
   */
  tracked(api) {
    if (!(this.serverIdleMs > 0)) return api;
    const counted = (call) => async (...args) => {
      this.inflight++;
      try {
        return await call(...args);
      } finally {
        this.inflight--;
        this.touch();
      }
    };
    return { ...api, get: counted(api.get), post: counted(api.post), put: counted(api.put), patch: counted(api.patch), delete: counted(api.delete) };
  }
  /** Starts the idle countdown again: the server was just used. */
  touch() {
    if (!(this.serverIdleMs > 0) || !this.running) return;
    clearTimeout(this.serverIdleTimer);
    this.serverIdleTimer = setTimeout(() => this.idleCheck(), this.serverIdleMs);
    this.serverIdleTimer.unref?.();
  }
  /** Stops a server nothing has used for serverIdleMs: no open session, request in flight or sign-in. */
  idleCheck() {
    this.serverIdleTimer = null;
    if (!this.running) return;
    if (this.open.size || this.inflight > 0 || this.attempts.size) return this.touch();
    console.log(this.brand + ": stopping its idle server; it starts again when a chat or a refresh needs it.");
    void this.stop().catch(() => {});
  }
  async start() {
    if (this.connect) {
      const { url, password } = await this.connect();
      return this.tracked(this.client(url, password));
    }
    const file = await this.locate({ required: true });
    if (!file) throw new Error(this.missingMessage());
    this.spawnedBinary = file;
    const port = await freePort();
    const password = randomBytes(24).toString("base64url");
    // The server's own folder is an empty one: OpenCode loads the folder it starts in as a project,
    // and each session names the folder it really works in.
    const { cwd, env: childEnv } = await this.serverEnv({ password });
    const start = cliLaunch(file, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], childEnv);
    const child = spawnAgent(start.file, start.args, {
      windowsVerbatimArguments: start.windowsVerbatimArguments,
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    let output = "";
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(this.brand + " took too long to start.")), 30000);
      const read = (chunk) => {
        output = (output + chunk).slice(-4000);
        if (/listening on http/i.test(output)) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("error", (error) => (clearTimeout(timer), reject(new Error(this.say(this.brand + " couldn't start: " + (error?.message ?? error))))));
      child.on("close", (code) => (clearTimeout(timer), reject(new Error(this.say(this.brand + " stopped while starting (" + code + "). " + output.trim().split("\n").at(-1))))));
    }).catch((error) => {
      child.kill("SIGKILL");
      throw error;
    });
    child.on("close", () => {
      if (this.child !== child) return;
      this.child = null;
      this.running = null;
      clearTimeout(this.serverIdleTimer);
      this.serverIdleTimer = null;
      this.stream?.abort.abort();
      this.stream = null;
      for (const session of this.open.values()) session.turn?.reject(Object.assign(new Error(this.brand + " stopped."), { code: "BOTKINS_PROVIDER_EXIT" }));
      this.open.clear();
      this.onServerExit();
    });
    return this.tracked(this.client("http://127.0.0.1:" + port, password));
  }
  /**
   * Follows the server's event stream while any session is open, and hands each event to its
   * session. Resolves once the stream is connected, so a turn's first events are not missed.
   */
  listen() {
    if (this.stream) return this.stream.ready;
    const abort = new AbortController();
    let connected;
    const stream = (this.stream = { abort, ready: new Promise((resolve) => (connected = resolve)) });
    const follow = async () => {
      const api = await this.serverIfRunning();
      if (!api) throw new Error(this.brand + " isn't running.");
      const response = await fetch(api.base + "/api/event", { headers: api.headers, signal: abort.signal });
      if (!response.ok || !response.body) throw new Error(this.brand + " refused its event stream (" + response.status + ").");
      connected();
      // Connected again after a drop: turns that ended meanwhile are finished from what OpenCode stored.
      if (this.streamFailures) for (const session of this.open.values()) session.resync().catch(() => {});
      this.streamFailures = 0;
      await readEvents(response.body, (data) => {
        try {
          this.dispatch(JSON.parse(data));
        } catch (error) {
          console.error(this.brand + " event:", error.message);
        }
      }, () => {
        if (this.oversizeSync) return;
        console.warn(this.brand + ": skipping an engine event larger than 8 MiB. Resyncing active sessions.");
        // Only one bounded recovery at a time, even if a large diff is emitted
        // repeatedly. Never multiply the body limit by the number of open chats.
        this.oversizeSync = (async () => {
          for (const session of [...this.open.values()]) {
            if (!session.turn || this.stream !== stream) continue;
            await session.resync().catch(() => {});
          }
        })().finally(() => { this.oversizeSync = null; });
      });
    };
    follow()
      .catch(() => {})
      .finally(() => {
        connected();
        if (this.stream !== stream) return;
        this.stream = null;
        if (!this.open.size || !this.running) return;
        // The stream dropped while replies are being written: follow it again, a few times. Without
        // it a reply can't be read, so after that the waiting turns are told instead of left hanging.
        this.streamFailures = (this.streamFailures ?? 0) + 1;
        if (this.streamFailures > 5) {
          this.streamFailures = 0;
          for (const session of this.open.values()) session.turn?.reject(new Error("Botkins lost its connection to " + this.brand + ". Send the message again."));
          return;
        }
        setTimeout(() => this.listen().catch(() => {}), 500 * this.streamFailures).unref?.();
      });
    return stream.ready;
  }
  dispatch(event) {
    const data = event?.data;
    if (!data || typeof data !== "object") return;
    // A helper session reports to the session that started it.
    if (event.type === "session.created" && data.parentID) {
      const parent = this.owner(data.parentID);
      if (parent) parent.children.add(data.sessionID ?? data.id);
      return;
    }
    const sessionID = data.sessionID ?? data.form?.sessionID;
    const session = sessionID && this.owner(sessionID);
    session?.received({ type: event.type, data: data.sessionID ? data : { ...data, sessionID } });
  }
  owner(sessionID) {
    const own = this.open.get(sessionID);
    if (own) return own;
    for (const session of this.open.values()) if (session.children.has(sessionID)) return session;
    return null;
  }
  /** Re-applies the rules of the folder's other open sessions, so a server one adds is closed to the rest. */
  async refreshRules(api, dir, except) {
    await Promise.all([...this.open.values()].map(async (session) => {
      if (session === except || !session.sessionId || !session.appliedRules || (session.location?.directory ?? "") !== dir) return;
      const rules = session.rules();
      if (isDeepStrictEqual(session.appliedRules, rules)) return;
      try {
        await api.patch("/api/session/" + session.sessionId, { permissions: rules });
        session.appliedRules = structuredClone(rules);
      } catch {
        // Not applied: the session syncs its rules again before its next request goes out.
        session.appliedRules = null;
        session.needsSync = true;
      }
    }));
  }
  attach(session) {
    this.open.set(session.sessionId, session);
  }
  detach(session) {
    if (this.open.get(session.sessionId) === session) this.open.delete(session.sessionId);
    if (!this.open.size) {
      this.stream?.abort.abort();
      this.stream = null;
      this.touch();
    }
  }
  /** Switched off: the server is let go; the next use starts it again. */
  suspend() {
    return this.stop();
  }
  async stop() {
    clearTimeout(this.serverIdleTimer);
    this.serverIdleTimer = null;
    this.stream?.abort.abort();
    this.stream = null;
    this.open.clear();
    this.mcpConfigs.clear();
    const child = this.child;
    this.child = null;
    this.running = null;
    this.spawnedBinary = null;
    if (!child || child.exitCode !== null) return;
    child.kill();
    // A server that is still loading a folder ignores the polite request.
    const force = setTimeout(() => child.kill("SIGKILL"), 2000);
    await new Promise((resolve) => child.once("close", resolve));
    clearTimeout(force);
  }
  async agents(location) {
    const api = await this.server();
    const { data } = await api.get("/api/agent", location).catch(() => ({ data: [] }));
    return (data ?? []).map((a) => a.id);
  }

  // Account: OpenCode has no account of its own to sign in to; it holds the person's model services.
  async status() {
    if (!this.connect && !(await this.locate()))
      return {
        installed: false,
        connected: false,
        signIn: "services",
        signOut: false,
        message: "Install OpenCode to use the model services you connect to it.",
        install: { url: OPENCODE_INSTALL.url, command: OPENCODE_INSTALL.command },
      };
    const kept = await this.remembered("status");
    if (kept) return kept;
    const api = await this.server();
    const [version, integrations, models] = await Promise.all([this.version().catch(() => ""), api.get("/api/integration", undefined, SLOW), this.models()]);
    const connected = (integrations.data ?? []).filter((i) => i.connections?.length).map((i) => i.name);
    return this.keep("status", {
      installed: true,
      version: versionOf(version),
      // OpenCode's own free models need no sign-in, so it is usable as soon as it lists a model.
      connected: models.length > 0,
      signIn: "services",
      signOut: false,
      plan: connected.length ? connected.slice(0, 3).join(", ") + (connected.length > 3 ? " and " + (connected.length - 3) + " more" : "") : models.length ? "Free models" : undefined,
      ...(!models.length && { message: "Connect a model service to use OpenCode." }),
    });
  }
  /**
   * What identifies the program the listing came from (its path, size and time), so an updated or
   * moved OpenCode is listed again. Null when it isn't there.
   */
  async binaryMark() {
    if (this.connect) return "connect";
    const file = await this.locate().catch(() => null);
    if (!file) return null;
    try {
      const info = statSync(file);
      return file + ":" + info.size + ":" + Math.floor(info.mtimeMs);
    } catch {
      return null;
    }
  }
  listingFile() {
    return join(this.dataDir, LISTING_FILE);
  }
  /** The kept listing: { binary, status: { time, value }, models: { time, value } }, or null. */
  readListing() {
    if (this.listingCache !== undefined) return this.listingCache;
    try {
      const kept = JSON.parse(readFileSync(this.listingFile(), "utf8"));
      this.listingCache = kept && typeof kept === "object" && !Array.isArray(kept) ? kept : null;
    } catch {
      this.listingCache = null;
    }
    return this.listingCache;
  }
  /**
   * The kept `status` or `models` while the server is stopped, so the catalog's refreshes don't
   * start it again. Null when the server is running (it answers itself), when there is no idle
   * stop, or when the listing is too old or came from another OpenCode program.
   */
  async remembered(part) {
    if (!(this.serverIdleMs > 0) || this.running) return null;
    const entry = this.readListing()?.[part];
    const age = Date.now() - (entry?.time ?? 0);
    if (!entry || entry.value === undefined || age < 0 || age > this.listingFreshMs) return null;
    if (this.readListing().binary !== (await this.binaryMark())) return null;
    if (part === "models") this.noteLimits(entry.value);
    return structuredClone(entry.value);
  }
  /** Keeps what OpenCode just said for when its server is stopped, and returns it. Never throws. */
  async keep(part, value) {
    if (!(this.serverIdleMs > 0)) return value;
    try {
      const binary = await this.binaryMark();
      const now = Date.now();
      const previous = this.readListing();
      const same = previous?.binary === binary;
      const before = same ? previous[part] : undefined;
      const next = { ...(same ? previous : {}), binary, [part]: { time: now, value: structuredClone(value) } };
      this.listingCache = next;
      // Unchanged and written lately: the file keeps its older time, which at most means an earlier relist after a restart.
      if (!before || !isDeepStrictEqual(before.value, value) || now - (before.written ?? before.time ?? 0) > LISTING_REWRITE_MS) {
        next[part].written = now;
        mkdirSync(this.dataDir, { recursive: true });
        writeFileAtomicIfChanged(this.listingFile(), JSON.stringify(next) + "\n");
      } else {
        next[part].written = before.written ?? before.time;
      }
    } catch (error) {
      console.error(this.brand + " listing:", error?.message ?? error);
    }
    return value;
  }
  /** Notes each listed model's prompt limit, for a turn's usage info. */
  noteLimits(models) {
    for (const m of models ?? []) {
      const limit = m.maxPrompt ?? m.contextWindow;
      if (limit) this.modelLimits.set(m.id, limit);
    }
  }
  /** An explicit refresh asks OpenCode again, starting its server when it is stopped. */
  async refreshModels() {
    this.listingCache = null;
    rmSync(this.listingFile(), { force: true });
  }
  async auth() {
    const status = await this.status();
    return { connected: status.connected, type: status.plan };
  }
  /**
   * The model services OpenCode can connect: [{ id, name, connected, via?, methods }]. A method is
   * { type: "key", label } for an API key or { type: "oauth", id, label } for a sign-in page.
   */
  async services(query = "") {
    const api = await this.server();
    const { data = [] } = await api.get("/api/integration", undefined, SLOW);
    const text = String(query).trim().toLowerCase();
    const rank = (service) => (service.connected ? 0 : FEATURED.includes(service.id) ? 1 + FEATURED.indexOf(service.id) : 1000);
    return data
      .map((i) => ({
        id: i.id,
        name: i.name,
        connected: !!i.connections?.length,
        // A service found in the computer's environment is connected outside OpenCode and can't be removed here.
        ...(i.connections?.length && { via: i.connections.some((c) => c.type !== "env") ? "opencode" : "environment" }),
        methods: (i.methods ?? [])
          .filter((m) => m.type === "key" || m.type === "oauth")
          .map((m) => ({ type: m.type, ...(m.id && { id: m.id }), label: m.label || (m.type === "key" ? "API key" : "Sign in") })),
      }))
      .filter((i) => i.methods.length || i.connected)
      .filter((i) => !text || i.name.toLowerCase().includes(text) || i.id.includes(text))
      .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
      .slice(0, text ? 60 : 24);
  }
  /**
   * Connects a model service. With { key } it stores an API key. With { method } it starts that
   * sign-in: the page opens in the browser, and the call resolves { done: true } when OpenCode
   * says it finished, or { code: { attempt, instructions } } when the page gives the person a code
   * to bring back (then finishService).
   */
  async connectService(serviceId, { key, method, open } = {}) {
    const api = await this.server();
    const path = "/api/integration/" + encodeURIComponent(serviceId) + "/connect";
    if (typeof key === "string") {
      if (!key.trim() || key.length > 4000) throw new Error("Enter the API key.");
      await api.post(path + "/key", { key: key.trim() });
      return { done: true };
    }
    const { data: info } = await api.get("/api/integration/" + encodeURIComponent(serviceId));
    const chosen = (info.methods ?? []).find((m) => m.type === "oauth" && m.id === method);
    if (!chosen) throw new Error("This sign-in is no longer offered. Look the service up again.");
    // A sign-in that asks a question first gets its usual answer (the public service, the default server).
    const answer = Object.fromEntries((chosen.form ?? []).filter((f) => !f.when?.length).map((f) => [f.key, f.default ?? f.options?.[0]?.value]).filter(([, value]) => value !== undefined));
    const { data: attempt } = await api.post(path + "/oauth", { methodID: chosen.id, ...(Object.keys(answer).length && { answer }) });
    if (!/^https:\/\//i.test(attempt.url)) throw new Error("OpenCode offered a sign-in page that isn't secure.");
    await open(attempt.url);
    if (attempt.mode === "code") return { code: { attempt: attempt.attemptID, instructions: attempt.instructions || "Paste the code the page shows." } };
    const state = { cancelled: false };
    this.attempts.set(serviceId, state);
    try {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, this.pollMs));
        if (state.cancelled) {
          await api.delete(path + "/oauth/" + attempt.attemptID).catch(() => {});
          throw new Error("Sign-in cancelled.");
        }
        const { data: status } = await api.get(path + "/oauth/" + attempt.attemptID);
        if (status.status === "complete") return { done: true, ...(attempt.instructions && { instructions: attempt.instructions }) };
        if (status.status === "failed") throw new Error(status.message || "Sign-in didn't finish.");
        if (status.status === "expired") throw new Error("The sign-in page expired. Try again.");
      }
    } finally {
      this.attempts.delete(serviceId);
    }
  }
  /** Finishes a sign-in whose page gave the person a code. */
  async finishService(serviceId, attempt, code) {
    if (typeof code !== "string" || !code.trim()) throw new Error("Paste the code the page shows.");
    await (await this.server()).post("/api/integration/" + encodeURIComponent(serviceId) + "/connect/oauth/" + encodeURIComponent(attempt) + "/complete", { code: code.trim() });
    return { done: true };
  }
  async cancelService(serviceId) {
    const state = this.attempts.get(serviceId);
    if (state) state.cancelled = true;
  }
  /** Removes what OpenCode stored for a service: its key or its sign-in. */
  async disconnectService(serviceId) {
    const api = await this.server();
    const { data = [] } = await api.get("/api/credential");
    const mine = data.filter((c) => c.integrationID === serviceId);
    if (!mine.length) throw new Error("This service is connected outside OpenCode (in the computer's environment), so it can't be removed here.");
    for (const credential of mine) await api.delete("/api/credential/" + encodeURIComponent(credential.id));
  }

  async models() {
    const kept = await this.remembered("models");
    if (kept) return kept;
    const api = await this.server();
    const [{ data: models = [] }, { data: providers = [] }, preferred] = await Promise.all([
      api.get("/api/model", undefined, SLOW),
      api.get("/api/provider", undefined, SLOW),
      api.get("/api/model/default", undefined, SLOW).then((r) => r.data, () => null),
    ]);
    const names = new Map(providers.map((p) => [p.id, p.name]));
    const list = models
      // Chat needs a model that writes text and can call tools; image, audio and embedding models are left out.
      .filter((m) => m.enabled !== false && m.status !== "deprecated" && m.capabilities?.tools && (m.capabilities.output ?? []).includes("text"))
      .map((m) => {
        // What OpenCode's listing says: the model's limits and what it takes.
        const details = modelDetails({ contextWindow: m.limit?.context, maxPrompt: m.limit?.input, maxOutput: m.limit?.output, vision: Array.isArray(m.capabilities?.input) ? m.capabilities.input.includes("image") : undefined, tools: m.capabilities?.tools });
        const limit = details.maxPrompt ?? details.contextWindow;
        if (limit) this.modelLimits.set(m.providerID + "/" + m.id, limit);
        return {
          id: m.providerID + "/" + m.id,
          name: m.name || m.id,
          provider: this.id,
          group: names.get(m.providerID) ?? m.providerID,
          efforts: (m.variants ?? []).map((v) => v.id).filter((id) => id && id !== "default"),
          ...details,
          ...(preferred && preferred.id === m.id && preferred.providerID === m.providerID && { recommended: true }),
          available: true,
        };
      })
      .sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
    return this.keep("models", list);
  }
  async version() {
    if (this.connect) return "OpenCode " + ((await (await this.server()).get("/api/info")).version ?? "");
    const file = await this.locate();
    if (!file) return "OpenCode";
    return "OpenCode " + versionOf((await run(file, ["--version"], { env: await this.cliResolver.environment() })).stdout);
  }

  // Sessions
  async openSession(spec) {
    return new OpenCodeSession(this, spec);
  }
  async deleteSession(sessionId) {
    const record = this.sessions.get(sessionId);
    this.bridge?.forget(this.id + ":" + sessionId);
    if (!record) return;
    this.sessions.delete(sessionId);
    if (record.ref) await (await this.server()).delete("/api/session/" + record.ref).catch(() => {});
  }
  /** Copies a conversation into a new session. `toEventId` is the person's message the copy stops before. */
  async forkSession(sessionId, { toEventId } = {}) {
    const record = this.sessions.get(sessionId);
    if (!record?.ref) return null;
    const { data } = await (await this.server()).post("/api/session/" + record.ref + "/fork", { ...(toEventId && { before: toEventId }) });
    const id = randomUUID();
    this.sessions.set(id, { ref: data.id, ...(record.memberHome && { memberHome: true }) });
    return id;
  }
}
