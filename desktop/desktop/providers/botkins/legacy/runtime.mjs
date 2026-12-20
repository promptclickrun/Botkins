import { readFileSync } from "node:fs";
import { imagesFor } from '../capabilities/images.capability.mjs';
import { mcpIdentity } from '../capabilities/mcp.capability.mjs';
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ProviderSession } from "../../provider.mjs";
import { buildInventory, resolvePrompt } from "../../commands.mjs";
import { resumeOrRecover } from "../../sessions.mjs";
import { skillChoices, skillSupport } from "../../skills.mjs";
import { capImages, createImageCapState, MAX_IMAGES } from "../../shared/images.mjs";
import { promptHooks } from "../capabilities/prompt.capability.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { Compute } from "../../../compute/host.mjs";
import { supervise } from "../../../compute/supervise.mjs";
import { harnessShell } from "../shell.mjs";
import { harnessRead } from "../output-caps.mjs";
import { compactionSettingsForWindow } from "../micro-compaction.mjs";
import { registerMicroCompaction } from "../capabilities/compaction.capability.mjs";
import { timingHooks } from "../capabilities/timing.capability.mjs";
import { meterHooks } from "../capabilities/meter.capability.mjs";
import { PLAN_INSTRUCTIONS, toTodoResult } from "../../shared/plan.mjs";
import { EXTRA_USAGE, errorText, parsePiMcpNotify } from "../../shared/runtime.mjs";
import { scrubText } from "../gate.mjs";
import { contentFilterError, isContentFilterError } from "../../content-filter.mjs";
import { cliEnv } from "../../cli.mjs";
import { closeMcp, mcpTransportFactory } from "../mcp.mjs";
import { sessionEvent, stopRows } from "../events.mjs";
import { stopDialogs } from '../capabilities/dialogs.capability.mjs';
import { addPackageChoices, isPackageCommand, packageOf, packagesFor, packageTools } from '../capabilities/packages.capability.mjs';

const coding = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const level = effort => effort === "none" ? "off" : levels.includes(effort) ? effort : undefined;

/** Keeps file paths visible to the model even when an attachment has no image content. */
function withFiles({ prompt, attachments }) {
  const paths = (attachments ?? []).filter(a => a.path).map(a => "- " + a.path);
  return prompt + (paths.length ? "\n\nAttached:\n" + paths.join("\n") : "");
}

export class LegacySession extends ProviderSession {
  mode = "interactive";
  handlers = new Set();

  constructor(provider, spec) {
    super();
    this.provider = provider;
    this.spec = spec;
    this.id = spec.sessionId;
    this.model = { ...spec.model };
    this.skills = spec.sourcesOnly ? { list: [], instructions: "", tools: [] } : skillSupport(spec);
  }

  /**
   * Reuses only a runtime built for the same folder, tools, credentials and server configuration.
   * Tools compare by what the model is sent (name, description, schema), as Pi's bridge hashes
   * them: the workspace fills in labels such as `family` after a chat first opens, and a prewarmed
   * runtime must not be rebuilt for that.
   */
  compatible(spec) {
    const sent = tools => (tools ?? []).map(({ name, description, parameters }) => ({ name, description: description ?? "", parameters: parameters ?? null }));
    return ["botId", "folder", "shellHome", "sourcesOnly", "temporary", "coding", "unattended", "autonomous", "skills", "instructions", "context", "cacheRetention", "compaction", "inference", "mcpServers", "servers", "skillList", "packages", "model", "maxOutputTokens", "outputSchema"].every(key => isDeepStrictEqual(this.spec[key], spec[key])) &&
      isDeepStrictEqual(sent(this.spec.tools), sent(spec.tools));
  }

  async reopen(spec) {
    if (!isDeepStrictEqual(this.model, spec.model)) await this.switchModel(spec.model);
    this.spec = spec;
    this.closed = false;
    this.mode = "interactive";
    if (this.agentSession && !this.tools?.size) await this.loadTools();
  }

  on(handler) { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  emit(type, data) { for (const handler of this.handlers) handler({ type, data }); }
  scrubText(text) { return scrubText(this, text); }
  isAlive() { return !this.closed; }

  /** Resolves the chosen model on its Botkins gateway connection. */
  target(selection = this.model) {
    const providers = this.spec.inference?.providers ?? [];
    const source = (providers.find(p => p.name === selection.source) ?? providers[0])?.name;
    const model = this.runtime.getModel(source, selection.model?.trim());
    if (!model) throw new Error("Botkins can't run this model: its provider has no connection here.");
    return model;
  }

  async loadTools() {
    const { tools, mode } = await this.provider.toolsFor(this.spec, { session: this, gate: this.gate, skills: this.skills, plan: this });
    this.toolMode = mode;
    this.tools = new Map(tools.map(tool => [tool.name, tool]));
  }

  /** Supplies the fixed prompt, tool approvals and image limit directly to the SDK. */
  extension(pi) {
    if (this.ctx) {
      for (const module of this.provider.registry.active(this.spec)) module.extension?.(pi,this.ctx);
      return;
    }
    for (const [name, config] of Object.entries(this.servers)) pi.registerMcpServer(name, config);
    promptHooks(pi, this);
    timingHooks(pi, this);
    meterHooks(pi, this);
    const imageState = createImageCapState();
    pi.on("context", event => {
      const messages = capImages(event.messages, MAX_IMAGES, { state: imageState });
      if (messages) return { messages };
    });
    registerMicroCompaction(pi, {
      cacheRetention: () => this.spec?.cacheRetention ?? "short",
      compaction: () => this.spec?.compaction,
      contextWindow: () => this.agentSession?.model?.contextWindow,
    });
    pi.on("tool_call", async event => {
      const info = pi.getAllTools().find(tool => tool.name === event.toolName);
      const mcp = info?.sourceInfo?.path === "<inline:mcp>";
      const server = mcp && info.namespace?.aliases?.length === 1 ? info.namespace.aliases[0] : undefined;
      // Pi may shorten the registered name. Its tool definition keeps the original server/tool label.
      const label = mcp && this.agentSession.getToolDefinition(event.toolName)?.label;
      const remote = server && label?.startsWith(server + "/") ? label.slice(server.length + 1) : undefined;
      const identity = mcpIdentity(this,info);
      if (identity) this.turn.toolRegistry.set(event.toolName,identity);
      const answer = await this.gate.before({ ...event, sourceInfo:info?.sourceInfo, sessionId:this.id,lease:this.turn.lease, botkins: this.tools.has(event.toolName) && info?.sourceInfo?.source === "sdk" && info.sourceInfo.path === `<sdk:${event.toolName}>`,
        managed: !!(info?.managedApprovalRequired || event.managedApprovalRequired || event.managedSettingsEnabled),
        sandboxEscape: !!(event.requestSandboxBypass || event.requestSandboxPermissive || event.sandboxPathGrant),
        native: (info?.sourceInfo?.path === "builtin:" + event.toolName && info.sourceInfo.source === "builtin") ||
          ((event.toolName === "bash" || event.toolName === "read") && info?.sourceInfo?.source === "sdk" && info.sourceInfo.path === `<sdk:${event.toolName}>` && !this.tools.has(event.toolName)),
        ...(server && { mcpServerName: server, mcpToolName: remote, readOnly: info.annotations?.readOnlyHint === true && !info.annotations?.destructiveHint }) });
      if (answer === true) return;
      if (answer?.input && !answer.deny) {
        for (const key of Object.keys(event.input)) delete event.input[key];
        Object.assign(event.input, answer.input);
        return { input: event.input };
      }
      return { block: true, reason: answer?.reason || "The person didn't allow this." };
    });
    pi.on("tool_result", async event => await this.gate.after({...event,sessionId:this.id,lease:this.turn?.lease}) ?? undefined);
  }

  async warm() {
    if (this.closed) throw new Error("This session is closed.");
    const current = this.provider.live.get(this.id);
    if (current !== this || this.provider.deleting.has(this.id)) throw new Error("This session is no longer open.");
    if (!this.agentSession || this.starting) await (this.starting ??= this.build().catch(async error => {
      await this.dispose();
      throw error;
    }).finally(() => { this.starting = null; }));
    this.provider.touch(this);
  }

  /** Builds a private SDK runtime and restores the conversation from its Pi session file. */
  async build() {
    const { spec, provider } = this;
    // Loaded here, on first use, not when Botkins starts (index.mjs VERSION says why).
    const { createAgentSession, createBashToolDefinition, createMcpExtension, createReadToolDefinition, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const cwd = spec.folder ?? provider.agentDir;
    const { agentDir, sessionDir } = provider;
    this.runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
    for (const { name, config } of spec.inference?.providers ?? []) this.runtime.registerProvider(name, config);
    if (spec.cacheRetention === "long") {
      const stream = this.runtime.streamSimple.bind(this.runtime);
      this.runtime.streamSimple = (model, context, options) => stream(model, context, { ...options, cacheRetention: "long" });
    }
    // A bounded one-shot (a Botkins Router critic or judge) asks for no more than its output cap.
    if (Number.isInteger(spec.maxOutputTokens) && spec.maxOutputTokens > 0) {
      const stream = this.runtime.streamSimple.bind(this.runtime);
      this.runtime.streamSimple = (model, context, options) => stream(model, context, { ...options, maxTokens: Math.min(options?.maxTokens ?? Infinity, spec.maxOutputTokens) });
    }
    const known = !spec.temporary && provider.sessions.get(this.id);
    const { value: sessionManager, recovered, lost } = await resumeOrRecover({ spec, hasRef: known && known.folder === spec.folder,
      isMissing: error => error.code === 'ENOENT',
      resume: () => {
        const raw = readFileSync(known.ref,'utf8').trim();
        if (!raw) return null;
        let rows;
        try { rows = raw.split('\n').map(line => JSON.parse(line)); } catch { throw Error('Invalid Botkins session file.'); }
        if (rows[0]?.type !== 'session' || !rows[0].id) throw Error('Invalid Botkins session header.');
        return SessionManager.open(known.ref, sessionDir, cwd);
      },
      onMissing: () => {
        provider.sessions.delete(this.id);
        if (spec.hasReplies && !spec.history && spec.historyText === undefined) throw Object.assign(new Error("Botkins no longer has this conversation."), { code: "BOTKINS_SESSION_LOST" });
      },
      create: () => spec.temporary ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, sessionDir) });
    this.lost = recovered && (spec.established || known) ? spec.historyText ?? lost : "";
    this.resumed = !recovered;
    this.plan = this.resumed ? known.plan : undefined;
    this.gate = provider.gateFor(this);
    this.servers = await provider.mcpFor(spec, this);
    await this.loadTools();
    this.instructions = this.ctx ? (spec.instructions ?? '') + (spec.context ?? '') : (spec.instructions ?? "") + (this.tools.has("update_plan") ? "\n\n" + PLAN_INSTRUCTIONS + "\n\n" : "") + this.skills.instructions + (spec.context ?? "");
    const initialModel = this.target();
    const compactionPref = spec.compaction ?? {};
    const compactionModelOverrides = {};
    for (const { name, config } of spec.inference?.providers ?? []) {
      for (const m of config?.models ?? []) {
        if (m?.id && Number.isFinite(m.contextWindow) && m.contextWindow > 0) {
          const c = compactionSettingsForWindow(m.contextWindow, compactionPref);
          compactionModelOverrides[`${name}/${m.id}`] = { reserveTokens: c.reserveTokens, keepRecentTokens: c.keepRecentTokens };
        }
      }
    }
    const baseCompaction = compactionSettingsForWindow(initialModel?.contextWindow, compactionPref);
    const settingsManager = SettingsManager.inMemory({
      compaction: {
        enabled: true,
        reserveTokens: baseCompaction.reserveTokens,
        keepRecentTokens: baseCompaction.keepRecentTokens,
        ...(Object.keys(compactionModelOverrides).length ? { modelOverrides: compactionModelOverrides } : {}),
      },
    });
    const factories = [pi => this.extension(pi)];
    const hasServers = Object.keys(this.servers).length > 0;
    // Pi's MCP extension spills oversized output before tool_result and exposes no spill option.
    if (hasServers) factories.push({ name: "mcp", factory: createMcpExtension({ createTransport: await mcpTransportFactory(spec.shellHome), loadConfig: () => ({ servers: [], errors: [] }), logPath: join(agentDir, "mcp.log"),
      credentials: { forServer: () => ({ load: () => undefined, save() {}, withRefreshLock: fn => fn() }), tokens: () => undefined, remove: () => false } }) });
    // Reviewed Marketplace packages load as Pi's `-e` sources do: their extensions, prompt templates
    // and skills, and nothing of the person's own Pi setup or of the project's .pi folder.
    const packages = packagesFor(spec);
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
      additionalExtensionPaths: packages.map(p => p.path),
      systemPromptOverride: () => undefined, appendSystemPromptOverride: () => [], noPromptTemplates: true, noContextFiles: true, extensionFactories: factories });
    await resourceLoader.reload();
    // A package that fails to load is left out, as Pi leaves out a broken `-e` extension. Botkins' own must load.
    const error = resourceLoader.getExtensions().errors.find(e => !packageOf(e.path, packages));
    if (error) throw new Error("Botkins couldn't load its session extension: " + error.error);
    const customTools = [...this.tools.values()].map(tool => this.cancellable({ ...tool, execute: (...args) => this.tools.get(tool.name).execute(...args) }));
    if (!spec.sourcesOnly) {
      const env = await cliEnv({ BOTKINS_BOT_ID: spec.botId, ...spec.shellHome }, provider.env);
      const call = new AsyncLocalStorage();
      const operations = spec.execution && process.platform !== "win32" ? {
        exec: async (command, folder, options) => {
          const owner = this.spec.execution;
          const host = new Compute(owner.dir);
          let timeout = false;
          try {
            const result = await supervise(host, {
              ...owner, tool: call.getStore(), command, cwd: folder, file: "/bin/bash", args: ["-c", command],
              env: options.env, signal: options.signal, onData: options.onData,
              timeoutMs: options.timeout ? options.timeout * 1000 : null, onTimeout: () => { timeout = true; },
            });
            if (timeout) throw new Error("timeout:" + options.timeout);
            options.signal?.throwIfAborted();
            return { exitCode: result.code };
          } finally { host.close(); }
        },
      } : undefined;
      const bash = harnessShell(createBashToolDefinition(cwd, { operations, spawnHook: ctx => ({ ...ctx, env: { ...env } }) }), cwd);
      customTools.push(this.cancellable({ ...bash, execute: (id, ...args) => call.run(id, () => bash.execute(id, ...args)) }));
      customTools.push(this.cancellable(harnessRead(createReadToolDefinition(cwd))));
    }
    const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: this.runtime, model: initialModel, thinkingLevel: level(this.model.reasoningEffort),
      settingsManager, sessionManager, resourceLoader, noTools: "all", tools: [...(spec.sourcesOnly ? [] : coding), ...this.tools.keys(), ...(hasServers ? ["mcp__*"] : []), ...packageTools(resourceLoader, packages)], customTools });
    this.agentSession = session;
    session.setSteeringMode("all");
    // Capability modules may bind the SDK's UI context (dialogs). Their methods start from the SDK's own no-op UI.
    const base = session.extensionRunner.getUIContext();
    const bindings = this.ctx ? provider.registry.active(spec).map(m => m.binding?.(this.ctx, base)).filter(Boolean) : [];
    await session.bindExtensions(Object.assign({}, ...bindings));
    session.subscribe(event => {
      const owner = provider.registry?.events.get(event.type);
      for (const mapped of owner?.fn(event,this.ctx) ?? []) this.emit(mapped.type,mapped.data);
      sessionEvent(this,event);
    });
    this.sessionStarted = false;
    if (!spec.temporary && !provider.deleting.has(this.id)) provider.sessions.set(this.id, { ref: sessionManager.getSessionFile(), folder: spec.folder, ...(this.plan && { plan: this.plan }) });
  }

  /** The SDK drains the whole steering queue after tool results, before its next model call. */
  async send(message, timeoutMs, onReady) {
    if (this.sending) throw new Error("This conversation is already working.");
    const startedAt = Date.now();
    this.sending = true;
    this.sendDone = Promise.withResolvers();
    this.stopRequested = false;
    let timer;
    let timedOut = false;
    try {
      await this.warm();
      // The session is built and its conversation restored (desktop/turn-timing.mjs).
      this.emit("turn.timing", { phases: { session: Date.now() } });
      if (this.stopRequested || this.closed) return { text: "" };
      const started = !this.sessionStarted && await this.gate.sessionStart(message.prompt);
      this.sessionStarted = true;
      const hooked = await this.gate.prompt(message.prompt);
      if (hooked.block || this.stopRequested || this.closed) return { text: "" };
      // The model meter's settings for this turn (capabilities/meter.capability.mjs) ride on the message, not the session.
      const turn = this.turn = { startedAt, lease:crypto.randomUUID(), toolRegistry:new Map(), rows: new Map(), calls: new Map(), text: "", pending: [], ...(message.meter && { meterSpec: message.meter }) };
      if (timeoutMs > 0) timer = setTimeout(() => { timedOut = true; void this.abort(); }, timeoutMs);
      let prompt = [this.lost, this.mode === "plan" && "Plan mode: do not change any file. Work out a plan, show it, and ask before carrying it out.", started,
        withFiles({ ...message, prompt: hooked.prompt })].filter(Boolean).join("\n\n");
      let images = imagesFor(message);
      let ready = false;
      let round = 0;
      this.emit("user.message", {});
      for (;;) {
        // Only a reviewed package's own command or template is expanded, as on Pi.
        await this.agentSession.prompt(prompt, { images, expandPromptTemplates: isPackageCommand(this, prompt), preflightResult: disposition => {
          if (disposition !== "started" && disposition !== 'handled') return;
          if (ready) return;
          ready = true;
          queueMicrotask(() => onReady?.(next => {
            if (this.turn !== turn || !turn.steerable || this.stopRequested || this.closed || !this.agentSession?.isStreaming) return false;
            // Enqueue synchronously: async template expansion could finish after this turn's last poll.
            const content = [{ type: "text", text: withFiles(next) }, ...(imagesFor(next) ?? [])];
            this.agentSession.agent.steer({ role: "user", content, timestamp: Date.now() });
            turn.steered = true;
            return true;
          }));
        } });
        await Promise.all(turn.pending.splice(0));
        if (timedOut) throw Object.assign(new Error("Botkins took too long to answer."), { code: "BOTKINS_TURN_TIMEOUT" });
        if (this.stopRequested || this.closed) break;
        if (turn.steered) throw new Error("The turn ended before Botkins could deliver your steering message.");
        if (["aborted", "error"].includes(turn.stopReason) || round > 8) break;
        const reason = await this.gate.agentStop(round++ > 0);
        if (!reason) break;
        const next = await this.gate.prompt(reason);
        if (next.block || this.stopRequested) break;
        prompt = next.prompt;
        images = undefined;
        Object.assign(turn, { text: "", gap: false, thinking: null, stopReason: null, error: null });
      }
      this.lost = "";
      const text = turn.text.trim();
      // A reply a content filter cut off partway is not a finished reply (see content-filter.mjs).
      if (turn.stopReason === "error" && isContentFilterError(turn.error)) throw contentFilterError(this.scrubText(errorText(turn.error)));
      if (!text && turn.stopReason === "error") {
        // The main process's display error is scrubbed and carries Pi's extra-usage guidance.
        if (turn.displayError) throw Error(turn.displayError);
        const said = this.scrubText(errorText(turn.error)) || "Botkins couldn't get an answer from the model.";
        throw Error(/out of extra usage/i.test(said) ? said + EXTRA_USAGE : said);
      }
      if (!text && turn.stopReason === "length") throw new Error("Botkins ran out of room before it could answer.");
      return this.textReply(message, text, turn.stopReason);
    } finally {
      clearTimeout(timer);
      if (this.turn?.steered) this.agentSession?.agent.clearSteeringQueue();
      if (this.turn) { this.turn.ended = true; stopRows(this); this.gate.cancel?.(); }
      stopDialogs(this);
      this.turn = null;
      this.sending = false;
      this.sendDone.resolve();
      if (this.stale && !this.provider.deleting.has(this.id)) await this.provider.releaseSession(this.id, { expected: this });
      else this.provider.touch(this);
    }
  }

  /**
   * Answers one question from the conversation so far without adding to it: a single model call
   * over a copy of the current context, with no tools run and no session events. A running turn
   * goes on as it was.
   */
  async sideQuestion(question, signal) {
    await this.warm();
    const { getCurrentTools, normalizeContext } = await import("@earendil-works/pi-ai");
    const { agent } = this.agentSession;
    // The same request a turn's model call makes (Pi's agent loop): its key, identity, context
    // transform (the image cap and the rest) and payload hooks, over a copy of the conversation.
    const config = agent.createLoopConfig();
    const ask = { role: "user", content: [{ type: "text", text: "Side question. Answer it from this conversation, briefly. Don't call tools.\n\n" + question }], timestamp: Date.now() };
    let history = [...(capImages(agent.state.messages, MAX_IMAGES) ?? agent.state.messages), ask];
    if (config.transformContext) history = await config.transformContext(history, signal);
    const messages = await config.convertToLlm(history);
    const apiKey = (config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;
    // The tools stay declared so the cached prefix holds; providers refuse a tool choice with none declared.
    // The turn's Anthropic thread is its own: a side question neither takes nor replaces it.
    const stream = await agent.streamFunction(config.model, normalizeContext({ messages }), { ...config, apiKey, signal, disableContinuation: true, ...(getCurrentTools(messages).length && { toolChoice: "none" }) });
    const reply = await stream.result();
    signal?.throwIfAborted();
    const text = (reply.content ?? []).filter(part => part.type === "text").map(part => part.text).join("").trim();
    if (reply.stopReason === "aborted") throw new Error("The side question was stopped.");
    if (!text && reply.stopReason === "error") throw new Error(this.scrubText(errorText(reply.errorMessage)) || "Botkins couldn't get an answer from the model.");
    if (!text) throw new Error("Botkins returned an empty side answer.");
    return this.scrubText(text);
  }

  async abort() {
    this.stopRequested = true;
    // The SDK still polls steering when an aborted tool returns. Clear it before signalling the tool.
    if (this.turn?.steered) this.agentSession?.agent.clearSteeringQueue();
    stopDialogs(this);
    this.gate?.cancel?.();
    await this.agentSession?.abort();
  }

  /**
   * Gives each call of `tool` its own stop, so cancelTool can end that one call and the turn goes
   * on. The call's signal also follows the turn's, so Stop still ends it as before.
   */
  cancellable(tool) {
    return { ...tool, execute: async (id, input, signal, onUpdate, ctx) => {
      const calls = this.turn?.calls;
      if (!calls) return tool.execute(id, input, signal, onUpdate, ctx);
      const call = { controller: new AbortController(), cancelled: Promise.withResolvers() };
      const follow = () => call.controller.abort(signal.reason);
      if (signal?.aborted) follow(); else signal?.addEventListener("abort", follow, { once: true });
      calls.set(id, call);
      try {
        // A tool that ignores its signal still ends here: the model gets the reason now.
        return await Promise.race([tool.execute(id, input, call.controller.signal, onUpdate, ctx), call.cancelled.promise]);
      } finally {
        signal?.removeEventListener("abort", follow);
        calls.delete(id);
      }
    } };
  }

  /** Ends one running call as a failed call that says `reason`. False when no such call runs now. */
  async cancelTool(id, reason) {
    const call = this.turn?.calls?.get(id);
    if (!call) return false;
    this.turn.calls.delete(id);
    call.cancelled.reject(new Error(reason));
    call.controller.abort(new Error(reason));
    return true;
  }

  async close({ discard = false } = {}) {
    this.closed = true;
    this.handlers.clear();
    if (this.sending) await this.abort();
    if (discard || this.spec.temporary) await this.provider.releaseSession(this.id, { busy: true, expected: this });
    else this.provider.touch(this);
  }

  async release() { await this.starting?.catch(() => {}); await this.dispose(); }
  async dispose() {
    stopDialogs(this);
    await this.gate?.sessionEnd?.();
    if (this.agentSession) {
      await this.agentSession.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      this.agentSession.dispose();
      this.agentSession = null;
    }
    if (this.mcpRecords || this.mcpRelay || this.mcpSse) await closeMcp(this);
    this.runtime = null;
    this.stale = false;
  }

  async currentModel() { return { model: this.model.model, reasoningEffort: this.model.reasoningEffort }; }
  async switchModel(selection) {
    const next = { ...this.model, ...selection };
    if (this.agentSession) {
      await this.agentSession.setModel(this.target(next));
      if (level(next.reasoningEffort)) this.agentSession.setThinkingLevel(level(next.reasoningEffort));
    }
    this.model = next;
  }
  async setMode(mode) { this.mode = mode === "plan" ? "plan" : "interactive"; return true; }
  storedPlan() { return this.plan ?? (this.spec.temporary ? null : this.provider.sessions.get(this.id)?.plan ?? null); }
  async setPlan(plan) {
    this.plan = toTodoResult(plan);
    if (!this.spec.temporary) this.provider.sessions.update(this.id, record => { record.plan = this.plan; });
    this.emit("session.todos_changed", {});
  }
  async todos() { return this.storedPlan() || null; }
  async compact() { await this.warm(); await this.agentSession.compact(); }
  async inventory() {
    await this.warm();
    const names = new Set(this.agentSession.getActiveToolNames());
    const tools = this.agentSession.getAllTools().filter(t => names.has(t.name));
    // The SDK exposes server state through its MCP status command, including servers with no tools.
    const runner = this.agentSession.extensionRunner;
    const command = runner.getCommand("mcp");
    let states;
    if (command && !this.sending) {
      const ctx = runner.createCommandContext();
      const ui = { ...ctx.ui, notify: text => { states = parsePiMcpNotify(text)?.states; } };
      let timer;
      try {
        await Promise.race([command.handler("", { ...ctx, mode: "rpc", ui }), new Promise(resolve => { timer = setTimeout(resolve, 700); })]);
      } finally { clearTimeout(timer); }
    }
    const servers = Object.keys(this.servers).map(name => {
      const found = tools.flatMap(t => {
        if (t.sourceInfo?.path !== "<inline:mcp>" || !t.namespace?.aliases?.includes(name)) return [];
        const identity = mcpIdentity(this,t);
        return identity ? [{...t,name:identity.tool}] : [];
      });
      return { name: this.aliases?.get(name) ?? name, status: states?.get(name) ?? (found.length ? "connected" : "pending"), tools: found };
    });
    for (const name of this.spec.unavailable ?? []) servers.push({name,status:'unavailable',tools:[]});
    const native = this.ctx ? this.provider.registry.active(this.spec).flatMap(m => m.inventory?.(this.ctx) ?? []) : skillChoices(this.skills.list);
    return addPackageChoices(buildInventory({ name: this.provider.name, tools: tools.filter(t => this.tools.has(t.name)), servers, native, compact: true }), this);
  }
  resolvePrompt(prompt, run, chat, host) { return resolvePrompt(this, prompt, run, chat, host); }
}
