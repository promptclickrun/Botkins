import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cliEnv } from "../../cli.mjs";
import { OpenCodeProvider, OpenCodeSession } from "../../opencode/index.mjs";
import { PLAN_INSTRUCTIONS, toTodoResult, updatePlanTool } from "../../pi/plan.mjs";
import { AGENT, agentId, engineCompaction, engineConfig, engineDirs, engineEnv, engineModelRef, engineProviders, removeEngineConfig, sessionPrompt, writeEngineConfig } from "./config.mjs";
import { EngineInstall } from "./install.mjs";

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
  }
  modelRef() {
    return engineModelRef(this.model);
  }
  rules() {
    const deny = (action) => ({ action, resource: "*", effect: "deny" });
    // Botkins' own subagent tool runs helpers on the bridge, as on the Standard engine; the engine's is off.
    // "opencode_*" is the engine's own namespace (worktrees, sessions, artifacts, automations, models).
    return [...super.rules(), ...["execute", "skill", "websearch", "browser", "subagent", "task", "opencode_*"].map(deny)];
  }
  bridgeTools() {
    const plan = !this.spec.temporary && !this.spec.sourcesOnly ? [updatePlanTool(this)] : [];
    return [...super.bridgeTools(), ...plan];
  }
  /** The session's own agent: Botkins' prompt for this model and these flags, written into the engine's config. */
  async agent() {
    this.agentName = await this.provider.agentFor(this);
    return this.agentName;
  }
  /** The prompt the agent has: everything the bot is told lives there, so no instructions entry is written. */
  prompt() {
    const plan = this.bridgeTools().some((tool) => tool.name === "update_plan");
    const instructions = (this.spec.instructions ?? "") + (plan ? "\n\n" + PLAN_INSTRUCTIONS + "\n\n" : "") + this.skills.instructions + (this.spec.context ?? "");
    return sessionPrompt(this.spec, { model: this.model, instructions, bridgeTools: this.bridgeTools(), toolPrefix: this.bridgeName + "_" });
  }
  async instruct(api, info) {
    // A resumed session goes on as the agent whose prompt matches this turn's.
    const agent = await this.agent();
    if (info.agent !== agent) await api.post("/api/session/" + info.id + "/agent", { agent });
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
  async close() {
    await super.close();
    this.provider.forgetAgent(this);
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
  constructor({ dataDir, bridge, install, baseEnv, ...rest }) {
    super({ dataDir: join(dataDir, "next"), bridge, ...rest });
    this.dirs = engineDirs(join(dataDir, "next"));
    this.install = install ?? new EngineInstall({ dir: join(dataDir, "next", "bin") });
    this.baseEnv = baseEnv;
    this.agentPrompts = new Map();
    this.bySession = new Map();
    this.providerConfig = {};
    this.compactionConfig = undefined;
    this.unsupported = [];
  }
  say(text) {
    return botkinsWording(text);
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
    // The session's connections, from Botkins' own sign-ins and keys (no second sign-in).
    const { providers, unsupported } = engineProviders(spec.inference);
    this.providerConfig = { ...this.providerConfig, ...providers };
    this.unsupported = unsupported;
    this.compactionConfig = engineCompaction(spec.compaction);
    return new NextSession(this, spec);
  }
  /** The agent for a session's prompt, written into the config before the session uses it. */
  async agentFor(session) {
    const prompt = session.prompt();
    const id = agentId(session.id, prompt);
    const previous = this.bySession.get(session.id);
    if (previous === id && this.agentPrompts.has(id)) return id;
    this.agentPrompts.set(id, prompt);
    if (previous && previous !== id) this.agentPrompts.delete(previous);
    this.bySession.set(session.id, id);
    this.writeConfig();
    await this.awaitAgent(session.location, id);
    return id;
  }
  forgetAgent(session) {
    const id = this.bySession.get(session.id);
    if (!id) return;
    this.bySession.delete(session.id);
    this.agentPrompts.delete(id);
  }
  writeConfig() {
    writeEngineConfig(this.dirs, engineConfig({ providers: this.providerConfig, agents: this.agentPrompts, compaction: this.compactionConfig, defaultAgent: this.agentPrompts.size ? [...this.agentPrompts.keys()].at(-1) : AGENT }));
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
    // The config holds this run's gateway secret: it doesn't outlive the server.
    removeEngineConfig(this.dirs);
  }
}
