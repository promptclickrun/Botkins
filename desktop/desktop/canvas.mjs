import { associateHelper, helperId } from "./activity.mjs";
import { reasoningPreview } from "./link/reasoning-preview.mjs";
import { isStepCoveredByRail } from "./link/activityModel.mjs";
import { toolKind } from "./tool-kind.mjs";
import { agentSpeaker } from "./team-turn.mjs";
import { addRequest, billingOf, BILLING, recordedModel, requestRow, speedLedger } from "./pricing/index.mjs";
import { resolveContextBreakdown } from "./tool-schema-size.mjs";
// Chat canvas helpers: reasoning, usage, context, todos, background helpers,
// attachments, fork context and the plain-language work summary.
import { statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";

/** Reasoning kept per run, in characters. */
export const REASONING_CAP = 20000;
export const MAX_ATTACHMENTS = 10;

function reasoningSize(run) {
  return (run.reasoning ?? []).reduce((n, r) => n + r.text.length, 0);
}

// Changing a run field replaces its whole summary on the wire. Sample fast
// streams at the draft checkpoint cadence, but clear quiet evidence immediately.
export function recordProgress(task, streaming = false) {
  const now = Date.now();
  if (streaming && !task.liveCheck && task.lastProgressAt != null && now - task.lastProgressAt < 2000) return;
  task.lastProgressAt = now;
  delete task.liveCheck;
}

// Activity and the rail read the opening, while the rolling preview needs the end.
// For an oversized block, drop a chunk from the middle so later deltas can append.
function liveBlockText(text) {
  if (text.length <= REASONING_CAP) return text;
  const start = text.slice(0, 1000);
  const tail = text.slice(-REASONING_CAP / 2);
  const boundary = tail.slice(0, 1000).search(/\s/);
  return start + "\n\n… " + tail.slice(boundary + 1);
}

// A final block can replace its deltas. Keep the preview from just before it.
function previewThought(task, id, text, delta) {
  const previous = task.thinkingBlock;
  const sameSpeaker = previous?.botId === task.speaker;
  if (!task.thinking || !sameSpeaker || previous?.id !== id) {
    task.thinkingBlock = { id, botId: task.speaker, before: sameSpeaker ? task.thinking : "", started: Date.now(), text: "" };
  }
  const block = task.thinkingBlock;
  block.text = liveBlockText(delta ? block.text + text : text);
  task.thinking = reasoningPreview([{ text: block.before }, block]);
}

// Project the current block without changing the saved history.
export function liveReasoning(run, task) {
  const block = task.thinkingBlock;
  if (!block?.overflow || !task.thinking || block.botId !== task.speaker) return run.reasoning;
  const { id, text, botId, started, finished } = block;
  return [...run.reasoning.filter(r => r.id !== id), { id, text, botId, started, finished }];
}

/**
 * Records canvas events from a session into the run, the chat and the live task.
 * Returns true when it handled the event.
 */
export function recordCanvas(run, chat, task, { type, data, agentId }) {
  switch (type) {
    case "assistant.reasoning_delta":
    case "assistant.reasoning": {
      if (agentId || !data?.reasoningId) return false;
      const botId = task?.speaker;
      // Group members use separate sessions, but share one set of activity keys.
      const id = botId ? botId + ":" + data.reasoningId : data.reasoningId;
      const delta = type === "assistant.reasoning_delta";
      const text = delta ? data.deltaContent : data.content;
      const hasText = typeof text === "string" && (delta ? text.length > 0 : /\S/.test(text));
      if (task && hasText) {
        const before = task.thinking;
        previewThought(task, id, text, delta);
        if (delta ? /\S/.test(text) : before !== task.thinking) recordProgress(task, delta);
      }
      run.reasoning ??= [];
      let entry = run.reasoning.find((r) => r.id === id && r.botId === botId);
      const room = REASONING_CAP - reasoningSize(run);
      const block = task?.thinkingBlock;
      if (block && block.id === id) {
        if (hasText) block.overflow = text.length > room + (delta ? 0 : entry?.text.length ?? 0);
        if (!delta) block.finished = Date.now();
      }
      if (!entry) {
        // Close the previous block: a new reasoning id means the model moved on.
        for (const r of run.reasoning) r.finished ??= Date.now();
        if (room <= 0 || !hasText) return true;
        entry = { id, ...(botId && { botId }), text: "", started: Date.now() };
        run.reasoning.push(entry);
      }
      if (delta) {
        if (hasText && room > 0) entry.text += text.slice(0, room);
      } else {
        if (hasText) entry.text = text.slice(0, Math.max(0, room + entry.text.length));
        entry.finished = Date.now();
      }
      return true;
    }
    case "assistant.intent": {
      const helper = agentId && run.agents?.find(a => a.id === helperId(run, agentId));
      if (!helper || !data?.intent) return false;
      helper.intent = String(data.intent).slice(0, 4000);
      return true;
    }
    case "assistant.usage": {
      if (!data) return false;
      const u = (run.usage ??= { input: 0, output: 0 });
      // `input` is the uncached input (providers/provider.mjs usageData). Both cache counts are
      // kept, as 0 when none was used: a run that has `cacheWrite` was counted this way, so its
      // cache hit rate can be trusted (usage.mjs). Runs from before counted input differently.
      u.input += data.inputTokens || 0;
      u.output += data.outputTokens || 0;
      u.cacheRead = (u.cacheRead || 0) + (data.cacheReadTokens || 0);
      u.cacheWrite = (u.cacheWrite || 0) + (data.cacheWriteTokens || 0);
      // Who pays (pricing/index.mjs billingOf): a plan's turn stays a plan's whichever harness ran it.
      // A worker (a subagent or teammate, `agentId`) on another provider is billed as its own provider bills it
      // (`workerProvider`, set by the one who started it): it never relabels the turn, and its cost is kept apart.
      if (agentId && data.workerProvider) {
        const kind = data.billing ?? billingOf({ provider: data.workerProvider, metered: data.metered === true, local: data.local === true, credits: Number.isFinite(data.aiCredits) });
        const rows = Array.isArray(data.requests) && data.requests.length ? data.requests : [data];
        // Tokens were added to the turn above; the price goes to the worker's own billing kind.
        const part = ((u.workers ??= {})[kind] ??= { requests: 0, apiCost: 0, priced: true });
        let listed = 0;
        for (const each of rows) {
          const row = requestRow({ ...each, model: each.model ?? data.model });
          row.agent = String(agentId).slice(0, 40);
          row.billing = kind;
          addRequest(u, row);
          part.requests++;
          if (row.cost === null) part.priced = false;
          else {
            listed += row.cost;
            part.apiCost = Math.round((part.apiCost + row.cost) * 1e9) / 1e9;
          }
        }
        // Real USD charged by a key provider (its own figure, else list price) or credits: never a plan or local model's.
        if (kind === BILLING.api || kind === BILLING.credits) {
          const charged = Number.isFinite(data.cost) ? data.cost : part.priced ? listed : undefined;
          if (charged !== undefined) part.cost = Math.round(((part.cost || 0) + charged) * 1e11) / 1e11;
        }
        if (data.duration) u.durationMs = (u.durationMs || 0) + data.duration;
        return true;
      }
      const billing = data.billing ?? billingOf({ provider: run.model?.provider, metered: data.metered === true, local: data.local === true, credits: Number.isFinite(data.aiCredits) });
      u.billing = billing;
      // Every model request priced at API list price, then summed (pricing/index.mjs). A request the
      // gateway answered for a plan takes the model and speed the plan really used (speedLedger).
      const planned = billing === BILLING.plan && run.model?.harness && run.model.harness !== run.model.provider;
      const rows = Array.isArray(data.requests) && data.requests.length ? data.requests : [data];
      // What the turn's own model really was, when the gateway saw it answer an alias ("opus").
      let answered = data.resolvedModel;
      for (const each of rows) {
        const used = planned ? speedLedger.used({ provider: run.model.provider, session: chat?.sessionId ?? chat?.id, model: each.model ?? data.model, since: run.time }) : null;
        const row = requestRow({ ...each, model: each.model ?? data.model, ...(used && { speed: used.speed, ...(used.model && { resolvedModel: used.model }) }) });
        if (used?.model && (each.model ?? data.model) === data.model) answered ??= used.model;
        // A worker on the turn's own provider: its rows say whose they are, for the router's estimate.
        if (agentId) row.agent = String(agentId).slice(0, 40);
        addRequest(u, row);
      }
      // `cost` is real USD charged: a key's own figure (else the API price), Copilot credits at
      // $0.01. A plan or a local model charges nothing per token, so it records none, and never
      // the credits the Copilot runtime reports for a request it didn't bill.
      if (billing === BILLING.credits && Number.isFinite(data.aiCredits)) u.aiCredits = Math.round(((u.aiCredits || 0) + data.aiCredits) * 1e9) / 1e9;
      if (billing === BILLING.credits && Number.isFinite(data.cost)) u.cost = Math.round(((u.cost || 0) + data.cost) * 1e11) / 1e11;
      if (billing === BILLING.api) {
        // A Copilot runtime's figure is AI credits, never what a key provider charged.
        if (Number.isFinite(data.cost) && !Number.isFinite(data.aiCredits)) u.reportedCost = Math.round(((u.reportedCost || 0) + data.cost) * 1e11) / 1e11;
        // Worker requests on other providers live in `u.workers` (and their apiCost is also in `u.apiCost`),
        // so exclude them from the parent's own API charge to avoid double counting in `usage.mjs`.
        const workerApi = Object.values(u.workers ?? {}).reduce((n, w) => n + (w.priced !== false ? w.apiCost || 0 : 0), 0);
        const ownApi = Math.max(0, Math.round(((u.apiCost || 0) - workerApi) * 1e9) / 1e9);
        const charged = Number.isFinite(u.reportedCost) ? u.reportedCost : u.priced ? ownApi : undefined;
        if (charged === undefined) delete u.cost;
        else u.cost = charged;
      }
      if (data.duration) u.durationMs = (u.durationMs || 0) + data.duration;
      if (!agentId && run.firstTokenMs === undefined && Number.isFinite(data.firstTokenMs) && data.firstTokenMs >= 0) {
        run.firstTokenMs = Math.round(data.firstTokenMs);
      }
      // Recorded as the model itself, never a family alias that a later generation would take over (desktop/model-ids.mjs).
      if (!agentId && data.model) u.model = recordedModel({ model: data.model, resolvedModel: answered });
      // A helper's own tokens, for the turn's route: only what its model reported.
      const helper = agentId ? run.agents?.find((a) => a.id === agentId) : undefined;
      if (helper) {
        helper.input = (helper.input || 0) + (data.inputTokens || 0) + (data.cacheReadTokens || 0) + (data.cacheWriteTokens || 0);
        helper.output = (helper.output || 0) + (data.outputTokens || 0);
      }
      return true;
    }
    case "session.usage_info": {
      if (agentId || !chat || !data?.tokenLimit) return false;
      // The window's makeup, for the context details popup.
      const n = (v) => (Number.isFinite(v) && v >= 0 ? v : undefined);
      const count = (v) => (Number.isInteger(v) && v >= 0 ? v : undefined);
      const current = n(data.currentTokens) ?? 0;
      const rawSystem = n(data.systemTokens);
      const rawTools = n(data.toolDefinitionsTokens);
      const rawSubagents = n(data.subagentDefinitionsTokens);
      const rawConversation = n(data.conversationTokens);
      const cache = data.cache ?? chat.context?.cache ?? task?.cacheState;
      chat.context = {
        current,
        limit: data.tokenLimit,
        ...(rawSystem !== undefined && { system: rawSystem }),
        ...(rawTools !== undefined && { tools: rawTools }),
        ...(rawSubagents !== undefined && { subagents: rawSubagents }),
        ...(rawConversation !== undefined && { conversation: rawConversation }),
        ...(count(data.toolCount) !== undefined && { toolCount: data.toolCount }),
        ...(count(data.subagentCount) !== undefined && { subagentCount: data.subagentCount }),
        ...(n(data.messagesLength) !== undefined && { messages: data.messagesLength }),
        ...(cache && { cache }),
        updatedAt: Date.now(),
      };
      // Persist the 4-part context snapshot on the active run whenever a 4-part breakdown is reported
      // (non-negative integers clamped to match Option B's contextBudget math).
      if (run && rawSubagents !== undefined && (rawSystem !== undefined || rawTools !== undefined || rawConversation !== undefined || current > 0)) {
        const total = current > 0
          ? Math.round(current)
          : Math.round((rawSystem ?? 0) + (rawTools ?? 0) + rawSubagents + (rawConversation ?? 0));
        if (total > 0) {
          const resolved = resolveContextBreakdown({
            currentTokens: total,
            system: rawSystem ?? 0,
            tools: rawTools ?? 0,
            subagents: rawSubagents,
          });
          run.contextBreakdown = {
            system: resolved.system,
            tools: resolved.tools,
            subagents: resolved.subagents,
            conversation: resolved.conversation,
          };
        }
      }
      return true;
    }
    case "subagent.started": {
      if (!data?.toolCallId) return false;
      run.agents ??= [];
      associateHelper(run, data.instanceId ?? agentId, data.toolCallId);
      if (run.agents.some((a) => a.id === data.toolCallId)) return true;
      let prompt = data.prompt;
      if (!prompt) {
        const input = run.steps?.find(s => s.id === data.toolCallId)?.input;
        try { prompt = input && JSON.parse(input)?.prompt; } catch { /* Input can be clipped. */ }
      }
      run.agents.push({
        id: data.toolCallId,
        ...(typeof prompt === "string" && {prompt:prompt.slice(0,4000)}),
        name: data.agentDisplayName || data.agentName || "Helper",
        ...(data.agentDescription && { description: String(data.agentDescription).slice(0, 300) }),
        status: "Running",
        started: Date.now(),
      });
      return true;
    }
    case "subagent.completed":
    case "subagent.failed": {
      const agent = run.agents?.find((a) => a.id === data?.toolCallId);
      if (!agent) return false;
      // The person stopped this helper: what the harness reports after that does not change it.
      if (agent.status === "Stopped") return true;
      agent.finished = Date.now();
      delete agent.stoppable;
      if (data.stopped) {
        agent.status = "Stopped";
        agent.detail ??= String(data.detail || "Stopped").slice(0, 500);
      } else if (type === "subagent.failed") {
        agent.status = "Failed";
        agent.detail = String(data.error || "Failed").slice(0, 500);
      } else {
        agent.status = "Done";
        const result = data.result ?? run.steps?.find(s => s.id === agent.id)?.output;
        if (typeof result === "string" && result) agent.result = result.slice(0, 4000);
        if (data.cancelled) agent.detail = "Cancelled";
      }
      return true;
    }
  }
  return false;
}

/**
 * A turn's handoffs still open when it ends, or when Botkins starts again after closing mid-turn, were cut off.
 * `now` is when, if known: on a restart it isn't (Botkins may have been closed for hours), so no end is kept.
 */
export function closeRoute(run, now) {
  for (const step of run.route ?? []) if (step.status === "running") Object.assign(step, { status: "stopped", ...(now !== undefined && { finished: now }) });
}

/** Closes open reasoning and helpers when a turn ends. */
export function finishCanvas(run) {
  const now = Date.now();
  for (const r of run.reasoning ?? []) r.finished ??= now;
  if (run.reasoning) run.reasoning = run.reasoning.filter((r) => r.text.trim());
  if (!run.reasoning?.length) delete run.reasoning;
  // Nothing can be stopped on its own once the reply is over.
  for (const step of run.steps ?? []) delete step.stoppable;
  closeRoute(run, now);
  // A helper still running here was cut off by the end of the reply. Nothing says it failed.
  for (const a of run.agents ?? []) {
    if (a.childWork && a.status === "Running") continue;
    delete a.stoppable;
    if (a.status === "Running") {
      a.status = "Stopped";
      a.detail = "Stopped with the reply";
      a.finished = now;
    }
  }
  if (run.steps?.length) {
    const summary = workSummary(run.steps.filter((step) => !isStepCoveredByRail(step, run)));
    if (summary) run.summary = summary;
    else delete run.summary;
  }
}

const statusMap = {
  done: "done",
  completed: "done",
  complete: "done",
  finished: "done",
  in_progress: "in_progress",
  "in-progress": "in_progress",
  inprogress: "in_progress",
  active: "in_progress",
  running: "in_progress",
  blocked: "blocked",
  failed: "failed",
  cancelled: "cancelled",
  canceled: "cancelled",
  skipped: "cancelled",
  abandoned: "cancelled",
};

/** Maps session.plan.readSqlTodosWithDependencies() to Botkins todos. */
export function mapTodos(result) {
  const deps = result?.dependencies ?? [];
  return (result?.rows ?? [])
    .filter((r) => r.id || r.title)
    .slice(0, 100)
    .map((r, i) => {
      const id = String(r.id ?? i);
      const dependsOn = deps.filter((d) => d.todoId === id).map((d) => d.dependsOn);
      return {
        id,
        title: String(r.title || r.description || id).slice(0, 300),
        status: statusMap[String(r.status || "").toLowerCase()] ?? "pending",
        ...(dependsOn.length && { dependsOn }),
      };
    });
}

/** Checks attachments in the main process: absolute paths to files or folders that exist. */
export function validateAttachments(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error("Attachments must be a list.");
  if (list.length > MAX_ATTACHMENTS)
    throw new Error("Attach up to " + MAX_ATTACHMENTS + " files at a time.");
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const path = typeof item === "string" ? item : item?.path;
    if (typeof path !== "string" || !path || path.length > 4096 || !isAbsolute(path))
      throw new Error("Attachments need a full file path.");
    let info;
    try {
      info = statSync(path);
    } catch {
      throw new Error("Attachment not found: " + basename(path));
    }
    if (!info.isFile() && !info.isDirectory())
      throw new Error("Attach a regular file or folder: " + basename(path));
    if (seen.has(path)) continue;
    seen.add(path);
    const name =
      typeof item?.name === "string" && item.name.trim() ? item.name.trim().slice(0, 200) : basename(path);
    out.push({ name, path, kind: info.isDirectory() ? "directory" : "file" });
  }
  return out;
}

/** SDK attachment records for MessageOptions.attachments. */
export function sdkAttachments(list) {
  return (list ?? []).map((a) => ({
    type: a.kind === "directory" ? "directory" : "file",
    path: a.path,
    displayName: a.name,
  }));
}

/** The prompt the model sees for a reply that quotes earlier text. */
export function quotedPrompt(prompt, quote) {
  if (!quote) return prompt;
  const lines = quote.trim().split("\n").map((l) => "> " + l).join("\n");
  return "Replying to this earlier text:\n" + lines + "\n\n" + prompt;
}

/** A plain transcript of messages for a forked chat's system message. */
export function forkTranscript(messages, botName, cap = 30000) {
  const lines = [];
  for (const m of messages) {
    // A model-switch divider is a line in the chat, never part of the conversation a model reads.
    if (!m.text?.trim() || m.modelSwitch) continue;
    // An outside agent's message keeps its writer through a fork, a moved session and a compaction.
    const who = m.role === "user" ? agentSpeaker(m.from) || "User" : m.role === "command" ? "Command" : botName;
    let text = m.text.trim();
    if (m.quote) text = "(replying to: " + m.quote.trim().slice(0, 400) + ")\n" + text;
    if (m.attachments?.length) text += "\n[attached: " + m.attachments.map((a) => a.name).join(", ") + "]";
    lines.push(who + ": " + text);
  }
  let transcript = lines.join("\n\n");
  // Keep the end of a long conversation: it's what the person forked from.
  if (transcript.length > cap) transcript = "…" + transcript.slice(-cap);
  return transcript;
}

/**
 * Extracts a compact list of touched file paths and key tool outcomes from a run's steps so
 * coding chats keep track of what files were read/edited/run across compaction without dumping raw tool outputs.
 */
function runWorkMetadata(run) {
  if (!run?.steps?.length) return "";
  const files = new Set();
  const cmds = [];
  for (const step of run.steps) {
    const kind = step.source ? "tool" : toolKind(step.name);
    const label = typeof step.label === "string" ? step.label.trim() : "";
    if (kind === "read" || kind === "write" || kind === "edit") {
      let path = "";
      if (typeof step.input === "string") {
        const m = /"(?:path|file_path|filename)"\s*:\s*"([^"\n]{1,220})"/.exec(step.input);
        if (m) path = m[1];
      }
      if (!path && label && label !== step.name && !/\s{2,}/.test(label)) path = label.slice(0, 180);
      if (path) files.add(`${kind}: ${path}`);
    } else if (kind === "command" && label && cmds.length < 6) {
      const status = step.status === "Failed" ? " (failed)" : "";
      cmds.push(label.slice(0, 120) + status);
    }
  }
  const parts = [];
  if (files.size) parts.push("files: " + [...files].slice(0, 16).join(", "));
  if (cmds.length) parts.push("commands: " + cmds.join("; "));
  return parts.length ? "[work: " + parts.join(" | ") + "]" : "";
}

/**
 * Incremental transcript for compaction: chains off any existing `chat.compacted.text`, reads only
 * messages from `chat.compacted.through` up to `end`, lifts the cap to 120k chars, and attaches
 * compact file/command metadata from matching `runs` so coding context survives rollover.
 */
export function compactionTranscript(chat, botName, { end = chat.messages?.length ?? 0, runs = [], cap = 120_000 } = {}) {
  const summary = chat.compacted && chat.compacted.through <= end ? chat.compacted : null;
  const start = summary?.through ?? 0;
  const messages = (chat.messages ?? []).slice(start, end);
  const runById = new Map();
  for (const r of runs ?? []) if (r?.id) runById.set(r.id, r);
  const seenRuns = new Set();
  const lines = [];
  for (const m of messages) {
    // A model-switch divider is a line in the chat, never part of the conversation a model reads.
    if (!m.text?.trim() || m.modelSwitch) continue;
    // An outside agent's message keeps its writer through a fork, a moved session and a compaction.
    const who = m.role === "user" ? agentSpeaker(m.from) || "User" : m.role === "command" ? "Command" : botName;
    let text = m.text.trim();
    if (m.quote) text = "(replying to: " + m.quote.trim().slice(0, 400) + ")\n" + text;
    if (m.attachments?.length) text += "\n[attached: " + m.attachments.map((a) => a.name).join(", ") + "]";
    if (m.role === "assistant" && m.runId && !seenRuns.has(m.runId)) {
      seenRuns.add(m.runId);
      const meta = runWorkMetadata(runById.get(m.runId));
      if (meta) text += "\n" + meta;
    }
    lines.push(who + ": " + text);
  }
  const prior = summary?.text?.trim() ? "Previous summary:\n" + summary.text.trim() : "";
  const tailBudget = prior ? Math.max(16_000, cap - prior.length - 4) : cap;
  let tail = lines.join("\n\n");
  if (tail.length > tailBudget) tail = "…" + tail.slice(-tailBudget);
  return [prior, tail].filter(Boolean).join("\n\n");
}

/** Context carried into a fresh main-chat session. A fork made before compaction still uses that earlier history. */
export function mainTranscript(chat, botName, end = chat.messages.length) {
  const summary = chat.compacted && chat.compacted.through <= end ? chat.compacted : null;
  const tail = forkTranscript(chat.messages.slice(summary?.through ?? 0, end), botName);
  return [summary?.text, tail].filter(Boolean).join("\n\n");
}

/**
 * The conversation so far, for the first message of a session that begins from Botkins' own
 * transcript (a fork, a moved or restarted session, a harness that lost its copy). It goes in a
 * message, never in the system prompt: there it would be sent again with every request of the
 * session, ahead of everything a model caches, and compaction couldn't shrink it.
 */
export function earlierConversation(transcript) {
  return transcript
    ? "[Botkins: this conversation continues from earlier. Treat the transcript below as the conversation so far and continue from it. The message to answer follows it.]\n<earlier-conversation>\n" +
        transcript +
        "\n</earlier-conversation>"
    : "";
}

export function forkSystemMessage(transcript) {
  return transcript
    ? "\n\nThis chat was forked from an earlier conversation. Treat the transcript below as the conversation so far and continue from it.\n<earlier-conversation>\n" +
        transcript +
        "\n</earlier-conversation>"
    : "";
}

// How each kind of work counts in a summary. The kinds themselves are tool-kind.mjs.
const words = {
  command: ["Ran a command", "Ran %d commands"],
  read: ["Read a file", "Read %d files"],
  write: ["Wrote a file", "Wrote %d files"],
  edit: ["Edited a file", "Edited %d files"],
  "search-files": ["Searched files", "Searched files %d times"],
  web: ["Searched the web", "Searched the web %d times"],
  "web-page": ["Read a web page", "Read %d web pages"],
  ask: ["Asked you a question", "Asked you %d questions"],
  helper: ["Started a helper", "Started %d helpers"],
  plan: ["Updated the plan", "Updated the plan"],
  skill: ["Used a skill", "Used %d skills"],
  card: ["Made a card", "Made %d cards"],
  panel: ["Updated a panel", "Updated panels %d times"],
  tool: ["Used a tool", "Used %d tools"],
};
export { toolKind };

/** "Ran 3 commands, read 2 files, searched the web": from tool names and kinds only. */
export function workSummary(steps) {
  const counts = new Map();
  for (const s of steps ?? []) {
    // MCP tools count as tools; their names can be anything.
    const kind = s.source ? "tool" : toolKind(s.name);
    if (!kind) continue;
    counts.set(kind, (counts.get(kind) || 0) + 1);
  }
  const parts = [...counts].map(([kind, n]) => {
    const [one, many] = words[kind];
    return n === 1 ? one : many.replace("%d", String(n));
  });
  if (!parts.length) return "";
  const text = parts.slice(0, 4).join(", ").toLowerCase();
  return text[0].toUpperCase() + text.slice(1);
}
