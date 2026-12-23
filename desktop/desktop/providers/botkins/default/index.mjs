import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { asksUser, awaitsCommand, namesNextStep, openSteps } from "../../../keep-moving.mjs";
import { isSilent } from "../../../link/silent-reply.mjs";
import { classify, environment } from "../../../compute/runner.mjs";
import { shellLauncher } from "../../../compute/launch.mjs";
import { key as computeKey } from "../../../compute/host.mjs";
import { cliEnv } from "../../cli.mjs";
import { OpenCodeProvider, OpenCodeSession } from "../../opencode/index.mjs";
import { PLAN_INSTRUCTIONS, toTodoResult, updatePlanTool } from "../../shared/plan.mjs";
import { missingConversation, serversWithTokens } from "../../sessions.mjs";
import { DirectMcpOAuth } from "../../shared/direct-mcp-oauth.mjs";
import { skillSupport } from "../../skills.mjs";
import { commandNames } from "../../../script-commands.mjs";
import { expandPluginCommand } from "../../../plugin-runtime.mjs";
import { AGENT, COMPACTION_SYSTEM, connectionRoutes, engineCompaction, sharedCompaction, engineConfig, engineDataDir, engineDirs, engineEnv, engineModelRef, engineProviders, projectContext, removeEngineConfig, sessionPrompt, shellEnv, writeEngineConfig } from "./config.mjs";
import { codeModeEnabled, codeModeTool } from "./code-mode.mjs";
import { EngineInstall, assetFor } from "./install.mjs";
import { patchProblem } from "./patch-files.mjs";
import { usesPatch } from "../session-prompt.mjs";
import { trustedPrompts } from "../../../harness/botkins-scrub.mjs";
import { STABLE_BRIDGE } from "../../../harness/botkins-names.mjs";
import { abortBridgeTools, agentStopHook, cancelBridgeTool, errorOccurredHook, hasPreToolHook, hookAskCard, hookedTool, postToolUse, preToolUse, sessionEndHook, sessionStartHook, userPromptHook } from "./hooks.mjs";
import { scrubDetails, scrubStream, scrubText } from "../gate.mjs";
import { contentFilterError, isContentFilterError } from "../../content-filter.mjs";
import { advanceMeterCache, meterLine, priceOf } from "../capabilities/meter.capability.mjs";
import { orderedSteering } from "../capabilities/steering.capability.mjs";
import { capBotkinsRead, capBotkinsShell } from "../output-caps.mjs";
import { resultFilters } from "../../../harness/botkins-results.mjs";
import { botkinsTimings } from "../../../harness/botkins-timing.mjs";
import { botkinsContexts } from "../../../harness/botkins-context.mjs";
import { botkinsSessions } from "../../../harness/botkins-sessions.mjs";
import { isDeepStrictEqual } from "node:util";

async function nativeGoal(api, sessionID, location) {
  const { output } = await api.post("/api/rpc/opencode.goal/get", { input: { sessionID } }, location);
  return output;
}

// Load Pi's reader while the person writes or the engine starts. The module
// is shared by all sessions. Only projectContext reads the files, on each turn.
function warmProjectReader() {
  void import("@earendil-works/pi-coding-agent").catch(() => {});
}

/** Every "provider\nmodel" a set of engine connections gives. */
function modelPairs(connections) {
  const pairs = new Set();
  for (const [name, entry] of connections) for (const id of Object.keys(entry?.models ?? {})) pairs.add(name + "\n" + id);
  return pairs;
}

/** Keep the gateway registration available for the full native warming window. */
const IDLE_MS = 60 * 60 * 1000;
const LOCAL_IDLE_MS = 15 * 60 * 1000;
/** Maximum number of idle warm sessions kept ready in the pool (oldest idle evicted first). */
const MAX_WARM = 8;

/**
 * The engine's own tools that reach past Botkins: its code runner, skills, web search, web fetch,
 * browser and subagents, and its own namespace. Botkins' tools (web tools included) come on the
 * bridge, chosen and approved the Botkins way.
 */
/** The engine's own tools that a plugin pre-tool hook sees before they run. */
export const NATIVE_TOOLS = ["read", "grep", "glob", "list", "shell", "edit", "patch", "write"];
const FILE_CHANGES = ["edit", "write", "patch"];

/** Native read-only file inspection tools that ask in "ask" mode (matching legacy Gate). */
const NATIVE_READ_TOOLS = ["read", "grep", "glob", "list"];
/** Every native plan-mode turn is read-only. */
const PLAN_MODE = "Plan mode: inspect only what you need. Do not run commands, change files, delegate or implement.";
/** Only a host draft (spec.planReview) is saved as a plan file and reviewed in chat. */
const PLAN_REVIEW = `${PLAN_MODE}
The person has asked for a written plan. Botkins saves your response as a Markdown file and asks for approval in chat. Do not write the file yourself or wait for an answer.
Return exactly two short plain sentences summarizing the proposed work, then a blank line, a single '# Title' and the complete Markdown plan with '## Section' headings. Include how to verify the result. Do not wrap the document in a code fence.`;

// "question" is the engine's own way to ask the person. Botkins' ask_user and ask_person on the
// bridge are the only ones, so the tool policy that keeps them from helpers, routines, tasks,
// panels, workflows and channels decides, as on the Botkins legacy harness (which has no native ask tool).
export const ENGINE_DENIED = ["execute", "skill", "websearch", "webfetch", "browser", "subagent", "task", "todowrite", "question", "opencode_*"];

/** Image types the engine sends to a model as image parts (PNG, JPEG, GIF, WebP). */
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp)$/i;

/** How many times one changed call is refused with "call again with these arguments" before it is denied. */
/** How long a "once" for an MCP tool waits for its call to reach the sign-in relay. */
const MCP_GRANT_MS = 120000;
const MAX_HOOK_REWRITES = 2;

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
 * A Botkins session: the engine runs the turn, as the `botkins` agent with Botkins' own prompt. The
 * engine's tools that would reach past Botkins (its code runner, its own skills, web search and
 * browser) are denied, so Botkins' tools, approvals and skills are the only ones.
 */
export class BotkinsSession extends OpenCodeSession {
  harnessEngine = "botkins";
  supportsNativePlan = true;
  constructor(provider, spec) {
    super(provider, spec);
    if (spec.nativePlan) this.mode = "plan";
    this.model = { ...spec.model };
    this.plan = this.storedPlan() ?? { rows: [], dependencies: [] };
    this.mcpSecrets = new Set();
    // Each tool call's name and input (for hooks), the calls that failed, and the results already checked.
    this.calls = new Map();
    this.failedCalls = new Set();
    this.filtered = new Map();
    this.activeBridgeCalls = new Set();
    this.resultFilter = (result) => this.filterResult(result);
    provider.results.set(this.bridgeName, this.resultFilter);
    this.timingHook = (phase, at) => {
      if (phase === "cacheWrites") return void this.noteCacheWrites(at);
      if (phase === "contextBreakdown") {
        if (at && typeof at === "object") {
          this.lastContextBreakdown = at;
          if (this.turn) this.turn.contextBreakdown = at;
        }
        return;
      }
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
    // A one-off session (a helper, a title) ends with its turn: nothing of it is kept on disk.
    if (spec.temporary) provider.contexts.set(this.bridgeName, { ...provider.contexts.get(this.bridgeName)?.settings, temporary: true });
    this.parked = false;
    this.cacheReady = false;
    this.idleTimer = null;
    this.needsSync = false;
    this.reusedWarm = false;
    this.serverRunning = null;
    this.sendTiming = null;
    // Commands steering moved to the background this turn, by shell id, each with what waits for its end.
    this.movedShells = new Map();
    this.movedReceipts = new Map();
    this.endingShells = null;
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
  /** Keep incomplete secrets separate for each shell and each agent's reply. */
  streamText(key, delta, toolCallId, agentId) {
    const streams = (this.liveStreams ??= new Map());
    const { shown, held } = scrubStream(this, (streams.get(key)?.text ?? "") + delta);
    if (held) streams.set(key, { text: held, toolCallId, agentId });
    else streams.delete(key);
    return shown;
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
  async inventory(options) {
    const menu = await super.inventory(options);
    const { pluginCommands, pluginAuthorized, sourcesOnly, unattended } = this.spec;
    if (!sourcesOnly && !unattended) {
      menu.choices = menu.choices.filter(item => item.command !== "goal" && item.command !== "plan");
      menu.choices.push({ name: "goal", command: "goal", kind: "Command", source: "Botkins", description: "Start or manage a goal in this chat.", hint: "[objective | pause | resume | stop]", duringTurn: true });
      menu.choices.push({ name: "plan", command: "plan", kind: "Command", source: "Botkins", description: "Draft a plan before making changes.", hint: "[request | off]", duringTurn: false });
    }
    if (sourcesOnly || !pluginCommands?.size || !pluginAuthorized?.()) return menu;
    const taken = commandNames(menu.choices);
    taken.add("models"); // The desktop also answers this spelling of /model before sending.
    for (const [key, { name, description, hint, manual }] of pluginCommands) {
      if (taken.has(key) || (manual && unattended)) continue;
      menu.choices.push({ name, command: name, aliases: [], kind: "Command", source: "plugin", description, ...(hint && { hint }), duringTurn: false });
    }
    return menu;
  }
  expandPluginCommand(key, args) {
    const command = this.spec.pluginCommands?.get(key);
    if (!command || this.spec.sourcesOnly || (command.manual && this.spec.unattended) || !this.spec.pluginAuthorized?.()) {
      throw new Error("This plugin command isn't available in this turn.");
    }
    return expandPluginCommand(command, args);
  }
  async preparePrompt(message) {
    const started = await sessionStartHook(this, message.prompt);
    const hooked = await userPromptHook(this, message.prompt);
    if (hooked.block) return { block: true, message };
    const prompt = [started, hooked.prompt].filter(Boolean).join("\n\n");
    if (message.goal && !prompt.includes(message.goal.objective)) throw new Error("A plugin changed the goal. Review the objective before starting it again.");
    return { block: false, message: { ...message, prompt } };
  }
  readGoal(api) {
    return nativeGoal(api, this.sessionId, this.location);
  }
  async postInitial(api, sessionId, message) {
    if (!message.goal) return super.postInitial(api, sessionId, message);
    const path = `/api/session/${sessionId}`;
    const { objective, resume } = message.goal;
    const previous = resume && await this.readGoal(api);
    const continuing = previous?.status === "paused" && previous.objective === objective;
    // Keep the normal turn context (including project catch-up and prompt hooks) outside the
    // persistent objective. Only the native command schedules execution and its reviewer.
    const { text } = this.promptPayload(message, { includeLost: true, includePlan: true });
    if (this.stopRequested || this.closed) return null;
    const { data } = await api.post(path + "/synthetic", { text, metadata: {}, resume: false });
    if (this.stopRequested || this.closed) {
      await api.delete(path + "/inbox/" + encodeURIComponent(data.id));
      return null;
    }
    this.turn.goal = message.goal;
    // A very short execution can finish before the command request returns (it has no response body).
    this.turn.posted = true;
    this.turn.goalPost = api.post(path + "/command", { name: "goal", text: continuing ? "resume" : `"${objective}"` });
    try {
      await this.turn.goalPost;
    } catch (error) {
      // A failed command must not leave the context waiting for an unrelated later message.
      await api.delete(path + "/inbox/" + encodeURIComponent(data.id)).catch(cleanup => {
        if (cleanup.status !== 404) console.error("Clearing the goal input:", cleanup.message);
      });
      throw error;
    }
    return { data };
  }
  // The session owns delivery. Never issue another prompt to collect a shell:
  // it could race the engine's own wake and repeat a side effect.
  shellDelivered(turn, id) {
    if (!turn.shells?.delete(id)) return;
    turn.foregroundTimeouts?.delete(id);
    if (!turn.shells.size) this.emit("session.background_resumed", {});
    if (turn.waitingForShell) {
      turn.waitingForShell = false;
      this.emit("assistant.intent", { intent: "" });
    }
  }
  needsShellResult(turn, reply) {
    if (!turn.shells?.size || asksUser(reply)) return false;
    return !!(turn.foregroundTimeouts?.size || openSteps(this.plan.rows).length ||
      !reply.trim() || isSilent(reply) || namesNextStep(reply) ||
      awaitsCommand(reply, [...turn.shells].map(id => turn.shellCommands?.get(id))));
  }
  async idleMessages(api, turn, info) {
    if (!turn.launchedShells) return super.idleMessages(api, turn, info);
    // An idle timestamp also exists between the launch and the wake. Only a
    // native synthetic receipt followed by an answer proves the wait is over.
    const revision = turn.shellRevision;
    const messages = await api.get(`/api/session/${this.sessionId}/message?order=desc&limit=100`, undefined, 15000)
      .then(r => r.data, () => null);
    if (!Array.isArray(messages) || this.turn !== turn || turn.ended || this.stopRequested || revision !== turn.shellRevision) return null;
    const latest = messages.find(m => m.type === "assistant");
    if (!latest || !(latest.time?.created >= turn.started - 1000 && latest.time.created <= info.time.idle)) return null;
    const receipts = messages.filter(m => m.type === "synthetic" && m.metadata?.source === "shell" &&
      turn.launchedShells.has(m.metadata.shellID));
    // Newest first. A reply between two wakes is still interim, even when the
    // newer receipt already left the live pending set. Order breaks time ties.
    if (receipts.length && (messages.indexOf(receipts[0]) < messages.indexOf(latest) ||
        receipts.some(m => m.time?.created > latest.time.created))) return null;
    const reply = (latest.content ?? []).filter(p => p.type === "text").map(p => p.text).join("\n");
    // The job can be a server the person wanted left running. Apply the same
    // decision to a missed execution end as to an execution that ended live.
    if (!turn.waitingForShell && turn.shells.size && !this.needsShellResult(turn, reply)) return [latest];
    for (const { metadata } of receipts) this.shellDelivered(turn, metadata.shellID);
    return receipts.length && !turn.shells.size ? [latest] : null;
  }
  async finishExecution(turn) {
    if (turn.ended || this.turn !== turn) return;
    // Stop is ending a moved command, whose receipt wakes the session: interrupt() finishes the turn.
    if (this.endingShells) {
      turn.waitingForShell = true;
      return;
    }
    // A shell can outlive one model execution. Keep its send, bridge and original
    // deadline while a result is owed, without holding a finished server launch.
    if (!turn.goal && !this.stopRequested && !this.closed && turn.stopReason !== "interrupted" &&
        this.needsShellResult(turn, turn.text.at(-1) ?? "")) {
      if (!turn.waitingForShell) {
        turn.waitingForShell = true;
        this.flushStreams();
        this.emit("session.background_wait", { count: turn.shells.size });
        // The next answer starts after this interim, including a silent yield.
        turn.text = [];
        turn.sectionText = "";
        this.emit("assistant.intent", { intent: "Waiting for background work" });
      }
      return;
    }
    if (!turn.goal || this.stopRequested || this.closed) return super.finishExecution(turn);
    if (turn.stopReason === "interrupted") {
      try { await this.endGoal(); }
      catch (error) { turn.reject(error); return; }
      return super.finishExecution(turn);
    }
    // A native "wait" ends this execution, not the goal. Keep the same turn, tool bridge and
    // watchdog until a background shell wakes the session and its reviewer returns a verdict.
    try {
      await turn.goalPost;
      const api = await this.provider.serverIfRunning();
      if (this.turn !== turn || turn.ended || turn.endingGoal) return;
      if (!api) throw new Error("The goal session stopped.");
      const goal = await this.readGoal(api);
      if (this.turn !== turn || turn.ended || turn.endingGoal) return;
      if (goal?.objective !== turn.goal.objective) throw new Error("This goal changed. Reopen it to see the latest version.");
      if (goal.status === "active") return;
      if (goal.status !== "paused" && goal.status !== "complete") throw new Error("The goal ended without a verdict. Review it before resuming.");
      turn.goal.update(goal.status, this.scrubOutput(goal.reason ?? ""));
      super.finishExecution(turn);
    } catch (error) {
      if (this.turn === turn && !turn.ended) turn.reject(error);
    }
  }
  async endGoal() {
    const turn = this.turn;
    if (!turn?.goalPost) return;
    if (turn.endingGoal) return turn.endingGoal;
    turn.endingGoal = (async () => {
      await turn.goalPost;
      const api = await this.provider.serverIfRunning();
      if (!api || this.turn !== turn) return;
      const goal = await this.readGoal(api);
      if (this.turn === turn && goal?.status === "active" && goal.objective === turn.goal.objective) {
        await api.post(`/api/session/${this.sessionId}/command`, { name: "goal", text: "pause" });
      }
    })();
    try {
      await turn.endingGoal;
    } catch (error) {
      delete turn.endingGoal;
      throw error;
    }
  }
  async prepareSteer(message) {
    const hooked = await userPromptHook(this, message.prompt);
    if (hooked.block) return { block: true, message };
    return { block: false, message: { ...message, prompt: hooked.prompt } };
  }
  async postSteer(api, sessionId, turn, message) {
    const path = `/api/session/${sessionId}`;
    const entry = this.provider.registry.get(sessionId);
    const generation = entry?.generation;
    const posting = api.post(path + "/prompt", { ...this.promptPayload(message), delivery: "steer" })
      .then(({ data: { id } }) => ({ id, cancel: () => api.delete(path + "/inbox/" + encodeURIComponent(id)) }));
    (turn.steerPosts ??= []).push(posting);
    const { id } = await posting;
    if (id && this.turn === turn && !turn.ended) {
      (turn.steerIds ??= new Set()).add(id);
      const atDelivery = turn.earlyDeliveries?.get(id);
      if (atDelivery !== undefined) {
        turn.earlyDeliveries.delete(id);
        this.received({ type: "session.inbox.delivered", data: { sessionID: sessionId, inboxID: id } });
        // Only an execution ending AFTER this delivery can contain its reply.
        // An older end may have arrived while the POST was still in flight.
        if (turn.heldEnds > atDelivery && !turn.pendingSteers && !turn.ended) this.finishExecution(turn);
      } else if (generation && entry.owner === this && this.provider.registry.get(sessionId) === entry) {
        await this.interruptGeneration(api, path, turn, generation);
      }
      void this.releaseShells(turn);
    }
    return true;
  }
  /** This turn's native shell calls the engine still waits on while an accepted steer is unread. */
  shellsHoldingSteer(turn) {
    if (this.turn !== turn || turn.ended || turn.interrupted || !turn.steerIds?.size || this.stopRequested || this.closed || this.endingShells) return [];
    return [...this.tools.values()].filter((tool) => tool.name === "shell" && tool.shellId && !tool.done);
  }
  /**
   * The model reads a steer only when its running tools return, so a long command would hold it.
   * The engine moves the command to the background: it keeps running, the steer is read now, and the
   * result arrives later in this turn, as for a command whose time ran out. Other tools aren't touched.
   * The engine gives the same empty answer when the command isn't registered yet, so this asks
   * again, less and less often, until the command has moved or the steer is read.
   */
  async releaseShells(turn) {
    const run = (turn.releasingShells = {});
    let failed = false;
    for (let wait = 100; turn.releasingShells === run; wait *= 2) {
      const held = this.shellsHoldingSteer(turn);
      if (!held.length) return;
      // Noted before the request, so a Stop that races it still ends the command.
      for (const { shellId } of held) if (!this.movedShells.has(shellId)) this.movedShells.set(shellId, null);
      try {
        const api = await this.provider.serverIfRunning();
        if (!api) return;
        await api.post(`/api/session/${this.sessionId}/background`, undefined, undefined, 2000);
      } catch (error) {
        // The steer is accepted either way: at worst it is read when the command ends.
        if (!failed) console.warn("Could not move a command to the background for steering:", this.scrubOutput(error.message));
        failed = true;
      }
      await new Promise((resolve) => setTimeout(resolve, wait).unref?.());
    }
  }
  /**
   * Ends the commands that steering moved to the background. The engine's interrupt no longer reaches
   * them. Each one's end wakes the session, so this waits for that receipt: the interrupt that
   * follows then also ends the reply it started. True when there was a command to end.
   */
  endMovedShells() {
    if (this.endingShells || !this.movedShells.size) return this.endingShells ?? Promise.resolve(false);
    const ending = (async () => {
      const api = await this.provider.serverIfRunning();
      if (!api) return false;
      const ended = [...this.movedShells.keys()].map((id) => new Promise((resolve) => this.movedShells.set(id, resolve)));
      let timer;
      const late = new Promise((resolve) => { timer = setTimeout(resolve, 2000); });
      for (const id of this.movedShells.keys()) {
        api.delete("/api/shell/" + encodeURIComponent(id), this.location)
          .catch((error) => console.warn("Could not stop a command:", this.scrubOutput(error.message)));
      }
      await Promise.race([Promise.all(ended), late]);
      clearTimeout(timer);
      this.movedShells.clear();
      return true;
    })().finally(() => { this.endingShells = null; });
    return (this.endingShells = ending);
  }
  /** A moved command is over once its call or its background receipt says so. */
  movedShellEvent(type, data) {
    if (!this.movedShells.size || data?.sessionID !== this.sessionId) return;
    let id;
    if (type === "session.tool.failed" || (type === "session.tool.success" && data.metadata?.status !== "running")) id = this.tools.get(data.id)?.shellId;
    else if (type === "session.inbox.enqueued" && data.item?.payload?.metadata?.source === "shell") {
      id = data.item.payload.metadata.shellID;
      // An idle session starts on the receipt only after this event. Interrupt it once it has.
      if (this.movedShells.get(id) && (!this.turn || this.turn.ended || this.turn.waitingForShell)) {
        this.movedReceipts.set(data.inboxID, id);
        return;
      }
    } else if (type === "session.inbox.delivered") id = this.movedReceipts.get(data.inboxID);
    if (!id || !this.movedShells.has(id)) return;
    this.movedShells.get(id)?.();
    this.movedShells.delete(id);
  }
  // Only interrupt the request active before admission. A later one may already include the steer.
  async interruptGeneration(api, path, turn, generation) {
    if (turn.goal || turn.preempting || turn.interrupted || this.stopRequested || this.closed ||
        this.openAsks?.size || this.activeBridgeCalls.size || this.nativeJobs.size) return;
    const release = generation.hold();
    if (!release) return;
    turn.preempting = true;
    let interrupted = false;
    try {
      const result = await api.post(path + "/interrupt?resume=true", undefined, undefined, 2000);
      interrupted = result?.interrupted === true;
    } catch (error) {
      // Admission succeeded. Falling back to the next step must not requeue the same input.
      console.warn("Could not interrupt generation for steering:", this.scrubOutput(error.message));
    } finally {
      release(interrupted);
      if (!interrupted) turn.preempting = false;
    }
  }
  async afterTurnStop(_turn) {
    const reason = await agentStopHook(this);
    if (!reason) return null;
    const next = await userPromptHook(this, reason);
    if (next.block || this.stopRequested || this.closed) return null;
    return next.prompt;
  }
  /**
   * Every attachment's path goes in the prompt under "Attached:", in the Botkins legacy harness's words
   * (legacy/runtime.mjs withFiles), and the model reads it with its tools. Only an image the model
   * takes goes as a file part too: the engine inlines other files by name, skips big ones and
   * fails on types it can't send.
   */
  promptPayload(message, options) {
    // Other plan-mode turns keep the shared plan line (OpenCodeSession.promptPayload).
    const review = this.mode === "plan" && this.spec.planReview && options?.includePlan;
    const { files: _files, ...payload } = super.promptPayload(review ? { ...message, prompt: PLAN_REVIEW + "\n\n" + message.prompt } : message, review ? { ...options, includePlan: false } : options);
    const attachments = (message?.attachments ?? []).filter((a) => a.path);
    const images = this.takesImages() ? attachments.filter((a) => a.kind !== "directory" && IMAGE_FILE.test(a.path)).map((a) => ({ uri: pathToFileURL(a.path).href, name: a.name })) : [];
    const text = payload.text + (attachments.length ? "\n\nAttached:\n" + attachments.map((a) => "- " + a.path).join("\n") : "");
    return { ...payload, text, ...(images.length && { files: images }) };
  }
  /** True unless the session's model says it takes no image input. */
  takesImages() {
    const entry = (this.spec.inference?.providers ?? []).find((p) => p?.name === this.model?.source);
    const input = entry?.config?.models?.find((m) => m?.id === this.model?.model)?.input;
    return !Array.isArray(input) || !input.length || input.includes("image");
  }
  async resolveServers() {
    if (this.mode === "plan") return {};
    const servers = await super.resolveServers();
    // A server whose sign-in renews (oauthId) reaches the engine through Botkins' relay, which adds
    // a current token to each request: a turn that outlasts a token keeps working.
    for (const [name, server] of Object.entries(servers)) {
      if (server?.oauthId && server.url && (server.type ?? "http") === "http") servers[name] = await this.provider.signInRoute(this, name, server);
    }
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
  /** A current token for one of this session's renewing servers, or null once the session or that server is gone. */
  async signIn(name, url, serverId, reason, rejectedAccessToken) {
    const admitted = () => !this.closed && !this.spec.sourcesOnly && this.spec.mcpServers?.[name]?.oauthId === serverId && this.spec.mcpServers[name].url === url;
    if (!admitted() || typeof this.spec.mcpAuth !== "function") return null;
    const token = await this.spec.mcpAuth({ server: name, url, serverId, reason, ...(rejectedAccessToken && { rejectedAccessToken }) }).catch(() => null);
    if (!admitted()) return null;
    if (token?.accessToken) this.mcpSecrets?.add(token.accessToken);
    return token;
  }
  onAbort() {
    this.endNativeJobs();
    this.provider.compute?.cancelSession(this.appliedEnv?.BOTKINS_EXEC_TOKEN);
    this.cancelSteers();
    abortBridgeTools(this);
    this.flushStreams();
  }
  // Stop must remove undelivered inbox items before the engine sees the aborted tool result.
  cancelSteers(turn = this.turn) {
    if (!turn?.steerPosts) return;
    return turn.cancellingSteers ??= (async () => {
      const posts = await Promise.allSettled(turn.steerPosts);
      await Promise.all(posts.map(async post => {
        if (post.status !== "fulfilled" || turn.deliveredSteers?.has(post.value.id)) return;
        try { await post.value.cancel(); }
        catch (error) {
          if (error.status !== 404) console.warn("Could not cancel queued steering:", this.scrubOutput(error.message));
        }
      }));
    })();
  }
  async interrupt() {
    const turn = this.turn;
    if (turn?.goal) {
      try { await this.endGoal(); }
      catch (error) { console.warn("Pausing the interrupted goal:", this.scrubOutput(error.message)); }
    }
    if (this.movedShells.size) {
      await this.cancelSteers();
      await this.endMovedShells();
      // Never interrupt a turn that began since.
      if (this.turn !== turn) return;
    }
    await Promise.all([this.cancelSteers(), super.interrupt()]);
    // Interrupting an idle session (waiting for a background task) sends no ending event.
    if ((turn?.goal || turn?.waitingForShell) && this.turn === turn && this.stopRequested && !turn.ended) super.finishExecution(turn);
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
   * (harness/botkins-cache-writes.mjs). Kept until the step it belongs to ends (cacheWrite1h).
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
    const providerEntry = (this.spec.inference?.providers ?? []).find((p) => p?.name === this.model?.source);
    return advanceMeterCache(m, {
      provider: spec?.provider ?? this.model?.provider ?? this.model?.source,
      model: this.model?.model,
      harness: "botkins",
      api: providerEntry?.config?.api,
      cacheRetention: this.spec?.cacheRetention ?? spec?.cacheRetention ?? null,
      input,
      cacheRead,
      cacheWrite,
      cacheWrite1h,
      seed: spec?.cache,
    });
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
      this.spec.botId === spec.botId &&
      this.spec.folder === spec.folder &&
      Boolean(this.spec.sourcesOnly) === Boolean(spec.sourcesOnly) &&
      codeModeEnabled(this.spec) === codeModeEnabled(spec) &&
      Boolean(this.provider.running) &&
      this.serverRunning === this.provider.running
    );
  }
  /** Rebinds a parked warm session to a follow-up turn's spec without rewriting unchanged config or MCPs. */
  reopen(spec) {
    const prevSkills = this.spec.skills;
    const pluginsChanged = spec.pluginRevision !== this.spec.pluginRevision || !isDeepStrictEqual(spec.plugins, this.spec.plugins);
    const prevSourcesOnly = this.spec.sourcesOnly;
    this.parked = false;
    this.closed = false;
    this.spec = spec;
    this.mode = spec.nativePlan ? "plan" : "interactive";
    this.model = { ...spec.model };
    if (pluginsChanged || !isDeepStrictEqual(spec.skills, prevSkills) || Boolean(spec.sourcesOnly) !== Boolean(prevSourcesOnly)) this.skills = skillSupport(spec);
    this.provider.addConnections(spec);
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
    // A connection just written to the config: the engine has it before the session names its model.
    await this.provider.connectionsLoaded(this.location);
    // Activate the native Plan plugin before session.created, so its reminder joins the first prompt.
    if (this.mode === "plan") await (await this.provider.server()).get("/api/agent", this.location);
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
    await provider.connectionsLoaded(this.location);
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
      if (!spec.sourcesOnly && this.mode !== "plan") {
        const variables = provider.shellVariables(spec.execution, shellEnv(await provider.shellBase(), spec.botId, spec.shellHome));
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
    if (this.engineId) this.provider.registry.delete(this.engineId, this);
    this.engineId = null;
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
    return engineModelRef(this.model);
  }
  rules() {
    const deny = (action) => ({ action, resource: "*", effect: "deny" });
    const ask = (action) => ({ action, resource: "*", effect: "ask" });
    if (this.mode === "plan") {
      const reads = NATIVE_READ_TOOLS.filter(name => !this.spec.profileTools || this.spec.profileTools.has(name));
      // The engine uses the last matching permission across all sessions sharing a directory.
      return [deny("*"), ...reads.map(action => ({ action, resource: "*", effect: this.spec.approval === "ask" ? "ask" : "allow" })), deny("edit"), deny("shell")];
    }
    const readAsks = !this.spec.sourcesOnly && this.spec.approval === "ask" ? NATIVE_READ_TOOLS.map(ask) : [];
    // Botkins' own subagent tool runs helpers on the bridge, as on the Botkins legacy harness; the engine's is off.
    // "opencode_*" is the engine's own namespace (worktrees, sessions, artifacts, automations, models).
    // Patch uses the engine's edit permission on some versions. Intercept the
    // permit even on approve-all. Never replace a denied action with an ask.
    // The engine may report any of three different tools as an edit. For a profile,
    // always inspect the actual call before granting that shared permission.
    const guarded = this.spec.profileTools ? FILE_CHANGES : usesPatch(this.model?.model) ? ["patch", "edit"] : [];
    const check = this.spec.sourcesOnly || this.mode === "plan" || hasPreToolHook(this.spec) ? [] : guarded
      .filter(action => this.spec.profileTools ? this.baseEffect(action) !== "deny" : this.baseEffect(action) === "allow").map(ask);
    if (this.provider.nativeAdmission && this.baseEffect("shell") !== "deny") check.push(ask("shell"));
    return [...super.rules(), ...readAsks, ...check, ...this.hookRules(), ...this.deniedTools().map(deny)];
  }
  deniedTools() {
    const allowed = this.spec.profileTools;
    if (!allowed) return ENGINE_DENIED;
    const changes = FILE_CHANGES.some(name => allowed.has(name));
    return [...ENGINE_DENIED, ...NATIVE_TOOLS.filter(name => {
      if (FILE_CHANGES.includes(name) && (this.mode === "plan" || this.spec.sourcesOnly)) return true;
      return name === "edit" ? !changes : !allowed.has(name);
    })];
  }
  bridgeTools() {
    if (this.mode === "plan") return [];
    const plan = !this.spec.temporary && !this.spec.sourcesOnly ? [updatePlanTool(this)] : [];
    // Plugin hooks and secret scrubbing run on every Botkins tool call, as the Botkins legacy harness's Gate runs them.
    const tools = [...super.bridgeTools(), ...plan];
    const offered = codeModeEnabled(this.spec) ? [...tools, codeModeTool(this, tools)] : tools;
    return offered.map((tool) => hookedTool(this, tool));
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
    for (const rule of [...super.rules(), ...readAsks, ...this.deniedTools().map((name) => ({ action: name, effect: "deny" }))]) if (matches(rule.action)) effect = rule.effect;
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
  /** A "once" for an MCP tool leaves a one-shot grant for its call through the sign-in relay (signInRoute). */
  permissionReply(api, request) {
    const reply = super.permissionReply(api, request);
    return (decision, message) => {
      if (decision === "once") {
        if (this.provider.nativeAdmission && request.action === "shell") return this.admitNative(request.source?.id, reply);
        // Per server, not per tool: the engine's action names a tool as it sanitized it (dots and
        // other marks as _), the server sees its own name; the engine already asked for this tool.
        const [, server] = this.toolName(request.action);
        if (server) {
          const grants = (this.mcpGrants ??= []);
          grants.push({ server, until: Date.now() + MCP_GRANT_MS });
          if (grants.length > 64) grants.shift();
        }
      }
      return reply(decision, message);
    };
  }
  // Windows uses the engine's own shell. Reserve capacity only after all
  // permission checks, through its tool receipt. No PID ownership is implied.
  nativeJobs = new Map();
  async admitNative(id, reply) {
    const epoch = this.askEpoch ?? 0;
    const call = this.calls.get(id);
    if (!call?.complete || call.name !== "shell" || this.nativeJobs.has(id)) return reply("reject");
    const job = { controller: new AbortController() };
    this.nativeJobs.set(id, job);
    try {
      const input = call.input;
      job.lease = await this.provider.compute.acquire({
        ...this.spec.execution, ...classify(input.command), tool: id, exclusive: true,
        background: input.background === true, cwd: input.cwd ?? this.spec.folder,
      }, job.controller.signal);
      if (epoch !== (this.askEpoch ?? 0) || job.controller.signal.aborted || job.lease.cancelled()) {
        job.lease.finish();
        this.nativeJobs.delete(id);
        return reply("reject");
      }
      job.lease.update({ reason: "Managed by the provider" });
      await reply("once");
    } catch {
      this.endNative(id);
      return reply("reject", "Could not reserve computer resources.");
    }
  }
  endNative(id) {
    const job = this.nativeJobs.get(id);
    if (!job) return;
    this.nativeJobs.delete(id);
    job.controller.abort();
    // A provider receipt cannot certify descendant cleanup.
    job.lease?.finish(true);
  }
  endNativeJobs() {
    for (const id of this.nativeJobs.keys()) this.endNative(id);
  }
  /** Takes one unexpired grant for a call on `server`, if there is one. */
  takeMcpGrant(server) {
    const now = Date.now();
    const grants = (this.mcpGrants ??= []).filter((grant) => grant.until > now);
    const index = grants.findIndex((grant) => grant.server === server);
    this.mcpGrants = index < 0 ? grants : grants.filter((_, i) => i !== index);
    return index >= 0;
  }
  async permission(request) {
    if (this.mode === "plan" && (!NATIVE_READ_TOOLS.includes(request.action) || (this.spec.profileTools && !this.spec.profileTools.has(request.action)))) {
      return this.permissionReply(await this.provider.serverIfRunning(), request)("reject", "Plan mode allows file inspection only.");
    }
    const profileChange = this.spec.profileTools && FILE_CHANGES.includes(request.action);
    const guard = (this.provider.nativeAdmission && request.action === "shell") || profileChange || request.action === "patch" || (request.action === "edit" && usesPatch(this.model?.model) && !this.spec.sourcesOnly && this.mode !== "plan");
    if (!guard && !hasPreToolHook(this.spec)) return super.permission(request);
    // Explicit cancellation while the hook runs voids this request (openAsk).
    const epoch = this.askEpoch ?? 0;
    const api = await this.provider.serverIfRunning();
    const reply = this.permissionReply(api, request);
    const effect = this.baseEffect(request.action);
    if (effect === "deny") return void reply("reject", "This tool isn't available here.");
    const call = await this.callFor(request.source?.id);
    if (!call) return void reply("reject", "Could not verify the tool arguments before running it. Please try again.");
    const [tool, server] = this.toolName(call.name ?? this.tools.get(request.source?.id)?.name ?? request.action);
    const args = call.input;
    if (profileChange && (!FILE_CHANGES.includes(call.name) || !this.spec.profileTools.has(call.name) ||
      (request.action !== "edit" && request.action !== call.name) || (args?.patchText !== undefined && call.name !== "patch"))) {
      return void reply("reject", "This file tool isn't available to this profile.");
    }
    if (!server && (tool === "patch" || request.action === "patch" || args?.patchText !== undefined)) {
      if (this.mode === "plan" || this.spec.sourcesOnly || this.baseEffect("edit") === "deny") return void reply("reject", "This tool isn't available here.");
      const problem = await patchProblem(args, this.location?.directory ?? this.spec.folder, effect === "allow" && !hasPreToolHook(this.spec));
      if (problem) return void reply("reject", problem);
    }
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
    // doesn't answer it), with the plugin's words on the card, as on the Botkins legacy harness's Gate.
    if (pre.ask) {
      if (!this.spec.handlers || !this.turn) return void reply("reject");
      return this.askPermission(reply, hookAskCard(tool, args, pre.reason, server ? server + "-" + tool : tool), epoch);
    }
    // Apply the same cancellation check as askPermission (openAsk).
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
   * botkins-results.mjs): secret scrubbing, and for the engine's own tools and MCP tools the plugins'
   * post-tool hooks, as the Botkins legacy harness's Gate does. Botkins' bridge tools ran their hooks
   * already, so they are only scrubbed. Each result is checked once; the model's later requests
   * carry it again unchanged.
   */
  async filterResult({ id, text, isLast = false, call }) {
    // The engine's read and shell keep up to 50 KB each: cut to Botkins legacy's caps. The call comes from
    // the request itself, so the cut is the same on every request, after a restart too.
    const called = call?.name ?? this.calls.get(id)?.name;
    if (called === "read") text = capBotkinsRead(text, call?.input ?? this.calls.get(id)?.input);
    else if (called === "shell") text = capBotkinsShell(text);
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
    // is on, the newest tool result gets a fresh line. The lines are kept with the chat's state
    // (harness/botkins-context.mjs), not with this session object: a session let go while idle, or a
    // restart of Botkins, would otherwise send every earlier result without its line, and the
    // model's cache of the conversation would be lost from the first tool result on.
    if (id) {
      const spec = this.turn?.meterSpec;
      const make = isLast && spec?.on && this.turn?.meter ? () => meterLine({ turn: this.turn.meter, chat: { apiCost: spec.chatApi ?? 0, priced: spec.chatPriced !== false } }) : null;
      const line = this.provider.contexts.meterLine(this.bridgeName, id, make);
      if (line) out = out + "\n\n" + line;
    }
    return out;
  }
  /**
   * The active agent's prompt is the session's own, kept in the
   * gateway's session registry (harness/botkins-sessions.mjs) and put in each request there, so a new
   * chat, a changed context or a new model never rewrites the engine's config.
   */
  async agent() {
    // Creation needs only the stable agent name. Read project guidance once,
    // when the engine has assigned its id, and again for each warm turn.
    if (this.sessionId) {
      this.project = await projectContext(this.spec, this.provider.dirs.home).catch(() => "");
      this.register(this.sessionId);
    }
    return this.mode === "plan" ? "plan" : AGENT;
  }
  async setMode(mode) {
    const next = mode === "plan" ? "plan" : "interactive";
    if (this.mode !== next) {
      this.mode = next;
      // Let warm sync update the agent, permissions, tools and gateway prompt together before send.
      if (this.sessionId) this.needsSync = true;
    }
    return true;
  }
  /** Puts this session's prompt and addresses where the gateway finds them by the engine's session id. */
  register(engineId) {
    const registry = this.provider.registry;
    if (this.engineId && this.engineId !== engineId) registry.delete(this.engineId, this);
    this.engineId = engineId;
    registry.set(engineId, {
      owner: this, bridge: this.bridgeName, prompt: this.prompt(), compactionPrompt: COMPACTION_SYSTEM,
      codeMode: this.mode !== "plan" && codeModeEnabled(this.spec), routes: connectionRoutes(this.spec.inference), maxOutputTokens: this.spec.maxOutputTokens,
      ...(this.mode === "plan" && { allowedPlanTools: new Set(NATIVE_READ_TOOLS) }),
      outputSchema: this.spec.outputSchema,
      // Filter by tool name here, not by the engine's shared permission action.
      ...(this.spec.profileTools && { deniedNativeTools: new Set(NATIVE_TOOLS.filter(name => !this.spec.profileTools.has(name))) }),
      canWarm: () => this.canWarmCache(),
      onWarm: this.spec.onCacheWarm,
    });
  }
  /** Only a completed interactive chat may spend tokens in the background. */
  canWarmCache() {
    return this.provider.cacheWarming && this.cacheReady && !this.closed && !this.stopRequested &&
      !this.spec.temporary && !this.spec.unattended && !this.spec.sourcesOnly && !this.releaseAfterTurn;
  }
  /** The prompt the session runs with: everything the bot is told lives there, so no instructions entry is written. */
  prompt() {
    const bridgeTools = this.bridgeTools();
    const plan = bridgeTools.some((tool) => tool.name === "update_plan");
    const instructions = (this.spec.instructions ?? "") + (plan ? "\n\n" + PLAN_INSTRUCTIONS + "\n\n" : "") + this.skills.instructions + (this.spec.context ?? "");
    const planning = this.mode === "plan";
    const codeMode = !planning && codeModeEnabled(this.spec);
    const spec = planning ? { ...this.spec, profileTools: new Set(NATIVE_READ_TOOLS.filter(name => !this.spec.profileTools || this.spec.profileTools.has(name))) } : this.spec;
    return sessionPrompt(spec, { model: this.model, instructions: planning ? instructions + "\n\n" + (this.spec.planReview ? PLAN_REVIEW : PLAN_MODE) : instructions, codeMode, bridgeTools: codeMode ? bridgeTools.filter(t => t.name !== "execute") : bridgeTools, toolPrefix: STABLE_BRIDGE + "_", project: this.project ?? "" });
  }
  async instruct(api, info) {
    // A resumed session goes on as the agent whose prompt matches this turn's.
    const agent = await this.agent();
    if (info.agent !== agent) await api.post("/api/session/" + info.id + "/agent", { agent });
    this.appliedAgent = agent;
    // Shell commands run with the person's own environment (home, git and gh settings), as on the
    // Botkins legacy harness; the engine itself stays in Botkins' folders.
    if (!this.spec.sourcesOnly && this.mode !== "plan") {
      const variables = this.provider.shellVariables(this.spec.execution, shellEnv(await this.provider.shellBase(), this.spec.botId, this.spec.shellHome));
      await api.put("/api/session/" + info.id + "/environment", { variables });
      this.appliedEnv = variables;
    } else {
      this.appliedEnv = null;
    }
  }
  /** The saved plan, an empty one included (a cleared checklist), as the Botkins legacy harness keeps it. */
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
  async switchModel(selection, inference) {
    this.model = { ...selection };
    // A model on another connection or speed: its address and its entry in the engine's config.
    if (inference) {
      this.spec = { ...this.spec, inference };
      this.provider.addConnections(this.spec);
    }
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
      await this.provider.connectionsLoaded(this.location);
      await api.post("/api/session/" + this.sessionId + "/model", { model: wanted });
      this.appliedModel = structuredClone(wanted);
    }
  }
  async send(message, timeoutMs, onReady) {
    this.sendTiming = new Set();
    this.cacheReady = false;
    // A split reported for a request whose step never ended (a stopped turn) can't price this turn's.
    this.reportedCacheWrites = [];
    this.movedShells.clear();
    this.movedReceipts.clear();
    let steeringTurn;
    try {
      const reply = await super.send(message, timeoutMs, deliver => {
        steeringTurn = this.turn;
        onReady?.(orderedSteering(deliver));
      });
      this.endNativeJobs();
      this.cacheReady = this.provider.cacheWarming && !!reply?.text;
      return reply;
    } catch (error) {
      this.provider.compute?.cancelSession(this.appliedEnv?.BOTKINS_EXEC_TOKEN);
      this.endNativeJobs();
      // The turn failed while a command steering moved was still running: nothing goes on without it.
      if (await this.endMovedShells()) await super.interrupt();
      error.message = scrubText(this, error.message);
      throw error;
    } finally {
      if (steeringTurn?.pendingSteers || steeringTurn?.cancellingSteers) await this.cancelSteers(steeringTurn);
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
      ![...this.provider.live].some((other) => other !== this && other.id === this.id) &&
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
    this.endNativeJobs();
    this.parked = false;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.provider.warm.get(this.id) === this) this.provider.warm.delete(this.id);
    const hasReplacement = () => [...this.provider.live].some((other) => other !== this && other.id === this.id);
    this.cancelSteers();
    abortBridgeTools(this, "The conversation was closed.");
    await super.close({ keepBridge: hasReplacement() });
    await sessionEndHook(this, "complete").catch(() => {});
    this.mcpSecrets?.clear();
    if (!hasReplacement() && !this.spec.temporary) this.provider.bridge?.forget(this.provider.id + ":" + this.id);
    this.provider.results.delete(this.bridgeName, this.resultFilter);
    this.provider.timings.delete(this.bridgeName, this.timingHook);
    this.provider.timings.deleteRetention?.(this.bridgeName);
    // A one-shot session's fitting state goes with it, so it never pushes out a chat's.
    if (this.spec.temporary && !hasReplacement()) this.provider.contexts.delete(this.bridgeName);
    if (this.engineId) this.provider.registry.delete(this.engineId, this);
    this.provider.forget(this);
  }
  /** The engine's subagent tool is named "subagent" and takes `agent`; events read the same as on Botkins legacy. */
  received(event) {
    const { type, data } = event;
    const turn = this.turn;
    this.movedShellEvent(type, data);
    if (type === "session.execution.interrupted" && turn?.preempting && data.sessionID === this.sessionId &&
        data.reason === "user" && !turn.interrupted && !this.stopRequested && !this.closed) {
      // The host keeps one turn. The engine ends only its superseded answer before resuming.
      Object.assign(turn, { preempting: false, sectionText: "", text: [], any: false, finish: null });
      return;
    }
    if (type === "session.execution.succeeded" && turn?.pendingSteers && data.sessionID === this.sessionId)
      turn.heldEnds = (turn.heldEnds ?? 0) + 1;
    if (turn && !turn.ended && !turn.goal && !this.stopRequested && data?.sessionID === this.sessionId) {
      // Only native receipts count. Asking to detach isn't proof of a launch;
      // even a foreground command can move to the background on timeout.
      const meta = data.metadata;
      if (type === "session.tool.success" && this.tools.get(data.id)?.name === "shell" &&
          meta?.status === "running" && typeof meta.shellID === "string" && meta.shellID) {
        if (turn.launchedShells?.has(meta.shellID)) return;
        (turn.launchedShells ??= new Set()).add(meta.shellID);
        (turn.shells ??= new Set()).add(meta.shellID);
        (turn.shellCommands ??= new Map()).set(meta.shellID, this.calls.get(data.id)?.input?.command);
        turn.shellRevision = (turn.shellRevision ?? 0) + 1;
        if (this.calls.get(data.id)?.input?.background !== true) (turn.foregroundTimeouts ??= new Set()).add(meta.shellID);
        this.emit("tool.backgrounded", { toolCallId: data.id });
      }
      if (type === "session.inbox.enqueued" && data.inboxID && data.item?.payload?.metadata?.source === "shell") {
        (turn.shellInbox ??= new Map()).set(data.inboxID, data.item.payload.metadata.shellID);
      }
      if (type === "session.inbox.delivered" && turn.shellInbox?.has(data.inboxID)) {
        // An enqueue can precede idle. Only delivery means the model has the
        // result. A shell receipt must not consume a pending user steer.
        turn.shellRevision = (turn.shellRevision ?? 0) + 1;
        this.shellDelivered(turn, turn.shellInbox.get(data.inboxID));
        turn.quiet?.touch();
        return;
      }
    }
    if (type === "session.inbox.delivered" && data.sessionID === this.sessionId && turn && data.inboxID) {
      // A shell enqueue may have been lost. Never take an arbitrary inbox
      // delivery as a user steer, even if it races the POST response.
      if (!turn.steerIds?.delete(data.inboxID)) {
        if (turn.pendingSteers && !turn.deliveredSteers?.has(data.inboxID) && !turn.earlyDeliveries?.has(data.inboxID))
          (turn.earlyDeliveries ??= new Map()).set(data.inboxID, turn.heldEnds ?? 0);
        return;
      }
      (turn.deliveredSteers ??= new Set()).add(data.inboxID);
    }
    if (type === "session.tool.input.started" && data?.id) {
      const prev = this.calls.get(data.id);
      if (!prev?.complete) this.calls.set(data.id, { name: data.name, input: prev?.input ?? {}, complete: false });
    }
    if (type === "session.tool.called" && data?.id) this.calls.set(data.id, { name: data.name ?? this.calls.get(data.id)?.name ?? this.tools.get(data.id)?.name, input: data.input ?? {}, complete: true });
    if (type === "session.tool.called" && this.calls.get(data.id)?.name === "shell" && this.appliedEnv?.BOTKINS_EXEC_TOKEN) {
      this.provider.compute.note(this.appliedEnv.BOTKINS_EXEC_TOKEN, data.id, data.input?.command, data.input?.background);
    }
    if (type === "session.tool.failed" || type === "session.tool.success") this.endNative(data?.id);
    if (type === "session.tool.failed" && data?.id) this.failedCalls.add(data.id);
    if (type === "session.tool.called" && data?.name === "subagent") event = { type, data: { ...data, name: "task", input: { ...data.input, subagent_type: data.input?.agent } } };
    else if (type === "session.tool.input.started" && data?.name === "subagent") event = { type, data: { ...data, name: "task" } };
    // A command that starts with a steer already waiting (after its approval, say) would hold it too.
    const starts = type === "session.tool.progress" && data?.metadata?.shellID && this.tools.get(data.id)?.shellId !== data.metadata.shellID;
    super.received(event);
    if (starts && turn) void this.releaseShells(turn);
  }
}

/**
 * The Botkins harness, built on the customized OpenCode V2 SDK. It keeps the `botkins` provider id: chats, usage rows
 * and the model picker say Botkins harness. The engine runs as its own server with its own config,
 * data, state and cache folders under the Botkins data folder, a config Botkins writes (its prompt,
 * its connections, its compaction), and the pinned program Botkins installs.
 */
export class BotkinsEngine extends OpenCodeProvider {
  id = "botkins";
  name = "Botkins";
  brand = "The Botkins harness";
  harness = true;
  // The pinned engine adds an MCP server switched off and connects it with a call of its own, so a
  // turn's servers connect at once and none waits for another (OpenCodeSession.putServers).
  connectsApart = true;

  /**
   * @param options.dataDir   The Botkins harness data folder; the engine's folders go in it.
   * @param options.mcpWaitMs How long a turn waits for a slow MCP server before it starts without it, for tests.
   * @param options.bridge    The tool bridge.
   * @param options.inference Gives the connections a session's model is served through (harness/index.mjs session).
   * @param options.install   An EngineInstall, for tests.
   * @param options.baseEnv   The environment the engine's is built from, for tests.
   */
  /**
   * @param options.trusted  The prompts the gateway trusts (harness/botkins-scrub.mjs), for tests.
   * @param options.contexts Each session's kept request state (harness/botkins-context.mjs), for tests.
   */
  constructor({ dataDir, bridge, install, baseEnv, trusted = trustedPrompts, results = resultFilters, timings = botkinsTimings, sessions = botkinsSessions, contexts = botkinsContexts, idleMs = IDLE_MS, maxWarm = MAX_WARM, mcpWaitMs, ...rest }) {
    const root = engineDataDir(dataDir);
    // The engine keeps its server for its warm sessions and stops it itself: no OpenCode idle stop.
    super({ dataDir: root, bridge, serverIdleMs: 0, ...rest });
    this.dataRoot = root;
    this.compute = rest.compute;
    this.nativeAdmission = !!this.compute && process.platform === "win32";
    if (mcpWaitMs !== undefined) this.mcpWaitMs = mcpWaitMs;
    this.dirs = engineDirs(root);
    // While the engine downloads, each waiting turn says so (its status line), instead of seeming stuck.
    this.install = install ?? new EngineInstall({ dir: join(root, "bin"), onInstall: () => this.installing() });
    this.baseEnv = baseEnv;
    this.idleMs = idleMs;
    this.cacheWarming = false;
    this.maxWarm = maxWarm;
    this.trusted = trusted;
    // Each engine session's prompt and addresses, for the gateway (harness/botkins-sessions.mjs).
    this.registry = sessions;
    // Each open session's tool-result filter, by its bridge name; the gateway runs it (harness/botkins-results.mjs).
    this.results = results;
    // Each open session's turn-timing callback, by its bridge name; the gateway reports request/response (harness/botkins-timing.mjs).
    this.timings = timings;
    // What each chat's requests were changed by (cleared tool output, images left out, meter lines),
    // by its bridge name, shared with the gateway (harness/botkins-context.mjs).
    this.contexts = contexts;
    // The engine's compaction agent uses the same summary prompt as Botkins legacy.
    this.trusted.set(this.dirs.root + "#compaction", COMPACTION_SYSTEM);
    // The engine's one entry per connection, by name (engineProviders). The config changes only when
    // these or the live chats' shared compaction do: never per chat or turn.
    this.connections = new Map();

    // Every session from when it opens until it is disposed (active or parked warm), so a release
    // never misses one that is starting or parked.
    this.live = new Set();
    // Idle warm sessions kept ready for follow-up turns, in LRU order (oldest first).
    this.warm = new Map();
    this.writtenConfig = null;
    this.stopping = false;
    this.unsupported = [];
  }
  /** Whether the engine can be downloaded on this platform/arch without spawning a check. */
  canDownload() {
    if (!this.install) return false;
    if (typeof this.install.canDownload === "function") return this.install.canDownload();
    if (this.install.download === false) return false;
    const platform = this.install.platform ?? process.platform;
    const arch = this.install.arch ?? process.arch;
    return assetFor(platform, arch) !== null;
  }
  /** Whether the Botkins harness is already verified locally or installable on this platform. */
  async isAvailable() {
    if (this.canDownload()) return true;
    if (typeof this.install?.available === "function") return !!(await this.install.available().catch(() => false));
    if (typeof this.install?.findInstalled === "function") return (await this.install.findInstalled().catch(() => null)) !== null;
    return false;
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
    this.warmingReload = null;
    const parked = [...this.warm.values()];
    this.warm.clear();
    this.writtenConfig = null;
    // The config holds this run's gateway secret: it doesn't outlive the server (the next start writes it again).
    removeEngineConfig(this.dirs);
    for (const session of parked) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
      session.parked = false;
    }
    return Promise.all(parked.map((session) => session.dispose().catch(() => {})));
  }
  /**
   * The engine's config for a server whose sign-in renews: a loopback address on Botkins' relay
   * (providers/shared/direct-mcp-oauth.mjs) that asks an open session using it for a token on every
   * request (the engine shares one connection per folder). The address stays the same for the same
   * server, so a warm turn sends no new config.
   */
  async signInRoute(session, name, server) {
    const { oauthId, url, headers, ...rest } = server;
    const relay = await (this.signInRelay ??= DirectMcpOAuth.listen());
    const routes = (this.signInRoutes ??= new Map());
    // One route per folder too: sessions in other folders never share its approvals.
    const key = JSON.stringify([session.location?.directory ?? "", name, oauthId, url, headers ?? null]);
    let route = routes.get(key);
    if (!route) {
      // A tool call through the relay needs this run's say-so: a session that allows everything, or
      // a fresh "once" for that tool (mcpGrant). A model can't reach the server around its approval.
      route = relay.route({
        url,
        headers,
        passthrough: true,
        takeGrant: (params) => {
          for (const owner of [...route.owners].reverse()) {
            if (owner.closed || owner.parked || !owner.turn) continue;
            if (owner.spec.approval === "all" || owner.takeMcpGrant(name)) return new AbortController().signal;
          }
          return null;
        },
      });
      route.owners = new Set();
      route.auth = async (reason, rejected) => {
        for (const owner of [...route.owners].reverse()) {
          if (owner.closed) {
            route.owners.delete(owner);
            continue;
          }
          const token = await owner.signIn(name, url, oauthId, reason, rejected);
          if (token) return token;
        }
        return null;
      };
      routes.set(key, route);
    }
    route.owners.delete(session);
    route.owners.add(session);
    return { ...rest, type: "http", url: route.local };
  }
  /** The environment the bot's shell commands start from: the person's own. */
  shellVariables(owner, env) {
    if (!this.compute) return env;
    if (this.nativeAdmission) return environment(env, 1);
    const { bot, run, project, chat, interactive } = owner ?? {};
    return { ...env, BOTKINS_EXEC_TOKEN: randomUUID(), BOTKINS_EXEC_OWNER: JSON.stringify({
      bot: computeKey(bot), run: computeKey(run), project: computeKey(project), chat: computeKey(chat), interactive,
    }) };
  }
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
  // The shared server startup owns the check, including when several chats
  // arrive at once. Surface the install error on startup, not on CLI probes.
  async locate({ required = false } = {}) {
    try {
      return (await this.install.locate()).file;
    } catch (error) {
      if (required) throw error;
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
    return "Botkins harness" + (found?.version ? " " + found.version : "");
  }
  /** Pre-starts the engine server when the verified binary is already installed locally (never triggers a download). */
  async prewarm({ coding = false } = {}) {
    if (coding) warmProjectReader();
    if (this.running || this.starting || this.stopping) return;
    if (!this.connect) {
      const found = await this.install.findInstalled?.().catch(() => null);
      if (!found) return;
    }
    await this.server().catch(() => {});
  }
  async serverEnv({ password }) {
    for (const dir of [this.dirs.home, this.dirs.config, this.dirs.data, this.dirs.state, this.dirs.cache, this.dirs.server]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.writeConfig();
    const base = this.baseEnv ?? await (this.install.resolver?.environment() ?? cliEnv());
    const env = engineEnv(base, this.dirs, { password });
    if (this.compute && process.platform !== "win32") env.SHELL = shellLauncher(this.compute.dir, env.SHELL);
    return { cwd: this.dirs.server, env };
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
    // A coding turn can also start without opening a chat in the window.
    if (spec.coding && spec.folder && !spec.sourcesOnly) warmProjectReader();
    const session = new BotkinsSession(this, spec);
    this.addConnections(spec);
    this.live.add(session);
    return session;
  }
  /** Switch the native scheduler once per preference change. A queued ping
   * must stop at the gateway even before the engine has reloaded the file. */
  setCacheWarming(enabled) {
    if (this.cacheWarming === (enabled === true)) return;
    this.cacheWarming = enabled === true;
    if (!this.cacheWarming) for (const session of this.live) session.cacheReady = false;
    this.warmingReload = null;
    if (!this.running || this.stopping || !this.writtenConfig) return;
    this.writeConfig();
    if (this.cacheWarming && this.live.size) {
      // OpenCode watches the config independently in each active directory.
      this.warmingReload = {
        running: this.running, until: Date.now() + (this.reloadMs ?? 10000),
        folders: new Set([...this.live].map(session => session.location.directory)),
      };
    }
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
      }, session.canWarmCache() ? this.idleMs : Math.min(LOCAL_IDLE_MS, this.idleMs));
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
  /**
   * A disposed session leaves the live set. The config's connections and compaction follow the
   * live sessions: a connection no live session uses any more (a signed-out provider) leaves it,
   * rewritten only if that changes it.
   */
  forget(session) {
    this.live.delete(session);
    if (this.warm.get(session.id) === session) this.warm.delete(session.id);
    // The connections stay until a session opens without them (addConnections): the next chat on
    // the same ones writes nothing and waits for no reload. Only the shared compaction follows.
    if (!this.stopping && existsSync(this.dirs.file)) this.writeConfig();
  }
  /**
   * The engine's connections, from the live sessions' own (and `spec`'s, newest last). A connection
   * two sessions share gets every model either has, so neither loses its model to the other's list.
   */
  liveConnections(spec) {
    const merged = new Map();
    for (const inference of [...[...this.live].map((session) => session.spec?.inference), spec?.inference]) {
      for (const [name, entry] of Object.entries(engineProviders(inference).providers)) {
        const prev = merged.get(name);
        merged.set(name, prev ? { ...entry, models: { ...prev.models, ...entry.models } } : entry);
      }
    }
    // Connections already in the config keep their place, so a session's leaving never reorders it.
    const order = [...this.connections.keys()].filter((name) => merged.has(name));
    for (const name of merged.keys()) if (!order.includes(name)) order.push(name);
    return new Map(order.map((name) => [name, merged.get(name)]));
  }
  /**
   * Sets the engine's connections to the live sessions' and `spec`'s, rewriting the config only when
   * that changes it (a connection or model the engine hasn't been given, one no session uses any
   * more, or a compaction setting the live chats now share). A running engine reloads a rewritten
   * config on its own: the models it hasn't listed yet are waited for (connectionsLoaded), so no
   * session names one before the engine has it.
   */
  addConnections(spec) {
    const before = modelPairs(this.connections);
    this.connections = this.liveConnections(spec);
    this.unsupported = engineProviders(spec.inference).unsupported;
    // A one-off session (a summary, a title) or one with no setting of its own doesn't shape it.
    this.pendingCompaction = !spec.temporary && spec.compaction ? spec.compaction : undefined;
    const wrote = (existsSync(this.dirs.file) || this.running) && this.writeConfig();
    this.pendingCompaction = undefined;
    const added = [...modelPairs(this.connections)].filter((pair) => !before.has(pair));
    if (wrote && this.running && added.length) {
      const waiting = this.awaitModels(this.running, added);
      const all = Promise.all([this.reloading, waiting]).then(() => {});
      this.reloading = all;
      void all.finally(() => this.reloading === all && (this.reloading = null));
    }
    return wrote;
  }
  /** Resolves once the engine has loaded the connections and models last written to its config. */
  async connectionsLoaded(location) {
    await this.reloading;
    // A turn sent immediately after opting in can otherwise miss the native
    // scheduler. Only the first such turn in a live folder checks its config.
    const reload = this.warmingReload;
    if (!reload || !reload.folders.has(location?.directory)) return;
    const api = await reload.running.catch(() => null);
    while (api && reload === this.warmingReload && this.running === reload.running && Date.now() < reload.until) {
      const docs = await api.get("/api/config", location, 2000).catch(() => null);
      if (!Array.isArray(docs) || docs.some(doc => doc.info?.warming)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    reload.folders.delete(location.directory);
    if (!reload.folders.size && this.warmingReload === reload) this.warmingReload = null;
  }
  /**
   * Waits (bounded) until the running engine lists every model in `pairs` ("provider\nmodel"). A
   * plain short poll of /api/model: the engine reloads its config within a second. Never throws.
   */
  async awaitModels(running, pairs, timeoutMs = this.reloadMs ?? 10000) {
    const api = await running.catch(() => null);
    if (!api?.base) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(api.base + "/api/model", { headers: api.headers, signal: AbortSignal.timeout(2000) });
        // An engine with no model list can't be asked: go on as before.
        if (response.status === 404) return;
        if (response.ok) {
          const listed = new Set(((await response.json())?.data ?? []).map((m) => m?.providerID + "\n" + (m?.modelID ?? m?.id)));
          if (pairs.every((pair) => listed.has(pair))) return;
        }
      } catch {
        // Not answering yet: try again.
      }
      if (this.running !== running) return;
      // A model a later write took out again (its session closed) is no longer waited for.
      const current = modelPairs(this.connections);
      pairs = pairs.filter((pair) => current.has(pair));
      if (!pairs.length) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  /** Lets go of open or warm sessions: an idle one now, one in a turn or still starting (with `busy`) when that ends. */
  async releaseSessions({ busy = false } = {}) {
    await Promise.all([...this.live].map((session) => this.releaseOne(session, busy)));
  }
  async releaseSession(sessionId, { busy = false } = {}) {
    await Promise.all([...this.live].filter((session) => session.id === sessionId).map((session) => this.releaseOne(session, busy)));
  }
  async clearGoal(sessionId) {
    const ref = this.sessions.get(sessionId)?.ref;
    if (!ref) return;
    const api = await this.server();
    try {
      const { data } = await api.get(`/api/session/${ref}`);
      if (!(await nativeGoal(api, ref, data.location))) return;
      await api.post(`/api/session/${ref}/command`, { name: "goal", text: "clear" });
    } catch (error) {
      if (error.status !== 404 || error.tag !== "SessionNotFoundError") throw error;
    }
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
  writeConfig({ force = false } = {}) {
    const providers = Object.fromEntries(this.connections);
    // The engine has one compaction setting: Botkins' is the computer's, the same for every chat.
    // Its kept tokens are set only when every live chat would keep the same; else the engine's default.
    const settings = [...this.live].filter((session) => !session.spec.temporary && session.spec.compaction).map((session) => session.spec.compaction);
    if (this.pendingCompaction !== undefined) settings.push(this.pendingCompaction);
    const compaction = sharedCompaction(settings.map((setting) => engineCompaction(setting)));
    const config = engineConfig({ providers, compaction, cacheWarming: this.cacheWarming });
    const text = JSON.stringify(config, null, 2);
    if (!force && this.writtenConfig === text && existsSync(this.dirs.file)) return false;
    writeEngineConfig(this.dirs, config);
    this.writtenConfig = text;
    return true;
  }
  async stop() {
    this.stopping = true;
    this.warmingReload = null;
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
        if (session.engineId) this.registry.delete(session.engineId, session);
      }
      // What waits to be written of each chat's kept state (its last request's time, new meter
      // lines): now, before the server stops, so a stop that fails still leaves it written.
      this.contexts.flush?.();
      await super.stop();
      this.warm.clear();
      this.live.clear();
      this.writtenConfig = null;
      const relay = this.signInRelay;
      this.signInRelay = null;
      this.signInRoutes?.clear();
      if (relay) (await relay.catch(() => null))?.close();
      // The config holds this run's gateway secret: it doesn't outlive the server.
      removeEngineConfig(this.dirs);
    } finally {
      this.stopping = false;
    }
  }
}
