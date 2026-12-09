import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cliEnv } from "../../cli.mjs";
import { OpenCodeProvider, OpenCodeSession } from "../../opencode/index.mjs";
import { PLAN_INSTRUCTIONS, toTodoResult, updatePlanTool } from "../../pi/plan.mjs";
import { AGENT, agentId, COMPACTION_SYSTEM, engineCompaction, engineConfig, engineDirs, engineEnv, engineModelRef, engineProviders, projectContext, providerScope, removeEngineConfig, sessionPrompt, shellEnv, writeEngineConfig } from "./config.mjs";
import { EngineInstall } from "./install.mjs";
import { trustedPrompts } from "../../../harness/next-scrub.mjs";
import { STABLE_BRIDGE } from "../../../harness/next-names.mjs";
import { hasPreToolHook, hookedTool, preToolUse } from "./hooks.mjs";

/**
 * The engine's own tools that reach past Botkins: its code runner, skills, web search, web fetch,
 * browser and subagents, and its own namespace. Botkins' tools (web tools included) come on the
 * bridge, chosen and approved the Botkins way.
 */
export const ENGINE_DENIED = ["execute", "skill", "websearch", "webfetch", "browser", "subagent", "task", "opencode_*"];

/** How long a rewritten config has to show the session's agent before the session starts anyway. */
const AGENT_WAIT_MS = 10000;

/**
 * The engine's own name, said the Botkins way: no message from the engine names it. Applied to
 * every error, timeout and failure text before the person sees it.
 */
export function botkinsWording(text) {
  if (typeof text !== "string" || !text) return text;
  return text
    .replace(/\bopen\s?code(?:\.ai)?\b(?:\s+server)?/gi, "the Botkins harness engine")
    .replace(/(^|[.!?]\s+)the Botkins/g, "$1The Botkins");
}

/**
 * A Next session: the engine runs the turn, as the `botkins` agent with Botkins' own prompt. The
 * engine's tools that would reach past Botkins (its code runner, its own skills, web search and
 * browser) are denied, so Botkins' tools, approvals and skills are the only ones.
 */
export class NextSession extends OpenCodeSession {
  constructor(provider, spec) {
    super(provider, spec);
    this.model = { ...spec.model };
    this.plan = { rows: [], dependencies: [] };
    // This session's own connections in the engine's config: the gateway's address is the session's.
    this.scope = providerScope(spec.sessionId);
  }
  modelRef() {
    return engineModelRef(this.model, this.scope);
  }
  rules() {
    const deny = (action) => ({ action, resource: "*", effect: "deny" });
    // Botkins' own subagent tool runs helpers on the bridge, as on the Standard engine; the engine's is off.
    // "opencode_*" is the engine's own namespace (worktrees, sessions, artifacts, automations, models).
    return [...super.rules(), ...this.hookRules(), ...ENGINE_DENIED.map(deny)];
  }
  bridgeTools() {
    const plan = !this.spec.temporary && !this.spec.sourcesOnly ? [updatePlanTool(this)] : [];
    // Plugin hooks and secret scrubbing run on every Botkins tool call, as the Standard engine's Gate runs them.
    return [...super.bridgeTools(), ...plan].map((tool) => hookedTool(this, tool));
  }
  /**
   * The engine's own tools (shell, file changes, MCP servers) ask first when a plugin hook must see
   * every call, so the hook runs on that ask even in approve-all.
   */
  hookRules() {
    if (!hasPreToolHook(this.spec) || this.spec.sourcesOnly) return [];
    const ask = (action) => ({ action, resource: "*", effect: "ask" });
    const servers = Object.keys(this.spec.mcpServers ?? {}).map((name) => name + "_*");
    return ["shell", "edit", "patch", "write", ...servers].map(ask);
  }
  /** On an ask, a plugin's pre-tool hook decides first, then the person (or approve-all) does. */
  async permission(request) {
    if (!hasPreToolHook(this.spec)) return super.permission(request);
    const [tool, server] = this.toolName(request.action);
    const pre = await preToolUse(this, server ? server + "-" + tool : request.action, { ...(request.metadata ?? {}), resources: request.resources ?? [] });
    const api = await this.provider.serverIfRunning();
    if (pre.deny) return void api?.post("/api/session/" + request.sessionID + "/permission/" + request.id + "/reply", { decision: "reject", message: pre.reason }).catch(() => {});
    // Approve-all, and no hook asking the person: let it run.
    if (this.spec.approval === "all" && !pre.ask) return void api?.post("/api/session/" + request.sessionID + "/permission/" + request.id + "/reply", { decision: "once" }).catch(() => {});
    return super.permission(request);
  }
  /** The session's own agent: Botkins' prompt for this model and these flags, written into the engine's config. */
  async agent() {
    // The project's own guidance, as the Standard engine reads it (read on every turn, as Standard does).
    this.project = await projectContext(this.spec, this.provider.dirs.home).catch(() => "");
    this.agentName = await this.provider.agentFor(this);
    return this.agentName;
  }
  /** The prompt the agent has: everything the bot is told lives there, so no instructions entry is written. */
  prompt() {
    const plan = this.bridgeTools().some((tool) => tool.name === "update_plan");
    const instructions = (this.spec.instructions ?? "") + (plan ? "\n\n" + PLAN_INSTRUCTIONS + "\n\n" : "") + this.skills.instructions + (this.spec.context ?? "");
    return sessionPrompt(this.spec, { model: this.model, instructions, bridgeTools: this.bridgeTools(), toolPrefix: STABLE_BRIDGE + "_", project: this.project ?? "" });
  }
  async instruct(api, info) {
    // A resumed session goes on as the agent whose prompt matches this turn's.
    const agent = await this.agent();
    if (info.agent !== agent) await api.post("/api/session/" + info.id + "/agent", { agent });
    // Shell commands run with the person's own environment (home, git and gh settings), as on the
    // Standard engine; the engine itself stays in Botkins' folders.
    if (!this.spec.sourcesOnly) await api.put("/api/session/" + info.id + "/environment", { variables: shellEnv(await this.provider.shellBase()) });
  }
  async setPlan(plan) {
    this.plan = toTodoResult(plan);
    this.emit("session.todos_changed", {});
  }
  async todos() {
    return this.plan.rows.length ? this.plan : await super.todos();
  }
  async switchModel(selection) {
    this.model = { ...selection };
    if (!this.sessionId) return;
    const api = await this.provider.server();
    // The prompt is the model's own (resolvePromptProfile), so a new model gets its agent too.
    await api.post("/api/session/" + this.sessionId + "/agent", { agent: await this.agent() });
    await api.post("/api/session/" + this.sessionId + "/model", { model: this.modelRef() });
  }
  async send(message, timeoutMs) {
    try {
      return await super.send(message, timeoutMs);
    } finally {
      // Released during the turn: let go once it has ended.
      if (this.releaseAfterTurn) await this.close().catch(() => {});
    }
  }
  async close() {
    await super.close();
    this.provider.forget(this);
  }
  /** The engine's subagent tool is named "subagent" and takes `agent`; events read the same as on Standard. */
  received(event) {
    const { type, data } = event;
    if (type === "session.tool.called" && data?.name === "subagent") event = { type, data: { ...data, name: "task", input: { ...data.input, subagent_type: data.input?.agent } } };
    else if (type === "session.tool.input.started" && data?.name === "subagent") event = { type, data: { ...data, name: "task" } };
    return super.received(event);
  }
}

/**
 * The "Next" engine of the Botkins harness. It keeps the `botkins` provider id: chats, usage rows
 * and the model picker say Botkins harness. The engine runs as its own server with its own config,
 * data, state and cache folders under the Botkins data folder, a config Botkins writes (its prompt,
 * its connections, its compaction), and the pinned program Botkins installs.
 */
export class NextEngine extends OpenCodeProvider {
  id = "botkins";
  name = "Botkins";
  brand = "The Botkins harness";
  harness = true;

  /**
   * @param options.dataDir   The Botkins harness data folder; the engine's folders go in it.
   * @param options.bridge    The tool bridge.
   * @param options.inference Gives the connections a session's model is served through (harness/index.mjs session).
   * @param options.install   An EngineInstall, for tests.
   * @param options.baseEnv   The environment the engine's is built from, for tests.
   */
  /**
   * @param options.trusted  The prompts the gateway trusts (harness/next-scrub.mjs), for tests.
   */
  constructor({ dataDir, bridge, install, baseEnv, trusted = trustedPrompts, ...rest }) {
    super({ dataDir: join(dataDir, "next"), bridge, ...rest });
    this.dirs = engineDirs(join(dataDir, "next"));
    // While the engine downloads, each waiting turn says so (its status line), instead of seeming stuck.
    this.install = install ?? new EngineInstall({ dir: join(dataDir, "next", "bin"), onInstall: () => this.installing() });
    this.baseEnv = baseEnv;
    this.agentPrompts = new Map();
    this.trusted = trusted;
    // Compaction runs as the engine's compaction agent, with Botkins' (Standard's) prompt.
    this.trusted.set(this.trustKey("compaction"), COMPACTION_SYSTEM);
    this.bySession = new Map();
    // Each session's connections, by its scope (providerScope): { owner, providers, compaction }.
    // The owner is the open session that wrote them; its close removes them.
    this.scoped = new Map();
    // Every session from when it opens until it closes, starting or not (this.open has a session
    // only once the engine has it), so a release never misses one that is still starting.
    this.live = new Set();
    this.unsupported = [];
  }
  /** The environment the bot's shell commands start from: the person's own. */
  async shellBase() {
    return this.baseEnv ?? (await cliEnv());
  }
  say(text) {
    return botkinsWording(text);
  }
  missingMessage() {
    return "The Botkins harness engine isn't installed and couldn't be installed. Check the internet connection and try again.";
  }
  /** Tells every session that is waiting for the engine that it is being installed. */
  installing() {
    for (const session of this.live) if (session.sending) session.emit("assistant.intent", { intent: "Installing the Botkins harness engine…" });
  }
  async locate() {
    try {
      return (await this.install.locate()).file;
    } catch {
      return null;
    }
  }
  async status() {
    const found = await this.install.locate().catch((error) => ({ error }));
    if (found.error) return { installed: false, version: "", connected: false, signIn: null, signOut: false, message: found.error.message };
    return { installed: true, version: found.version, connected: true, signIn: null, signOut: false };
  }
  async version() {
    const found = await this.install.locate().catch(() => null);
    return "Botkins harness (Next)" + (found?.version ? " " + found.version : "");
  }
  /** The engine program, located (or installed) and checked first: its errors read the Botkins way. */
  async server() {
    if (!this.running && !this.connect) await this.install.locate();
    return super.server();
  }
  async serverEnv({ password }) {
    for (const dir of [this.dirs.home, this.dirs.config, this.dirs.data, this.dirs.state, this.dirs.cache, this.dirs.server]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.writeConfig();
    return { cwd: this.dirs.server, env: engineEnv(this.baseEnv ?? (await cliEnv()), this.dirs, { password }) };
  }
  /** Botkins doesn't list the engine's models: the connections come from Botkins' own providers. */
  async models() {
    return [];
  }
  async services() {
    return [];
  }
  async openSession(spec) {
    const session = new NextSession(this, spec);
    // The session's connections, from Botkins' own sign-ins and keys (no second sign-in), under
    // its own ids: another chat's address (its Claude session, its speed) never serves this one.
    const { providers, unsupported } = engineProviders(spec.inference, session.scope, session.bridgeName);
    // A newer session of the same chat takes the scope over; the older one's close leaves it be.
    this.scoped.set(session.scope, { owner: session, providers, compaction: engineCompaction(spec.compaction) });
    this.unsupported = unsupported;
    this.live.add(session);
    return session;
  }
  /** A closed session's agent and connections leave the config, unless a newer session of its chat owns them. */
  forget(session) {
    this.live.delete(session);
    const scope = this.scoped.get(session.scope)?.owner === session && this.scoped.delete(session.scope);
    const agent = this.forgetAgent(session);
    // The file on disk follows: a closed chat's prompt and connections leave it now, not at the
    // next write. A newer session of the chat keeps its own (nothing it owns was removed).
    // Stopped (no file on disk): nothing to rewrite, and nothing is written back.
    if ((scope || agent) && existsSync(this.dirs.file)) this.writeConfig();
  }
  /** Lets go of open sessions: an idle one now, one in a turn or still starting (with `busy`) when that ends. */
  async releaseSessions({ busy = false } = {}) {
    await Promise.all([...this.live].map((session) => this.releaseOne(session, busy)));
  }
  async releaseSession(sessionId, { busy = false } = {}) {
    await Promise.all([...this.live].filter((session) => session.id === sessionId).map((session) => this.releaseOne(session, busy)));
  }
  async releaseOne(session, busy) {
    if (session.turn || session.sending) {
      if (busy) session.releaseAfterTurn = true;
      return;
    }
    await session.close().catch(() => {});
  }
  /** The agent for a session's prompt, written into the config before the session uses it. */
  async agentFor(session) {
    const prompt = session.prompt();
    // The id covers what the agent's config is made of: its prompt and its chat's connections and
    // compaction, so waiting for a new agent is waiting for the config that has them. Not the
    // scope's owner, whose fields change as the session runs.
    const scope = this.scoped.get(session.scope);
    const id = agentId(session.id, prompt + "\0" + JSON.stringify(scope ? { providers: scope.providers, compaction: scope.compaction } : null));
    const held = this.bySession.get(session.id);
    const previous = held?.id;
    // The chat's newest session to ask owns its agent, so an older one's close leaves it be.
    if (previous === id && this.agentPrompts.has(id)) {
      held.owner = session;
      return id;
    }
    this.agentPrompts.set(id, prompt);
    // The gateway forwards a request only when its system prompt is one Botkins wrote here.
    this.trusted.set(this.trustKey(id), prompt);
    if (previous && previous !== id) {
      this.agentPrompts.delete(previous);
      this.trusted.delete(this.trustKey(previous));
    }
    this.bySession.set(session.id, { id, owner: session });
    this.writeConfig();
    await this.awaitAgent(session.location, id);
    return id;
  }
  forgetAgent(session) {
    const held = this.bySession.get(session.id);
    // Only the chat's current session owns its agent: an older one closing leaves a newer one's be.
    if (!held || held.owner !== session) return false;
    const { id } = held;
    this.bySession.delete(session.id);
    this.agentPrompts.delete(id);
    this.trusted.delete(this.trustKey(id));
    return true;
  }
  /** This engine's key for an agent in the shared trusted-prompt registry. */
  trustKey(id) {
    return this.dirs.root + "#" + id;
  }
  writeConfig() {
    const scopes = [...this.scoped.values()];
    const providers = Object.assign({}, ...scopes.map((scope) => scope.providers));
    // The engine has one compaction setting: Botkins' is the computer's, the same for every chat.
    const compaction = scopes.at(-1)?.compaction;
    writeEngineConfig(this.dirs, engineConfig({ providers, agents: this.agentPrompts, compaction, defaultAgent: this.agentPrompts.size ? [...this.agentPrompts.keys()].at(-1) : AGENT }));
  }
  /** The engine reloads its config on its own: a new agent is waited for, so the session never starts as another. */
  async awaitAgent(location, id) {
    if (!this.running) return;
    const deadline = Date.now() + AGENT_WAIT_MS;
    for (;;) {
      const listed = await this.agents(location).catch(() => []);
      if (listed.includes(id)) return;
      if (Date.now() > deadline) throw new Error("The Botkins harness couldn't load this chat's prompt. Try again.");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  async stop() {
    await super.stop();
    this.live.clear();
    this.scoped.clear();
    for (const id of this.agentPrompts.keys()) this.trusted.delete(this.trustKey(id));
    this.trusted.set(this.trustKey("compaction"), COMPACTION_SYSTEM);
    this.agentPrompts.clear();
    this.bySession.clear();
    // The config holds this run's gateway secret: it doesn't outlive the server.
    removeEngineConfig(this.dirs);
  }
}
