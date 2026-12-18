// Claude as a Botkins model provider, on the Claude Agent SDK.
// This folder is the only code that imports the SDK.
//
// The SDK drives Claude Code: the copy the person installed when there is one (so its sign-in and
// version are the ones they already use), else the copy that ships with the SDK. Signing in is
// Claude Code's own `claude auth login`, which opens the browser; the person's Claude plan pays
// for the models and Botkins never sees a password or a token.
//
// A Botkins session is a Claude Code session. Claude Code only takes UUIDs as session ids, so
// sessions.json remembers which one belongs to which Botkins session, and the message ids a
// fork needs. Botkins' own tools reach Claude through the tool bridge
// (desktop/providers/toolbridge.mjs), as an MCP server named "botkins".
import { sdkPrompt } from "../botkins/prompt.mjs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { ModelProvider, ProviderSession, usageData } from "../provider.mjs";
import { setProviderBilling } from "../../pricing/index.mjs";
import { cliEnv, findBinary, run, versionOf } from "../cli.mjs";
import { buildInventory, resolvePrompt } from "../commands.mjs";
import { SessionStore, mcpText, missingConversation, resumeOrRecover, serversWithTokens, transcriptContext, uuidFor } from "../sessions.mjs";
import { skillChoices, skillSupport } from "../skills.mjs";
import { displayValue } from "../../display.mjs";
import { env } from "../../home.mjs";
import { ReportedLimits, claudeModelId, claudePublished, modelDetails } from "../../modeldetails.mjs";
import { claudePlan, claudeUsage } from "../../providerusage.mjs";
import { isFamilyAlias } from "../../model-ids.mjs";
import { friendlyModel } from "../../modelnames.mjs";

/** The bridge's name among a session's MCP servers. Its tools are Botkins' own and never ask. */
export const BRIDGE = "botkins";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
// A Claude Code session that started Botkins exports these; a child given them would act as part of it.
const HOST_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
];
// Commands that only make sense in Claude Code's own terminal screen, or that Botkins answers itself.
const NOT_OFFERED = new Set([
  "clear", "new", "compact", "config", "settings", "help", "login", "logout", "model", "permissions", "resume", "agents", "theme", "vim", "exit", "quit",
  "status", "statusline", "terminal-setup", "ide", "doctor", "upgrade", "bug", "feedback", "release-notes", "mcp", "plugin", "plugins", "hooks", "memory",
  "add-dir", "export", "copy", "btw", "fast", "output-style", "privacy-settings", "install-github-app", "migrate-installer", "todos", "tasks", "rewind",
]);

/** How Botkins' approval levels run in Claude Code. Plan mode wins over all of them. */
export function permissionSettings(approval, mode) {
  if (mode === "plan") return { permissionMode: "plan" };
  if (approval === "all") return { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true };
  // Auto mode has Claude Code judge each request itself and ask when it is unsure.
  if (approval === "assisted") return { permissionMode: "auto" };
  return { permissionMode: "default" };
}

/** A Botkins MCP server record as the SDK's. */
function sdkServer(server) {
  if (server.type === "stdio") return { type: "stdio", command: server.command, args: server.args ?? [], ...(server.env && { env: server.env }) };
  return { type: server.type === "sse" ? "sse" : "http", url: server.url, ...(server.headers && { headers: server.headers }) };
}

/** A tool request in Botkins' neutral terms (desktop/providers/provider.mjs). */
export function describeRequest(toolName, input, hints = {}) {
  const base = {
    toolName,
    ...(input && typeof input === "object" ? { toolArgs: input } : {}),
    detail: displayValue({ tool: toolName, input, reason: hints.decisionReason, path: hints.blockedPath }, Infinity),
    sandboxEscape: !!hints.blockedPath,
    managed: false,
  };
  const title = hints.title || undefined;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) {
    const isBotkins = mcp[1] === BRIDGE;
    return {
      ...base,
      kind: isBotkins ? "custom-tool" : "mcp",
      toolName: mcp[2],
      toolSource: isBotkins ? "botkins" : "mcp",
      ...(!isBotkins && { mcpServer: mcp[1] }),
      title: title ?? "Use " + mcp[1] + " / " + mcp[2] + "?",
      label: mcp[1] + " / " + mcp[2],
      preview: displayValue(input, Infinity),
      remember: ["MCP tool " + mcp[1] + "/" + mcp[2], mcp[1], mcp[2]],
      readOnly: false,
    };
  }
  switch (toolName) {
    case "Bash":
    case "BashOutput":
    case "KillShell":
    case "PowerShell":
      return { ...base, kind: "shell", title: title ?? input.description ?? "Run this command?", label: "Shell command", preview: String(input.command ?? ""), remember: input.command ? ["this exact command", String(input.command)] : null, readOnly: false };
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const path = String(input.file_path ?? input.notebook_path ?? "");
      const preview = input.content ?? (input.old_string !== undefined ? "- " + input.old_string + "\n+ " + (input.new_string ?? "") : displayValue(input, Infinity));
      return { ...base, kind: "write", title: title ?? "Change this file?", label: path || "File change", preview: String(preview), remember: path ? ["writes to this path", path] : null, readOnly: false };
    }
    case "Read":
    case "Glob":
    case "Grep":
    case "LS": {
      const path = String(input.file_path ?? input.path ?? input.pattern ?? "");
      return { ...base, kind: "read", title: title ?? "Read this?", label: "Read file", preview: path, remember: path ? ["reads of this path", path] : null, readOnly: true };
    }
    case "WebFetch":
      return { ...base, kind: "url", title: title ?? "Open this web page?", label: "Open URL", preview: String(input.url ?? ""), remember: input.url ? ["this URL", String(input.url)] : null, readOnly: true };
    default:
      return { ...base, kind: "custom-tool", title: title ?? "Use " + (hints.displayName || toolName) + "?", label: hints.displayName || toolName, preview: displayValue(input, Infinity), remember: ["tool " + toolName, toolName], readOnly: toolName === "WebSearch" };
  }
}

/**
 * Claude Code's AskUserQuestion as one card: every question, each option's description, its header
 * as the topic and multiSelect. Resolves Claude Code's `answers`, keyed by each question's text.
 */
export async function askClaudeQuestions(handlers, input) {
  const questions = (Array.isArray(input?.questions) ? input.questions : []).filter((q) => typeof q?.question === "string" && q.question.trim());
  const asked = questions.map((q) => ({
    id: q.question,
    prompt: q.question,
    ...(typeof q.header === "string" && { header: q.header }),
    options: (q.options ?? []).map((o) => ({ label: o.label, ...(typeof o.description === "string" && { description: o.description }) })),
    allowCustom: true,
    ...(q.multiSelect === true && { multiSelect: true }),
  }));
  if (!asked.length) return {};
  const [first] = asked;
  const reply = await handlers.question(
    asked.length === 1
      ? { question: first.prompt, choices: first.options.map((o) => o.label), options: first.options, allowFreeform: true, header: first.header, multiSelect: first.multiSelect }
      : { questions: asked },
  );
  if (reply.answers) return Object.fromEntries(asked.filter((q) => Object.hasOwn(reply.answers, q.id)).map((q) => [q.id, reply.answers[q.id]]));
  // A detached card, or an older phone that sent one answer: every question gets it.
  return Object.fromEntries(asked.map((q) => [q.id, reply.answer]));
}

const resultText = (content) => (typeof content === "string" ? content : mcpText({ content }));

/**
 * A project folder's own instructions for a coding chat: its CLAUDE.md (or AGENTS.md), as text
 * for the system prompt. Botkins reads the file itself. Letting Claude Code load the folder's
 * settings would also load its permission rules and hooks, and a folder someone else wrote could
 * then approve its own commands.
 */
export function projectInstructions(folder) {
  for (const file of ["CLAUDE.md", join(".claude", "CLAUDE.md"), "AGENTS.md"]) {
    try {
      const text = readFileSync(join(folder, file), "utf8").trim();
      if (text) return "\n\nThe project folder has its own instructions, in " + file + ":\n<project-instructions>\n" + text.slice(0, 40000) + "\n</project-instructions>";
    } catch {
      // No such file here.
    }
  }
  return "";
}
/** True when version `have` is older than `need` ("2.1.325" against "2.1.327"). An unknown version counts as older. */
function older(have, need) {
  const parts = (v) => String(v ?? "").split(".").map((n) => parseInt(n, 10) || 0);
  if (!have) return true;
  const [a, b] = [parts(have), parts(need)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
}

class ClaudeSession extends ProviderSession {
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
    this.tasks = new Map();
    this.todoList = null;
  }
  on(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  emit(type, data, id, agentId) {
    for (const handler of this.handlers) handler({ type, data, ...(id && { id }), ...(agentId && { agentId }) });
  }
  /** The Claude Code session behind this one: its record, and whether it holds a conversation to resume. */
  async target({ resumeKnown = false } = {}) {
    const { provider, spec } = this;
    const home = spec.shellHome?.HOME;
    const saved = provider.sessions.get(spec.sessionId);
    const known = saved?.home === home ? saved : null;
    const record = known ?? { ref: uuidFor(home ? JSON.stringify([spec.sessionId, home]) : spec.sessionId), dir: spec.folder, turns: [], ...(home && { home }) };
    // A normal follow-up already recovers missing sessions. Avoid starting a metadata worker on every turn.
    if (home && known && resumeKnown) return { record, exists: true };
    // Asked of Claude Code itself: a first turn that failed may or may not have saved a session.
    return { record, exists: await this.exists(record) };
  }
  async exists(record) {
    if (record.home) return !!(await this.provider.sessionFile("getSessionInfo", record, { dir: record.dir }));
    try {
      return !!(await (await this.provider.sdk()).getSessionInfo(record.ref, { dir: record.dir }));
    } catch {
      return false;
    }
  }
  /** The SDK options every query of this session shares. */
  async options(extra = {}) {
    const { provider, spec } = this;
    const servers = Object.fromEntries(Object.entries(await serversWithTokens(spec)).filter(([name]) => name !== BRIDGE).map(([name, server]) => [name, sdkServer(server)]));
    // Keep the Botkins bridge eagerly loaded and tool search off so the tool list stays fixed
    // across the whole session (avoiding prompt-cache invalidation on mid-session tool activations).
    if (this.bridge) servers[BRIDGE] = { type: "http", url: this.bridge.url, headers: this.bridge.headers, alwaysLoad: true };
    const effort = this.model.reasoningEffort;
    const binary = await provider.locate();
    // What Claude Code says this model can do; unknown models get the plain options.
    const info = ((await provider.capabilities().catch(() => null))?.models ?? []).find((m) => m.value === this.model.model);
    const env = { ...await provider.env(), BOTKINS_BOT_ID: spec.botId, ENABLE_TOOL_SEARCH: "false", ...spec.shellHome };
    if (spec.shellHome) env.CLAUDE_CONFIG_DIR = join(spec.shellHome.HOME, ".claude");
    return {
      cwd: spec.folder,
      env,
      ...(binary && { pathToClaudeCodeExecutable: binary }),
      model: this.model.model,
      ...(info?.supportsFastMode && this.model.fastMode === "fast" && { settings: { fastMode: true } }),
      ...(EFFORTS.includes(effort) && (!info || (info.supportedEffortLevels ?? []).includes(effort)) && { effort }),
      // Thinking streams as short summaries; without this a model that thinks shows nothing while it does.
      ...(info?.supportsAdaptiveThinking && { thinking: { type: "adaptive", display: "summarized" } }),
      includePartialMessages: true,
      // Botkins supplies instructions, tools and MCP servers itself. No settings file is read:
      // not the person's own, and not a project folder's, whose permission rules and hooks would
      // otherwise decide what runs without asking. A coding chat's CLAUDE.md is read by Botkins
      // (projectInstructions).
      settingSources: [],
      // The same goes for the skills in the person's own Claude Code: a bot has Botkins' (this.skills).
      skills: [],
      ...(spec.sourcesOnly && { tools: [] }),
      strictMcpConfig: true,
      mcpServers: servers,
      // Server addresses and their secrets go to Claude Code over its input, not on its command line.
      mcpServersDelivery: (await provider.sendsServersOnInput()) ? "initialize" : "argv",
      persistSession: !spec.temporary,
      ...permissionSettings(spec.approval, this.mode),
      ...extra,
    };
  }

  /**
   * Sends one message. There is no time limit: the person stops a turn that runs long, and Claude
   * Code's process ending (it exits, or its stream closes) ends the turn. `timeoutMs` is for a
   * caller with nobody to stop it, such as a background summary.
   */
  async send(message, timeoutMs) {
    if (this.turn) throw new Error("This conversation is already working.");
    const { provider, spec } = this;
    const { query } = await provider.sdk();
    this.bridge ??= await provider.bridge.open(spec.handlers ? [...spec.tools, ...this.skills.tools] : []);
    const { record: initialRecord, exists: initialExists } = await this.target({ resumeKnown: true });
    const runTurn = async (record, exists, lost) => {
      const abort = new AbortController();
      const turn = (this.turn = { text: [], streamed: 0, seen: 0, any: false, live: null, last: null, abort, userId: randomUUID(), failure: "", stderr: "", context: 0, jobs: new Map(), level: null, requests: [], open: new Map() });
      let release;
      const held = new Promise((resolve) => (release = resolve));
      const prompt =
        (lost ? lost + "\n\n" : "") +
        message.prompt + ((message.attachments ?? []).length ? "\n\nAttached:\n" + message.attachments.map((a) => "- " + a.path + (a.kind === "directory" ? " (folder)" : "")).join("\n") : "");
      // Approvals need the channel to Claude Code kept open, so the message goes in as a stream that
      // stays open until the reply is complete.
      const input = (async function* () {
        yield { type: "user", uuid: turn.userId, session_id: "", parent_tool_use_id: null, message: { role: "user", content: prompt } };
        await held;
      })();
      const options = await this.options({
        abortController: abort,
        ...(spec.outputSchema && { outputFormat: { type: "json_schema", schema: spec.outputSchema } }),
        systemPrompt: sdkPrompt(spec.instructions + this.skills.instructions + (spec.coding ? projectInstructions(spec.folder) : "") + (spec.context ?? "")),
        ...(exists ? { resume: record.ref } : { sessionId: record.ref }),
        ...(spec.handlers && {
          canUseTool: (toolName, toolInput, hints) => this.decide(toolName, toolInput, hints),
          onElicitation: async (request) => {
            const reply = await spec.handlers.form({ message: request.message, requestedSchema: request.requestedSchema, mode: request.mode === "url" ? "url" : "form", url: request.url });
            return reply?.action === "accept" ? { action: "accept", content: reply.content ?? {} } : { action: "cancel" };
          },
        }),
        stderr: (text) => (turn.stderr = (turn.stderr + text).slice(-4000)),
      });
      let timer;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          turn.timeout = Object.assign(new Error("Claude didn't finish in time."), {code:"BOTKINS_TURN_TIMEOUT"});
          abort.abort();
        }, timeoutMs);
        timer.unref?.();
      }
      let result;
      provider.activeTurns++;
      const q = (turn.query = query({ prompt: input, options }));
      try {
        this.emit("user.message", {}, turn.userId);
        // Read by hand: leaving a `for await` early would wait for Claude Code to exit before the reply is returned.
        const events = q[Symbol.asyncIterator]();
        for (;;) {
          const { value: event, done } = await events.next();
          if (done) break;
          this.received(event);
          if (event.type === "result") {
            result = event;
            break;
          }
        }
      } catch (error) {
        if (turn.timeout) throw turn.timeout;
        if (!turn.stopped) throw this.turnError(turn, this.problem(error, turn.stderr));
      } finally {
        provider.activeTurns = Math.max(0, provider.activeTurns - 1);
        clearTimeout(timer);
        release();
        if (!turn.stopped) this.settleBackground(turn);
        try {
          q.close?.();
        } catch {
          // Already closed.
        }
        this.turn = null;
      }
      const text = turn.text.map((t) => t.trim()).filter(Boolean).join("\n\n");
      if (!turn.stopped && !turn.timeout && result && (result.subtype !== "success" || (result.is_error && (!text || turn.errorCode)))) {
        const message = turn.failure || (result.errors ?? []).join(" ") || (typeof result.result === "string" && result.result) || "Claude couldn't finish this reply.";
        throw this.turnError(turn, message);
      }
      return { record, turn, result, text };
    };
    const { value: ran } = await resumeOrRecover({
      spec,
      hasRef: initialExists,
      resume: () => runTurn(initialRecord, true, ""),
      onMissing: () => {
        if (!spec.temporary) provider.sessions.delete(this.id);
      },
      create: async () => {
        const freshRecord = initialExists
          ? { ...initialRecord, ref: randomUUID(), dir: spec.folder, turns: [] }
          : initialRecord;
        const lost = (initialExists || spec.established) && spec.hasReplies ? transcriptContext(spec) : "";
        return runTurn(freshRecord, false, lost);
      },
    });
    const { record, turn, result, text } = ran;
    if (!spec.temporary && (result || turn.last)) {
      const turns = [...(record.turns ?? []), { user: turn.userId, last: turn.last }].slice(-400);
      provider.sessions.set(this.id, { ...record, dir: spec.folder, turns });
    }
    if (turn.stopped) return { text };
    if (turn.timeout) throw turn.timeout;
    if (!result) throw this.turnError(turn, "Claude stopped before it finished this reply.");
    this.report(result, turn);
    const structured = spec.outputSchema && result.structured_output != null ? JSON.stringify(result.structured_output) : "";
    return this.textReply(message, structured || text || (typeof result.result === "string" ? result.result.trim() : ""), result.stop_reason);
  }
  /** Keep the SDK's reason and reset time on failed turns. A warning alone is not a failure. */
  turnError(turn, fallback) {
    const error = new Error(turn.failure || fallback);
    const limit = turn.limit;
    if (limit?.errorCode === "credits_required" || turn.errorCode === "billing_error") error.code = "billing_error";
    else if (turn.errorCode === "rate_limit" || (limit && !turn.errorCode)) {
      error.code = "rate_limit";
      const reset = limit?.resetsAt;
      if (Number.isFinite(reset)) error.resetAt = reset < 1e12 ? reset * 1000 : reset;
    }
    return error;
  }
  /** A plain sentence for a failure of the Claude Code process. */
  problem(error, stderr) {
    const text = String(stderr || "") + " " + String(error?.message ?? error);
    if (/authentication_failed|not logged in|invalid api key|oauth token|please run \/login|unauthorized/i.test(text)) return "Claude isn't signed in. Open Settings › Model providers and sign in to Claude.";
    if (/ENOENT|not found on PATH|native binary/i.test(text) && !/session/i.test(text)) return "Claude Code isn't installed. Install it from https://code.claude.com/docs/en/setup and try again.";
    const last = String(stderr || "").trim().split("\n").filter(Boolean).at(-1);
    return last ? "Claude Code stopped: " + last.slice(0, 400) : "Claude Code stopped: " + String(error?.message ?? error).slice(0, 400);
  }
  /** One message from the SDK's stream. */
  received(event) {
    // Claude Code compacted the conversation: the workspace begins the next turn from the current prompt (desktop/session-prompts.mjs).
    if (event.type === "system" && event.subtype === "compact_boundary" && !event.parent_tool_use_id) this.emit("session.compaction_complete", {});
    const turn = this.turn;
    if (!turn) return;
    const agentId = event.parent_tool_use_id || undefined;
    switch (event.type) {
      case "stream_event": {
        const e = event.event;
        // Each model request, the helpers' too, as Anthropic reports it: the model that answered,
        // its speed and its tokens, so each is priced on its own (pricing/index.mjs).
        if (e.type === "message_start" && e.message) {
          const request = { model: e.message.model, usage: { ...e.message.usage }, at: Date.now(), ...(agentId && { agentId }) };
          turn.open.set(agentId ?? "", request);
          if (turn.requests.length < 1000) turn.requests.push(request);
        } else if (e.type === "message_delta" && e.usage) {
          const request = turn.open.get(agentId ?? "");
          if (request) Object.assign(request.usage, Object.fromEntries(Object.entries(e.usage).filter(([, value]) => value !== null && value !== undefined)));
        }
        if (e.type === "content_block_start") {
          turn.live = e.content_block?.type === "thinking" ? { kind: "thinking", id: randomUUID() } : e.content_block?.type === "text" ? { kind: "text", any: false } : null;
        } else if (e.type === "content_block_delta" && turn.live) {
          if (e.delta?.type === "text_delta" && turn.live.kind === "text" && e.delta.text) {
            if (!agentId) {
              // Several messages in a turn read as paragraphs of one reply.
              if (!turn.live.any) {
                if (turn.any) this.emit("assistant.message_delta", { deltaContent: "\n\n" });
                turn.streamed++;
              }
              turn.live.any = turn.any = true;
            }
            this.emit("assistant.message_delta", { deltaContent: e.delta.text }, undefined, agentId);
          } else if (e.delta?.type === "thinking_delta" && turn.live.kind === "thinking" && e.delta.thinking)
            this.emit("assistant.reasoning_delta", { reasoningId: turn.live.id, deltaContent: e.delta.thinking }, undefined, agentId);
        } else if (e.type === "content_block_stop") {
          if (turn.live?.kind === "thinking") this.emit("assistant.reasoning", { reasoningId: turn.live.id }, undefined, agentId);
          turn.live = null;
        }
        return;
      }
      case "rate_limit_event":
        if (!agentId) turn.limit = event.rate_limit_info?.status === "rejected" ? event.rate_limit_info : null;
        return;
      case "assistant": {
        if (event.error && !agentId) {
          // A synthetic error message can contain text. It isn't a successful answer.
          turn.errorCode = event.error;
          turn.failure = event.error === "authentication_failed" ? "Claude isn't signed in. Open Settings › Model providers and sign in to Claude."
            : (event.message?.content ?? []).map(block => block.text ?? "").join("\n").trim();
          return;
        }
        if (!agentId && event.uuid) turn.last = event.uuid;
        const usage = event.message?.usage;
        if (!agentId && usage) turn.context = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
        for (const block of event.message?.content ?? []) {
          if (block.type === "text" && block.text && !agentId) {
            turn.text.push(block.text);
            // A message that didn't stream (partial messages off, or dropped) is shown whole.
            if (++turn.seen > turn.streamed) {
              this.emit("assistant.message_delta", { deltaContent: (turn.any ? "\n\n" : "") + block.text });
              turn.streamed = turn.seen;
              turn.any = true;
            }
          } else if (block.type === "tool_use") this.toolStarted(block, agentId);
        }
        return;
      }
      case "user": {
        if (!agentId && event.uuid && !event.isSynthetic) turn.last = event.uuid;
        const content = event.message?.content;
        for (const block of Array.isArray(content) ? content : []) {
          if (block.type !== "tool_result") continue;
          const text = resultText(block.content);
          const job = turn.jobs.get(block.tool_use_id);
          if (job?.settled) continue;
          // A helper or command that went to the background is answered at once with a placeholder
          // ("running in the background"). It is still working: its own notice says how it ended.
          if (job?.backgrounded && !block.is_error && !job.ended) continue;
          // Stopped only when Claude Code says so: a stop that was asked for may still be refused.
          const stopped = job?.status === "stopped";
          if (job) job.settled = true;
          this.emit("tool.execution_complete", { toolCallId: block.tool_use_id, success: !block.is_error && !stopped, ...(stopped && { stopped: true }), ...(text && { result: { content: text } }), ...(block.is_error && !stopped && { error: { message: text || "Failed" } }) }, undefined, agentId);
          if (this.tasks.has(block.tool_use_id)) {
            this.tasks.delete(block.tool_use_id);
            this.emit(block.is_error && !stopped ? "subagent.failed" : "subagent.completed", { toolCallId: block.tool_use_id, ...(stopped && { stopped: true }), ...(block.is_error && !stopped ? { error: text } : { result: text }) });
          }
        }
        return;
      }
      case "system":
        this.systemEvent(event, turn);
        return;
    }
  }
  /**
   * Claude Code's notes on its own background work: which task a tool call started (so one can be
   * stopped alone), whether it went to the background, and how it ended.
   */
  systemEvent(event, turn) {
    switch (event.subtype) {
      case "task_started": {
        if (!event.tool_use_id || !event.task_id || event.skip_transcript) return;
        const job = turn.jobs.get(event.tool_use_id) ?? {};
        Object.assign(job, { taskId: event.task_id, type: event.task_type, backgrounded: job.backgrounded || event.is_backgrounded === true });
        turn.jobs.set(event.tool_use_id, job);
        this.announceBackground(event.tool_use_id, job);
        this.emit("task.changed", { toolCallId: event.tool_use_id });
        return;
      }
      case "task_updated": {
        const entry = [...turn.jobs.entries()].find(([, job]) => job.taskId === event.task_id);
        if (!entry || event.patch?.is_backgrounded !== true || entry[1].backgrounded) return;
        entry[1].backgrounded = true;
        this.announceBackground(entry[0], entry[1]);
        this.emit("task.changed", { toolCallId: entry[0] });
        return;
      }
      case "background_tasks_changed": {
        turn.level = new Set((event.tasks ?? []).map((task) => task.task_id));
        for (const [id, job] of turn.jobs) if (job.backgrounded && !job.ended) this.emit("task.changed", { toolCallId: id });
        return;
      }
      case "task_notification": {
        const id = event.tool_use_id ?? [...turn.jobs.entries()].find(([, job]) => job.taskId === event.task_id)?.[0];
        const job = id && turn.jobs.get(id);
        if (!job || job.ended) return;
        Object.assign(job, { ended: true, status: event.status });
        // A call that was answered with the foreground's own result is finished by that result.
        if (job.backgrounded && !job.settled) {
          job.settled = true;
          const summary = typeof event.summary === "string" ? event.summary : "";
          const stopped = event.status === "stopped";
          const failed = event.status === "failed";
          this.emit("tool.execution_complete", { toolCallId: id, success: !failed && !stopped, ...(stopped && { stopped: true }), ...(summary && { result: { content: summary } }), ...(failed && { error: { message: summary || "Failed" } }) });
          if (this.tasks.has(id)) {
            this.tasks.delete(id);
            this.emit(failed ? "subagent.failed" : "subagent.completed", { toolCallId: id, ...(stopped && { stopped: true }), ...(failed ? { error: summary } : { result: summary }) });
          }
        }
        this.emit("task.changed", { toolCallId: id });
        return;
      }
    }
  }
  /** A command that runs in the background is a background command in the chat, however it got there. Once. */
  announceBackground(id, job) {
    if (job.type !== "local_bash" || !job.backgrounded || job.announced) return;
    job.announced = true;
    this.emit("tool.backgrounded", { toolCallId: id });
  }
  /** Background work Claude Code still held when the reply ended is not read any more: the chat is told so. */
  settleBackground(turn) {
    for (const [id, job] of turn.jobs) {
      if (!job.backgrounded || job.settled || job.ended) continue;
      job.settled = true;
      const note = "Still running when the reply ended.";
      this.emit("tool.execution_complete", { toolCallId: id, success: false, stopped: true, result: { content: note } });
      if (this.tasks.has(id)) {
        this.tasks.delete(id);
        this.emit("subagent.completed", { toolCallId: id, stopped: true, detail: note });
      }
    }
  }
  /** Whether Claude Code can stop this helper or background command on its own: it told Botkins its task. */
  canStopHelper(id) {
    const turn = this.turn;
    const job = turn?.jobs.get(id);
    if (!job?.taskId || job.ended || job.settled || job.stopRequested || !turn.query?.stopTask) return false;
    // The set of live background tasks is the truth for a task that went to the background.
    return !(job.backgrounded && turn.level && !turn.level.has(job.taskId));
  }
  async stopHelper(id) {
    const turn = this.turn;
    const job = turn?.jobs.get(id);
    if (!turn?.query?.stopTask || !job?.taskId || job.ended || job.settled) throw new Error("That helper already finished.");
    job.stopRequested = true;
    try {
      await turn.query.stopTask(job.taskId);
    } catch (error) {
      job.stopRequested = false;
      throw new Error("Botkins couldn't stop it: " + String(error?.message ?? error).slice(0, 300));
    }
  }
  toolStarted(block, agentId) {
    const mcp = /^mcp__(.+?)__(.+)$/.exec(block.name);
    const own = mcp?.[1] === BRIDGE;
    this.emit(
      "tool.execution_start",
      {
        toolCallId: block.id,
        toolName: mcp ? mcp[2] : block.name,
        arguments: block.input ?? {},
        ...(mcp && !own && { mcpServerName: mcp[1], mcpToolName: mcp[2] }),
      },
      undefined,
      agentId,
    );
    if ((block.name === "Agent" || block.name === "Task") && !agentId) {
      this.tasks.set(block.id, true);
      this.emit("subagent.started", { toolCallId: block.id, agentName: block.input?.subagent_type || block.input?.name || "Helper", agentDescription: block.input?.description, ...(block.input?.prompt && {prompt:block.input.prompt}) });
    }
    if (block.name === "TodoWrite" && Array.isArray(block.input?.todos) && !agentId) {
      this.todoList = block.input.todos.map((t, i) => ({ id: String(i + 1), title: t.content, status: t.status }));
      this.emit("session.todos_changed", {});
    }
  }
  /** Token use and the context window, from the result that ends a turn. */
  report(result, turn) {
    const usage = result.usage ?? {};
    const models = Object.entries(result.modelUsage ?? {});
    this.provider.noteLimits(result.modelUsage);
    const main = models.find(([name]) => name.includes(this.model.model)) ?? models[0];
    // Anthropic's input_tokens leaves out the cache: what was written to it is its own count.
    const requests = claudeRequests(turn.requests, result.modelUsage);
    this.emit("assistant.usage", usageData({
      input: usage.input_tokens,
      output: usage.output_tokens,
      cacheRead: usage.cache_read_input_tokens,
      cacheWrite: usage.cache_creation_input_tokens,
      // A plan isn't billed by the token; a cost is only shown for a metered account.
      ...(this.provider.metered && typeof result.total_cost_usd === "number" && { cost: result.total_cost_usd }),
      metered: !!this.provider.metered,
      duration: result.duration_ms,
      model: main?.[0] ?? this.model.model,
      ...(requests.length && { requests }),
    }));
    if (main?.[1]?.contextWindow && turn.context) this.emit("session.usage_info", { currentTokens: turn.context, tokenLimit: main[1].contextWindow });
  }
  /** Answers one of Claude Code's permission prompts through this turn's handlers. */
  async decide(toolName, input, hints = {}) {
    const handlers = this.spec.handlers;
    const deny = (message) => ({ behavior: "deny", message });
    if (!handlers || !this.turn) return deny("This turn is no longer active.");
    // Botkins' own tools never ask.
    if (toolName.startsWith("mcp__" + BRIDGE + "__")) return { behavior: "allow", updatedInput: input };
    try {
      if (toolName === "AskUserQuestion") {
        return { behavior: "allow", updatedInput: { ...input, answers: await askClaudeQuestions(handlers, input) } };
      }
      if (toolName === "ExitPlanMode") {
        const reply = await handlers.planExit({ summary: "The plan is ready. Carry it out?", planContent: String(input.plan ?? ""), actions: ["Carry out the plan"] });
        if (!reply?.approved) return deny(reply?.feedback ? "The person wants changes to the plan: " + reply.feedback : "The person didn't approve the plan. Ask what to change.");
        this.mode = "interactive";
        return { behavior: "allow", updatedInput: input };
      }
      const answer = await handlers.permission(describeRequest(toolName, input, hints));
      return answer?.allow ? { behavior: "allow", updatedInput: input } : deny("The person declined this request.");
    } catch (error) {
      return deny(error.message || "The request was dismissed.");
    }
  }

  async abort() {
    const turn = this.turn;
    if (!turn) return;
    turn.stopped = true;
    // Interrupt lets Claude Code save where it stopped; if it doesn't answer, the process is ended.
    const hard = setTimeout(() => turn.abort.abort(), 3000);
    hard.unref?.();
    try {
      await turn.query?.interrupt?.();
    } catch {
      turn.abort.abort();
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.handlers.clear();
    if (this.turn) {
      this.turn.stopped = true;
      this.turn.abort.abort();
    }
    this.bridge?.close();
  }
  async currentModel() {
    return { model: this.model.model, reasoningEffort: this.model.reasoningEffort };
  }
  /** The next turn runs on the new model: each turn names its own. */
  async switchModel(selection) {
    this.model = { ...selection };
  }
  async setMode(mode) {
    this.mode = mode === "plan" ? "plan" : "interactive";
    return true;
  }
  /** Runs one prompt against a copy of the conversation that is never saved, and returns the reply. */
  async aside(prompt, extra = {}) {
    const { query } = await this.provider.sdk();
    const { record, exists } = await this.target();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 180000);
    timer.unref?.();
    let text = "";
    try {
      const options = await this.options({
        abortController: abort,
        systemPrompt: sdkPrompt(this.spec.instructions + (this.spec.context ?? "")),
        ...(exists && { resume: record.ref, forkSession: true }),
        persistSession: false,
        mcpServers: {},
        permissionMode: "dontAsk",
        ...extra,
      });
      const q = query({ prompt, options });
      const events = q[Symbol.asyncIterator]();
      for (;;) {
        const { value: event, done } = await events.next();
        if (done) break;
        if (event.type === "assistant" && !event.parent_tool_use_id) for (const block of event.message?.content ?? []) if (block.type === "text") text += (text ? "\n\n" : "") + block.text;
        if (event.type === "result") {
          if (!text && typeof event.result === "string") text = event.result;
          break;
        }
      }
      q.close?.();
    } finally {
      clearTimeout(timer);
    }
    return text.trim();
  }
  async sideQuestion(question) {
    const answer = await this.aside(question, { maxTurns: 1 });
    if (!answer) throw new Error("Claude returned an empty side answer.");
    return answer;
  }
  /** Claude Code's own /compact, run in the real conversation. */
  async compact() {
    const { query } = await this.provider.sdk();
    const { record, exists } = await this.target();
    if (!exists) return;
    const options = await this.options({ resume: record.ref, mcpServers: {}, permissionMode: "dontAsk", systemPrompt: sdkPrompt(this.spec.instructions) });
    for await (const event of query({ prompt: "/compact", options })) if (event.type === "result") break;
  }
  async todos() {
    return this.todoList ? { rows: this.todoList, dependencies: [] } : null;
  }
  async inventory() {
    let servers = Object.keys(this.spec.mcpServers ?? {}).map((name) => ({ name, status: "not started" }));
    // A test of one MCP server (a temporary session) asks Claude Code to connect and say what it found.
    if (this.spec.temporary && servers.length) servers = await this.provider.serverStatus(await this.options({ systemPrompt: "" }), servers);
    return buildInventory({ name: this.provider.name, tools: this.spec.tools, servers, native: [...skillChoices(this.skills.list), ...(await this.provider.commands())], compact: true });
  }
  resolvePrompt(prompt, run, chat, host) {
    return resolvePrompt(this, prompt, run, chat, host);
  }
}

/**
 * A Claude Code model's name as people read it. An alias whose own name carries no version ("Opus")
 * takes the name of the model it stands for ("Claude Opus 5.5").
 */
export function claudeModelName(m) {
  const given = String(m.displayName ?? "").trim();
  const named = given ? (/^claude/i.test(given) ? given : "Claude " + given) : "";
  if (/\d/.test(given) || !m.resolvedModel || isFamilyAlias(m.resolvedModel)) return named || friendlyModel(m.resolvedModel ?? m.value);
  return friendlyModel(m.resolvedModel);
}

/**
 * A turn's model requests as assistant.usage rows (provider.mjs): one per message Claude Code's
 * stream started, with Anthropic's uncached input, cache reads, cache writes (the 1-hour part
 * apart) and speed. Without stream events, one row per model of the result's `modelUsage`.
 */
export function claudeRequests(streamed = [], modelUsage = {}) {
  const used = Object.entries(modelUsage && typeof modelUsage === "object" ? modelUsage : {});
  const tokens = (row) => row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
  const rows = streamed.map(({ model, usage = {}, at, agentId }) => ({
      model,
      inputTokens: usage.input_tokens || 0,
      outputTokens: usage.output_tokens || 0,
      cacheReadTokens: usage.cache_read_input_tokens || 0,
      cacheWriteTokens: usage.cache_creation_input_tokens || 0,
      ...(usage.cache_creation?.ephemeral_1h_input_tokens > 0 && { cacheWrite1hTokens: usage.cache_creation.ephemeral_1h_input_tokens }),
      ...(usage.cache_creation?.ephemeral_5m_input_tokens > 0 && { cacheWrite5mTokens: usage.cache_creation.ephemeral_5m_input_tokens }),
      ...(usage.speed === "fast" && { speed: "fast" }),
      ...(Number.isFinite(at) && { at }),
      ...(agentId && { agentId }),
    }));
  const whole = used.map(([model, use]) => ({
    model: use?.canonicalModel || model,
    inputTokens: use?.inputTokens || 0,
    outputTokens: use?.outputTokens || 0,
    cacheReadTokens: use?.cacheReadInputTokens || 0,
    cacheWriteTokens: use?.cacheCreationInputTokens || 0,
    ...(use?.cacheCreationEphemeral1hInputTokens > 0 && { cacheWrite1hTokens: use.cacheCreationEphemeral1hInputTokens }),
    ...(use?.cacheCreationEphemeral5mInputTokens > 0 && { cacheWrite5mTokens: use.cacheCreationEphemeral5mInputTokens }),
  }));
  // The stream's rows are used only when they hold all the turn's tokens (a helper's requests may
  // not stream); else the result's per-model totals, priced as one request per model.
  const streamedTokens = rows.reduce((sum, row) => sum + tokens(row), 0);
  const total = whole.reduce((sum, row) => sum + tokens(row), 0);
  if (rows.length && streamedTokens > 0 && (!whole.length || streamedTokens >= total * 0.99)) return rows;
  // Neither has the turn's tokens: the event's own totals are priced as one request.
  return total > 0 ? whole.filter((row) => tokens(row) > 0) : [];
}

const CLAUDE_INSTALL = {
  url: "https://code.claude.com/docs/en/setup",
  command: "curl -fsSL https://claude.ai/install.sh | bash",
  npmPackage: "@anthropic-ai/claude-code",
  selfUpdateArgs: ["update"],
  channel: { kind: "npm", package: "@anthropic-ai/claude-code" },
};

export class ClaudeProvider extends ModelProvider {
  id = "claude";
  name = "Claude";
  description = "Your Claude plan, through Claude Code.";
  /**
   * @param options.dataDir  Where the session records are kept. Omit to keep them in memory.
   * @param options.bridge   The tool bridge Botkins' tools are offered through.
   * @param options.binary   A path to Claude Code, instead of looking for `claude`.
   * @param options.sdk      For tests: an object shaped like the Claude Agent SDK module.
   * @param options.cli      For tests: async (args) => { code, stdout, stderr } instead of running Claude Code.
   */
  constructor({ dataDir, bridge, binary, sdk, cli } = {}) {
    super();
    Object.assign(this, { bridge, binary, fakeSdk: sdk, fakeCli: cli });
    this.sessions = new SessionStore(dataDir && join(dataDir, "sessions.json"));
    // Each model's limits as Claude Code reported them after a turn.
    this.reported = new ReportedLimits(dataDir && join(dataDir, "model-limits.json"));
    this.catalog = null;
    this.login = null;
    this.metered = false;
    this.activeTurns = 0;
  }
  isBusy() {
    return this.activeTurns > 0;
  }
  cliInfo() {
    return {
      command: "claude",
      install: CLAUDE_INSTALL,
      binary: async () => {
        const info = await this.locatedInfo();
        if (!info?.file) return null;
        return { file: info.file, bundled: info.bundled === true };
      },
      resetLocate: () => {
        this.located = null;
      },
    };
  }
  sdk() {
    this.module ??= this.fakeSdk ? Promise.resolve(this.fakeSdk) : import("@anthropic-ai/claude-agent-sdk");
    return this.module;
  }
  /**
   * Claude Code as the person installed it, else the copy that ships with the SDK, else null.
   * When both are here and the installed one is older than the SDK expects, the SDK's copy is used.
   */
  async locate() {
    if (this.fakeSdk) return null;
    this.located ??= (async () => {
      const override = this.binary || env("CLAUDE_BINARY");
      const installed = await findBinary("claude", { override });
      let bundled = null;
      let wanted = "";
      try {
        // The SDK doesn't export its package.json, so it is read from beside the SDK's entry file.
        const sdk = dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
        wanted = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8")).claudeCodeVersion ?? "";
        const file = join(sdk, "..", "claude-agent-sdk-" + process.platform + "-" + process.arch, process.platform === "win32" ? "claude.exe" : "claude");
        if (existsSync(file)) bundled = file;
      } catch {
        // The SDK's own copy isn't part of this build.
      }
      if (!installed) return bundled ? { file: bundled, current: true, bundled: true } : null;
      const version = await run(installed, ["--version"], { env: await this.env(), timeoutMs: 15000 }).then(({ stdout }) => versionOf(stdout), () => "");
      // An older Claude Code can't take MCP servers on its input (see sendsServersOnInput).
      const current = !!wanted && !older(version, wanted);
      if (!current && bundled && !override) return { file: bundled, current: true, bundled: true };
      // A version that couldn't be read is asked for again next time, not remembered.
      return { file: installed, current, retry: !version, bundled: false };
    })();
    const found = await this.located;
    // Not found is looked up again next time: the person may have just installed it.
    if (!found || found.retry) this.located = null;
    return found?.file ?? null;
  }
  async locatedInfo() {
    const file = await this.locate();
    if (!file) return null;
    const found = this.located ? await this.located : null;
    return found ?? { file, bundled: false };
  }
  /**
   * A Claude Code at least as new as the one the SDK ships with reads MCP servers from the SDK's
   * first message. An older one only takes them as an argument, where another user of the
   * computer could read a server's secret; it is still used that way rather than not at all.
   */
  async sendsServersOnInput() {
    if (this.fakeSdk) return true;
    await this.locate();
    return !!(await this.located)?.current;
  }
  async env() {
    const env = await cliEnv({
      CLAUDE_CODE_ENTRYPOINT: "botkins",
      // Botkins supplies a bot's MCP servers itself. The connectors of the person's claude.ai
      // account and a running editor are left alone: waiting for them made every turn start slowly.
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      MCP_TOOL_TIMEOUT: "900000",
      CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    });
    for (const name of HOST_VARIABLES) delete env[name];
    return env;
  }
  async cli(args, options) {
    if (this.fakeCli) return this.fakeCli(args);
    const file = await this.locate();
    if (!file) throw new Error("Claude Code isn't installed. Install it from https://code.claude.com/docs/en/setup and try again.");
    return run(file, args, { env: await this.env(), ...options });
  }
  async stop() {
    this.login?.kill();
  }

  // Account
  async status() {
    if (!this.fakeCli && !(await this.locate()))
      return {
        installed: false,
        connected: false,
        signIn: "browser",
        signOut: false,
        message: "Install Claude Code to use your Claude plan.",
        install: { url: CLAUDE_INSTALL.url, command: CLAUDE_INSTALL.command },
      };
    const [{ stdout }, version] = await Promise.all([this.cli(["auth", "status", "--json"]), this.cli(["--version"]).catch(() => ({ stdout: "" }))]);
    let info;
    try {
      info = JSON.parse(stdout.slice(stdout.indexOf("{")));
    } catch {
      // Not an answer about signing in: reported as a problem, never as "signed out".
      throw new Error("Claude Code didn't say whether it is signed in. Update Claude Code and try again.");
    }
    const base = { installed: true, version: versionOf(version.stdout), signIn: "browser" };
    if (!info.loggedIn) return { ...base, connected: false, signOut: false, message: "Sign in with your Claude account." };
    // Only a claude.ai sign-in is a plan; an API key or a cloud provider is billed by use.
    this.metered = info.authMethod !== "claude.ai";
    // Every harness's turn on Claude's models is billed this way, the gateway's too.
    setProviderBilling(this.id, { metered: this.metered });
    return {
      ...base,
      connected: true,
      signOut: info.authMethod === "claude.ai" || info.authMethod === "console",
      account: info.email || undefined,
      plan:
        info.apiProvider && info.apiProvider !== "firstParty"
          ? "Claude on " + info.apiProvider
          : info.authMethod === "claude.ai"
            ? claudePlan(info.subscriptionType, info.planTier)
            : "Anthropic API",
    };
  }
  async auth() {
    const status = await this.status();
    return { connected: status.connected, login: status.account, type: status.plan };
  }
  /**
   * The plan and what is left of its limits, as Claude Code's own /usage reads them from Anthropic
   * with its own sign-in. Claude Code is started without a prompt for it, so nothing is used from
   * the plan, and the scan of the person's transcripts that /usage also does is skipped.
   */
  async usage() {
    const status = await this.status();
    if (!status.connected) throw new Error("Claude Code isn't signed in.");
    if (this.metered) return { account: "api-key", limits: [], source: "Claude Code" };
    const reply = await this.probe((q) => {
      // The SDK says this call's name will change when it is no longer experimental.
      const ask = q.getUsage ?? q.usage ?? q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      return typeof ask === "function" ? ask.call(q, { skipBehaviors: true }) : null;
    });
    if (!reply) return { account: "subscription", plan: status.plan, limits: [], note: "This version of Claude Code doesn't report plan limits.", source: "Claude Code" };
    return { ...claudeUsage(reply), plan: status.plan, source: "Claude Code" };
  }
  /** Claude Code's own sign-in. It opens the browser itself and ends when the person is done. */
  async signIn() {
    if (this.login) throw new Error("A sign-in is already in progress.");
    if (this.fakeCli) return void (await this.fakeCli(["auth", "login"]));
    const file = await this.locate();
    if (!file) throw new Error("Claude Code isn't installed. Install it from https://code.claude.com/docs/en/setup and try again.");
    const child = (this.login = spawn(file, ["auth", "login", "--claudeai"], { env: await this.env(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
    child.stdin.on("error", () => {});
    let output = "";
    const collect = (chunk) => (output = (output + chunk).slice(-4000));
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => child.kill(), 10 * 60 * 1000);
    try {
      const code = await new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      if (child.cancelled) throw new Error("Sign-in cancelled.");
      if (code !== 0) throw new Error("Sign-in didn't finish. " + (output.trim().split("\n").filter((l) => !/https?:\/\//.test(l)).at(-1) ?? "").slice(0, 300));
    } finally {
      clearTimeout(timer);
      this.login = null;
      this.catalog = null;
    }
    if (!(await this.status()).connected) throw new Error("Sign-in didn't finish. Try again.");
  }
  async cancelSignIn() {
    const child = this.login;
    if (!child) return;
    child.cancelled = true;
    child.kill();
  }
  async signOut() {
    const { code, stderr } = await this.cli(["auth", "logout"]);
    this.catalog = null;
    if (code !== 0) throw new Error("Claude didn't sign out. " + stderr.trim().slice(0, 300));
  }

  /**
   * What Claude Code says it offers: models and commands. It is asked with a prompt that never
   * sends anything, so no request reaches Anthropic and nothing is used from the plan.
   */
  capabilities() {
    const fresh = this.catalog && Date.now() - this.catalog.time < 10 * 60 * 1000;
    if (!fresh) {
      const loading = this.probe((q) => q.initializationResult());
      this.catalog = { time: Date.now(), loading };
      loading.catch(() => this.catalog?.loading === loading && (this.catalog = null));
    }
    return this.catalog.loading;
  }
  /** Starts Claude Code without a prompt, runs `ask` on the open query, and closes it. */
  async probe(ask, options = {}) {
    const { query } = await this.sdk();
    const abort = new AbortController();
    const binary = await this.locate();
    const q = query({
      prompt: (async function* () {
        await new Promise((resolve) => abort.signal.addEventListener("abort", resolve, { once: true }));
      })(),
      options: {
        env: await this.env(),
        ...(binary && { pathToClaudeCodeExecutable: binary }),
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        mcpServersDelivery: (await this.sendsServersOnInput()) ? "initialize" : "argv",
        persistSession: false,
        ...options,
        abortController: abort,
      },
    });
    const timer = setTimeout(() => abort.abort(), 60000);
    try {
      return await ask(q);
    } finally {
      clearTimeout(timer);
      abort.abort();
      try {
        q.close?.();
      } catch {
        // Already closed.
      }
    }
  }
  refreshModels() {
    this.catalog = null;
  }
  async models() {
    const { models = [] } = await this.capabilities();
    // "default" is Claude Code's own pick; Botkins lists the model it stands for once, marked.
    const recommended = models.find((m) => m.value === "default")?.resolvedModel;
    const seen = new Set();
    return models
      .filter((m) => m.value !== "default")
      .filter((m) => !seen.has(m.resolvedModel ?? m.value) && seen.add(m.resolvedModel ?? m.value))
      .map((m) => ({
        id: m.value,
        name: claudeModelName(m),
        // The model an alias ("opus") stands for today: usage, names and prompts go by it (desktop/model-ids.mjs).
        ...(m.resolvedModel && m.resolvedModel !== m.value && { resolvedModel: m.resolvedModel }),
        provider: this.id,
        ...(m.supportsFastMode && { fastModes: { fast: "fast" } }),
        efforts: m.supportsEffort === false ? [] : [...(m.supportedEffortLevels ?? [])],
        // Claude Code's list has its own line about a model and no numbers. The limits are the ones
        // Claude Code reported for the model on this person's plan, and until it has, Anthropic's
        // published ones.
        // Claude Code lists the models that can run Claude Code, which works by calling tools.
        ...modelDetails({ description: m.description, tools: true, ...claudePublished(m.resolvedModel ?? m.value), ...this.reported.for(claudeModelId(m.resolvedModel ?? m.value)) }),
        ...(recommended && (m.resolvedModel ?? m.value) === recommended && { recommended: true }),
        available: true,
      }));
  }
  /**
   * Takes what Claude Code said about its models at the end of a turn (a result's `modelUsage`):
   * each model's window and the most it may write, on this person's plan.
   */
  noteLimits(modelUsage) {
    for (const [model, use] of Object.entries(modelUsage && typeof modelUsage === "object" ? modelUsage : {}))
      this.reported.note(claudeModelId(model), { contextWindow: use?.contextWindow, maxOutput: use?.maxOutputTokens });
  }
  /** Claude Code's own commands and skills that work without its terminal screen. */
  async commands() {
    const { commands = [] } = await this.capabilities().catch(() => ({}));
    return commands
      .filter((c) => c?.name && !NOT_OFFERED.has(c.name))
      .map((c) => ({ name: c.name, description: c.description ?? "", hint: c.argumentHint || undefined, source: "Claude" }));
  }
  /** Connects the given MCP servers in a short session and reports each one's status and tools. */
  async serverStatus(options, servers) {
    const { mcpServers } = options;
    delete mcpServers[BRIDGE];
    const found = await this.probe(
      async (q) => {
        let list = await q.mcpServerStatus();
        for (let tries = 0; tries < 30 && list.some((s) => s.status === "pending"); tries++) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          list = await q.mcpServerStatus();
        }
        return list;
      },
      { mcpServers },
    ).catch(() => []);
    return servers.map((server) => {
      const status = found.find((s) => s.name === server.name);
      return status
        ? { name: server.name, status: status.status === "needs-auth" ? "needs-auth" : status.status, tools: (status.tools ?? []).map((t) => ({ name: t.name, description: t.description ?? "" })) }
        : { ...server, status: "failed" };
    });
  }
  async version() {
    const { stdout } = await this.cli(["--version"]);
    return "Claude Code " + versionOf(stdout) + " · Claude Agent SDK";
  }

  // Sessions
  async openSession(spec) {
    return new ClaudeSession(this, spec);
  }
  // Unlike query(), the SDK's file helpers read the calling process's home and take no env option.
  async sessionFile(method, { ref, home }, options) {
    if (!home || this.fakeSdk) return (await this.sdk())[method](ref, options);
    const worker = new Worker(new URL("./session-file-worker.mjs", import.meta.url), {
      env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      execArgv: [], workerData: { method, ref, options },
    });
    try {
      return await new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", () => reject(new Error("Claude stopped before finishing the session file operation.")));
      });
    } finally {
      await worker.terminate();
    }
  }
  async deleteSession(sessionId) {
    const record = this.sessions.get(sessionId) ?? { ref: uuidFor(sessionId) };
    this.sessions.delete(sessionId);
    if (record.home) return this.sessionFile("deleteSession", record, record.dir ? { dir: record.dir } : undefined);
    const { deleteSession } = await this.sdk();
    await deleteSession?.(record.ref, record.dir ? { dir: record.dir } : undefined).catch(() => {});
  }
  /**
   * Copies a conversation into a new session. `toEventId` is the person's message the copy stops
   * before; Claude Code forks through a message, so the copy runs through the reply before it.
   */
  async forkSession(sessionId, { toEventId } = {}) {
    const record = this.sessions.get(sessionId);
    if (!record) return null;
    let turns = record.turns ?? [];
    let upToMessageId;
    if (toEventId) {
      const index = turns.findIndex((t) => t.user === toEventId);
      upToMessageId = index > 0 ? turns[index - 1].last : null;
      if (!upToMessageId) return null;
      turns = turns.slice(0, index);
    }
    const forked = await this.sessionFile("forkSession", record, { ...(record.dir && { dir: record.dir }), ...(upToMessageId && { upToMessageId }) });
    const id = randomUUID();
    this.sessions.set(id, { ...record, ref: forked.sessionId, turns: [...turns] });
    return id;
  }
}
