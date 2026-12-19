// GitHub Copilot as a Botkins model provider, on the Copilot SDK 2.0.
// This folder is the only code that imports the SDK. The rest of Botkins uses the contract in
// desktop/providers/provider.mjs.
//
// Whose sign-in, and who asks the keychain for it (macOS):
// - The person's GitHub sign-in for Copilot sits in keychain entries named "copilot-cli", which
//   every Copilot program on the Mac shares: the Copilot CLI, editors, other agents. macOS lets
//   an entry be used without asking only by the programs it lists, and it lists them by who
//   signed them. The runtime can be loaded into the host's own process, and Botkins did that:
//   every read and every saved token then came from "Botkins", not from GitHub's Copilot. A
//   save put Botkins' mark on the entry, the person's other Copilot programs were locked out of
//   it, and macOS asked them ("copilot wants to access key “copilot-cli” in your keychain"),
//   and asked again after every time Botkins saved, whatever they had answered. The same
//   happened to Botkins the other way round.
// - So on a Mac the runtime always runs as its own program, the one GitHub signed and ships in
//   the SDK. To the keychain it is Copilot, the same as the person's Copilot CLI, and Botkins
//   itself never touches the entry. Do not load it in-process on a Mac.
// - A trial run (a data folder of its own: tests, a development copy) doesn't use the keychain
//   sign-in at all: it is given a token, or runs signed out (see `github` in the constructor).
//
// Speed:
// - The runtime keeps its state in Botkins' own folder instead of ~/.copilot, so opening a
//   session doesn't load every global MCP server, plugin and thousands of unrelated sessions.
//   (The bundled runtime can run in-process on Windows and Linux. A separate CLI always spawns.)
// - A finished turn's session stays warm. The next message in that chat reuses it and only
//   swaps in the new turn's tools and handlers.
// - Sessions are closed as rarely as possible. In this runtime, a session that starts soon after
//   another one closed waits seconds (sometimes tens of seconds) before its tools are ready,
//   while one that starts beside open sessions is ready in well under a second. So a model or
//   approval change is applied to the open session, and nothing here opens a session only to
//   close it again.
import { providerEnvironment } from "../../compute/launch.mjs";
import { sdkPrompt } from "../botkins/prompt.mjs";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as bundledSdk from "@microsoft/copilot-sdk";
import { CopilotSdkStore } from "./sdk-store.mjs";
import { meetsRuntimeFloor } from "../runtime-versions.mjs";
import { bundledCliVersion, cliVersion, runtimeCandidates, validRuntime } from "./cli-runtime.mjs";
import { WidgetProof, WidgetProofError } from "../widget-proof.mjs";
import { ModelProvider, ProviderSession, typedSchema, usageData } from "../provider.mjs";
export { typedSchema };
import { resumeOrRecover } from "../sessions.mjs";
import { QUIET_CHECK_MS, watchQuiet } from "../liveness.mjs";
import { decide } from "./permissions.mjs";
import { CopilotRelay } from "./relay.mjs";
import { inventory, resolvePrompt } from "./commands.mjs";
import { matchModel, readAgents } from "./agents.mjs";
import { env } from "../../home.mjs";
import { modelDetails } from "../../modeldetails.mjs";
import { copilotUsage } from "../../providerusage.mjs";
import { contentFilterError } from "../content-filter.mjs";
import { enrichUsageBreakdown, specContextBreakdown } from "../../tool-schema-size.mjs";

const permissionMode = { all: "allow-all", assisted: "assisted" };
const STEER_ADMISSION_MS = 10_000;
const ABORT_WAIT_MS = 3_000;
const RUNTIME_SKILLS = ["customize-cloud-agent", "github-pr-media", "pr-stack"];
const bundledVersion = bundledCliVersion();
// What the runtime's errors say when the session is gone: its connection closed, its process
// exited, or it no longer holds the session. Any other error from a liveness check is no news.
const GONE = /connection (?:is |got )?(?:closed|disposed)|not connected|(?:client|session) (?:is )?disconnected|session not found|server exited|\bEPIPE\b/i;

// Bound only the handshake, never a turn. A broken executable on PATH must not
// prevent the SDK from falling back to its own runtime.
async function handshake(action) {
  let timer;
  try {
    return await Promise.race([action(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Copilot runtime did not answer.")), 15_000);
    })]);
  } finally { clearTimeout(timer); }
}

async function verifyRuntime(client, expected) {
  const version = cliVersion((await client.getStatus()).version);
  if (!version || (expected && version !== expected)) throw new Error("The running Copilot CLI does not match the selected runtime.");
  return version;
}
// BOTKINS_TIMING=1 prints how long each runtime step took.
const timed = env("TIMING")
  ? async (label, action) => {
      const start = performance.now();
      if (env("TIMING") === "2") console.error("[timing] " + label + " starts");
      try {
        return await action();
      } finally {
        console.error("[timing] " + label + " " + Math.round(performance.now() - start) + " ms");
      }
    }
  : (_label, action) => action();
const sdkTools = (tools, sdk = bundledSdk) =>
  (tools ?? []).map(({ name, description, parameters, handler, skipPermission, defer }) =>
    (sdk.defineTool ?? bundledSdk.defineTool)(name, { description, parameters: typedSchema(parameters), handler: spoken(name, handler, sdk.convertMcpCallToolResult), skipPermission, defer }),
  );
/**
 * The answer to a sign-in that GitHub finished but the runtime hasn't kept yet, or undefined.
 * - "needs-plaintext-consent": the computer has no keychain (a Linux server, a container), so the
 *   runtime asks before it keeps the sign-in in a file in its own folder, as the GitHub CLI does.
 *   Without the answer the person signs in at GitHub and Copilot still isn't signed in.
 * - "needs-account-selection": the account GitHub signed in, when it is among those offered.
 */
export function loginAnswer(result) {
  if (result?.status === "needs-plaintext-consent") return "allow";
  if (result?.status === "needs-account-selection") {
    const github = (result.accounts ?? []).filter((account) => account?.selectionId);
    const chosen = github.find((account) => result.login && account.login === result.login) ?? (github.length === 1 ? github[0] : null);
    return chosen?.selectionId;
  }
  return undefined;
}
/**
 * A Botkins tool's handler as the runtime gets it. When a tool throws, the runtime tells the
 * model only "Tool execution failed": the sentence the tool threw, which says what to do instead
 * ("Create at most ten tasks per reply."), is lost, and the bot concludes that the app is broken.
 * So a failure is handed over as a result that says it failed and carries the tool's own words.
 * (The tool server the other runtimes use already passes the words on: toolbridge.mjs.)
 * With BOTKINS_TIMING=1 the failure is also printed.
 */
export const spoken = (name, handler, convertMcpCallToolResult = bundledSdk.convertMcpCallToolResult) => (...args) => {
  const failed = (error) => {
    if (error instanceof WidgetProofError) return convertMcpCallToolResult(error);
    const message = String(error?.message ?? error ?? "").slice(0, 2000) || "The tool failed.";
    if (env("TIMING")) console.error("[timing] tool " + name + " failed: " + message);
    return { textResultForLlm: message, resultType: "failure", error: message };
  };
  try {
    const result = handler(...args);
    const deliver = value => value instanceof WidgetProof ? convertMcpCallToolResult(value) : value;
    return typeof result?.then === "function" ? result.then(deliver, failed) : deliver(result);
  } catch (error) {
    return failed(error);
  }
};
const sdkAttachments = (list) =>
  list.map((a) => ({ type: a.kind === "directory" ? "directory" : "file", path: a.path, displayName: a.name }));

/**
 * The SDK session options for a Botkins session spec. `turn.handlers` is swapped for each turn
 * that uses the session, and is null while the session waits warm.
 */
/**
 * True when a selection is another provider's plan that this runtime runs (desktop/harness): the
 * session then carries that plan's connection, and the runtime knows the model as "<plan>/<model>".
 */
const planned = (model, inference) => !!model.source && !!inference?.providers?.some((connection) => connection.name === model.source);
const runtimeModel = (model, inference) => (planned(model, inference) ? model.source + "/" + model.model : model.model);

// The SDK shares a CLI process. Keep the home and bot identity on the invocation and preserve
// the plugin's argument changes and permission decision.
function sessionHooks({ pluginHooks, botId, shellHome, sourcesOnly }) {
  const bindBot = botId && /^[\w.-]+$/.test(botId) && process.env.BOTKINS_SOCKET;
  if (sourcesOnly || (!shellHome && !bindBot)) return pluginHooks;
  const handlers = pluginHooks?.handlers;
  const unavailable = { permissionDecision: "deny", permissionDecisionReason: "Couldn't set the home folder for this command." };
  async function onPreToolUse(input, invocation) {
    const result = await handlers?.onPreToolUse?.(input, invocation);
    if (result?.permissionDecision === "deny" || !/^(bash|shell|powershell)$/i.test(input.toolName)) return result;
    // With an explicit hook ask, Copilot runs the original command after approval, ignoring modifiedArgs.
    if (shellHome && result?.permissionDecision === "ask") {
      return { permissionDecision: "deny", permissionDecisionReason: "Copilot can't keep this member's home folder when a plugin asks for approval. The command didn't run." };
    }
    const value = result?.modifiedArgs ?? input.toolArgs;
    let args = value;
    if (typeof value === "string") {
      try { args = JSON.parse(value); } catch (error) {
        if (error instanceof SyntaxError) return shellHome ? unavailable : result;
        throw error;
      }
    }
    if (typeof args?.command !== "string") return shellHome ? unavailable : result;
    const variables = { ...shellHome };
    if (bindBot && /\bbotkins\b/i.test(args.command)) variables.BOTKINS_BOT_ID = botId;
    const powershell = /^powershell$/i.test(input.toolName);
    // PowerShell also treats typographic apostrophes as quote delimiters.
    const prefix = Object.entries(variables).map(([key, text]) => powershell
      ? `$env:${key}='${text.replaceAll("'", "''").replace(/[‘’‚‛]/g, c => `'+[char]${c.charCodeAt(0)}+'`)}'; `
      : `export ${key}='${text.replaceAll("'", "'\\''")}'; `).join("");
    if (!prefix) return result;
    const changed = { ...args, command: prefix + args.command };
    return { ...result, modifiedArgs: typeof value === "string" ? JSON.stringify(changed) : changed };
  }
  return { ...pluginHooks, handlers: { ...handlers, onPreToolUse } };
}

export function sessionOptions(spec, turn, sdk = bundledSdk) {
  const live = (name, idle) => (request) => (turn.handlers?.[name] ? turn.handlers[name](request) : idle);
  return {
    model: runtimeModel(spec.model, spec.inference),
    // Another provider's plan answers this session's model requests, through Botkins' gateway.
    ...(spec.inference && { providers: spec.inference.providers, models: spec.inference.models }),
    workingDirectory: spec.folder,
    // Botkins supplies skills, MCP servers and plugins itself; nothing is picked up from the folder.
    enableConfigDiscovery: false,
    inference: {
      reasoningEffort: spec.model.reasoningEffort,
      // Models with configurable summaries only stream reasoning when asked for one.
      reasoningSummary: "detailed",
    },
    events: { streaming: true },
    permissions: {
      mode: permissionMode[spec.approval] ?? "manual",
      onRequest: (request, invocation) =>
        turn.handlers?.permission ? decide(turn.handlers.permission, request, invocation, sdk.approveAll) : { kind: "reject" },
    },
    interaction: {
      onUserInputRequest: (request) => {
        if (!turn.handlers?.question) throw new Error("No active turn");
        return turn.handlers.question(request);
      },
      onExitPlanModeRequest: live("planExit", { approved: false }),
      onAutoModeSwitchRequest: live("autoSwitch", "no"),
      onElicitationRequest: live("form", { action: "cancel" }),
    },
    tools: {
      definitions: sdkTools(spec.tools, sdk),
      // Disable Copilot's generic client tool search: activating tools mid-session mutates the
      // tool list and busts Anthropic prompt caching on every search. Load all tools up front.
      search: { enabled: false },
      manageScheduleEnabled: false,
      // Botkins has its own routines and tasks, so the runtime's workflow tools only cost tokens
      // (about 1,800 a turn). Code search is for project folders.
      ...(spec.sourcesOnly ? { availableTools: spec.tools.map((tool) => "custom:" + tool.name) } : { excludedTools: [
        "builtin:run_dynamic_workflow",
        "builtin:dynamic_workflows_manage",
        ...(spec.coding ? [] : ["builtin:semantic_code_search"]),
      ] }),
    },
    skills: {
      enabled: !spec.sourcesOnly,
      directories: [...(spec.skills?.directories ?? [])],
      // The runtime's own skills are for pull requests; only coding chats get them. They are
      // switched off by name: the SDK's `includedBuiltinSkills` filter is applied with an
      // options update after the session opens, which makes opening take seconds.
      disabledSkills: [...(spec.skills?.disabled ?? []), ...(spec.coding ? [] : RUNTIME_SKILLS)],
    },
    // Only the servers from Botkins' settings. The runtime's own GitHub MCP server is left
    // out; a person who wants it adds it in Settings like any other server.
    mcp: {
      servers: spec.mcpServers ?? {},
      disabledServers: ["github-mcp-server"],
      // Botkins signs in to OAuth servers itself and keeps the tokens in its vault; the runtime
      // asks for one when a server wants it, and again when the token ends or is turned down.
      ...(spec.mcpAuth && {
        onAuthRequest: async (request) => {
          const token = await spec
            .mcpAuth({
              server: request.serverName,
              url: request.serverUrl,
              reason: request.reason,
              scope: request.wwwAuthenticateParams?.scope,
              resourceMetadataUrl: request.wwwAuthenticateParams?.resourceMetadataUrl,
            })
            .catch(() => null);
          return token?.accessToken ? { kind: "token", ...token } : { kind: "cancelled" };
        },
      }),
    },
    plugins: {
      directories: [...(spec.plugins?.directories ?? spec.plugins ?? [])],
    },
    // Plugin file hooks are projected and run by Botkins so their settings stay scoped and the
    // native plugin directory cannot register the same hook a second time.
    hooks: sessionHooks(spec),
    // Start background compaction at the user's configured percentage (default 50%) and block to
    // finish 10 percentage points higher (capped at 95%) so long Copilot sessions compact cleanly.
    state: {
      infiniteSessions: {
        enabled: true,
        backgroundCompactionThreshold: Math.max(0.25, Math.min(0.9, (spec.compaction?.triggerPercent ?? 50) / 100)),
        bufferExhaustionThreshold: Math.min(0.95, Math.max(0.35, ((spec.compaction?.triggerPercent ?? 50) + 10) / 100)),
      },
    },
    // The bot's instructions, then its memory (`context`), as the session began with them; see signatureOf.
    systemMessage: { mode: "replace", content: sdkPrompt(spec.instructions + (spec.context ?? "")) },
  };
}

/**
 * What must match for a warm session to serve another turn. Tools and handlers are swapped per
 * turn, and the model and approval level are changed on the open session. The instructions and
 * `context` are the session's own and stay the same from turn to turn (desktop/session-prompts.mjs):
 * when they differ, the session began anew, and it is opened again with them.
 */
const modelKey = (model) => [model.model, model.source ?? "", model.reasoningEffort ?? ""].join("\n");
const signatureOf = (spec) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        spec.folder,
        spec.botId,
        spec.shellHome,
        !!spec.coding,
        spec.instructions,
        spec.context ?? "",
        spec.skills ?? null,
        spec.mcpServers ?? null,
        spec.plugins ?? null,
        spec.pluginRevision ?? null,
        spec.inference ?? null,
        spec.compaction ?? null,
      ]),
    )
    .digest("hex");

async function switchModel(sdk, selection, failure, inference) {
  // A plan's model is one id, "<plan>/<model>", and takes no provider beside it.
  const plan = planned(selection, inference);
  const wanted = runtimeModel(selection, inference);
  // A source-qualified selection needs this session's provider registry, independently of the client catalog.
  if (selection.source && !plan) await sdk.rpc.model.list();
  const changed = await sdk.rpc.model.switchTo({
    modelId: wanted,
    ...(selection.source && !plan && { providerId: selection.source }),
    // Resume can retain an earlier effort. An explicit null restores the model default.
    reasoningEffort: selection.reasoningEffort ?? null,
  });
  if (changed.deferred || changed.status === "confirmation_required" || (changed.modelId && changed.modelId !== wanted))
    throw new Error(failure);
}

/** GitHub Copilot token-based billing reports nano-AIU: 1e9 nano-AIU = 1 AI credit = $0.01 USD. */
export const NANO_AIU_PER_CREDIT = 1e9;
export const USD_PER_AI_CREDIT = 0.01;
const NANO_AIU_PER_USD = NANO_AIU_PER_CREDIT / USD_PER_AI_CREDIT;

/**
 * The runtime's usage of one model call in Botkins' terms. Its inputTokens is the whole prompt,
 * the cached part with it (as OpenAI counts it, for every model it runs, Claude's too); Botkins
 * counts the uncached input (provider.mjs usageData).
 *
 * The SDK's `cost` field is a non-USD model multiplier (legacy premium-request billing), so it is
 * never forwarded as USD. For GitHub Copilot token-based billing, `copilotUsage.totalNanoAiu`
 * gives the call's AI-credit charge (1e9 nano-AIU = 1 AI credit = $0.01 USD), except on BYOK calls
 * or when `aiCreditsStatus` is `"unavailable"`.
 */
export function copilotUsageData(data) {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cost: _multiplier, ...rest } = data;
  const nanoAiu = data.copilotUsage?.totalNanoAiu;
  const hasCredits = !data.isByok && data.aiCreditsStatus !== "unavailable" && Number.isFinite(nanoAiu) && nanoAiu >= 0;
  return usageData({
    ...rest,
    input: inputTokens,
    output: outputTokens,
    cacheRead: cacheReadTokens,
    cacheWrite: cacheWriteTokens,
    includesCache: true,
    // The model that answered, when Copilot names one apart from the one asked for (pricing/index.mjs).
    ...(typeof data.responseModel === "string" && data.responseModel && data.responseModel !== data.model && { resolvedModel: data.responseModel }),
    // Credits are what GitHub charged for a request to its own models. A plan's request that the
    // runtime sent through Botkins' gateway is the plan's, and canvas.mjs keeps no credits for it.
    ...(hasCredits && { cost: nanoAiu / NANO_AIU_PER_USD, aiCredits: nanoAiu / NANO_AIU_PER_CREDIT }),
  });
}

class CopilotSession extends ProviderSession {
  constructor(provider, entry) {
    super();
    this.provider = provider;
    this.entry = entry;
    this.sdk = entry.sdk;
    this.id = entry.id;
    this.subscriptions = new Set();
    // The command of each shell call, by tool call id: Copilot's task list names a shell by its command.
    this.commands = new Map();
    // What Copilot's task list held when it was last read (null: not read yet), and who is listening.
    this.tasks = null;
    this.listeners = new Set();
  }
  on(handler) {
    this.listeners.add(handler);
    const off = this.sdk.on((event) => {
      const command = event?.type === "tool.execution_start" && event.data?.arguments?.command;
      if (typeof command === "string" && event.data.toolCallId) {
        this.commands.set(event.data.toolCallId, { command: command.trim(), at: Date.now() });
        // A long session keeps only the latest calls.
        if (this.commands.size > 300) this.commands.delete(this.commands.keys().next().value);
      }
      if (event?.type === "assistant.usage" && event.data) {
        handler({ ...event, data: copilotUsageData(event.data) });
      } else if (
        event?.type === "session.usage_info" &&
        event.data &&
        (event.data.systemTokens !== undefined || event.data.toolDefinitionsTokens !== undefined) &&
        event.data.subagentDefinitionsTokens === undefined &&
        this.entry?.spec
      ) {
        handler({ ...event, data: enrichUsageBreakdown(event.data, specContextBreakdown(this.entry.spec)) });
      } else {
        handler(event);
      }
      // The list is read when a helper or a shell call starts or ends, never for a text delta.
      if (/^subagent\./.test(event?.type ?? "") || (/^tool\.execution_(start|complete)$/.test(event?.type ?? "") && this.commands.has(event.data?.toolCallId))) void this.readTasks();
    });
    this.subscriptions.add(off);
    return () => {
      this.listeners.delete(handler);
      this.subscriptions.delete(off);
      off();
    };
  }
  hasTaskCalls() {
    return typeof this.sdk.rpc?.tasks?.list === "function" && typeof this.sdk.rpc?.tasks?.cancel === "function";
  }
  /** Reads the task list again (one read at a time) and tells the listeners when it changed. */
  async readTasks() {
    if (!this.hasTaskCalls()) return;
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.reading = true;
    try {
      const key = (tasks) => (tasks ?? []).map((task) => task.id).join();
      const before = this.tasks && key(this.tasks);
      do {
        this.readAgain = false;
        const listed = (await this.sdk.rpc.tasks.list())?.tasks;
        if (Array.isArray(listed)) this.tasks = listed.filter((task) => task?.status === "running" || task?.status === "idle");
      } while (this.readAgain && !this.closed);
      // Told only when the list is not what it was: what can be stopped may differ now.
      if (!this.closed && before !== key(this.tasks)) for (const handler of [...this.listeners]) handler({ type: "task.changed", data: {} });
    } catch {
      // The list is only a hint: without it, everything is offered, as before it was read.
    } finally {
      this.reading = false;
    }
  }
  // Read only the journal segment belonging to this submission. A tool request or
  // commentary message can precede a crash without being the person's final answer.
  async completedReply(eventId) {
    if (!eventId || !this.sdk.getEvents) return null;
    const events = (await this.sdk.getEvents()).filter((event) => !event.agentId && !event.checkpoint);
    const start = events.findIndex((event) => event.id === eventId && event.type === "user.message");
    if (start < 0) return null;
    const messageIds = new Set([events[start].data.messageId]);
    let reply = null;
    let completed = null;
    for (const event of events.slice(start + 1)) {
      if (event.type === "user.message" && event.data?.delivery === "steering") {
        messageIds.add(event.data.messageId);
        completed = reply = null;
        continue;
      }
      if (event.type === "user.message" || event.type === "session.error") break;
      if (event.type === "assistant.turn_start") completed = reply = null;
      if (event.type === "assistant.message") {
        const data = event.data;
        reply = (!data.originatingMessageId || messageIds.has(data.originatingMessageId)) &&
          !data.toolRequests?.length && (!data.phase || data.phase === "final_answer")
          ? data.content?.trim() : null;
      }
      if (reply && event.type === "assistant.turn_end") completed = reply;
    }
    return completed;
  }
  async send({ prompt, attachments, fleet }, timeoutMs, onReady) {
    const prefix = this.entry.lost ? this.entry.lost + "\n\n" : "";
    const options = { prompt: prefix + prompt, ...(attachments?.length && { attachments: sdkAttachments(attachments) }) };
    // Admit the message and use the session events for completion. The SDK's own completion
    // timeout is a wall-clock deadline; a build or a sub-agent may run for as long as it takes. The
    // turn ends when the reply is done, when the person stops it, or when the session is gone
    // (watchQuiet asks after each quiet spell). `timeoutMs` is for a caller with nobody to stop it.
    let messageId;
    let requestStarted = false;
    let ended = false;
    const steerIds = new Set();
    const pendingSteers = new Map();
    let idleBeforeSteer;
    let lastAssistant;
    let filtered = false;
    let admitted = false;
    let deadline;
    let watch;
    const buffered = [];
    let resolveOutcome;
    let rejectOutcome;
    const outcome = new Promise((resolve, reject) => {
      resolveOutcome = resolve;
      rejectOutcome = reject;
    });
    const observe = (event) => {
      if (!event || typeof event !== "object" || event.agentId) return;
      if (event.type === "user.message" && event.data) {
        const { messageId: id, clientTurnId, delivery } = event.data;
        if (pendingSteers.has(clientTurnId) || steerIds.has(id) || delivery === "steering") {
          steerIds.add(id);
          for (const [key, sentId] of pendingSteers) {
            if (key === clientTurnId || (sentId && sentId === id)) pendingSteers.delete(key);
          }
          idleBeforeSteer = undefined;
        }
      }
      // fleet.start returns no message id: its turn is the first new root message after the call.
      if (fleet && !messageId && event.type === "user.message" && event.data?.messageId && event.data.delivery !== "steering")
        messageId = event.data.messageId;
      if (event.type === "user.message" && event.data?.messageId === messageId) {
        requestStarted = true;
      } else if (event.type === "session.warning" && event.data?.warningType === "policy_blocked" && event.data?.originatingMessageId === messageId) {
        requestStarted = true;
      } else if (
        event.type === "assistant.message" &&
        (event.data?.originatingMessageId === messageId || steerIds.has(event.data?.originatingMessageId) || (!event.data?.originatingMessageId && requestStarted))
      ) {
        lastAssistant = event;
        if (event.data?.originatingMessageId === messageId) requestStarted = true;
      } else if (event.type === "session.idle" && requestStarted && event.data?.mode !== "autopilot") {
        // A steer can cross the original idle notification in transit. Keep listening
        // until the runtime consumes that input and reaches idle again.
        if (pendingSteers.size && !event.data?.aborted) {
          idleBeforeSteer = event;
          return;
        }
        ended = true;
        if (event.data?.aborted) rejectOutcome(new Error("The requested run was aborted before completion."));
        else resolveOutcome(lastAssistant);
      } else if (event.type === "session.autopilot_stopped" && messageId && event.data?.requestId === messageId) {
        ended = true;
        if (event.data?.reason === "error") rejectOutcome(new Error("Autopilot request failed"));
        else if (event.data?.reason === "aborted") rejectOutcome(new Error("The requested run was aborted before completion."));
        else resolveOutcome(lastAssistant);
      } else if (event.type === "session.error" && (!event.data?.originatingMessageId || event.data.originatingMessageId === messageId || steerIds.has(event.data.originatingMessageId))) {
        ended = true;
        rejectOutcome(Object.assign(new Error(event.data?.message || "The Copilot session reported an error."), { data: event.data }));
      }
    };
    const onEvent = (event) => {
      // Whether the latest model call of this turn was ended by a content filter. The runtime can
      // end such a turn with no session.error, only this flag on the call's usage. (Read before
      // admission too: a usage event never goes in the buffer below.)
      if (event?.type === "assistant.usage" && !event.agentId) filtered = event.data?.contentFilterTriggered === true || /^content_filter$/i.test(String(event.data?.finishReason ?? ""));
      // Activity before send() returns its message id still proves that the runtime is alive.
      watch?.touch();
      // A transport can publish deltas and tool activity before its send response arrives. Those
      // events show the runtime is alive, but retaining every payload until correlation
      // is known would make a slow admission an unbounded buffer. Keep only root events that can
      // affect the completion outcome; the rest are observed by the workspace's own listener.
      if (!admitted) {
        if (!event?.agentId && ["user.message", "session.warning", "assistant.message", "session.idle", "session.autopilot_stopped", "session.error"].includes(event?.type))
          buffered.push(event);
      }
      else observe(event);
    };
    const off = this.sdk.on(onEvent);
    // Stop ends the turn here at once, also while the message is not yet admitted.
    this.current = { stop: () => rejectOutcome(new Error("The requested run was aborted before completion.")) };
    watch = watchQuiet({
      every: this.entry.quietCheckMs,
      probe: () => this.alive(),
      onCheck: this.entry.turn.handlers?.liveCheck,
      onDead: (reason) =>
        rejectOutcome(Object.assign(new Error("Copilot stopped before it finished this reply (" + String(reason?.message ?? reason).trim() + ")."), { code: "BOTKINS_SESSION_LOST" })),
    });
    if (timeoutMs > 0)
      deadline = setTimeout(() => rejectOutcome(Object.assign(new Error("Copilot didn't finish in time."), { code: "BOTKINS_TURN_TIMEOUT" })), timeoutMs);
    try {
      // Race admission itself with the outcome. A provider transport can hang before returning its
      // message id; Stop or a lost session must end this call too. Keep a rejection handler on the
      // admission branch because it may settle after the outcome branch wins.
      const admission = (async () => {
        if (fleet) {
          // session.idle waits for fleet's background helpers, so the turn ends when they all have.
          const { started } = await timed("fleet", () => this.sdk.rpc.fleet.start(options));
          if (!started) throw new Error("Copilot couldn't start fleet mode in this chat.");
        } else messageId = await timed("send", () => this.sdk.send(options));
        admitted = true;
        for (const event of buffered) observe(event);
        if (!ended) onReady?.(async ({ prompt, attachments }) => {
          if (ended) return false;
          const clientTurnId = randomUUID();
          pendingSteers.set(clientTurnId, null);
          let steerTimer;
          try {
            const admission = this.sdk.send({ prompt, mode: "immediate", clientTurnId, ...(attachments?.length && { attachments: sdkAttachments(attachments) }) });
            // Avoid an unhandled rejection if the turn ends or the admission deadline fires first.
            admission.catch(() => {});
            const limit = this.provider?.steerAdmissionMs ?? STEER_ADMISSION_MS;
            const races = [admission, outcome.then(() => null, () => null)];
            if (limit > 0) {
              races.push(new Promise((_, reject) => {
                steerTimer = setTimeout(() => reject(new Error("Copilot did not accept the steer in time.")), limit);
                steerTimer.unref?.();
              }));
            }
            const id = await Promise.race(races);
            if (!id) {
              const delivered = !pendingSteers.has(clientTurnId);
              pendingSteers.delete(clientTurnId);
              if (idleBeforeSteer && !pendingSteers.size) observe(idleBeforeSteer);
              return delivered;
            }
            if (steerIds.has(id)) pendingSteers.delete(clientTurnId);
            else if (pendingSteers.has(clientTurnId)) pendingSteers.set(clientTurnId, id);
            steerIds.add(id);
            return true;
          } catch (error) {
            pendingSteers.delete(clientTurnId);
            if (idleBeforeSteer && !pendingSteers.size) observe(idleBeforeSteer);
            throw error;
          } finally {
            clearTimeout(steerTimer);
          }
        });
        return outcome;
      })();
      admission.catch(() => {});
      const response = await Promise.race([admission, outcome]);
      if (prefix) this.entry.lost = "";
      // A reply its last model call's content filter cut off is not a finished one (content-filter.mjs).
      if (filtered) throw contentFilterError("The model returned no content because the response was blocked by content filtering.");
      return { text: response?.data?.content?.trim() || "" };
    } finally {
      ended = true;
      watch.stop();
      clearTimeout(deadline);
      this.current = null;
      off?.();
    }
  }
  /** Asks the runtime whether this session is still there. Rejects only when it is gone. */
  async alive() {
    if (!this.sdk.rpc?.model?.getCurrent) return;
    try {
      const current = await this.sdk.rpc.model.getCurrent();
      return typeof current?.modelId === "string" && current.modelId.trim().length > 0;
    } catch (error) {
      if (GONE.test(String(error?.message ?? error))) throw error;
    }
  }
  abort() {
    this.current?.stop();
    const request = Promise.resolve(this.sdk.abort());
    const pending = request.then(() => true, () => false);
    this.entry.pendingAbort = pending;
    pending.finally(() => {
      if (this.entry.pendingAbort === pending) delete this.entry.pendingAbort;
    });
    return request;
  }
  /**
   * Copilot's own task list can cancel one helper or background shell ("experimental" in its SDK).
   * Once the list was read, only what it held then is offered.
   */
  canStopHelper(id) {
    if (!this.hasTaskCalls()) return false;
    if (!this.tasks) return true;
    const shell = this.commands.get(id);
    if (shell) return this.tasks.some((task) => task.type === "shell" && String(task.command ?? "").trim() === shell.command);
    return this.tasks.some((task) => task.type === "agent" && task.toolCallId === id);
  }
  /**
   * Cancels one helper (by the call that started it) or one background shell (by its command: the
   * list names no call) and leaves the rest of the turn running.
   */
  async stopHelper(id) {
    if (!this.hasTaskCalls()) throw new Error("Botkins couldn't stop it: this version of Copilot can't stop one helper.");
    const shell = this.commands.get(id);
    const gone = shell ? "That command already finished." : "That helper already finished.";
    const because = (error) => new Error("Botkins couldn't stop it: " + String(error?.message ?? error).slice(0, 300));
    let listed;
    try {
      listed = (await this.sdk.rpc.tasks.list())?.tasks ?? [];
    } catch (error) {
      throw because(error);
    }
    const open = (task) => task?.status === "running" || task?.status === "idle";
    let found;
    if (shell) {
      // The same command may run twice: the one that began nearest to this call.
      const began = (task) => Math.abs(Date.parse(task.startedAt) - shell.at);
      found = listed.filter((task) => task.type === "shell" && open(task) && String(task.command ?? "").trim() === shell.command).sort((a, b) => (began(a) || 0) - (began(b) || 0))[0];
    } else found = listed.find((task) => task.type === "agent" && open(task) && task.toolCallId === id);
    if (!found) throw new Error(gone);
    let result;
    try {
      result = await this.sdk.rpc.tasks.cancel({ id: found.id });
    } catch (error) {
      throw because(error);
    }
    if (result?.cancelled === false) throw new Error(gone);
  }
  async close({ discard = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    for (const off of this.subscriptions) off();
    this.subscriptions.clear();
    await this.provider.release(this.entry, discard);
  }
  async currentModel() {
    if (!this.sdk.rpc?.model?.getCurrent) return null;
    const current = await timed("current model", () => this.sdk.rpc.model.getCurrent());
    return { model: current.modelId, reasoningEffort: current.reasoningEffort };
  }
  switchModel(selection) {
    return switchModel(this.sdk, selection, "Copilot could not switch this chat to the selected model.", this.entry.inference);
  }
  /** Returns true when the session has a mode to set. */
  async setMode(mode, { from, planModel } = {}) {
    if (!this.sdk.rpc?.mode?.set) return false;
    await this.sdk.rpc.mode.set({
      mode,
      ...(from && { expectedMode: from }),
      ...(mode === "plan" && planModel && { planModelConfigured: true, planModel }),
    });
    return true;
  }
  async sideQuestion(question) {
    const { answer } = await this.sdk.rpc.ui.ephemeralQuery({ question });
    if (!answer?.trim()) throw new Error("Copilot returned an empty side answer.");
    return answer;
  }
  async todos() {
    return this.sdk.rpc?.plan?.readSqlTodosWithDependencies ? this.sdk.rpc.plan.readSqlTodosWithDependencies() : null;
  }
  async title() {
    return (await this.sdk.rpc.name.get()).name || null;
  }
  async compact() {
    if (typeof this.sdk.rpc?.history?.compact === "function") {
      const result = await timed("compact", () => this.sdk.rpc.history.compact({ trigger: "manual" }));
      if (result && result.success === false) {
        throw new Error(result.error || "Copilot could not compact this conversation.");
      }
      return result;
    }
    if (typeof this.sdk.rpc?.commands?.invoke === "function") {
      await timed("compact", () => this.sdk.rpc.commands.invoke({ name: "compact", input: "" }));
      return;
    }
    throw new Error("Copilot could not compact this conversation.");
  }
  inventory() {
    return timed("inventory", () => inventory(this.sdk));
  }
  resolvePrompt(prompt, run, chat, host) {
    return timed("resolve prompt", () => resolvePrompt(this, prompt, run, chat, host));
  }
}

export class CopilotProvider extends ModelProvider {
  id = "copilot";
  name = "GitHub Copilot";
  description = "Your GitHub Copilot plan, including Copilot Free.";
  /**
   * @param options.baseDirectory  Where the runtime keeps sessions and settings. Omit to share ~/.copilot.
   * @param options.userHome       The person's own Copilot home (~/.copilot). Its agents are offered as bots
   *   (see agents) and its older conversations are copied over (see adoptSessions).
   * @param options.workingDirectory  Folder for a child-process runtime, when one is used.
   * @param options.keepWarmMs     How long a finished turn's session stays open. 0 closes it at once.
   * @param options.maxWarm        How many sessions may stay open.
   * @param options.keepOne        The last open session outlives the keep-warm time, so the runtime
   *                               always has one open and the next new session is ready at once
   *                               (see "Speed" at the top of this file).
   * @param options.connect        For tests: returns an SDK-shaped client instead of starting the runtime.
   * @param options.quietCheckMs   How long a turn is quiet before the runtime is asked whether the session is still there.
   * @param options.github         () => { token?, useLoggedInUser? } | undefined: how the runtime signs in
   *                               to GitHub when it shouldn't use the person's saved sign-in (a trial run).
   *                               With a token it uses that; with useLoggedInUser false and no token it
   *                               runs signed out. Either way it leaves the keychain alone.
   * @param options.platform, options.sdk  For tests of how the runtime is started.
   */
  constructor({ baseDirectory, userHome, workingDirectory, keepWarmMs = 0, maxWarm = 6, keepOne = false, connect, github, platform = process.platform, sdk, quietCheckMs = QUIET_CHECK_MS, steerAdmissionMs = STEER_ADMISSION_MS, abortWaitMs = ABORT_WAIT_MS } = {}) {
    super();
    Object.assign(this, { baseDirectory, userHome, workingDirectory, keepWarmMs, maxWarm, keepOne, connect, github, platform, quietCheckMs, steerAdmissionMs, abortWaitMs });
    this.sdk = sdk ?? bundledSdk;
    this.sdkRuntimeVersion = bundledVersion;
    if (baseDirectory && !sdk && !connect) this.sdkStore = new CopilotSdkStore(baseDirectory);
    this.pool = new Map();
    this.opening = 0;
    this.activeSessions = new Set();
    // Disconnects in progress. A session opened while one runs is slow, so opens wait for them.
    this.teardowns = new Set();
    this.connection = null;
    this.signInFlow = null;
    this.bypassListCache = false;
    this.signedOutFile = baseDirectory && join(baseDirectory, "botkins-signed-out");
  }
  isBusy() {
    return !!(this.signInFlow || this.opening || this.activeSessions.size || this.relayed?.borrowing || this.teardowns.size) ||
      [...this.pool.values()].some((entry) => entry.busy);
  }
  async selectSdk() {
    if (!this.sdkStore) return;
    this.selection ??= this.sdkStore.current().then((copy) => {
      if (copy) {
        this.sdk = copy.sdk;
        this.sdkVersion = copy.version;
        this.sdkRuntimeVersion = copy.runtimeVersion;
      }
      this.runtimeChannel = this.sdkStore.channel ?? "stable";
    });
    await this.selection;
  }
  async runtimes(channel) {
    await this.selectSdk();
    if (!this.sdkStore?.system) return [{ source: "bundled", version: this.sdkRuntimeVersion }];
    // One PATH probe serves both startup and an explicit channel switch.
    this.candidates ??= Promise.all([this.sdkStore.managed(), this.sdkStore.system().catch(() => null)]);
    return runtimeCandidates(this.sdkRuntimeVersion, channel ?? this.runtimeChannel, ...await this.candidates);
  }
  runtimeStatus(runtime) {
    if (!runtime) return null;
    return { installedVersion: runtime.version, source: runtime.source, channel: this.runtimeChannel,
      ...(runtime.fallbackReason && { fallbackReason: runtime.fallbackReason }) };
  }
  async runtimeInfo() {
    const selected = this.runningRuntime ?? (await this.runtimes())[0];
    const client = await this.connection?.catch(() => null);
    const runtime = this.runningRuntime ?? selected;
    if (client && !runtime.path) runtime.version = await handshake(() => verifyRuntime(client)).catch(() => runtime.version);
    return this.runtimeStatus(runtime);
  }
  async activate(copy, selected, channel, previous, candidate) {
    if (this.isBusy() || this.connection !== previous) throw new Error("Copilot changed during the update. Try again when idle.");
    const runtime = selected.source === "managed" ? selected.version : null;
    this.switching = this.sdkStore.activate(copy.version, { channel, runtime });
    try {
      await this.switching;
      this.runtimeChannel = channel;
      this.candidates = null;
      if (!candidate) {
        this.runningRuntime = { ...selected, fallbackReason: undefined };
        return;
      }
      // Publish the whole pair before releasing callers waiting in client().
      const relay = this.relayed;
      this.relayed = null;
      for (const entry of this.pool.values()) clearTimeout(entry.timer);
      this.pool.clear();
      this.sdk = copy.sdk;
      this.sdkVersion = copy.version;
      this.sdkRuntimeVersion = copy.runtimeVersion;
      this.runningRuntime = selected;
      this.connection = Promise.resolve(candidate);
      this.stopping = false;
      return relay;
    } finally { this.switching = null; }
  }
  async updateSdk(version, waitIfBusy, target) {
    await this.selectSdk();
    // Even a terminal update before the first chat must check the existing account.
    if (target) await this.client();
    const previous = this.connection;
    const channel = target?.channel ?? this.runtimeChannel;
    const active = { sdk: this.sdk, version: this.sdkVersion ?? null, runtimeVersion: this.sdkRuntimeVersion };
    const current = this.runningRuntime;
    if (target?.version && !meetsRuntimeFloor(target.version, current.version, channel)) {
      throw new Error("The selected Copilot CLI is older or incompatible.");
    }
    if (!version && !target?.version) {
      if (!validRuntime(current.version, channel)) throw new Error("No compatible stable Copilot CLI is available.");
      // Save the channel without starting a second copy of the same runtime.
      await waitIfBusy?.();
      return this.activate(active, current, channel, previous);
    }
    let runtime = current;
    if (channel !== this.runtimeChannel) {
      const [local] = await this.runtimes(channel);
      if (target?.version && local.version === target.version) runtime = local;
      // Opt-in survives a failed download or handshake. Only the working pair
      // is safe to persist here. Stable must wait until a preview is replaced.
      if (channel === "prerelease") {
        await waitIfBusy?.();
        await this.activate(active, current, channel, previous);
      }
    }
    const copy = version ? await this.sdkStore.install(version) : active;
    // The SDK and CLI tags can move independently between a check and a download.
    // Never replace a newer compatible bundle with the registry's older CLI.
    if (target?.version && runtime.version !== target.version && !meetsRuntimeFloor(copy.runtimeVersion, target.version, channel)) {
      if (!meetsRuntimeFloor(target.version, copy.runtimeVersion, channel)) throw new Error("No compatible Copilot CLI for the selected SDK.");
      runtime = await this.sdkStore.installRuntime(target.version, channel);
      if (runtime.version !== target.version) throw new Error("The installed Copilot CLI does not match the selected runtime.");
    }
    const [selected] = runtimeCandidates(copy.runtimeVersion, channel, runtime);
    if (target && !meetsRuntimeFloor(selected.version, target.version || current.version, channel)) {
      throw new Error("No compatible Copilot CLI for the selected SDK.");
    }
    // Keep the old client alive until the new runtime answers. A turn can start during download.
    await waitIfBusy?.();
    const candidate = await this.startClient({}, copy.sdk, selected);
    let relay;
    try {
      await handshake(async () => {
        await candidate.ping("botkins");
        if (target) await verifyRuntime(candidate, selected.version);
        const oldAuth = await (await previous)?.getAuthStatus?.();
        if (oldAuth) {
          const auth = await candidate.getAuthStatus();
          if (oldAuth.isAuthenticated !== auth.isAuthenticated || (oldAuth.isAuthenticated &&
              (oldAuth.login !== auth.login || oldAuth.host !== auth.host))) {
            throw new Error("The updated runtime could not resume the signed-in account.");
          }
          if (auth.isAuthenticated) await candidate.listModels();
        }
      });
      await waitIfBusy?.();
      relay = await this.activate(copy, selected, channel, previous, candidate);
    } catch (error) {
      await candidate.stop().catch(() => {});
      throw error;
    }
    // A gateway borrow admitted during the pointer rename must be allowed to finish.
    await relay?.borrowing?.catch(() => {});
    await Promise.allSettled([relay?.stop?.(), previous?.then(client => client.stop())]);
    await this.sdkStore.prune?.();
  }
  cliInfo() {
    return {
      command: "copilot",
      bundled: true,
      install: { channel: { kind: "npm", package: "@microsoft/copilot-sdk" },
        ...(this.sdkStore && { prepare: () => this.client(),
          update: (version, waitIfBusy, target) => this.updateSdk(version, waitIfBusy, target),
          runtimeChannel: { kind: "npm", package: "@github/copilot" } }) },
      ...(this.sdkStore && {
        runtime: () => this.runtimeInfo(),
        runningRuntime: () => this.runtimeStatus(this.runningRuntime),
        localRuntimeVersion: async channel => (await this.runtimes(channel))[0].version,
      }),
      binary: async () => ({ file: null, bundled: true }),
      // Compare the shipped SDK with its own releases, even before the first connection.
      version: async () => {
        await this.selectSdk();
        if (this.sdkVersion) return this.sdkVersion;
        const manifest = new URL("../package.json", import.meta.resolve("@microsoft/copilot-sdk"));
        return JSON.parse(readFileSync(manifest, "utf8")).version;
      },
    };
  }
  /**
   * The runtime keeps a folder of files for each session: `<baseDirectory>/session-state/<id>/files`.
   * Only for a runtime with a folder of the app's own; a session id is one name, never a path.
   */
  sessionFiles(sessionId) {
    if (!this.baseDirectory || typeof sessionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(sessionId)) return null;
    return join(this.baseDirectory, "session-state", sessionId, "files");
  }

  /** The connected SDK client. The runtime starts on first use. */
  client() {
    if (this.switching) return this.switching.catch(() => {}).then(() => this.client());
    if (this.shutdown) return this.shutdown.then(() => this.client());
    if (this.connect) return this.connect();
    this.stopping = false;
    this.connection ??= this.start().catch((error) => {
      this.connection = null;
      throw error;
    });
    return this.connection;
  }
  /**
   * Whether the runtime is loaded into this process. Never on a Mac, where it must be the program
   * GitHub signed (see the top of this file); BOTKINS_COPILOT_RUNTIME=stdio or =inprocess says
   * otherwise, for a trial of one or the other.
   */
  inProcess() {
    const asked = env("COPILOT_RUNTIME");
    if (asked === "stdio") return false;
    if (asked === "inprocess") return true;
    return this.platform !== "darwin";
  }
  async start(options = {}) {
    const runtimes = await this.runtimes();
    const selected = this.sdk;
    let fallbackReason = this.sdkStore?.runtime && !runtimes.some(r => r.source === "managed")
      ? "The saved Copilot runtime is missing or incompatible." : undefined;
    for (const runtime of runtimes) {
      let client;
      try {
        client = await this.startClient(options, selected, runtime);
        if (runtime.path) await handshake(() => verifyRuntime(client, runtime.version));
        this.runningRuntime = { ...runtime, fallbackReason };
        return client;
      } catch (error) {
        await client?.stop?.().catch(() => {});
        if (runtime.path) {
          fallbackReason = "Botkins couldn't start or verify the selected Copilot runtime.";
          continue;
        }
        if (!this.sdkVersion || this.sdk !== selected) throw error;
        this.sdk = bundledSdk;
        this.sdkVersion = null;
        this.sdkRuntimeVersion = bundledVersion;
        this.candidates = null;
        await this.sdkStore.reset().catch(() => {});
        return this.start(options);
      }
    }
  }
  spawnedRuntime(Runtime, baseDirectory, runtime) {
    const options = { ...(baseDirectory && { baseDirectory }), ...(this.workingDirectory && { workingDirectory: this.workingDirectory }) };
    if (runtime?.path) options.path = runtime.path;
    else if (process.env.COPILOT_CLI_PATH) {
      // The SDK otherwise silently re-selects a rejected environment override.
      options.env = { ...process.env };
      delete options.env.COPILOT_CLI_PATH;
    }
    if (this.compute) options.env = providerEnvironment(this.compute, options.env ?? process.env);
    return Runtime.forSpawnedStdio(options);
  }
  async startClient({ loadSavedAccount = false }, sdk, selected) {
    const { CopilotClient: Client, RuntimeConnection: Runtime } = sdk;
    const base = this.baseDirectory ? { baseDirectory: this.baseDirectory } : {};
    const spawned = () => this.spawnedRuntime(Runtime, this.baseDirectory, selected);
    // "coding-agent" mode uses the person's saved GitHub sign-in (on a Mac, the keychain's
    // "copilot-cli" entries) unless `github` says otherwise. Each session still names its own
    // tools, skills and MCP servers (see sessionOptions).
    // BOTKINS_COPILOT_LOG=debug writes the runtime's detailed log under <baseDirectory>/logs.
    const logLevel = env("COPILOT_LOG");
    const github = this.githubOptions({ loadSavedAccount });
    const make = (runtime) =>
      new Client({ mode: "coding-agent", runtime, ...(logLevel && { observability: { logLevel } }), ...(github && { github }) });
    // The native host always inherits COPILOT_CLI_PATH. Only spawned stdio lets
    // us clear it on fallback without touching process-wide settings.
    const inProcess = !selected?.path && !process.env.COPILOT_CLI_PATH && (sdk === bundledSdk || !this.sdkStore) && this.inProcess();
    let client = make(inProcess ? Runtime.forInProcess(base) : spawned());
    try {
      if (selected?.path) await handshake(() => client.start());
      else await client.start();
    } catch (error) {
      // On a Mac nothing falls back to the in-process runtime: a sign-in that works by breaking
      // the person's other Copilot programs is worse than an error they can read.
      if (!inProcess || this.platform === "darwin") {
        await client.stop?.().catch(() => {});
        throw error;
      }
      // The in-process runtime is a native library. If it can't load here, a child process still works.
      console.error("Copilot in-process runtime didn't start; using a child process:", error.message);
      client = make(spawned());
      try { await client.start(); }
      catch (failure) { await client.stop?.().catch(() => {}); throw failure; }
    }
    return client;
  }
  /** How the runtime signs in: what `github` says, else signed out after the person signed out here, else the saved sign-in. */
  githubOptions({ loadSavedAccount = false } = {}) {
    return this.github?.() ?? (!loadSavedAccount && this.signedOutFile && existsSync(this.signedOutFile) ? { useLoggedInUser: false } : undefined);
  }
  /**
   * GitHub Copilot's models for another harness (Botkins, Pi): the runtime that lends its requests'
   * sign-in to the gateway (relay.mjs). Null for a test runtime (`connect`) or an SDK without a
   * request handler.
   */
  relay() {
    const { CopilotRequestHandler: Handler, CopilotWebSocketHandler: WebSocketHandler, CopilotWebSocketCloseStatus: CloseStatus } = this.sdk;
    if (this.connect || !Handler) return null;
    this.relayed ??= new CopilotRelay({ start: (handler) => this.startRelay(handler), Handler, WebSocketHandler, CloseStatus, log: (line) => console.error(line) });
    return this.relayed;
  }
  /**
   * The relay's runtime: always a child process, the program GitHub signed (two runtimes in one
   * process would share one native library), in a folder beside Botkins' own Copilot folder with
   * a copy of which account is signed in, and signed in the way the main runtime is.
   */
  async startRelay(requestHandler) {
    // A relay may be the first consumer. Share the SDK's negotiated selection,
    // including any fallback, rather than doing a second independent PATH lookup.
    if (this.sdkStore) await this.client();
    const { CopilotClient: Client, RuntimeConnection: Runtime } = this.sdk;
    const baseDirectory = this.baseDirectory && this.baseDirectory + "-relay";
    if (baseDirectory) {
      mkdirSync(baseDirectory, { recursive: true, mode: 0o700 });
      const accounts = join(this.baseDirectory, "config.json");
      if (existsSync(accounts)) cpSync(accounts, join(baseDirectory, "config.json"));
    }
    const github = this.githubOptions();
    const runtime = this.spawnedRuntime(Runtime, baseDirectory, this.runningRuntime);
    const client = new Client({ mode: "coding-agent", runtime, models: { requestHandler }, ...(github && { github }) });
    try {
      if (this.runningRuntime?.path) await handshake(() => client.start());
      else await client.start();
      if (this.runningRuntime?.path) await handshake(() => verifyRuntime(client, this.runningRuntime.version));
      return client;
    } catch (error) { await client.stop?.().catch(() => {}); throw error; }
  }
  /** Starts the runtime ahead of the first turn (Workspace.warmUp and warmRoute). */
  async warm() {
    if (!this.stopping) await this.client();
  }
  async stop() {
    if (this.switching) await this.switching.catch(() => {});
    if (this.shutdown) return this.shutdown;
    this.stopping = true;
    this.activeSessions.clear();
    // The relay signs in the way the runtime does: a change of sign-in starts it again too.
    const relay = this.relayed;
    this.relayed = null;
    void relay?.stop();
    for (const entry of this.pool.values()) clearTimeout(entry.timer);
    this.pool.clear();
    const connection = this.connection;
    this.connection = null;
    this.runningRuntime = null;
    this.candidates = null;
    if (connection) {
      // A status check may still be starting the old runtime when the credential changes.
      this.shutdown = connection.then((client) => client.stop(), () => {}).finally(() => { this.shutdown = null; });
      await this.shutdown;
    }
  }

  // Account
  async auth() {
    const status = await (await this.client()).getAuthStatus();
    return { connected: status.isAuthenticated, login: status.login, type: status.authType, host: status.host };
  }
  async status() {
    const auth = await this.auth();
    const client = await this.client().catch(() => null);
    const runtimeVersion = client && typeof client.getStatus === "function" ? cliVersion((await client.getStatus().catch(() => null))?.version) : "";
    // A sign-in that came from the GitHub CLI or a token is removed there, not here.
    const elsewhere = { "gh-cli": "the GitHub CLI", env: "an environment token", token: "a token", "api-key": "an API key", hmac: "a GitHub App" };
    const managed = auth.connected && auth.type && auth.type !== "user";
    return {
      installed: true,
      ...(runtimeVersion && { version: runtimeVersion }),
      connected: !!auth.connected,
      account: auth.login || undefined,
      signIn: "browser",
      signOut: !!auth.connected && !managed,
      ...(auth.connected && { plan: managed ? "Signed in through " + (elsewhere[auth.type] ?? auth.type) : "GitHub Copilot" }),
      ...(!auth.connected && { message: "Sign in with a GitHub account that has Copilot access." }),
    };
  }
  /**
   * The Copilot plan and what is left of the month's allowances, as GitHub's own runtime reads
   * them with the sign-in it already has. The signed-in account says the plan and the day the
   * month's allowances start again; nothing else about the account is taken from it.
   */
  async usage() {
    const client = await this.client();
    const auth = await client.getAuthStatus();
    if (!auth.isAuthenticated) throw new Error("GitHub Copilot isn't signed in.");
    if (auth.authType === "api-key") return { account: "api-key", limits: [], source: "GitHub Copilot" };
    const account = client.rpc?.account;
    if (typeof account?.getQuota !== "function") return null;
    const [quota, current] = await Promise.all([account.getQuota({}), typeof account.getCurrentAuth === "function" ? account.getCurrentAuth().catch(() => null) : null]);
    const user = current?.authInfo?.copilotUser ?? (auth.copilotPlan ? { copilot_plan: auth.copilotPlan } : null);
    return { ...copilotUsage(quota, user), source: "GitHub Copilot" };
  }
  /** SDK 2.0 runs account flows on a session, so a short-lived session with no tools carries them. */
  async withAccounts(action) {
    const client = await this.client();
    const session = await client.createSession({
      tools: { availableTools: [] },
      permissions: { onRequest: () => ({ kind: "reject" }) },
    });
    try {
      return await action(session.rpc.accounts, client);
    } finally {
      await session.disconnect().catch(() => {});
      await client.deleteSession(session.sessionId).catch(() => {});
    }
  }
  /**
   * GitHub's sign-in. `open(url)` opens the page in the person's browser on this computer. A host
   * with no browser passes `device({ userCode, verificationUri, expiresIn })` instead: GitHub's
   * device sign-in, where the person types a one-time code on a page they open on any device.
   */
  async signIn(options) {
    const previous = this.signInFlow;
    if (previous && !previous.cancelled) throw new Error("A Copilot sign-in is already in progress on this host.");
    const finished = Promise.withResolvers();
    const flow = { owner: options.owner, done: finished.promise, cancelled: false };
    this.signInFlow = flow;
    try {
      // A retry can arrive while the cancelled SDK is closing. It must acquire its own client.
      if (previous) await previous.done;
      if (flow.cancelled) throw new Error("Sign-in cancelled.");
      const approved = await this.authorizeAccount(options, flow);
      if (flow.cancelled) throw new Error("Sign-in cancelled.");
      if (approved) await this.resumeApprovedAccount(approved, flow);
    } finally {
      if (this.signInFlow === flow) this.signInFlow = null;
      finished.resolve();
    }
  }
  async authorizeAccount({ open, device }, flow) {
    return this.withAccounts(async (accounts, client) => {
      const { flowId, step } = await accounts.login.begin({ kind: "githubDotCom", method: device ? "device-code" : "web" });
      flow.cancel = () => accounts.login.cancel({ flowId }).catch(() => {});
      const cancelled = () => flow.cancelled;
      try {
        if (cancelled()) throw new Error("Sign-in cancelled.");
        if (device) {
          if (step.kind !== "device-code" || new URL(step.verificationUri).origin !== "https://github.com")
            throw new Error("GitHub didn't offer a one-time code. Sign in with a GitHub token instead.");
          await device({ userCode: step.userCode, verificationUri: step.verificationUri, expiresIn: step.expiresIn });
        } else {
          if (step.kind !== "open-url" || new URL(step.url).origin !== "https://github.com")
            throw new Error("Open Copilot CLI and run /login to connect your account.");
          await open(step.url);
        }
        let next;
        let input;
        const answered = new Set();
        for (;;) {
          try {
            next = await accounts.login.advance({ flowId, ...(input !== undefined && { input }) });
          } catch (error) {
            throw cancelled() ? new Error("Sign-in cancelled.") : error;
          }
          if (cancelled() || next.kind !== "completed") {
            input = undefined;
            if (next.kind === "awaiting" && !cancelled()) continue;
            break;
          }
          // GitHub said yes, but the runtime may still need an answer before it keeps the sign-in.
          // Each question is answered once: asked again, the answer wasn't taken.
          const question = next.result?.status;
          input = answered.has(question) ? undefined : loginAnswer(next.result);
          if (input === undefined) break;
          answered.add(question);
        }
        if (cancelled()) throw new Error("Sign-in cancelled.");
        const status = next.kind === "completed" ? next.result?.status : undefined;
        if (status === "declined") throw new Error("GitHub Copilot's sign-in wasn't saved on this computer. Sign in with a GitHub token instead.");
        if (status === "needs-account-selection") throw new Error("GitHub Copilot asked which account to use. Sign in with a GitHub token instead.");
        // Any other answer that isn't "completed" left the sign-in unkept. Another sign-in on the
        // computer (the GitHub CLI's) would still make the check below pass, so it is not asked.
        if (status !== undefined && status !== "completed") throw new Error("Sign-in incomplete: GitHub Copilot didn't keep it (" + status + "). Sign in with a GitHub token instead.");
        if (next.kind !== "completed") throw new Error(next.message || "GitHub did not finish approving this sign-in. Try again.");
        if (this.signedOutFile && existsSync(this.signedOutFile)) {
          if (status !== "completed" || !next.result.login) throw new Error("GitHub did not confirm which account it approved. Try again.");
          return next.result;
        }
        if (!(await client.getAuthStatus()).isAuthenticated) throw new Error("Copilot could not load the GitHub sign-in on this host. Try again.");
      } finally {
        await flow.cancel();
        delete flow.cancel;
      }
    });
  }
  // A runtime started with useLoggedInUser:false can save an approved device login but stays
  // anonymous. Status and chat must both wait for the replacement to verify the saved identity.
  async resumeApprovedAccount(approved, flow = this.signInFlow) {
    const stopped = this.stop();
    const ready = stopped.then(async () => {
      this.stopping = false;
      const client = await this.start({ loadSavedAccount: true });
      try {
        const auth = await client.getAuthStatus();
        if (!auth.isAuthenticated || auth.authType !== "user" || auth.login?.toLowerCase() !== approved.login.toLowerCase() ||
            (approved.host && auth.host !== approved.host)) {
          throw new Error("Copilot could not load the approved account on this host. Try signing in again.");
        }
        if (this.connection !== ready || flow?.cancelled) throw new Error("Sign-in cancelled.");
        rmSync(this.signedOutFile, { force: true });
        return client;
      } catch (error) {
        await client.stop();
        throw error;
      }
    });
    this.connection = ready;
    try {
      await ready;
    } catch (error) {
      if (this.connection === ready) this.connection = null;
      throw error;
    }
  }
  async cancelSignIn(owner) {
    const flow = this.signInFlow;
    if (!flow || flow.owner !== owner || flow.cancelled) return;
    flow.cancelled = true;
    await flow.cancel?.();
  }
  // A shared keychain item can belong to another Copilot installation. If the OS protects it,
  // disconnect this host and start the SDK with automatic account loading disabled on every boot.
  async disconnectAccount(removeToken) {
    if (!this.signedOutFile) throw new Error("A Botkins data folder is required to disconnect this account.");
    const alreadyDisconnected = existsSync(this.signedOutFile);
    mkdirSync(this.baseDirectory, { recursive: true });
    writeFileSync(this.signedOutFile, "", { mode: 0o600 });
    try {
      if (removeToken && !removeToken()) throw new Error("Could not remove the saved Copilot token.");
    } catch (error) {
      if (!alreadyDisconnected) rmSync(this.signedOutFile, { force: true });
      throw error;
    }
    await this.stop();
  }
  async signOut() {
    const { type } = await this.auth();
    // Botkins can only remove a sign-in the Copilot runtime owns.
    if (type === "gh-cli")
      throw new Error("This computer is signed in through GitHub CLI. Run “gh auth logout” in a terminal to sign out.");
    if (type === "env" || type === "token")
      throw new Error("This computer signs in with a GitHub token from its environment. Remove that token to sign out.");
    try {
      // SDK 2.0: session.accounts.logout() signs the session's active account out and removes the
      // credentials the runtime owns. It resolves to whether other accounts remain, so a call that
      // returns is a sign-out; whether any account is still active is checked below.
      await this.withAccounts((accounts) => {
        if (typeof accounts?.logout !== "function") throw new Error("This Copilot runtime can't sign out from Botkins. Update GitHub Copilot and try again.");
        return accounts.logout();
      });
    } catch (error) {
      if (!this.signedOutFile || !/Failed to remove token: Keychain error: Couldn't access platform storage/i.test(error.message)) throw error;
    }
    if (this.signedOutFile) {
      await this.disconnectAccount();
      if ((await this.auth()).connected) throw new Error("Copilot still has an active account on this host.");
    } else await this.releaseSessions();
  }

  refreshModels() {
    if (this.relayed) this.relayed.endpointList = null;
    this.bypassListCache = true;
  }
  async models() {
    const client = await this.client();
    const refresh = this.bypassListCache;
    this.bypassListCache = false;
    let list;
    if (refresh && typeof client.rpc?.models?.list === "function") {
      const response = await client.rpc.models.list({});
      list = response?.models ?? [];
      if (client.modelsCache && typeof client.modelsCache === "object") client.modelsCache.models = [...list];
    } else {
      if (refresh && client.modelsCache && typeof client.modelsCache === "object") client.modelsCache.models = null;
      list = await client.listModels();
    }
    return list.map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      provider: this.id,
      // The runtime's own reference to where the model comes from (Copilot itself or a configured endpoint).
      ...(m.provider?.id && { source: m.provider.id }),
      efforts: [...new Set(m.supportedReasoningEfforts ?? [])],
      defaultEffort: m.defaultReasoningEffort,
      // A model that thinks only adaptively (GitHub's "adaptive_only" or "required") refuses a
      // thinking budget: a harness that speaks Anthropic's API to it must ask for adaptive thinking.
      ...(["adaptive_only", "required"].includes(m.capabilities?.supports?.adaptive_thinking) && { adaptiveThinking: true }),
      // What GitHub's listing says about the model: its limits, what it takes, who made it and its price class.
      ...modelDetails({
        contextWindow: m.capabilities?.limits?.max_context_window_tokens,
        maxPrompt: m.capabilities?.limits?.max_prompt_tokens,
        maxOutput: m.capabilities?.limits?.max_output_tokens,
        vision: m.capabilities?.supports?.vision,
        tools: m.capabilities?.supports?.toolCalls ?? m.capabilities?.supports?.tool_calls,
        vendor: m.vendor,
        tier: m.modelPickerPriceCategory,
      }),
      available: !m.policy || m.policy.state === "enabled",
    }));
  }
  /**
   * The custom agents in the person's Copilot home (<home>/agents/*.agent.md). Each one's `model`
   * becomes a selection from this provider's catalog when the catalog has it.
   */
  async agents() {
    if (!this.userHome) return [];
    const found = readAgents(join(this.userHome, "agents"));
    if (!found.some((a) => a.model)) return found;
    // Signed out, offline or slow to start, the agents are still offered; they use the default model.
    const catalog = await Promise.race([this.models().catch(() => []), new Promise((resolve) => setTimeout(() => resolve([]), 6000))]);
    return found.map(({ model, ...agent }) => {
      const match = matchModel(catalog, model);
      return {
        ...agent,
        ...(match && { model: { model: match.id, provider: this.id, ...(match.source && { source: match.source }) }, modelName: match.name }),
        // The file names a model this account doesn't have. Known only when the model list could be read.
        ...(!match && model && catalog.length > 0 && { missingModel: model }),
      };
    });
  }
  async version() {
    const status = await (await this.client()).getStatus();
    return "Copilot " + status.version + " · protocol " + status.protocolVersion;
  }

  // Sessions
  async openSession(spec) {
    this.opening++;
    try {
      const session = await this.acquireSession(spec);
      this.activeSessions.add(session.entry);
      return session;
    } finally { this.opening--; }
  }
  async acquireSession(spec) {
    const client = await this.client();
    const pooled = this.keepWarmMs > 0 && !spec.temporary;
    const signature = pooled ? signatureOf(spec) : null;
    const warm = this.pool.get(spec.sessionId);
    if (warm) {
      if (warm.busy) throw new Error("This conversation is already working.");
      if (pooled && warm.signature === signature) {
        clearTimeout(warm.timer);
        warm.busy = true;
        try {
          // Wait for an in-flight abort from the previous turn before reusing the same SDK session.
          if (warm.pendingAbort) {
            let abortTimer;
            const settled = await Promise.race([
              warm.pendingAbort,
              new Promise((resolve) => {
                abortTimer = setTimeout(() => resolve(false), this.abortWaitMs);
                abortTimer.unref?.();
              }),
            ]).finally(() => clearTimeout(abortTimer));
            if (!settled) throw new Error("previous abort did not settle");
          }
          if (warm.model !== modelKey(spec.model)) {
            await timed("switch model", () =>
              switchModel(warm.sdk, spec.model, "Copilot could not apply the chosen model to this conversation.", spec.inference),
            );
            warm.model = modelKey(spec.model);
          }
          const mode = permissionMode[spec.approval] ?? "manual";
          if (warm.mode !== mode) {
            const result = await warm.sdk.rpc.permissions.setMode({ mode });
            if (!result?.success) throw new Error("the approval level was not applied");
            warm.mode = mode;
          }
          await timed("reuse session", () => warm.sdk.setTools(sdkTools(spec.tools, this.sdk)));
          warm.turn.handlers = spec.handlers;
          warm.spec = spec;
          return new CopilotSession(this, warm);
        } catch (error) {
          console.error("Warm session:", error.message);
          await this.discard(warm);
        }
      } else await this.discard(warm);
    }
    const turn = { handlers: spec.handlers };
    const options = sessionOptions(spec, turn, this.sdk);
    // A plan's model needs no GitHub sign-in: without one, the runtime's own models are left out
    // of the session rather than asked for.
    if (spec.inference && !(await this.auth().catch(() => ({ connected: false }))).connected) options.github = { capi: { enabled: false } };
    if (this.teardowns.size) await Promise.allSettled([...this.teardowns]);
    const { value: sdk, recovered, lost } = await resumeOrRecover({
      spec,
      hasRef: !!spec.established,
      resume: () => timed("resume session", () => client.resumeSession(spec.sessionId, options)),
      create: () => timed("create session", () => client.createSession({ ...options, sessionId: spec.sessionId })),
    });
    const resumed = !recovered && !!spec.established;
    // A new session of a plan's model was created on that model already.
    if ((resumed || (spec.model.source && !planned(spec.model, spec.inference))) && sdk.rpc?.model) {
      try {
        await timed("apply model", () =>
          switchModel(
            sdk,
            spec.model,
            "Copilot could not apply the chosen model to this conversation. Choose another model or start a new chat.",
            spec.inference,
          ),
        );
      } catch (error) {
        await sdk.disconnect().catch(() => {});
        throw error;
      }
    }
    const entry = {
      id: spec.sessionId,
      ...((spec.sourcesOnly || spec.discardSession) && { forget: () => client.deleteSession(spec.sessionId) }),
      sdk,
      lost: recovered && spec.established ? lost : "",
      signature,
      model: modelKey(spec.model),
      inference: spec.inference,
      quietCheckMs: this.quietCheckMs,
      mode: permissionMode[spec.approval] ?? "manual",
      turn,
      spec,
      busy: true,
      timer: null,
      used: Date.now(),
    };
    if (pooled) this.pool.set(entry.id, entry);
    return new CopilotSession(this, entry);
  }
  /** A turn is done with its session: keep it warm, or disconnect it. */
  async release(entry, discard) {
    this.activeSessions.delete(entry);
    entry.turn.handlers = null;
    entry.busy = false;
    if (discard || entry.stale || this.stopping || this.pool.get(entry.id) !== entry) return this.discard(entry);
    entry.used = Date.now();
    this.expireLater(entry);
    // Only the most recently used conversations stay open.
    const idle = [...this.pool.values()].filter((e) => !e.busy).sort((a, b) => a.used - b.used);
    while (this.pool.size > this.maxWarm && idle.length) await this.discard(idle.shift());
  }
  /**
   * Closes a warm session after the keep-warm time. With `keepOne`, the last one open stays: a
   * session opened beside an open one is ready in well under a second, and one opened after the
   * last one closed waits seconds (see "Speed" at the top of this file).
   */
  expireLater(entry) {
    entry.timer = setTimeout(() => {
      if (this.keepOne && !this.stopping && this.pool.get(entry.id) === entry && this.pool.size === 1) return this.expireLater(entry);
      void this.discard(entry);
    }, this.keepWarmMs);
    entry.timer.unref?.();
  }
  async discard(entry) {
    clearTimeout(entry.timer);
    if (this.pool.get(entry.id) === entry) this.pool.delete(entry.id);
    const teardown = timed("disconnect", () => entry.sdk.disconnect().catch(() => {}));
    this.teardowns.add(teardown);
    try {
      await teardown;
      if (entry.forget) await entry.forget().catch(() => {});
    } finally {
      this.teardowns.delete(teardown);
    }
  }
  async releaseSession(sessionId, { busy = false } = {}) {
    const warm = this.pool.get(sessionId);
    if (!warm) return;
    if (!warm.busy) await this.discard(warm);
    // What the session was opened with is out of date: it closes when its turn ends.
    else if (busy) warm.stale = true;
  }
  /**
   * Closes every warm session that isn't in a turn. Their conversations resume on the next
   * message. With `busy`, a session in a turn closes when that turn ends.
   */
  async releaseSessions({ busy = false } = {}) {
    if (busy) for (const entry of this.pool.values()) if (entry.busy) entry.stale = true;
    await Promise.all([...this.pool.values()].filter((e) => !e.busy).map((e) => this.discard(e)));
  }
  async deleteSession(sessionId) {
    const warm = this.pool.get(sessionId);
    if (warm) await this.discard(warm);
    const client = await this.client();
    await timed("delete session", () => client.deleteSession(sessionId));
  }
  async forkSession(sessionId, { toEventId } = {}) {
    const result = await (await this.client()).rpc.sessions.fork({ sessionId, ...(toEventId && { toEventId }) });
    return result?.sessionId ?? null;
  }
  /**
   * Copies conversations made while Botkins shared ~/.copilot into Botkins' own state
   * folder, so they keep their history. Originals are left in place. Returns how many it copied.
   */
  adoptSessions(sessionIds, from = this.userHome) {
    if (!this.baseDirectory || !from) return 0;
    const source = join(from, "session-state");
    const target = join(this.baseDirectory, "session-state");
    let copied = 0;
    for (const id of sessionIds) {
      if (typeof id !== "string" || !/^[\w-]{1,200}$/.test(id)) continue;
      if (existsSync(join(target, id)) || !existsSync(join(source, id))) continue;
      const staging = join(target, ".adopting-" + id);
      try {
        mkdirSync(target, { recursive: true });
        rmSync(staging, { recursive: true, force: true });
        cpSync(join(source, id), staging, { recursive: true });
        renameSync(staging, join(target, id));
        copied++;
      } catch (error) {
        console.error("Conversation copy:", error.message);
        rmSync(staging, { recursive: true, force: true });
      }
    }
    return copied;
  }
}
