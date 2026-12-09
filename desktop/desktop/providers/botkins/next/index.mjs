import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cliEnv } from "../../cli.mjs";
import { OpenCodeProvider, OpenCodeSession } from "../../opencode/index.mjs";
import { PLAN_INSTRUCTIONS, toTodoResult, updatePlanTool } from "../../pi/plan.mjs";
import { missingConversation, serversWithTokens } from "../../sessions.mjs";
import { skillSupport } from "../../skills.mjs";
import { AGENT, agentId, COMPACTION_SYSTEM, engineCompaction, sharedCompaction, engineConfig, engineDirs, engineEnv, engineModelRef, engineProviders, projectContext, providerScope, removeEngineConfig, sessionPrompt, shellEnv, writeEngineConfig } from "./config.mjs";
import { EngineInstall } from "./install.mjs";
import { trustedPrompts } from "../../../harness/next-scrub.mjs";
import { STABLE_BRIDGE } from "../../../harness/next-names.mjs";
import { abortBridgeTools, agentStopHook, cancelBridgeTool, errorOccurredHook, hasPreToolHook, hookAskCard, hookedTool, postToolUse, preToolUse, sessionEndHook, sessionStartHook, userPromptHook } from "./hooks.mjs";
import { scrubDetails, scrubText } from "../gate.mjs";
import { contentFilterError, isContentFilterError } from "../../content-filter.mjs";
import { meterLine, priceOf } from "../capabilities/meter.capability.mjs";
import { resultFilters } from "../../../harness/next-results.mjs";
import { nextTimings } from "../../../harness/next-timing.mjs";
import { nextContexts } from "../../../harness/next-context.mjs";
import { isDeepStrictEqual } from "node:util";

/** How long a parked warm session stays ready before its config and bridge are released. */
const IDLE_MS = 15 * 60 * 1000;
/** Maximum number of idle warm sessions kept ready in the pool (oldest idle evicted first). */
const MAX_WARM = 8;

/**
 * The engine's own tools that reach past Botkins: its code runner, skills, web search, web fetch,
 * browser and subagents, and its own namespace. Botkins' tools (web tools included) come on the
 * bridge, chosen and approved the Botkins way.
 */
/** The engine's own tools that a plugin pre-tool hook sees before they run. */
export const NATIVE_TOOLS = ["read", "grep", "glob", "list", "shell", "edit", "patch", "write"];

/** Native read-only file inspection tools that ask in "ask" mode (matching Standard Gate). */
const NATIVE_READ_TOOLS = ["read", "grep", "glob", "list"];

// "question" is the engine's own way to ask the person. Botkins' ask_user and ask_person on the
// bridge are the only ones, so the tool policy that keeps them from helpers, routines, tasks,
// panels, workflows and channels decides, as on the Standard engine (which has no native ask tool).
export const ENGINE_DENIED = ["execute", "skill", "websearch", "webfetch", "browser", "subagent", "task", "todowrite", "question", "opencode_*"];

/** How many times one changed call is refused with "call again with these arguments" before it is denied. */
const MAX_HOOK_REWRITES = 2;

/** How long a rewritten config has to show the session's agent before the session starts anyway. */
const AGENT_WAIT_MS = 10000;

/** Events that come between two parts of the same reply text, so they don't show its held-back tail. */
const STREAM_QUIET = new Set(["assistant.reasoning_delta", "assistant.reasoning", "assistant.intent", "tool.execution_progress", "tool.shell_output", "task.changed"]);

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
    this.plan = this.storedPlan() ?? { rows: [], dependencies: [] };
    this.mcpSecrets = new Set();
    // This session's own connections in the engine's config: the gateway's address is the session's.
    this.scope = providerScope(spec.sessionId);
    // Each tool call's name and input (for hooks), the calls that failed, and the results already checked.
    this.calls = new Map();
    this.failedCalls = new Set();
    this.filtered = new Map();
    this.activeBridgeCalls = new Set();
    this.meterLines = new Map();
    this.resultFilter = (result) => this.filterResult(result);
    provider.results.set(this.bridgeName, this.resultFilter);
    this.timingHook = (phase, at) => {
      if (phase === "cacheWrites") return void this.noteCacheWrites(at);
      if (!this.turn) return;
      if (phase === "toolSchema") {
        if (!this.sending || !this.sendTiming || this.sendTiming.has("toolSchema")) return;
        this.sendTiming.add("toolSchema");
        this.emit("turn.timing", { phases: {}, toolSchema: at });
        return;
      }
      this.markTiming(phase, at);
    };
    provider.timings.set(this.bridgeName, this.timingHook);
    provider.timings.setRetention?.(this.bridgeName, spec.cacheRetention ?? "short");
    this.parked = false;
    this.idleTimer = null;
    this.needsSync = false;
    this.reusedWarm = false;
    this.serverRunning = null;
    this.sendTiming = null;
  }
  emit(type, data, id, agentId) {
    const field = type === "assistant.message_delta" ? "deltaContent" : type === "tool.shell_output" ? "text" : null;
    if (field && typeof data?.[field] === "string") {
      // A secret split across two deltas is whole in the joined live text and its recovery draft,
      // so each stream holds back a tail long enough to hide one until the next delta or its end.
      const toolCallId = field === "text" ? data.toolCallId : undefined;
      const shown = this.streamText((toolCallId ?? "reply") + "\n" + (agentId ?? ""), data[field], toolCallId, agentId);
      if (shown) super.emit(type, { ...scrubDetails(this, data), [field]: shown }, id, agentId);
      return;
    }
    // A tool call, usage or any other step ends the reply text before it: show its held tail first.
    // A shell command's output ends with its tool.
    if (type === "tool.execution_complete") this.flushStreams((held) => held.toolCallId === data?.toolCallId);
    else if (!STREAM_QUIET.has(type)) this.flushStreams((held) => !held.toolCallId && held.agentId === agentId);
    const clean = data && typeof data === "object" ? scrubDetails(this, data) : data;
    super.emit(type, clean, id, agentId);
  }
  /**
   * How many characters of a live stream to hold back: the longest form a known secret can take in
   * text (credentials.mjs scrub: as it is, JSON-escaped, URL-encoded, base64), less one. Infinity
   * when the secrets can't be read, so nothing shows before the end (where scrubText withholds it).
   */
  streamHold() {
    try {
      const { spec } = this;
      const supplied = typeof spec.scrubSecrets === "function" ? spec.scrubSecrets() : spec.scrubSecrets;
      const secrets = [...(supplied ?? []), ...(spec.inference?.providers ?? []).map((p) => p.config?.apiKey), ...(this.mcpSecrets ?? [])];
      let longest = 0;
      for (const secret of secrets) {
        if (typeof secret !== "string" || !secret) continue;
        longest = Math.max(longest, JSON.stringify(secret).length, encodeURIComponent(secret).length, Math.ceil(Buffer.byteLength(secret) / 3) * 4);
      }
      return Math.max(0, longest - 1);
    } catch {
      return Infinity;
    }
  }
  /** Adds one delta to a live stream and returns the scrubbed text that can be shown now. */
  streamText(key, delta, toolCallId, agentId) {
    const streams = (this.liveStreams ??= new Map());
    const text = (streams.get(key)?.text ?? "") + delta;
    // A secret that starts before the cut ends inside `text` (the tail is one shorter than any secret),
    // so it is whole here: move the cut back until scrubbing the two halves hides what scrubbing all does.
    let cut = Math.max(0, text.length - this.streamHold());
    const whole = scrubText(this, text);
    while (cut > 0 && scrubText(this, text.slice(0, cut)) + scrubText(this, text.slice(cut)) !== whole) cut--;
    streams.set(key, { text: text.slice(cut), toolCallId, agentId });
    return cut ? scrubText(this, text.slice(0, cut)) : "";
  }
  /**
   * The engine took a steer: the reply before it has ended, so what was held back is shown. Not
   * before (at the steer's POST): the engine can still be streaming that reply, and a secret split
   * across an early flush would show whole.
   */
  steerDelivered() {
    this.flushStreams((held) => !held.toolCallId);
  }
  /** Shows what the live streams `which` picks (all of them by default) held back, scrubbed. */
  flushStreams(which = () => true) {
    const streams = this.liveStreams;
    if (!streams?.size) return;
    for (const [key, held] of [...streams]) {
      if (!which(held)) continue;
      streams.delete(key);
      if (!held.text) continue;
      const text = scrubText(this, held.text);
      if (held.toolCallId) super.emit("tool.shell_output", { toolCallId: held.toolCallId, text }, undefined, held.agentId);
      else super.emit("assistant.message_delta", { deltaContent: text }, undefined, held.agentId);
    }
  }
  scrubOutput(text) {
    return scrubText(this, text);
  }
  async preparePrompt(message) {
    const started = await sessionStartHook(this, message.prompt);
    const hooked = await userPromptHook(this, message.prompt);
    if (hooked.block) return { block: true, message };
    const prompt = [started, hooked.prompt].filter(Boolean).join("\n\n");
    return { block: false, message: { ...message, prompt } };
  }
  async prepareSteer(message) {
    const hooked = await userPromptHook(this, message.prompt);
    if (hooked.block) return { block: true, message };
    return { block: false, message: { ...message, prompt: hooked.prompt } };
  }
  async afterTurnStop(_turn) {
    const reason = await agentStopHook(this);
    if (!reason) return null;
    const next = await userPromptHook(this, reason);
    if (next.block || this.stopRequested || this.closed) return null;
    return next.prompt;
  }
  promptPayload(message, options) {
    const payload = super.promptPayload(message, options);
    const dirs = (message?.attachments ?? []).filter((a) => a.kind === "directory" && a.path).map((a) => "- " + a.path);
    if (!dirs.length) return payload;
    return { ...payload, text: payload.text + "\n\nAttached:\n" + dirs.join("\n") };
  }
  async resolveServers() {
    const servers = await super.resolveServers();
    this.mcpSecrets ??= new Set();
    for (const server of Object.values(servers)) {
      for (const value of Object.values(server?.headers ?? {})) {
        if (typeof value !== "string" || !value) continue;
        this.mcpSecrets.add(value);
        if (/^Bearer /i.test(value)) this.mcpSecrets.add(value.slice(7));
      }
      for (const value of Object.values(server?.env ?? {})) {
        if (typeof value === "string" && value.length >= 8) this.mcpSecrets.add(value);
      }
    }
    return servers;
  }
  onAbort() {
    abortBridgeTools(this);
    this.flushStreams();
  }
  async formatFailure(raw) {
    const said = this.provider.say(raw);
    const clean = scrubText(this, said);
    if (isContentFilterError(said) || isContentFilterError(clean)) return contentFilterError(clean);
    if (!this.stopRequested) {
      const display = await errorOccurredHook(this, clean || this.provider.brand + " couldn't finish this reply.");
      return new Error(display);
    }
    return new Error(clean || this.provider.brand + " couldn't finish this reply.");
  }
  async sideQuestion(question) {
    return scrubText(this, await super.sideQuestion(question));
  }
  async cancelTool(id, reason) {
    if (!this.turn) return false;
    if (cancelBridgeTool(this, id, reason)) return true;
    return await super.cancelTool(id, reason);
  }
  /**
   * Anthropic's own split of one answer's cache writes, read by the gateway as the answer passed
   * (harness/next-cache-writes.mjs). Kept until the step it belongs to ends (cacheWrite1h).
   */
  noteCacheWrites(split) {
    const hour = split?.cacheWrite1h ?? 0;
    const total = hour + (split?.cacheWrite5m ?? 0);
    if (!(total > 0)) return;
    const reported = (this.reportedCacheWrites ??= []);
    reported.push({ total, hour });
    if (reported.length > 64) reported.shift();
  }
  /**
   * The 1-hour part of a step's cache writes: what Anthropic said for that step's answer (matched
   * by its total, as helpers' steps can end out of order), else the assumption that every write is
   * 1h when the longer cache is on, since the gateway gives every cache mark of a Claude request
   * (Anthropic Messages: a Claude plan or key, Copilot's Claude) a 1-hour ttl then (applyLongCache)
   * and the engine sets none of its own.
   */
  cacheWrite1h(cacheWrite) {
    const reported = this.reportedCacheWrites ?? [];
    const at = reported.findIndex((entry) => entry.total === cacheWrite);
    if (at >= 0) return Math.min(reported.splice(at, 1)[0].hour, cacheWrite);
    if (this.spec.cacheRetention !== "long") return 0;
    const entry = (this.spec.inference?.providers ?? []).find((p) => p?.name === this.model?.source);
    return entry?.config?.api === "anthropic-messages" ? cacheWrite : 0;
  }
  onStepUsage(tokens, cacheWrite1h = 0) {
    const turn = this.turn;
    if (!turn || !tokens) return;
    const m = (turn.meter ??= { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, apiCost: 0, priced: true, startedAt: turn.started ?? Date.now() });
    const input = tokens.input ?? 0;
    const output = (tokens.output ?? 0) + (tokens.reasoning ?? 0);
    const cacheRead = tokens.cache?.read ?? 0;
    const cacheWrite = tokens.cache?.write ?? 0;
    m.requests++;
    m.input += input;
    m.cacheRead += cacheRead;
    m.cacheWrite += cacheWrite;
    m.output += output;
    const spec = turn.meterSpec;
    const cost = priceOf(
      {
        model: this.model?.model,
        input,
        output,
        cacheRead,
        cacheWrite,
        cacheWrite1h,
        ...(spec?.speed && { speed: spec.speed }),
      },
      spec?.overrides,
      spec?.pricesDir,
    );
    if (cost === null) m.priced = false;
    else m.apiCost += cost;
    const limit = spec?.contextLimit || this.contextLimit();
    if (limit) m.context = { current: input + cacheRead + cacheWrite + output, limit };
  }
  markTiming(phase, at = Date.now()) {
    if (!this.sending || !this.sendTiming || this.sendTiming.has(phase)) return;
    this.sendTiming.add(phase);
    this.emit("turn.timing", { phases: { [phase]: at } });
  }
  onHostReady() {
    this.markTiming("host");
  }
  onSessionReady() {
    this.markTiming("session");
  }
  canReuse(spec) {
    return (
      !spec.temporary &&
      !this.closed &&
      this.parked &&
      !this.sending &&
      !this.releaseAfterTurn &&
      Boolean(this.sessionId) &&
      this.spec.folder === spec.folder &&
      Boolean(this.spec.sourcesOnly) === Boolean(spec.sourcesOnly) &&
      Boolean(this.provider.running) &&
      this.serverRunning === this.provider.running
    );
  }
  /** Rebinds a parked warm session to a follow-up turn's spec without rewriting unchanged config or MCPs. */
  reopen(spec) {
    const prevSkills = this.spec.skills;
    const prevSourcesOnly = this.spec.sourcesOnly;
    this.parked = false;
    this.closed = false;
    this.spec = spec;
    this.model = { ...spec.model };
    if (!isDeepStrictEqual(spec.skills, prevSkills) || Boolean(spec.sourcesOnly) !== Boolean(prevSourcesOnly)) this.skills = skillSupport(spec);
    const { providers, unsupported } = engineProviders(spec.inference, this.scope, this.bridgeName, { maxOutputTokens: spec.maxOutputTokens });
    this.provider.scoped.set(this.scope, { owner: this, providers, compaction: engineCompaction(spec.compaction) });
    this.provider.unsupported = unsupported;
    this.provider.results.set(this.bridgeName, this.resultFilter);
    this.provider.timings.set(this.bridgeName, this.timingHook);
    this.provider.timings.setRetention?.(this.bridgeName, spec.cacheRetention ?? "short");
    if (!this.planSet) {
      const saved = this.storedPlan();
      if (saved) this.plan = saved;
    }
    const tools = this.bridgeTools();
    if (this.bridge) {
      if (spec.handlers && tools.length) this.bridge.set(tools);
      else this.bridge.close();
    }
    this.needsSync = true;
    this.reusedWarm = true;
    this.resumed = true;
  }
  session() {
    if (this.sessionId && !this.needsSync) return Promise.resolve(this.sessionId);
    if (this.sessionId && this.needsSync) {
      this.syncing ??= this.syncWarm().finally(() => {
        this.syncing = null;
      });
      return this.syncing;
    }
    return super.session();
  }
  async start() {
    const id = await super.start();
    this.serverRunning = this.provider.running;
    this.needsSync = false;
    this.reusedWarm = false;
    return id;
  }
  /** Syncs only changed MCPs, agent/config, model, rules, or shell env on a warm session. */
  async syncWarm() {
    const { provider, spec } = this;
    const api = await provider.server();
    const tools = this.bridgeTools();
    if (spec.handlers && tools.length) {
      if (!this.bridge) this.bridge = await provider.bridge.open(tools, { key: provider.id + ":" + spec.sessionId });
      else this.bridge.set(tools);
    } else if (this.bridge && this.sending) {
      this.bridge.close();
      await provider.deleteMcp(api, this.location, this.bridgeName);
      this.bridge = null;
    }
    await this.putServers(api, await this.resolveServers());
    const agent = await this.agent();
    const wanted = this.modelRef();
    const rules = this.rules();
    try {
      if (this.appliedAgent !== agent) {
        await api.post("/api/session/" + this.sessionId + "/agent", { agent });
        this.appliedAgent = agent;
      }
      if (!isDeepStrictEqual(this.appliedModel, wanted)) {
        await api.post("/api/session/" + this.sessionId + "/model", { model: wanted });
        this.appliedModel = structuredClone(wanted);
      }
      if (!isDeepStrictEqual(this.appliedRules, rules)) {
        await api.patch("/api/session/" + this.sessionId, { permissions: rules });
        this.appliedRules = structuredClone(rules);
      }
      if (!spec.sourcesOnly) {
        const variables = shellEnv(await provider.shellBase());
        if (!isDeepStrictEqual(this.appliedEnv, variables)) {
          await api.put("/api/session/" + this.sessionId + "/environment", { variables });
          this.appliedEnv = variables;
        }
      }
    } catch (error) {
      if (error?.status === 404 || missingConversation(error)) return await this.recoverMissingSession();
      throw error;
    }
    provider.attach(this);
    this.needsSync = false;
    return this.sessionId;
  }
  async recoverMissingSession() {
    this.reusedWarm = false;
    this.needsSync = false;
    this.provider.detach(this);
    // Only the engine's session is gone: the saved plan and folder stay with the conversation.
    if (!this.spec.temporary) this.forgetRef();
    this.sessionId = null;
    this.starting = null;
    return await super.session();
  }
  contextLimit() {
    const entry = (this.spec.inference?.providers ?? []).find((p) => p?.name === this.model?.source);
    const model = entry?.config?.models?.find((m) => m?.id === this.model?.model);
    return model?.contextWindow > 0 ? model.contextWindow : undefined;
  }
  modelRef() {
    return engineModelRef(this.model, this.scope);
  }
  rules() {
    const deny = (action) => ({ action, resource: "*", effect: "deny" });
    const ask = (action) => ({ action, resource: "*", effect: "ask" });
    const readAsks = !this.spec.sourcesOnly && this.spec.approval === "ask" ? NATIVE_READ_TOOLS.map(ask) : [];
    // Botkins' own subagent tool runs helpers on the bridge, as on the Standard engine; the engine's is off.
    // "opencode_*" is the engine's own namespace (worktrees, sessions, artifacts, automations, models).
    return [...super.rules(), ...readAsks, ...this.hookRules(), ...ENGINE_DENIED.map(deny)];
  }
  bridgeTools() {
    const plan = !this.spec.temporary && !this.spec.sourcesOnly ? [updatePlanTool(this)] : [];
    // Plugin hooks and secret scrubbing run on every Botkins tool call, as the Standard engine's Gate runs them.
    return [...super.bridgeTools(), ...plan].map((tool) => hookedTool(this, tool));
  }
  /**
   * With a plugin pre-tool hook, every engine tool and MCP tool that the session actually permits
   * asks first, so the hook decides on that ask, approve-all included. Actions that are already
   * denied by the session's rules (such as sources-only or plan-mode edits) stay denied: a hook
   * rule never re-opens a denied tool. Botkins' own tools run their hooks on the bridge.
   */
  hookRules() {
    if (!hasPreToolHook(this.spec) || this.spec.sourcesOnly) return [];
    const ask = (action) => ({ action, resource: "*", effect: "ask" });
    const servers = Object.keys(this.spec.mcpServers ?? {}).map((name) => name + "_*");
    return [...NATIVE_TOOLS, ...servers]
      .filter((action) => this.baseEffect(action) !== "deny")
      .map(ask);
  }
  /** What the session's rules say for an action without the hook's asks: the last rule that matches wins. */
  baseEffect(action) {
    const matches = (pattern) => new RegExp("^" + pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$").test(action);
    const readAsks = !this.spec.sourcesOnly && this.spec.approval === "ask" ? NATIVE_READ_TOOLS.map((name) => ({ action: name, effect: "ask" })) : [];
    let effect = "ask";
    for (const rule of [...super.rules(), ...readAsks, ...ENGINE_DENIED.map((name) => ({ action: name, effect: "deny" }))]) if (matches(rule.action)) effect = rule.effect;
    return effect;
  }
  /** The call an ask is for: waits until the complete `session.tool.called` event arrives with its full input. */
  async callFor(id) {
    for (let waited = 0; id && !this.calls.get(id)?.complete && waited < 2000; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
    const entry = id ? this.calls.get(id) : null;
    return entry?.complete ? entry : null;
  }
  /**
   * On an ask, absolute session denials win first so a hook can never re-open a denied tool
   * (sources-only, plan-mode edits, or ENGINE_DENIED). Then a plugin's pre-tool hook decides with
   * the call's verified complete arguments; if the complete call never arrived (e.g. a dropped SSE
   * event or missing source id), fail closed and reject rather than letting unverified arguments
   * through. The engine can only run a call as the model wrote it, so a hook that changes the
   * arguments gets the call refused, with the changed arguments for the model to call again.
   */
  async permission(request) {
    if (!hasPreToolHook(this.spec)) return super.permission(request);
    // A steer admitted while the hook below still runs voids this request (openAsk).
    const epoch = this.askEpoch ?? 0;
    const api = await this.provider.serverIfRunning();
    const reply = this.permissionReply(api, request);
    const effect = this.baseEffect(request.action);
    if (effect === "deny") return void reply("reject", "This tool isn't available here.");
    const call = await this.callFor(request.source?.id);
    if (!call) return void reply("reject", "Could not verify the tool arguments before running it. Please try again.");
    const [tool, server] = this.toolName(call.name ?? this.tools.get(request.source?.id)?.name ?? request.action);
    const args = call.input;
    const pre = await preToolUse(this, server ? server + "-" + tool : tool, args, request.source?.id ?? "");
    if (pre.deny) return void reply("reject", pre.reason);
    if (!isDeepStrictEqual(pre.input, args)) {
      // A hook that changes the call each time it is made (even differently each time) would have
      // the model call it forever: a tool's call is offered changed twice, then refused for good this turn.
      const rewrites = (this.turn ? (this.turn.hookRewrites ??= new Map()) : new Map());
      const key = (server ? server + "-" : "") + tool;
      const count = (rewrites.get(key) ?? 0) + 1;
      rewrites.set(key, count);
      if (count > MAX_HOOK_REWRITES) return void reply("reject", "A plugin changed this call again, and it can't run changed. Don't call " + tool + " with these arguments again in this turn.");
      return void reply("reject", "A plugin changed this call, and it can't run changed. If the change still fits, call the tool again with these arguments: " + JSON.stringify(pre.input));
    }
    // A plugin's "ask" always reaches the person, never remembered (an earlier "Always allow"
    // doesn't answer it), with the plugin's words on the card, as on the Standard engine's Gate.
    if (pre.ask) {
      if (!this.spec.handlers || !this.turn) return void reply("reject");
      return this.askPermission(reply, hookAskCard(tool, args, pre.reason, server ? server + "-" + tool : tool), epoch);
    }
    // A steer admitted while the hook ran voids the request, as askPermission settles it (openAsk).
    if (effect === "allow") return void reply(epoch === (this.askEpoch ?? 0) ? "once" : "reject");
    return super.permission(request, epoch);
  }
  /**
   * Opens the conversation ahead of its first message (a chat the person opened): the engine, its
   * session, the bot's MCP servers and agent. The session is parked when the workspace closes it,
   * and the chat's next turn takes it over. Opened with no turn, it has no bridge, so it tells and
   * offers nothing. An engine that isn't installed yet isn't downloaded for this.
   */
  async warm() {
    if (this.closed) throw new Error("This session is closed.");
    const { provider } = this;
    if (!provider.running && !provider.connect) {
      const found = await provider.install.findInstalled?.().catch(() => null);
      if (!found) return;
    }
    await this.session();
  }
  /**
   * The result filter the gateway runs on each tool result before the model sees it (harness/
   * next-results.mjs): secret scrubbing, and for the engine's own tools and MCP tools the plugins'
   * post-tool hooks, as the Standard engine's Gate does. Botkins' bridge tools ran their hooks
   * already, so they are only scrubbed. Each result is checked once; the model's later requests
   * carry it again unchanged.
   */
  async filterResult({ id, text, isLast = false }) {
    const key = id + "\0" + text;
    let out;
    if (this.filtered.has(key)) {
      out = scrubText(this, this.filtered.get(key));
    } else {
      const name = this.calls.get(id)?.name ?? this.tools.get(id)?.name;
      if (!name || name.startsWith(this.bridgeName + "_")) out = scrubText(this, text);
      else {
        const [tool, server] = this.toolName(name);
        out = await postToolUse(this, server ? server + "-" + tool : tool, this.calls.get(id)?.input ?? {}, text, this.failedCalls.has(id), id ?? "");
      }
      if (this.filtered.size > 500) this.filtered.delete(this.filtered.keys().next().value);
      this.filtered.set(key, out);
    }
    // Cache-safe model meter parity (capabilities/meter.capability.mjs): once attached to a tool
    // result id, the same line is re-attached byte-identically on every later request; when meter
    // is on, the newest tool result gets a fresh line.
    if (id) {
      let line = this.meterLines.get(id);
      if (!line && isLast && this.turn?.meterSpec?.on && this.turn?.meter) {
        const spec = this.turn.meterSpec;
        line = meterLine({ turn: this.turn.meter, chat: { apiCost: spec.chatApi ?? 0, priced: spec.chatPriced !== false } });
        if (this.meterLines.size > 2000) this.meterLines.delete(this.meterLines.keys().next().value);
        this.meterLines.set(id, line);
      }
      if (line) out = out + "\n\n" + line;
    }
    return out;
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
    this.appliedAgent = agent;
    // Shell commands run with the person's own environment (home, git and gh settings), as on the
    // Standard engine; the engine itself stays in Botkins' folders.
    if (!this.spec.sourcesOnly) {
      const variables = shellEnv(await this.provider.shellBase());
      await api.put("/api/session/" + info.id + "/environment", { variables });
      this.appliedEnv = variables;
    } else {
      this.appliedEnv = null;
    }
  }
  /** The saved plan, an empty one included (a cleared checklist), as the Standard engine keeps it. */
  storedPlan() {
    if (this.spec.temporary) return null;
    const record = this.provider.sessions?.get(this.id);
    return record?.folder === this.spec.folder && Array.isArray(record?.plan?.rows) ? record.plan : null;
  }
  async setPlan(plan) {
    this.plan = toTodoResult(plan) ?? { rows: [], dependencies: [] };
    this.planSet = true;
    if (!this.spec.temporary && this.provider.sessions) {
      const prev = this.provider.sessions.get(this.id);
      this.provider.sessions.set(this.id, { ...(prev && typeof prev === "object" ? prev : {}), folder: this.spec.folder, plan: this.plan });
    }
    this.emit("session.todos_changed", {});
  }
  async todos() {
    if (this.planSet) return this.plan;
    return this.storedPlan() ?? (await super.todos());
  }
  async switchModel(selection) {
    this.model = { ...selection };
    if (!this.sessionId || this.needsSync) return;
    const api = await this.provider.server();
    // The prompt is the model's own (resolvePromptProfile), so a new model gets its agent too.
    const agent = await this.agent();
    if (this.appliedAgent !== agent) {
      await api.post("/api/session/" + this.sessionId + "/agent", { agent });
      this.appliedAgent = agent;
    }
    const wanted = this.modelRef();
    if (!isDeepStrictEqual(this.appliedModel, wanted)) {
      await api.post("/api/session/" + this.sessionId + "/model", { model: wanted });
      this.appliedModel = structuredClone(wanted);
    }
  }
  async send(message, timeoutMs, onReady) {
    this.sendTiming = new Set();
    // A split reported for a request whose step never ended (a stopped turn) can't price this turn's.
    this.reportedCacheWrites = [];
    try {
      return await super.send(message, timeoutMs, onReady);
    } catch (error) {
      error.message = scrubText(this, error.message);
      throw error;
    } finally {
      this.flushStreams();
      this.sendTiming = null;
      this.reusedWarm = false;
      // Released during the turn: let go once it has ended.
      if (this.releaseAfterTurn) await this.dispose().catch(() => {});
    }
  }
  canPark() {
    return (
      !this.spec.temporary &&
      Boolean(this.sessionId) &&
      !this.turn &&
      !this.sending &&
      !this.releaseAfterTurn &&
      this.provider.scoped.get(this.scope)?.owner === this &&
      Boolean(this.provider.running) &&
      this.serverRunning === this.provider.running &&
      !this.provider.stopping
    );
  }
  async close({ discard = false } = {}) {
    if (discard) return await this.dispose();
    if (this.closed || this.parked) return;
    if (!this.canPark()) return await this.dispose();
    this.parked = true;
    this.handlers.clear();
    this.provider.detach(this);
    // Keep the endpoint alive for reuse while refusing out-of-turn tool calls.
    this.bridge?.close();
    await this.provider.park(this);
  }
  dispose() {
    return (this.disposing ??= this.doDispose());
  }
  async doDispose() {
    if (this.closed) return;
    this.parked = false;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.provider.warm.get(this.id) === this) this.provider.warm.delete(this.id);
    const hasReplacement = () => [...this.provider.live].some((other) => other !== this && other.id === this.id);
    abortBridgeTools(this, "The conversation was closed.");
    await super.close({ keepBridge: hasReplacement() });
    await sessionEndHook(this, "complete").catch(() => {});
    this.mcpSecrets?.clear();
    if (!hasReplacement() && !this.spec.temporary) this.provider.bridge?.forget(this.provider.id + ":" + this.id);
    this.provider.results.delete(this.bridgeName, this.resultFilter);
    this.provider.timings.delete(this.bridgeName, this.timingHook);
    this.provider.timings.deleteRetention?.(this.bridgeName);
    // A one-shot session's fitting state goes with it, so it never pushes out a chat's.
    if (this.spec.temporary && !hasReplacement()) nextContexts.delete(this.bridgeName);
    this.provider.forget(this);
  }
  /** The engine's subagent tool is named "subagent" and takes `agent`; events read the same as on Standard. */
  received(event) {
    const { type, data } = event;
    if (type === "session.tool.input.started" && data?.id) {
      const prev = this.calls.get(data.id);
      if (!prev?.complete) this.calls.set(data.id, { name: data.name, input: prev?.input ?? {}, complete: false });
    }
    if (type === "session.tool.called" && data?.id) this.calls.set(data.id, { name: data.name ?? this.calls.get(data.id)?.name ?? this.tools.get(data.id)?.name, input: data.input ?? {}, complete: true });
    if (type === "session.tool.failed" && data?.id) this.failedCalls.add(data.id);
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
  constructor({ dataDir, bridge, install, baseEnv, trusted = trustedPrompts, results = resultFilters, timings = nextTimings, idleMs = IDLE_MS, maxWarm = MAX_WARM, ...rest }) {
    super({ dataDir: join(dataDir, "next"), bridge, ...rest });
    this.dirs = engineDirs(join(dataDir, "next"));
    // While the engine downloads, each waiting turn says so (its status line), instead of seeming stuck.
    this.install = install ?? new EngineInstall({ dir: join(dataDir, "next", "bin"), onInstall: () => this.installing() });
    this.baseEnv = baseEnv;
    this.idleMs = idleMs;
    this.maxWarm = maxWarm;
    this.agentPrompts = new Map();
    this.trusted = trusted;
    // Each open session's tool-result filter, by its bridge name; the gateway runs it (harness/next-results.mjs).
    this.results = results;
    // Each open session's turn-timing callback, by its bridge name; the gateway reports request/response (harness/next-timing.mjs).
    this.timings = timings;
    // Compaction runs as the engine's compaction agent, with Botkins' (Standard's) prompt.
    this.trusted.set(this.trustKey("compaction"), COMPACTION_SYSTEM);
    this.bySession = new Map();
    // Each session's connections, by its scope (providerScope): { owner, providers, compaction }.
    // The owner is the open session that wrote them; its disposal removes them.
    this.scoped = new Map();
    // Every session from when it opens until it is disposed (active or parked warm), so a release
    // never misses one that is starting or parked.
    this.live = new Set();
    // Idle warm sessions kept ready for follow-up turns, in LRU order (oldest first).
    this.warm = new Map();
    this.writtenConfig = null;
    this.stopping = false;
    this.unsupported = [];
  }
  /** Single empty isolated folder reused by sources-only turns (already the engine server's cwd). */
  isolatedDir() {
    if (!this._isolatedReady) {
      mkdirSync(this.dirs.server, { recursive: true, mode: 0o700 });
      this._isolatedReady = true;
    }
    return this.dirs.server;
  }
  onServerExit() {
    super.onServerExit();
    const parked = [...this.warm.values()];
    this.warm.clear();
    this.writtenConfig = null;
    for (const session of parked) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
      session.parked = false;
    }
    return Promise.all(parked.map((session) => session.dispose().catch(() => {})));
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
  /** Pre-starts the engine server when the verified binary is already installed locally (never triggers a download). */
  async prewarm() {
    if (this.running || this.starting || this.stopping) return;
    if (!this.connect) {
      const found = await this.install.findInstalled?.().catch(() => null);
      if (!found) return;
    }
    await this.server().catch(() => {});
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
    // Reclaim a parked warm session for this chat synchronously so idle/cap eviction cannot race.
    const warm = !spec.temporary ? this.warm.get(spec.sessionId) : null;
    if (warm) {
      this.warm.delete(spec.sessionId);
      clearTimeout(warm.idleTimer);
      warm.idleTimer = null;
      if (warm.canReuse(spec)) {
        warm.reopen(spec);
        return warm;
      }
      await warm.dispose().catch(() => {});
    }
    const session = new NextSession(this, spec);
    // The session's connections, from Botkins' own sign-ins and keys (no second sign-in), under
    // its own ids: another chat's address (its Claude session, its speed) never serves this one.
    const { providers, unsupported } = engineProviders(spec.inference, session.scope, session.bridgeName, { maxOutputTokens: spec.maxOutputTokens });
    // A newer session of the same chat takes the scope over; the older one's close leaves it be.
    this.scoped.set(session.scope, { owner: session, providers, compaction: engineCompaction(spec.compaction) });
    this.unsupported = unsupported;
    this.live.add(session);
    return session;
  }
  /** Parks an idle non-temporary session behind the idle TTL and pool cap. */
  async park(session) {
    if (this.maxWarm <= 0) return await session.dispose();
    this.warm.delete(session.id);
    this.warm.set(session.id, session);
    clearTimeout(session.idleTimer);
    if (this.idleMs > 0) {
      session.idleTimer = setTimeout(() => {
        void this.evict(session);
      }, this.idleMs);
      session.idleTimer.unref?.();
    }
    while (this.warm.size > this.maxWarm) {
      const oldest = [...this.warm.values()].find((entry) => entry !== session);
      if (!oldest) break;
      await this.evict(oldest);
    }
  }
  async evict(session) {
    if (!session.parked || this.warm.get(session.id) !== session) return;
    this.warm.delete(session.id);
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
    await session.dispose().catch(() => {});
  }
  /** A disposed session's agent and connections leave the config, unless a newer session of its chat owns them. */
  forget(session) {
    this.live.delete(session);
    if (this.warm.get(session.id) === session) this.warm.delete(session.id);
    const scope = this.scoped.get(session.scope)?.owner === session && this.scoped.delete(session.scope);
    const agent = this.forgetAgent(session);
    // The file on disk follows: a disposed chat's prompt and connections leave it now, not at the
    // next write. A newer session of the chat keeps its own, and an unstarted session whose data
    // was never written to disk triggers no rewrite (writeConfig checks writtenConfig).
    if ((scope || agent) && existsSync(this.dirs.file)) this.writeConfig();
  }
  /** Lets go of open or warm sessions: an idle one now, one in a turn or still starting (with `busy`) when that ends. */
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
    await session.dispose().catch(() => {});
  }
  async deleteSession(sessionId) {
    await Promise.all([...this.live].filter((session) => session.id === sessionId).map((session) => session.dispose().catch(() => {})));
    await super.deleteSession(sessionId);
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
    if (previous === id && this.agentPrompts.has(id) && existsSync(this.dirs.file)) {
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
  writeConfig({ force = false } = {}) {
    const scopes = [...this.scoped.values()];
    const providers = Object.assign({}, ...scopes.map((scope) => scope.providers));
    // The engine has one compaction setting: Botkins' is the computer's, the same for every chat.
    // Its kept tokens are set only when every live chat would keep the same; else the engine's default.
    const compaction = sharedCompaction(scopes.map((scope) => scope.compaction));
    const config = engineConfig({ providers, agents: this.agentPrompts, compaction, defaultAgent: this.agentPrompts.size ? [...this.agentPrompts.keys()].at(-1) : AGENT });
    const text = JSON.stringify(config, null, 2);
    if (!force && this.writtenConfig === text && existsSync(this.dirs.file)) return false;
    writeEngineConfig(this.dirs, config);
    this.writtenConfig = text;
    return true;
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
    this.stopping = true;
    try {
      for (const session of this.live) {
        clearTimeout(session.idleTimer);
        session.idleTimer = null;
        session.parked = false;
        session.closed = true;
        session.handlers.clear();
        session.bridge?.close();
        if (!session.spec.temporary) this.bridge?.forget(this.id + ":" + session.id);
        this.results.delete(session.bridgeName, session.resultFilter);
        this.timings.delete(session.bridgeName, session.timingHook);
        this.timings.deleteRetention?.(session.bridgeName);
      }
      await super.stop();
      this.warm.clear();
      this.live.clear();
      this.scoped.clear();
      for (const id of this.agentPrompts.keys()) this.trusted.delete(this.trustKey(id));
      this.trusted.set(this.trustKey("compaction"), COMPACTION_SYSTEM);
      this.agentPrompts.clear();
      this.bySession.clear();
      this.writtenConfig = null;
      // The config holds this run's gateway secret: it doesn't outlive the server.
      removeEngineConfig(this.dirs);
    } finally {
      this.stopping = false;
    }
  }
}
