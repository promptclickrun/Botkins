// Host-level subagents: any bot on any harness (Botkins, Pi, Copilot, Claude, Codex, OpenCode) can
// spawn focused child runs through Botkins' own provider/gateway pipeline.
//
// Why host-level:
// - Children open through `workspace.openSession` (so every Botkins provider, gateway connection,
//   MCP server, and permission rule works identically across harnesses).
// - Progress, tool steps, usage, and completion flow straight into `run.agents` and `run.steps`
//   (via `recordCanvas` / `recordActivity`), so Desktop and Mobile Activity Island show live
//   child status and drill-down steps without any harness-specific plugin.
// - Children run in ephemeral, isolated sessions (`temporary: true`, `helper: true`, `subagent: true`)
//   with no recursion. The chat owns the worker and wakes the parent for uncollected results.
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { defineTool } from "./providers/provider.mjs";
import { recordActivity } from "./activity.mjs";
import { recordCanvas } from "./canvas.mjs";
import { bounded, listenChild, recordChildReasoning, turnLive } from "./child-work.mjs";
import { DEFAULT_HARNESS_ENGINE, validateSelection } from "./preferences.mjs";
import { canonicalModelId } from "./model-ids.mjs";
import { ROUTER_PATTERNS } from "./router.mjs";
import { senderKey } from "./keep-moving.mjs";
import { checkRules, resolveDelegation, scopedRules, workTypeField } from './orchestration.mjs';
import { confirmDelegation, overrideParameter, workTypeParameter } from './orchestration-tools.mjs';

/** What a subagent_run child is called to a plugin hook (`agentType`, `agentName`); a Copilot `task` child says its agent type. */
export const SUBAGENT_TYPE = "botkins-subagent";
// Guards against a runaway reply only, not a throttle: a bot can fan work out widely, and launch again next reply.
export const MAX_SUBAGENTS = 64;
export const MAX_PARALLEL = 32;
/**
 * Says that setModel takes the scope "subagents": the Default subagents model
 * (`settings.subagentModel`), which a subagent runs on when its caller names no model.
 */
export const SUBAGENT_MODELS = "subagent-models-v1";
const TASK_MAX = 16000;
const RESULT_MAX = 32000;
const LABEL_MAX = 80;
// A worker's own chat ("worker-message-v1"): how much of a person's message and of what the worker says between steps is kept, and how many.
const MESSAGE_MAX = 4000;
const INTERIM_MAX = 2000;
const MESSAGES_KEPT = 30;
// "provider/model", the model part as the model itself rather than a family alias ("claude/claude-opus-5-5", desktop/model-ids.mjs).
const modelName = (model) => (model?.model ? (model.provider ? model.provider + "/" : "") + canonicalModelId(model.model) : undefined);
const idsSchema = { type: "array", items: { type: "string" }, description: "Select these subagent IDs instead of one id." };
/** Refuses a field the tool doesn't take, and names the ones it does, so a model can call again correctly. */
function only(tool, args, fields) {
  const extra = Object.keys(args ?? {}).filter((key) => !fields.includes(key));
  if (extra.length) throw new Error(`${tool} doesn't take ${extra.join(", ")}. It accepts: ${fields.join(", ")}.`);
}
function select(bucket, id, ids) {
  if (typeof ids === "string") ids = [ids];
  if (ids === undefined && id === undefined) return [...(bucket?.values() ?? [])];
  if (ids !== undefined && (!Array.isArray(ids) || id !== undefined)) throw new Error("Provide one id or an array of ids.");
  return (ids ?? [id]).map((key) => { const rec = bucket?.get(key); if (!rec) throw new Error(`Unknown subagent \"${key}\".`); return rec; });
}

// Accepted steering ends a wait only where a late result still reaches the chat (ChildWork.begin).
// Scoped Inbox asks and host dispatch collect their children inside the turn.
const lateDelivery = (chat, run) => !!chat && !chat.hostDispatch && !run?.inbox;

const cleanLine = (value, max) =>
  typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";

const optionalText = (value, max = 2000) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);

/** Resolves an optional model override string (e.g. "gemini-4-neon" or "copilot/gemini-4-neon") against Botkins' catalog. */
async function resolveSubagentModel(ws, spec, effort) {
  if (spec === undefined || spec === null || spec === "") return undefined;
  const raw = typeof spec === "string" ? spec.trim() : "";
  if (!raw) return undefined;
  const catalog = await ws.models();
  const available = catalog.filter((m) => m.available !== false);
  const lower = raw.toLowerCase();
  const match =
    available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower) ??
    available.find((m) => (m.source ? `${m.source}/${m.id}`.toLowerCase() === lower : false)) ??
    available.find((m) => m.id.toLowerCase() === lower) ??
    available.find((m) => m.name?.toLowerCase() === lower);
  // "router" (or "Botkins Router"): a pool model, as a routed chat would run it (desktop/router.mjs).
  if (match?.provider === "botkins-router") return ws.router?.resolve({ ...match, model: "router", provider: "botkins-router" }) ?? undefined;
  if (!match) {
    const sample = available
      .slice(0, 12)
      .map((m) => `${m.provider}/${m.id}`)
      .join(", ");
    throw new Error(`Unknown subagent model "${raw}". Available models include: ${sample || "none"}.`);
  }
  return validateSelection(catalog, { provider: match.provider, model: match.id, ...(match.source && { source: match.source }), ...(effort && { reasoningEffort: effort }) });
}

/**
 * A selection with this reasoning effort, when its model offers it. A model that doesn't fails here, so a turn never
 * says it ran at an effort it didn't. The router's virtual model is resolved first.
 */
async function withEffort(ws, selection, effort) {
  const real = selection?.provider === "botkins-router" ? ws.router?.resolve(selection) : selection;
  if (!real?.model) throw new Error("Name a model to set reasoning_effort on.");
  return validateSelection(await ws.models(), { provider: real.provider, model: real.model, ...(real.source && { source: real.source }), reasoningEffort: effort });}

/** Resolves an optional working folder override, ensuring it exists and is a directory. */
function resolveSubagentFolder(ws, chat, cwd) {
  if (cwd === undefined || cwd === null || cwd === "") return undefined;
  if (typeof cwd !== "string" || !cwd.trim()) throw new Error("cwd must be a non-empty folder path.");
  const base = ws.projects.folderFor(chat) ?? chat.folder;
  const target = isAbsolute(cwd.trim()) ? cwd.trim() : base ? resolve(base, cwd.trim()) : resolve(cwd.trim());
  if (!existsSync(target)) throw new Error(`Subagent folder does not exist: ${target}`);
  if (!statSync(target).isDirectory()) throw new Error(`Subagent cwd is not a folder: ${target}`);
  return target;
}

// One-shot requests have no later turn. Jobs that publish or settle on the parent's
// reply need the result inline by default. An explicit async choice still wins.
function backgroundByDefault(chat, run) {
  return !(chat?.hostDispatch || chat?.temporary || run?.inbox || run?.taskId || run?.chatTaskId ||
    run?.workflowRunId || run?.scheduleId != null || run?.goalRevision || (chat?.thread && !chat.thread.reportedAt));
}

// A chat can alternate between a person and a job. Keep its cached instructions
// and tool schema stable. Only the handler resolves an omitted async flag.
function launchGuidance(chat) {
  if (chat?.hostDispatch || chat?.temporary)
    return "This request has no follow-up turn. Workers return results inline by default. Collect results before replying.";
  return "In interactive chats, workers run in the background by default and return IDs immediately. Use async: false for an inline result. Each uncollected result wakes you here. Do independent work without polling, then verify the result before reporting completion. One-shot requests and jobs that finish with your reply default to inline results.";
}

export class Subagents {
  constructor(ws) {
    this.ws = ws;
    // Live subagent handles per parent run ID: Map<runId, Map<subagentId, Record>>
    this.runs = new Map();
  }

  /** The Default subagents model when it is set and still offered, else undefined (the parent chat's model). */
  async defaultModel() {
    let chosen = this.ws.state.settings.subagentModel;
    if (!chosen?.model) return undefined;
    // A Botkins Router default runs on a pool model (desktop/router.mjs).
    if (chosen.provider === "botkins-router") chosen = this.ws.router?.resolve(chosen) ?? null;
    if (!chosen?.model) return undefined;
    try {
      return validateSelection(await this.ws.models(), chosen);
    } catch {
      // A default whose provider was switched off since: the parent's model, as with none set.
      return undefined;
    }
  }

  /** Prompt guidance shown to top-level turns when host subagents are available. */
  brief(chat, run) {
    // A panel's chat never has the subagent tools; another chat has them on every turn (tools below).
    if (chat?.helper || chat?.subagent || chat?.panelId || run?.panelId) return "";
    return (
      "\n\n## Subagents\n" +
      "subagent_run hands a focused task to an isolated worker (`tasks` runs up to " + MAX_PARALLEL + " in parallel). " +
      (this.ws.state.settings.subagentModel?.model
        ? "It runs on the default subagents model (" + modelName(this.ws.state.settings.subagentModel) + ") unless you pass `model`: any model of any provider switched on here (\"provider/model\" or the model's name). "
        : "It runs on your model unless you pass `model`: any model of any provider switched on here (\"provider/model\" or the model's name). Give simple or bulk work a cheaper, faster model. ") +
      launchGuidance(chat) + " Prefer these over your harness's own subagent tools."
    );
  }

  /**
   * Instructions appended inside a child subagent session. They are the same for every child of a
   * bot, so children started side by side share the start of their requests, which a model caches
   * once for all of them. What differs between children is in the task they are sent (childTask).
   */
  childInstructions(parentBot) {
    return (
      `\n\nYou are an isolated Botkins subagent launched by ${parentBot.name} (${parentBot.role}). ` +
      "Complete the assigned task directly and return a concise, factual result for the parent agent. " +
      "Follow the mode, expected output and constraints given with your task. " +
      "You cannot ask the user questions directly or spawn further subagents; report any missing facts or blockers clearly in your reply."
    );
  }

  /** A child's first message: its name, mode, expected output and constraints, then the task. */
  childTask({ label, readonly, expecting, constraints, body, profile }) {
    const lines = [
      `Subagent: ${label || "Subagent"}.`,
      // A plugin supplies task context, never system instructions or a new approval mode.
      profile ? `Plugin profile (${profile.name}):\n${profile.body}\n` : "",
      readonly ? "Read-only mode: inspect and report only; do not modify files, run mutating commands, or perform external writes." : "",
      expecting ? `Expected output: ${expecting}.` : "",
      constraints ? `Constraints: ${constraints}.` : "",
    ].filter(Boolean);
    return lines.join("\n") + "\n\nTask:\n" + body;
  }

  /** Tool definitions exposed to a parent turn via Botkins' MCP bridge. */
  tools(bot, chat, run, task) {
    if (chat?.helper || chat?.subagent || run?.panelId) return [];
    const profiles = [...(task?.pluginAgents?.values() ?? [])];
    const profileField = profiles.length ? { profile: {
      type: "string",
      enum: profiles.map(p => p.name),
      description: "Optional plugin profile. A task's profile overrides the batch default. " + profiles.map(p => `${p.name}: ${p.description}`).join("; ").slice(0, 4000),
    } } : {};
    return [
      defineTool("subagent_run", {
        family: "subagents",
        description:
          "Run one or more isolated Botkins subagents using Botkins' configured providers and models. " +
          "Pass `task` for a single child, or `tasks` (up to " + MAX_PARALLEL + ") to run independent children in parallel. " +
          launchGuidance(chat),
        parameters: {
          type: "object",
          properties: {
            task: { type: "string", description: "Task prompt for a single subagent." },
            work_type: workTypeParameter,
            confirm_override: overrideParameter,
            ...profileField,
            label: { type: "string", description: "Short label shown in Activity (2-5 words)." },
            model: { type: "string", description: "Optional model for this worker, from any provider switched on here (e.g. 'gemini-4-neon' or 'openrouter/qwen/qwen3-coder'). Defaults to the default subagents model when one is set, else the current chat model. Pick a cheaper model for simple work." },
            cwd: { type: "string", description: "Optional working directory for the subagent." },
            readonly: { type: "boolean", description: "When true, instructs the subagent to only inspect/read and make no modifications." },
            reasoning_effort: { type: "string", description: "Optional reasoning effort for this worker's model (e.g. low, medium, high), when the model offers it." },
            pattern: { type: "string", enum: ROUTER_PATTERNS, description: "Only in a Botkins Router chat: single, cascade (a cheaper read-only draft first, then this worker) or critique (a read-only draft and two reviews first). Left out, the router picks." },
            expecting: { type: "string", description: "Expected output shape (e.g. 'one-line summary', 'JSON list')." },
            constraints: { type: "string", description: "Constraints the subagent must respect." },
            async: { type: "boolean", description: "True returns worker IDs immediately. False waits for inline results for up to four minutes. Omit to use the chat or job default." },
            tasks: {
              type: "array",
              description: "Run multiple independent subagents in parallel (max " + MAX_PARALLEL + ").",
              items: {
                type: "object",
                properties: {
                  task: { type: "string", description: "Task prompt for this subagent." },
                  work_type: workTypeParameter,
                  confirm_override: overrideParameter,
                  ...profileField,
                  label: { type: "string", description: "Short label shown in Activity." },
                  model: { type: "string", description: "Optional model override for this subagent." },
                  cwd: { type: "string", description: "Optional working directory for this subagent." },
                  readonly: { type: "boolean", description: "Read-only mode for this subagent." },
                  reasoning_effort: { type: "string", description: "Optional reasoning effort for this subagent's model." },
                  pattern: { type: "string", enum: ROUTER_PATTERNS, description: "Only in a Botkins Router chat: single, cascade or critique for this subagent." },
                  expecting: { type: "string", description: "Expected output shape." },
                  constraints: { type: "string", description: "Constraints for this subagent." },
                },
                required: ["task"],
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
        handler: (args) => this.runTool(chat, bot, run, task, args ?? {}),
      }),
      defineTool("subagent_status", {
        family: "subagents",
        description: "Check subagents started in this turn." + (chat?.hostDispatch ? "" : " A result you do not collect returns to this chat later."),
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Optional subagent ID to inspect; omit to list all subagents in this turn." },
            ids: idsSchema,
          },
          additionalProperties: false,
        },
        handler: (args) => this.statusTool(run, args ?? {}),
      }),
      defineTool("subagent_wait", {
        family: "subagents",
        description: "Wait for subagents started in this turn. " + (chat?.hostDispatch ? "If the wait expires, wait again before replying." : "If the wait expires, they keep working and the results return to this chat."),
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Optional subagent ID to wait for; omit to wait for all active subagents in this turn." },
            ids: idsSchema,
            timeoutSeconds: { type: "number", description: "Wait limit in seconds instead of timeoutMs." },
            timeoutMs: { type: "number", description: "Wait limit in milliseconds (default and max 240000, four minutes)." },
          },
          additionalProperties: false,
        },
        handler: (args) => this.waitTool(run, task, args ?? {}),
      }),
      defineTool("subagent_stop", {
        family: "subagents",
        description: "Abort a running Botkins subagent in this turn.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Subagent ID to stop." },
          },
          required: ["id"],
          additionalProperties: false,
        },
        handler: (args) => this.stopTool(run, args ?? {}),
      }),
    ];
  }

  /** Cleans up live handles after a parent turn finishes. */
  releaseRun(runId) {
    if (!runId) return;
    const map = this.runs.get(runId);
    if (!map) return;
    this.runs.delete(runId);
  }

  _bucket(run) {
    let map = this.runs.get(run.id);
    if (!map) {
      map = new Map();
      this.runs.set(run.id, map);
    }
    return map;
  }

  _assertActive(chat, run, task) {
    if (!run || task.stopped || task.ended || this.ws.closing || !turnLive(this.ws, chat, task)) {
      throw new Error("This turn is no longer active.");
    }
  }

  async runTool(chat, bot, run, task, args) {
    this._assertActive(chat, run, task);
    const isBatch = Array.isArray(args.tasks) && args.tasks.length > 0;
    const specs = isBatch
      ? args.tasks
      : typeof args.task === "string" && args.task.trim()
        ? [args]
        : null;
    if (!specs) throw new Error("Provide `task` (for one subagent) or a non-empty `tasks` array (for parallel subagents).");
    if (specs.length > MAX_PARALLEL) throw new Error(`You can launch at most ${MAX_PARALLEL} parallel subagents in one call.`);

    const bucket = this._bucket(run);
    if (bucket.size + specs.length > MAX_SUBAGENTS) {
      throw new Error(`You can launch at most ${MAX_SUBAGENTS} subagents in one reply (already launched ${bucket.size}).`);
    }

    // Check even a default overridden by every item. A typo must not launch a partial
    // batch or silently fall back to an unrestricted worker.
    const resolveProfile = (name, label) => {
      const profile = typeof name === "string" && task.pluginAgents?.get(name.toLowerCase());
      if (!profile) {
        throw new Error(`${label}: that plugin profile isn't available in this turn.`);
      }
      if (profile.body.length > TASK_MAX) throw new Error(`${label}: the plugin profile is too long.`);
      return profile;
    };
    const defaultProfile = args.profile === undefined ? undefined : resolveProfile(args.profile, isBatch ? "Batch" : "Subagent #1");
    const profiles = specs.map((item, i) => isBatch && item?.profile !== undefined
      ? resolveProfile(item.profile, `Subagent #${i + 1}`) : defaultProfile);
    // Authorizing verifies the installed snapshots. Do it once for the whole batch
    // on each side of async model selection, not once for every task.
    const checkProfiles = () => {
      if (profiles.some(Boolean) && (!task.pluginAuthorized?.() || !this.ws.accessForTurn(chat, task).plugins)) {
        throw new Error("The selected plugin profiles are no longer available.");
      }
    };
    checkProfiles();

    // Validate all specs up front before spawning anything.
    const prepared = [];
    const policy = this.ws.state.settings.orchestrationRules;
    for (let i = 0; i < specs.length; i++) {
      const item = specs[i] ?? {};
      const body = typeof item.task === "string" ? item.task.trim() : "";
      if (!body) throw new Error(`Subagent #${i + 1} is missing a non-empty task.`);
      if (body.length > TASK_MAX) throw new Error(`Keep each subagent task under ${TASK_MAX.toLocaleString("en-US")} characters.`);
      const profile = profiles[i];
      const label = cleanLine(item.label, LABEL_MAX) || profile?.name.slice(0, LABEL_MAX) || (isBatch ? `Subagent ${i + 1}` : "Subagent");
      if (item.pattern !== undefined && !ROUTER_PATTERNS.includes(item.pattern)) throw new Error(`Subagent #${i + 1}: pattern is single, cascade or critique.`);
      // A router draft would run in a separate session without this profile.
      if (profile && item.pattern && item.pattern !== "single") throw new Error(`Subagent #${i + 1}: use a single worker for a plugin profile.`);
      const pattern = profile ? "single" : item.pattern;
      const effort = optionalText(item.reasoning_effort, 20);
      const scope = { role: 'subagent', botId: bot.id, workType: workTypeField(item.work_type ?? args.work_type) };
      const governed = scopedRules(this.ws, scope).length > 0;
      const exception = item.confirm_override === true;
      // Defer effort validation until the target of an owner preference is known.
      const named = await resolveSubagentModel(this.ws, item.model, governed && !exception ? undefined : effort);
      const ownerDefault = named ? undefined : await this.defaultModel();
      let modelOverride = named ?? ownerDefault;
      // The Botkins Router: the job's policy picks this child's model, effort and pattern (desktop/router.mjs).
      const plan = await this.ws.router?.planDispatch(run, {
        kind: "subagent",
        body,
        attachments: task.attachments,
        explicit: { ...(named && { selection: named }), ...(effort && { effort }), ...(pattern && { pattern }) },
      });
      if (plan?.selection && !named) modelOverride = plan.selection;
      // An effort with no model named: the routed, default or parent model must offer it, else say so (never claim it ran).
      if (effort && !named && !governed) modelOverride = await withEffort(this.ws, modelOverride ?? this.ws.effectiveModel(chat), effort);
      let orchestration;
      if (governed || exception) {
        const human = exception && await confirmDelegation(this.ws, chat, run, task, named, `Subagent: ${label}\n${body}`);
        const resolved = await resolveDelegation(this.ws, { ...scope, plan, selection: modelOverride ?? this.ws.effectiveModel(chat),
          requestedEffort: effort, human, attachments: task.attachments, source: named ? 'agent' : plan ? 'router' : 'default' });
        modelOverride = resolved.selection;
        orchestration = resolved.trace;
      }
      if (plan) plan.trace.workType = scope.workType;
      if (profile) modelOverride ??= this.ws.effectiveModel(chat);
      if (!plan && item.pattern && item.pattern !== "single") throw new Error(`Subagent #${i + 1}: pattern needs a Botkins Router chat. Leave it out here.`);
      const folderOverride = resolveSubagentFolder(this.ws, chat, item.cwd);
      prepared.push({
        policy,
        plan,
        orchestration,
        body,
        profile,
        label,
        modelOverride,
        folderOverride,
        readonly: item.readonly === true,
        expecting: optionalText(item.expecting),
        constraints: optionalText(item.constraints),
      });
    }

    this._assertActive(chat, run, task);
    checkProfiles();
    // Check the selected routes together, before launching even the first worker.
    // Workspace checks again when opening each child's session.
    for (const [i, spec] of prepared.entries()) {
      if (!spec.profile) continue;
      const runner = this.ws.harness.runner(spec.modelOverride);
      if (runner?.id !== "botkins" || runner.engineFor?.() !== DEFAULT_HARNESS_ENGINE) {
        throw new Error(`Subagent #${i + 1}: choose a model that runs on the Botkins harness for this plugin profile.`);
      }
    }
    const handles = prepared.map((spec) => this._spawn(chat, bot, run, task, bucket, spec));
    // A routed child that runs Cascade or Critique: its read-only pre-work then the child (see _spawn's `plan`).

    if (args.async === true || (args.async == null && backgroundByDefault(chat, run))) {
      const launched = handles.map((h) => ({ id: h.id, label: h.label, status: h.status, ...(h.model && { model: h.model }) }));
      return JSON.stringify(isBatch ? { async: true, subagents: launched } : { async: true, ...launched[0] });
    }

    await bounded(Promise.all(handles.map((h) => h.promise)), this.ws.childWork.waitMs, () => null, lateDelivery(chat, run) ? task : undefined);
    const results = handles.map((h) => this.report(run, h));
    return JSON.stringify(isBatch ? { results } : results[0]);
  }

  /**
   * One bounded worker of the Botkins Router (desktop/router.mjs): a child on `spec.modelOverride` with `spec.body` as
   * its whole context, shown in Activity like any subagent, waited for within the child-work limit (or `spec.waitMs`
   * when given). Resolves its summary ({ status, reply?, error? }); never throws for a failed child.
   */
  async runWorker(chat, bot, run, task, spec) {
    this._assertActive(chat, run, task);
    const handle = this._spawn(chat, bot, run, task, this._bucket(run), {
      body: String(spec.body ?? "").slice(0, TASK_MAX),
      label: cleanLine(spec.label, LABEL_MAX) || "Router worker",
      modelOverride: spec.modelOverride,
      policy: spec.policy,
      orchestration: spec.orchestration,
      readonly: spec.readonly === true,
      enforceReadonly: spec.readonly === true,
      routerWorker: spec.routerWorker === true,
      ...(spec.parentAgentId && { parentAgentId: spec.parentAgentId }),
      ...(typeof spec.folder === "string" && spec.folder && { folderOverride: spec.folder }),
      expecting: optionalText(spec.expecting),
      constraints: optionalText(spec.constraints),
    });
    // The parent's Stop (and a forced end) stops this worker with it: it is part of the parent's turn.
    const link = { abort: () => (this.ws.childWork.stop(chat.id, handle.id), handle.abort()) };
    (task.helpers ??= new Set()).add(link);
    // A router leg's policy budget (spec.exactWait) is its limit; any other worker waits at least the child-work limit.
    const limitMs = spec.exactWait && Number(spec.waitMs) > 0 ? Number(spec.waitMs) : Math.max(this.ws.childWork.waitMs, Number(spec.waitMs) || 0);
    try {
      await bounded(handle.promise, limitMs, () => null);
    } finally {
      task.helpers.delete(link);
    }
    const summary = this._summary(handle);
    // The router uses the result itself in this turn: it is never delivered to the chat again.
    if (handle.status !== "Running") this.ws.childWork.acknowledge(chat, handle.id, true);
    else {
      // Past the limit: stopped, so its late result never starts a turn of its own.
      this.ws.childWork.stop(chat.id, handle.id);
      await handle.abort();
    }
    return summary;
  }

  /**
   * A person's message to a subagent ("worker-message-v1"). While it works the message steers it,
   * when its harness can take one mid-turn and the person is the one it works for; otherwise it
   * waits and continues the worker once this turn ends. A finished worker is continued at once: a
   * new session reads its saved conversation, and its new answer goes back to the parent chat.
   */
  message(chatId, id, text, { author } = {}) {
    const chat = this.ws.chat(String(chatId));
    const said = typeof text === "string" ? text : "";
    if (!said.trim()) throw new Error("Write a message first.");
    if (said.length > TASK_MAX) throw new Error(`Keep a message under ${TASK_MAX.toLocaleString("en-US")} characters.`);
    const run = this.ws.state.runs.find((entry) => entry.chatId === chat.id && (!chat.main || entry.forkId === chat.activeFork) && entry.agents?.some((agent) => agent.id === id));
    const agent = run?.agents.find((entry) => entry.id === id);
    if (!agent) throw new Error("That subagent is no longer listed.");
    if (!agent.spec || !this.ws.state.bots.some((bot) => bot.id === agent.spec.botId)) throw new Error("This worker can't take messages.");
    this.ws.access.assertChat(chat, this.ws.projects.botsOf(chat));
    const item = { id: randomUUID(), text: said, time: Date.now(), ...(author && { author }) };
    (agent.queued ??= []).push(item);
    this.ws.save();
    const task = this._working(agent.id);
    const delivery = !task ? "follow-up" : task.steer && senderKey(item) === senderKey(task) ? "steer" : "queue";
    this._flush(chat, run, agent);
    this.ws.notify();
    return { delivery };
  }

  /** The live child task of a worker that is still on a turn. */
  _working(id) {
    const live = this.ws.childWork.live.get(id);
    return live && !live.task.ended ? live.task : undefined;
  }

  /** Delivers what people wrote to a worker: into its turn when that can take it, else as its next turn. */
  _flush(chat, run, agent) {
    const task = this._working(agent.id);
    if (!task) return this._resume(chat, run, agent);
    // A live session carries its turn's tools and permissions: only the person it works for steers it (Workspace.flushSteering).
    const next = () => agent.queued?.find((item) => senderKey(item) === senderKey(task));
    if (!task.steer || task.steering || !next()) return;
    task.steering = (async () => {
      for (let item = next(); item && task.steer && !task.stopped && !task.ended; item = next()) {
        const prompt = `[${item.author?.name ?? "The person"} wrote this to you directly while you work. Where it differs from your task, follow it.]\n${item.text}`;
        if (!(await task.steer({ prompt, attachments: [] }).catch(() => false))) break;
        this._take(agent, [item], true);
        this.ws.save();
        this.ws.notify();
      }
    })().finally(() => delete task.steering);
  }

  /** Moves delivered messages into the worker's conversation, after the answer it had given before them. */
  _take(agent, items, steered = false) {
    agent.messages ??= [];
    if (!steered && agent.result) {
      agent.messages.push({ role: "assistant", text: agent.result, time: agent.finished ?? Date.now() });
      delete agent.result;
    }
    for (const item of items) agent.messages.push({ role: "user", text: item.text.slice(0, MESSAGE_MAX), time: Date.now(), ...(steered && { steered: true }), ...(item.author && { author: item.author }) });
    if (agent.messages.length > MESSAGES_KEPT) agent.messages.splice(0, agent.messages.length - MESSAGES_KEPT);
    agent.queued = agent.queued.filter((item) => !items.includes(item));
    if (!agent.queued.length) delete agent.queued;
    delete agent.held;
  }

  /** Continues a worker that is not on a turn with the messages waiting for it, one sender's at a time. */
  _resume(chat, run, agent) {
    const first = agent.queued?.[0];
    const bot = this.ws.state.bots.find((entry) => entry.id === agent.spec?.botId);
    if (!first || !bot || this.ws.closing || !this.ws.state.chats.includes(chat)) return;
    const batch = agent.queued.filter((item) => senderKey(item) === senderKey(first));
    this._take(agent, batch);
    // An answer the parent has not read yet goes to it with the new one, as one result under the worker's id
    // (the oldest unread one: the answer to the parent's own task).
    const unread = chat.childWork?.find((row) => row.id === agent.id && row.result != null);
    const earlier = unread?.earlier ?? unread?.result;
    this.ws.childWork.acknowledge(chat, agent.id, true);
    const lines = agent.messages.slice(0, agent.messages.length - batch.length).map((m) => (m.role === "assistant" ? "You" : m.author?.name ?? "The person") + ": " + m.text).join("\n\n");
    // The person starts this turn, not the parent's: the parent turn's plugins do not hear it start or stop.
    const record = this._spawn(chat, bot, run, { author: first.author, followUp: true, ...(earlier && { earlier }) }, this._bucket(run), {
      resume: {
        id: agent.id,
        prompt:
          `You worked on the task above earlier. ${first.author?.name ?? "The person"} now writes to you directly. ` +
          "Answer them. Your reply also goes back to the parent agent. Your earlier tool results are not kept: read anything you need again.\n\n" +
          (lines ? "Conversation since the task:\n" + (lines.length > 30000 ? "…" + lines.slice(-30000) : lines) + "\n\n" : "") +
          "New message:\n" + batch.map((item) => item.text).join("\n\n"),
      },
      body: agent.prompt ?? "",
      label: agent.name,
      modelOverride: agent.spec.model,
      folderOverride: agent.spec.folder,
      readonly: agent.spec.readonly === true,
      // The person dispatches this turn now, under the delegation rules as they are now.
      policy: this.ws.state.settings.orchestrationRules,
    });
    // Its parent turn ended and let go of its workers' records (`releaseRun`): a follow-up's own goes when the last one ends.
    const done = () => {
      const records = this.runs.get(run.id);
      if (run.status !== "Working" && records && [...records.values()].every((one) => one.status !== "Running")) this.releaseRun(run.id);
    };
    record.promise.then(done, done);
  }

  /** After a restart: messages that were waiting for a worker's turn to end continue it now, unless it was stopped (`held`). */
  recover() {
    for (const run of this.ws.state.runs) {
      for (const agent of run.agents ?? []) {
        const chat = agent.queued?.length && !agent.held && agent.spec && this.ws.state.chats.find((entry) => entry.id === run.chatId);
        if (chat) this._flush(chat, run, agent);
      }
    }
  }

  _spawn(chat, bot, run, task, bucket, spec) {
    // A follow-up continues a saved worker under its own id (`_resume`); anything else starts a new one.
    const again = spec.resume;
    const id = again?.id ?? "sub-" + randomUUID().slice(0, 12);
    const started = Date.now();
    const record = {
      id,
      label: spec.label,
      prompt: spec.body,
      status: "Running",
      started,
      finished: undefined,
      reply: undefined,
      error: undefined,
      model: spec.modelOverride ? modelName(spec.modelOverride) : undefined,
      session: null,
      stoppedByTool: false,
      abort: async () => {
        record.stoppedByTool = true;
        this.ws.agentWork.cancelWaiting(task);
        if (record.session) await record.session.abort().catch(() => {});
      },
      promise: null,
    };
    bucket.set(id, record);

    // Emit subagent.started into the parent run so Desktop + Mobile Activity Island renders it immediately.
    if (!again) recordCanvas(run, chat, task, {
      type: "subagent.started",
      data: {
        toolCallId: id,
        instanceId: id,
        agentName: spec.label,
        agentDisplayName: spec.label,
        agentDescription: spec.readonly ? "Read-only subagent" : "Botkins subagent",
        prompt: this.ws.scrubOutput(spec.body),
      },
    });
    const agent = run.agents.find((a) => a.id === id);
    const effective = spec.modelOverride ?? this.ws.effectiveModel(chat);
    // A group speaker's view is temporary. Save the wake on the real chat and
    // route it back to this speaker, even if the next message names another bot.
    const owner = chat.group && !spec.routerWorker ? this.ws.chat(chat.id) : chat;
    // A person can write to a plain subagent of an ordinary chat turn (`message`). What a follow-up needs to open it
    // again is kept with it. A router worker, a plugin profile's child and a group speaker's child stay read-only.
    const messageable = !spec.profile && !spec.routerWorker && !spec.enforceReadonly && !spec.parentAgentId && owner === chat && !chat.group && !chat.hostDispatch && !run.inbox && !run.panelId && run.scheduleId == null;
    if (again) {
      Object.assign(agent, { status: "Running", started, stoppable: true });
      delete agent.finished;
      delete agent.detail;
    } else Object.assign(agent, {
      childWork: true,
      stoppable: true,
      ...(spec.parentAgentId && { parentAgentId: spec.parentAgentId }),
      model: record.model ?? modelName(effective),
      ...(spec.orchestration && { orchestration: spec.orchestration }),
      ...(effective?.reasoningEffort && { reasoningEffort: effective.reasoningEffort }),
      ...(messageable && { spec: { botId: bot.id, ...(spec.modelOverride && { model: spec.modelOverride }), ...(spec.folderOverride && { folder: spec.folderOverride }), ...(spec.readonly && { readonly: true }) } }),
    });
    task = this.ws.childWork.begin(owner, run, task, id, "Subagent", spec.label, owner !== chat ? bot.id : undefined);
    if (spec.profile) task.pluginProfile = spec.profile;
    // Mark the actual child task before openSession so workspace.policyFor() & sessionTools() enforce read-only
    // tool filtering (both direct tools and deferred tool_call) on real Critique reviewers.
    if (spec.enforceReadonly) task.readOnlyWorker = true;
    this.ws.notify();

    const execute = async () => {
      const over = () => task.stopped || task.ended || record.stoppedByTool;
      const view = {
        id: chat.id,
        sessionId: `${chat.sessionId ?? chat.id}-sub-${id}`,
        botId: bot.id,
        title: `${chat.title || "Chat"} · ${spec.label}`,
        // Whose chat it is: a child works for the same people as its parent (Workspace.turnPeople), never as the owner by default.
        ...(chat.createdBy && { createdBy: chat.createdBy }),
        // A Botkins Router reviewer is held to reads by its approval level, not only told to ("ask" stays "ask").
        approval: spec.enforceReadonly && this.ws.effectiveApproval(chat) !== "ask" ? "read" : chat.approval,
        ...(chat.channel && { channel: chat.channel }),
        messages: [],
        projectId: chat.projectId,
        folder: spec.folderOverride ?? chat.folder,
        ...(chat.hostDispatch && { hostDispatch: true }),
        ...(spec.modelOverride && { model: spec.modelOverride }),
        helper: true,
        subagent: true,
        delegationRules: spec.policy,
        // The child's identity to its own plugin hooks (Workspace childHooks) and to subagentStart/Stop.
        subagentId: id,
        temporary: true,
        established: false,
        extraInstructions: this.childInstructions(bot),
        // A Botkins Router reviewer keeps its own, empty approval memory: nothing the chat said "always allow" to
        // reaches it, and nothing it is allowed outlives it.
        ...(spec.enforceReadonly
          ? { approvals: undefined, readOnlyWorker: true }
          : {
              get approvals() {
                return chat.approvals;
              },
              set approvals(value) {
                chat.approvals = value;
              },
            }),
      };

      let session, off, rootEventId;
      let failed = false;
      try {
        await this.ws.agentWork.acquire(task, spec.routerWorker ? "router" : "helper");
        if (over() || this.ws.closing) throw new Error("Subagent stopped before starting.");
        session = await this.ws.openSession(view, bot, run, task);
        record.session = session;
        (task.helpers ??= new Set()).add(session);
        if (over()) throw new Error("Subagent stopped.");
        const liveModel = await session.currentModel?.().catch(() => null);
        if (liveModel?.reasoningEffort && !agent.reasoningEffort) agent.reasoningEffort = liveModel.reasoningEffort;

        off = listenChild(task, session, (event) => {
          this.ws.artifactEvents.tool(chat, bot.id, run, event);
          if (event.type === "user.message" && !event.agentId && rootEventId == null) rootEventId = event.id;
          if (event.type === "assistant.intent" && !event.agentId) {
            if (recordCanvas(run, chat, task, { ...event, agentId: id })) this.ws.notify();
          } else if (event.type === "assistant.usage") {
            // A worker on another provider is billed as that provider bills it (canvas.mjs), never as the parent.
            const provider = spec.modelOverride?.provider;
            const own = provider && provider !== run.model?.provider ? { ...event, data: { ...event.data, workerProvider: provider } } : event;
            recordCanvas(run, null, null, { ...own, agentId: id });
          } else if ((event.type === "assistant.reasoning_delta" || event.type === "assistant.reasoning") && !event.agentId) {
            if (recordChildReasoning(agent, event, { scrubText: (text) => this.ws.scrubOutput(text) })) this.ws.notify();
          } else if (event.type?.startsWith("tool.")) {
            recordActivity(run, { ...event, agentId: id }, this.ws.notify, { scrubText: (text) => this.ws.scrubOutput(text) });
          } else if (event.type === "assistant.message" && !event.agentId && agent.spec && typeof event.data?.content === "string" && event.data.content.trim()) {
            // What it says between its steps reads as its messages in its own chat. Its answer is `result`, kept once (below).
            const said = { role: "assistant", text: this.ws.scrubOutput(event.data.content.trim()).slice(0, INTERIM_MAX), time: Date.now(), ...(event.data.messageId != null && { messageId: event.data.messageId }) };
            const last = (agent.messages ??= []).at(-1);
            if (last?.role === "assistant" && last.messageId != null && last.messageId === said.messageId) Object.assign(last, said);
            else agent.messages.push(said);
            if (agent.messages.length > MESSAGES_KEPT) agent.messages.splice(0, agent.messages.length - MESSAGES_KEPT);
            this.ws.notify();
          }
        });

        // Router workers cross to a secondary pool provider: keep real author/participants on `task` for local
        // authorization, but send a role-only preamble and scrub the fully assembled prompt before `session.send`.
        const whose = spec.routerWorker
          ? (task.agentOrigin ? "[Helping an external agent, not the owner]" : "[Helping a user request in this chat]")
          : this.ws.speakerLine(chat, run, task, { helping: true });
        // The parent turn's plugins hear the child start, once, before its first message, and what
        // they add goes before that message (a Copilot `task` child: test/subagent-hooks-probe-live.mjs).
        const hook = (name, input) => this._hook(task, chat.id, name, { ...this._identity(record, run), ...input });
        const started = await hook("onSubagentStart", {});
        if (over()) throw new Error("Subagent stopped.");
        const extra = typeof started?.additionalContext === "string" && started.additionalContext.trim() ? started.additionalContext.trim() + "\n\n" : "";
        // A routed child that runs Cascade or Critique: drafters/escalators/revisers can write when this subagent
        // is not readonly, while Critique reviewers stay strictly read-only. Tag nested Router workers with
        // `parentAgentId: id` so the Workers list rolls them into this task's single row instead of showing
        // duplicate rows with the parent stuck on "Starting".
        const prepared = !spec.profile && spec.plan && spec.plan.pattern !== "single" ? await this.ws.router.preWork(chat, bot, run, task, spec.plan, { body: spec.body, attachments: task.attachments, readonly: spec.readonly === true, parentAgentId: id }).catch(() => "") : "";
        if (over()) throw new Error(record.stoppedByTool ? "Subagent stopped." : "Parent turn stopped.");
        const rawPrompt = extra + (whose ? whose + "\n" : "") + this.childTask(spec) + (again ? "\n\n" + again.prompt : prepared);
        if (spec.profile && !task.pluginAuthorized?.()) throw new Error("This plugin profile is no longer available.");
        const prompt = spec.routerWorker ? this.ws.scrubOutput(rawPrompt) : rawPrompt;
        checkRules(this.ws, spec.policy);
        // A harness that takes a message mid-turn hands over its channel: what a person writes to this worker steers it (`_flush`).
        // One that would interrupt the turn to steer keeps the message for the worker's next turn instead.
        const onReady = agent.spec && !session.interruptsForSteering ? (deliver) => {
          task.steer = deliver;
          this._flush(owner, run, agent);
        } : undefined;
        let text;
        try {
          ({ text } = await session.send({ prompt }, undefined, onReady));
        } finally {
          delete task.steer;
          await task.steering;
        }
        if (over()) throw new Error(record.stoppedByTool ? "Subagent stopped." : "Parent turn stopped.");
        if (!text) throw new Error("Subagent returned an empty reply.");
        // subagentStop once, when the child has answered (not when it failed or was stopped). A
        // plugin's answer can only rewrite the reply (modifiedResponse): Botkins' reading of hook
        // output keeps no "block" for this event on any harness (plugin-runtime.mjs parseHookOutput).
        const stopped = await hook("onSubagentStop", { stopReason: "end_turn", stopHookActive: false, response: text });
        if (over()) throw new Error(record.stoppedByTool ? "Subagent stopped." : "Parent turn stopped.");
        if (typeof stopped?.modifiedResponse === "string" && stopped.modifiedResponse) text = stopped.modifiedResponse;

        record.reply = this.ws.scrubOutput(text).slice(0, RESULT_MAX);
        record.status = "Done";
        record.finished = Date.now();
        recordCanvas(run, chat, task, {
          type: "subagent.completed",
          data: { toolCallId: id, result: record.reply },
        });
        // Its answer is its `result`: the same words are not kept a second time as its last message.
        if (agent.messages?.at(-1)?.role === "assistant" && agent.messages.at(-1).text === record.reply.trim().slice(0, INTERIM_MAX)) agent.messages.pop();
        if (agent.messages && !agent.messages.length) delete agent.messages;
        this.ws.notify();
        return this._summary(record);
      } catch (error) {
        if (error?.code === "BOTKINS_SESSION_LOST") {
          let recovered;
          try {
            recovered = await session?.completedReply?.(rootEventId);
          } catch {
            // Preserve original error if recovery fails.
          }
          if (typeof recovered === "string" && recovered.trim()) {
            record.reply = this.ws.scrubOutput(recovered.trim()).slice(0, RESULT_MAX);
            record.status = "Done";
            record.finished = Date.now();
            recordCanvas(run, chat, task, {
              type: "subagent.completed",
              data: { toolCallId: id, result: record.reply },
            });
            this.ws.notify();
            return this._summary(record);
          }
        }
        failed = true;
        if (session) await session.abort().catch(() => {});
        const cancelled = record.stoppedByTool || task.stopped || task.ended;
        record.status = cancelled ? "Stopped" : "Failed";
        record.error = this.ws.scrubOutput(String(error?.message || error || "Failed")).slice(0, 600);
        record.finished = Date.now();
        if (cancelled) {
          recordCanvas(run, chat, task, {
            type: "subagent.completed",
            data: { toolCallId: id, stopped: true },
          });
        } else {
          recordCanvas(run, chat, task, {
            type: "subagent.failed",
            data: { toolCallId: id, error: record.error },
          });
        }
        this.ws.notify();
        return this._summary(record);
      } finally {
        off?.();
        record.session = null;
        if (session) {
          task.helpers?.delete(session);
          await session.close({ discard: true }).catch(() => {});
          if (chat.hostDispatch && session.promptKey) this.ws.sessionPrompts.delete(session.promptKey);
        }
      }
    };

    record.promise = execute().finally(() => this.ws.agentWork.release(task)).then((result) => {
      if (spec.plan) this.ws.router?.settleDispatch(run, spec.plan, id);
      this.ws.childWork.finish(owner, id, result);
      // What people wrote while it could not be steered continues it now. A worker that was stopped stays
      // stopped: what waits for it goes with the next message a person sends it.
      if (agent.queued?.length) {
        if (result?.status === "Stopped") agent.held = true;
        else this._flush(owner, run, agent);
      }
      return result;
    }).catch(error => {
      // Even if cleanup throws, never strand a dispatch waiting for the worker to close.
      if (chat.hostDispatch) this.ws.childWork.finish(chat, id);
      throw error;
    });
    return record;
  }

  /** Who a child is, to a plugin hook: stable for its whole life, and the parent turn it belongs to. */
  _identity(record, run) {
    return { agentId: record.id, agentType: SUBAGENT_TYPE, agentName: SUBAGENT_TYPE, agentDisplayName: record.label, parentAgentId: run?.id, transcriptPath: "" };
  }

  /** One of the parent turn's plugin hooks (Workspace.openSession keeps them on the task), or null. A hook that fails said nothing. */
  async _hook(task, sessionId, name, input) {
    const handler = task?.pluginHooks?.handlers?.[name];
    if (typeof handler !== "function") return null;
    // A plugin switched off, removed, taken from this bot or updated to another revision while the child ran hears nothing more:
    // its handlers check that themselves (hooks.mjs authorizedHooks), so the person's standalone hooks still run.
    try {
      return (await handler({ sessionId, timestamp: new Date(), workingDirectory: "", ...input }, { sessionId })) ?? null;
    } catch {
      return null;
    }
  }

  _summary(rec) {
    return {
      id: rec.id,
      label: rec.label,
      status: rec.status,
      ...(rec.model && { model: rec.model }),
      durationMs: (rec.finished ?? Date.now()) - rec.started,
      ...(rec.reply !== undefined && { reply: rec.reply }),
      ...(rec.error !== undefined && { error: rec.error }),
    };
  }

  report(run, rec) {
    const chat = this.ws.state.chats.find((c) => c.id === run.chatId);
    const parent = chat && this.ws.active.get(chat.id);
    if (rec.status !== "Running" && parent?.run === run && !parent.ended) {
      // Status can return the final result while the child session is still closing.
      this.ws.childWork.received(chat, rec.id, true);
    }
    return { ...this._summary(rec), ...(rec.status === "Running" && { message: chat?.hostDispatch ? "Still running. Use subagent_wait before replying." : "Still running. You'll get the result in this chat when it finishes." }) };
  }

  statusTool(run, args = {}) {
    only("subagent_status", args, ["id", "ids"]);
    const { id, ids } = args;
    const results = select(this.runs.get(run?.id), id, ids).map((rec) => this.report(run, rec));
    return JSON.stringify(id ? results[0] : { subagents: results });
  }

  async waitTool(run, task, args = {}) {
    only("subagent_wait", args, ["id", "ids", "timeoutMs", "timeoutSeconds"]);
    let { id, ids, timeoutMs, timeoutSeconds } = args;
    if (timeoutMs != null && timeoutSeconds != null) throw new Error("Give timeoutMs or timeoutSeconds, not both.");
    const targets = select(this.runs.get(run?.id), id, ids);
    // The wait is always bounded below any transport limit. A child that outlasts it keeps working.
    const cap = this.ws.childWork.waitMs;
    timeoutMs = timeoutMs != null ? Number(timeoutMs) : timeoutSeconds != null ? Number(timeoutSeconds) * 1000 : cap;
    const pending = targets.filter((r) => r.status === "Running");
    if (pending.length) {
      const ms = Number.isFinite(timeoutMs) ? Math.max(0, Math.min(timeoutMs, cap)) : cap;
      const chat = this.ws.state.chats.find((c) => c.id === run.chatId);
      await bounded(Promise.all(pending.map((r) => r.promise)), ms, () => null, lateDelivery(chat, run) ? task : undefined);
    }
    const summaries = targets.map((r) => this.report(run, r));
    return JSON.stringify(id ? summaries[0] : { subagents: summaries, timedOut: targets.some((r) => r.status === "Running") });
  }

  async stopTool(run, { id } = {}) {
    const bucket = run ? this.runs.get(run.id) : null;
    const rec = bucket?.get(id);
    if (!rec) throw new Error(`Unknown subagent "${id}".`);
    if (rec.status !== "Running") return JSON.stringify(this._summary(rec));
    await rec.abort();
    await rec.promise.catch(() => {});
    return JSON.stringify(this.report(run, rec));
  }
}
