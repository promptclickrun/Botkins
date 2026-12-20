// Cache-safe on-demand tool loading (`defer_loading`) for the Botkins Claude gateway.
//
// Anthropic evaluates prompt caches strictly in order: tools -> system -> messages.
// Any mutation to eager tools or tool ordering invalidates everything cached after `tools`.
// Empirically against Anthropic's Messages API:
//   - Tools marked `defer_loading: true` do not enter the cached tool prefix until expanded
//     via a `{ type: "tool_reference", tool_name }` content block in a `tool_result`.
//   - Adding or removing an unreferenced `defer_loading: true` tool costs zero cache bust.
//   - Removing a tool that has a prior `tool_reference` in message history fails with HTTP 400.
//
// Mid-chat toggle strategy (Stable Superset with Canonical Ordering):
//   - Custom tools are canonically sorted by name with normalized key order for byte-identical
//     serialization across turns.
//   - Previously-seen tools that are disabled or removed mid-chat remain in the outgoing `tools`
//     array as dormant stubs, sent the way they were last sent while live (preventing HTTP 400 on
//     stale `tool_reference` blocks and avoiding unnecessary history rewrites), are excluded from
//     live `tool_search` results, and are rejected with a clear error at execution time.
//   - Disabling or enabling a tool costs 0 cache busts: the tools array only ever grows. A tool
//     first seen mid-session is added as `defer_loading: true` (Workspace.lateTools).
import { DEFAULT_ALWAYS_TOOLS, familyForTool, isMcpServerFamily, mcpServerFamilyId, mcpServerSlug } from "../tool-policy.mjs";
import { bm25Search, isMcpTool, MAX_SEARCH_RESULTS, mcpUnavailable, shortToolDescription } from "../tool-defer.mjs";
import { requestContextBreakdown, resolveContextBreakdown } from "../tool-schema-size.mjs";

const MAX_SESSIONS = 200;
const MAX_REGEX_CHARS = 200;
const MAX_SEARCH_CAP = 12;

/** Core harness built-in tools (Botkins, Copilot, Pi) plus `tool_search` that stay always-loaded. */
export const DEFAULT_CLAUDE_CORE_TOOLS = new Set([
  "tool_search",
  "bash",
  "read_bash",
  "stop_bash",
  "list_bash",
  "view",
  "read",
  "edit",
  "create",
  "write",
  "grep",
  "glob",
  "find",
  "ls",
  "skill",
  "ask_user",
  "report_intent",
]);

/** Combined default always-loaded tool names on the Claude gateway path. */
export const DEFAULT_CLAUDE_ALWAYS_TOOLS = new Set([
  ...DEFAULT_CLAUDE_CORE_TOOLS,
  ...DEFAULT_ALWAYS_TOOLS,
]);

/** Unwraps Pi (`mcp__botkins__<name>`) and MCP (`botkins-<name>`) prefixes for Botkins tools. */
export function unwrapBotkinsToolName(name) {
  if (typeof name !== "string" || !name) return "";
  if (name.startsWith("mcp__botkins__")) return name.slice("mcp__botkins__".length);
  if (name.startsWith("botkins-")) return name.slice("botkins-".length);
  return name;
}

/** Whether a tool name refers to Botkins's client-side `tool_search` tool (on Botkins, Copilot, or Pi). */
export function isSearchToolName(name) {
  return unwrapBotkinsToolName(name) === "tool_search";
}

/** Whether a tool definition is an Anthropic server tool (has `type` and no `input_schema`). */
export function isServerTool(tool) {
  return Boolean(tool && typeof tool === "object" && typeof tool.type === "string" && tool.type && !tool.input_schema);
}

/** Whether a tool definition is Anthropic's built-in server-side tool search tool. */
export function isAnthropicToolSearch(tool) {
  return isServerTool(tool) && tool.type.startsWith("tool_search_tool_");
}

/** Infers a concise searchable family identifier for Botkins and MCP/plugin tools. */
export function inferToolFamily(name) {
  if (typeof name !== "string" || !name) return "other";
  const unwrapped = unwrapBotkinsToolName(name);
  if (unwrapped !== name) return familyForTool(unwrapped);
  const mcpDouble = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcpDouble) return mcpServerFamilyId(mcpDouble[1]);
  if (name.startsWith("composio__")) return "composio";
  if (name.includes("__")) return mcpServerFamilyId(name.slice(0, name.indexOf("__")));
  const dashed = /^([A-Za-z][A-Za-z0-9_]{1,40})-(.+)$/.exec(name);
  if (dashed) return mcpServerFamilyId(dashed[1]);
  return familyForTool(name);
}

function toNameSet(iterable) {
  const out = new Set();
  if (!iterable) return out;
  for (const item of iterable) {
    if (typeof item === "string" && item.trim()) out.add(item.trim());
  }
  return out;
}

function setMatchesName(set, name) {
  if (!set || !set.size) return false;
  if (set.has(name)) return true;
  const unwrapped = unwrapBotkinsToolName(name);
  return unwrapped !== name && set.has(unwrapped);
}

function cleanCustomTool(tool) {
  return {
    name: tool.name,
    description: typeof tool.description === "string" ? tool.description : "",
    input_schema: tool.input_schema,
    ...(Array.isArray(tool.input_examples) && tool.input_examples.length ? { input_examples: tool.input_examples } : {}),
  };
}

function formatCustomTool(def, defer) {
  return {
    name: def.name,
    description: def.description,
    input_schema: def.input_schema,
    ...(defer ? { defer_loading: true } : {}),
    ...(Array.isArray(def.input_examples) && def.input_examples.length ? { input_examples: def.input_examples } : {}),
  };
}

function cmpCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toolSchemaBytes(tool) {
  return Buffer.byteLength(JSON.stringify(tool), "utf8");
}

function messageBlocks(content) {
  if (Array.isArray(content)) return content;
  return [];
}

/**
 * Collects deferred tool names that have already been loaded into `messages` via either native
 * `tool_reference` blocks or client-side `tool_search` results (matching `claude.mjs:frames`).
 */
export function collectLoadedDeferredTools(messages, deferredNames) {
  const loaded = new Set();
  if (!Array.isArray(messages) || !messages.length || !deferredNames?.size) return loaded;

  const resolveDeferred = (rawName) => {
    if (typeof rawName !== "string" || !rawName) return null;
    if (deferredNames.has(rawName)) return rawName;
    const unwrapped = unwrapBotkinsToolName(rawName);
    if (unwrapped !== rawName && deferredNames.has(unwrapped)) return unwrapped;
    return null;
  };

  const searchToolUseIds = new Set();
  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    for (const block of messageBlocks(message.content)) {
      if (block?.type === "tool_use" && typeof block.id === "string" && isSearchToolName(block.name)) {
        searchToolUseIds.add(block.id);
      } else if (block?.type === "tool_search_tool_result" && Array.isArray(block.content?.tool_references)) {
        for (const ref of block.content.tool_references) {
          const match = resolveDeferred(ref?.tool_name);
          if (match) loaded.add(match);
        }
      }
    }
  }

  for (const message of messages) {
    if (message?.role !== "user") continue;
    for (const block of messageBlocks(message.content)) {
      if (block?.type !== "tool_result") continue;
      if (Array.isArray(block.content)) {
        for (const sub of block.content) {
          if (sub?.type !== "tool_reference") continue;
          const match = resolveDeferred(sub.tool_name);
          if (match) loaded.add(match);
        }
      }
      if (typeof block.tool_use_id === "string" && searchToolUseIds.has(block.tool_use_id) && block.is_error !== true) {
        for (const ref of extractToolReferences(block.content)) {
          const match = resolveDeferred(ref);
          if (match) loaded.add(match);
        }
      }
    }
  }

  return loaded;
}

/**
 * Adjusts a harness's `session.usage_info` payload so `toolDefinitionsTokens` (and `currentTokens`)
 * count only the tool schemas actually sent to the model rather than the full deferred catalog.
 */
export function adjustContextToolTokens(data, toolUsage, { currentIsPostDeferral = false } = {}) {
  if (!data || !toolUsage?.active) return data;
  // Both Botkins harnesses report real post-deferral currentTokens; apply exact post-deferral
  // breakdown without subtracting omitted tool tokens from currentTokens again.
  if (currentIsPostDeferral && toolUsage.breakdown) {
    const resolved = resolveContextBreakdown({
      currentTokens: data.currentTokens,
      ...toolUsage.breakdown,
      messagesLength: data.messagesLength ?? toolUsage.breakdown.messagesLength,
    });
    return {
      ...data,
      systemTokens: resolved.system,
      toolDefinitionsTokens: resolved.tools,
      subagentDefinitionsTokens: resolved.subagents,
      conversationTokens: resolved.conversation,
      ...(resolved.toolCount !== undefined && { toolCount: resolved.toolCount }),
      ...(resolved.subagentCount !== undefined && { subagentCount: resolved.subagentCount }),
    };
  }
  const reportedTools = data.toolDefinitionsTokens;
  if (typeof reportedTools !== "number" || !Number.isFinite(reportedTools) || reportedTools <= 0) return data;
  const ratio = typeof toolUsage.ratio === "number" && Number.isFinite(toolUsage.ratio)
    ? Math.max(0, Math.min(1, toolUsage.ratio))
    : 1;
  if (ratio >= 1) return data;
  const sentTools = Math.round(reportedTools * ratio);
  const omitted = reportedTools - sentTools;
  if (omitted <= 0) return data;
  const next = { ...data, toolDefinitionsTokens: sentTools };
  if (typeof data.currentTokens === "number" && Number.isFinite(data.currentTokens)) {
    next.currentTokens = Math.max(0, data.currentTokens - omitted);
  }
  if (toolUsage.breakdown?.toolCount !== undefined) {
    next.toolCount = toolUsage.breakdown.toolCount;
  }
  if (toolUsage.breakdown?.subagentCount !== undefined) {
    next.subagentCount = toolUsage.breakdown.subagentCount;
  }
  return next;
}

/**
 * Extracts validated `tool_references` names from a `tool_search` `tool_result` content payload.
 * Accepts either a JSON string or an array of content blocks containing JSON text.
 */
export function extractToolReferences(content) {
  const rawTexts = [];
  if (typeof content === "string") {
    rawTexts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") rawTexts.push(block.text);
    }
  }
  const refs = [];
  const seen = new Set();
  for (const text of rawTexts) {
    const trimmed = text.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const list = Array.isArray(parsed?.tool_references)
      ? parsed.tool_references
      : Array.isArray(parsed?.matches)
        ? parsed.matches.map((m) => (typeof m === "string" ? m : m?.name))
        : null;
    if (!list) continue;
    for (const item of list) {
      if (typeof item !== "string") continue;
      const name = item.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      refs.push(name);
    }
  }
  return refs;
}

function parseRegexQuery(query) {
  const trimmed = String(query ?? "").trim();
  if (!trimmed || trimmed.length > MAX_REGEX_CHARS) return null;
  // Reject obvious nested quantifiers to avoid pathological backtracking.
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(trimmed)) return null;
  let pattern = null;
  let flags = "i";
  const slash = /^\/(.+)\/([gimsuy]*)$/.exec(trimmed);
  if (slash) {
    pattern = slash[1];
    flags = slash[2].replace(/g/g, "") || "i";
  } else if (trimmed.startsWith("regex:")) {
    pattern = trimmed.slice("regex:".length).trim();
  } else if (/[|^$.*+?[\]{}()]/.test(trimmed)) {
    pattern = trimmed;
  }
  if (!pattern) return null;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

function usageOf(usageCounts, name) {
  if (!usageCounts) return 0;
  const unwrapped = unwrapBotkinsToolName(name);
  const read = (key) => {
    if (usageCounts instanceof Map) return Number(usageCounts.get(key)?.count ?? usageCounts.get(key) ?? 0) || 0;
    const v = usageCounts[key];
    return Number(typeof v === "object" ? v?.count : v) || 0;
  };
  return Math.max(read(name), unwrapped !== name ? read(unwrapped) : 0);
}

/**
 * Per-session registry managing cache-safe tool deferral on the Claude gateway:
 *   - maintains each session's stable tool superset across turns
 *   - tracks which tools are currently live vs disabled/removed
 *   - serves live deferred tool discovery for client-side `tool_search`
 */
export class ClaudeDeferralRegistry {
  constructor({ alwaysTools = DEFAULT_CLAUDE_ALWAYS_TOOLS, deferredTools = null, enabled = true, maxSessions = MAX_SESSIONS } = {}) {
    this.defaultEnabled = Boolean(enabled);
    this.defaultAlways = toNameSet(alwaysTools);
    this.defaultDeferred = toNameSet(deferredTools);
    this.maxSessions = Math.max(1, Number(maxSessions) || MAX_SESSIONS);
    this.sessions = new Map();
    this.toolUsageListeners = new Set();
    this.requestListeners = new Set();
  }

  /** Subscribes to the tool-schema size of each request the gateway sends (Gateway.claudeRequest). */
  onRequest(listener) {
    if (typeof listener !== "function") return () => {};
    this.requestListeners.add(listener);
    return () => this.requestListeners.delete(listener);
  }

  notifyRequest(sessionKey, toolSchema) {
    for (const listener of this.requestListeners) {
      try {
        listener(String(sessionKey || "default"), toolSchema);
      } catch {
        // A listener never disrupts a model request.
      }
    }
  }

  /** Subscribes to per-session sent-tool usage updates emitted whenever `prepareRequest` runs. */
  onToolUsage(listener) {
    if (typeof listener !== "function") return () => {};
    this.toolUsageListeners.add(listener);
    return () => this.toolUsageListeners.delete(listener);
  }

  notifyToolUsage(sessionKey, usage) {
    for (const listener of this.toolUsageListeners) {
      try {
        listener(sessionKey, usage);
      } catch {
        // Never allow a UI/context listener to disrupt a model request.
      }
    }
  }

  /** Returns the latest sent-tool metrics for `sessionKey`, falling back to pre-request policy bytes. */
  getToolUsage(sessionKey) {
    const entry = this.getSession(sessionKey);
    if (!entry) return null;
    if (entry.toolUsage) return entry.toolUsage;
    if (entry.policy?.enabled && entry.initialToolUsage) return entry.initialToolUsage;
    return null;
  }

  ensureSession(sessionKey) {
    const key = String(sessionKey || "default");
    let entry = this.sessions.get(key);
    if (entry) {
      entry.lastUsed = Date.now();
      // Refresh insertion order for LRU eviction.
      this.sessions.delete(key);
      this.sessions.set(key, entry);
      return entry;
    }
    entry = {
      key,
      policy: null,
      // Same lifetime and eviction as the session's Claude tool state.
      thinkingModels: new Map(),
      superset: new Map(),
      // The order the session's tools were first sent in. The first request sorts them; a tool that
      // joins later goes after them, so the tools already sent (the cached prefix) never move.
      order: new Map(),
      live: new Set(),
      liveDeferred: new Map(),
      // How each tool was last sent while live (true: defer_loading). A tool a later turn lacks keeps it.
      sentDefer: new Map(),
      active: false,
      toolUsage: null,
      initialToolUsage: null,
      lastUsed: Date.now(),
    };
    this.sessions.set(key, entry);
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === key) break;
      this.sessions.delete(oldest);
    }
    return entry;
  }

  getSession(sessionKey) {
    return this.sessions.get(String(sessionKey || "default")) ?? null;
  }

  /** Updates per-session tool deferral policy (always/deferred/disabled tools, enabled flag, usage counts). */
  setPolicy(sessionKey, policy) {
    const entry = this.ensureSession(sessionKey);
    if (!policy) {
      entry.policy = null;
      entry.initialToolUsage = null;
      return;
    }
    entry.policy = {
      enabled: policy.enabled !== false,
      alwaysTools: toNameSet(policy.alwaysTools),
      deferredTools: toNameSet(policy.deferredTools),
      disabledTools: toNameSet(policy.disabledTools),
      alwaysMcpFamilies: new Set([...(policy.alwaysMcpServers ?? [])].map((s) => mcpServerFamilyId(s))),
      usageCounts: policy.usageCounts ?? null,
    };
    if (!entry.policy.enabled) {
      entry.toolUsage = null;
      entry.initialToolUsage = null;
    } else if (
      policy.initialToolBytes &&
      Number.isFinite(policy.initialToolBytes.totalBytes) &&
      policy.initialToolBytes.totalBytes > 0 &&
      Number.isFinite(policy.initialToolBytes.sentBytes) &&
      policy.initialToolBytes.sentBytes >= 0
    ) {
      const incomingBytes = policy.initialToolBytes.totalBytes;
      const sentBytes = Math.min(incomingBytes, policy.initialToolBytes.sentBytes);
      entry.initialToolUsage = {
        active: true,
        estimated: true,
        incomingBytes,
        sentBytes,
        ratio: Math.min(1, sentBytes / incomingBytes),
      };
    } else {
      entry.initialToolUsage = null;
    }
    // Immediately prune newly disabled tools from the live searchable deferred catalog so a
    // mid-turn or pre-request search can never return a disabled tool.
    if (entry.policy.disabledTools.size) {
      for (const name of [...entry.liveDeferred.keys()]) {
        if (setMatchesName(entry.policy.disabledTools, name)) {
          entry.liveDeferred.delete(name);
          entry.live.delete(name);
        }
      }
    }
  }

  /** Clears a session's superset and policy (e.g. when a chat restarts or is deleted). */
  clearSession(sessionKey) {
    if (!sessionKey) return;
    this.sessions.delete(String(sessionKey));
  }

  /**
   * Classifies a single custom tool as deferred (`true`) or eager (`false`).
   * Priority:
   *   1. `tool_search` is always eager.
   *   2. Disabled or removed tools are `defer_loading: true` unless session policy `alwaysTools`
   *      names them (prepareRequest first keeps the way a tool was last sent while live), so the
   *      tools array doesn't change when a turn lacks a tool, also after a restart.
   *   3. Session policy `alwaysTools` / `deferredTools`.
   *   4. Explicit `defer_loading` boolean on the incoming tool (when not overridden by session policy).
   *   5. Gateway defaults (`defaultAlways` / `defaultDeferred`), with unknown tools defaulting to deferred.
   */
  shouldDefer(name, { isLive, explicitDefer, policy } = {}) {
    if (isSearchToolName(name)) return false;
    // A tool the session sent in full stays so while a turn hasn't it (the workspace names it in alwaysTools).
    if (!isLive) return !setMatchesName(policy?.alwaysTools, name);
    if (policy) {
      if (setMatchesName(policy.alwaysTools, name)) return false;
      if (setMatchesName(policy.deferredTools, name)) return true;
      if (policy.alwaysMcpFamilies?.size) {
        const fam = inferToolFamily(name);
        if (isMcpServerFamily(fam) && policy.alwaysMcpFamilies.has(fam)) return false;
      }
    }
    if (typeof explicitDefer === "boolean") return explicitDefer;
    if (setMatchesName(this.defaultDeferred, name)) return true;
    if (setMatchesName(this.defaultAlways, name)) return false;
    return true;
  }

  /**
   * Applies cache-safe deferral and canonical ordering to an incoming `/claude/.../v1/messages` body.
   * Activates only when enabled AND either:
   *   - the request includes a search tool (`tool_search` or Anthropic `tool_search_tool_*`), OR
   *   - any incoming tool explicitly carries `defer_loading: true`, OR
   *   - this session already has an active deferral superset.
   * Requests without a search mechanism pass through untouched.
   */
  prepareRequest(sessionKey, body) {
    const incoming = Array.isArray(body?.tools) ? body.tools : [];
    const customIncoming = [];
    const serverTools = [];
    for (const tool of incoming) {
      if (isServerTool(tool)) serverTools.push(tool);
      else if (typeof tool?.name === "string" && tool.name && tool.input_schema && typeof tool.input_schema === "object") {
        customIncoming.push(tool);
      }
    }

    const entry = this.sessions.get(String(sessionKey || "default")) ?? null;
    const policy = entry?.policy ?? null;
    const enabled = policy ? policy.enabled : this.defaultEnabled;
    if (!enabled) {
      if (entry) {
        entry.active = false;
        entry.liveDeferred.clear();
        if (entry.toolUsage || entry.initialToolUsage) {
          entry.toolUsage = null;
          entry.initialToolUsage = null;
          this.notifyToolUsage(entry.key, null);
        }
      }
      const hadDeferFlag = incoming.some((tool) => !isServerTool(tool) && typeof tool?.defer_loading === "boolean");
      const outBody = hadDeferFlag
        ? {
            ...body,
            tools: incoming.map((tool) => {
              if (!tool || typeof tool !== "object" || isServerTool(tool) || typeof tool.defer_loading !== "boolean") return tool;
              const { defer_loading: _defer, ...rest } = tool;
              return rest;
            }),
          }
        : body;
      return {
        body: outBody,
        active: false,
        eagerCount: customIncoming.length,
        deferredCount: 0,
        disabledCount: 0,
        loadedDeferredCount: 0,
        sentCount: customIncoming.length + serverTools.length,
        toolUsage: null,
        availableTools: new Set(customIncoming.map((t) => t.name)),
      };
    }

    const hasSearch = customIncoming.some((t) => isSearchToolName(t.name)) || serverTools.some(isAnthropicToolSearch);
    const hasExplicitDefer = customIncoming.some((t) => t.defer_loading === true);
    const shouldActivate = hasSearch || hasExplicitDefer || Boolean(entry?.active);

    if (!shouldActivate) {
      if (entry && (entry.toolUsage || entry.initialToolUsage)) {
        entry.toolUsage = null;
        entry.initialToolUsage = null;
        this.notifyToolUsage(entry.key, null);
      }
      return {
        body,
        active: false,
        eagerCount: customIncoming.length,
        deferredCount: 0,
        disabledCount: 0,
        loadedDeferredCount: 0,
        sentCount: customIncoming.length + serverTools.length,
        toolUsage: null,
        availableTools: new Set(customIncoming.map((t) => t.name)),
      };
    }

    const session = this.ensureSession(sessionKey);
    session.active = true;

    const disabledSet = policy?.disabledTools ?? null;
    const explicitDeferByName = new Map();
    const live = new Set();

    for (const tool of customIncoming) {
      const isDisabled = setMatchesName(disabledSet, tool.name);
      if (typeof tool.defer_loading === "boolean") explicitDeferByName.set(tool.name, tool.defer_loading);
      if (!isDisabled) {
        live.add(tool.name);
        session.superset.set(tool.name, cleanCustomTool(tool));
      } else if (!session.superset.has(tool.name)) {
        session.superset.set(tool.name, cleanCustomTool(tool));
      }
    }
    session.live = live;

    const names = [...session.superset.keys()];
    const outCustom = [];
    const liveDeferred = new Map();
    const deferredNames = new Set();
    let eagerCount = 0;
    let deferredCount = 0;
    let disabledCount = 0;

    for (const name of names) {
      const def = session.superset.get(name);
      const isLive = live.has(name);
      if (!isLive) disabledCount++;
      // A tool that isn't live keeps the way it was last sent, so a turn without it (a routine's, a
      // member's) leaves the cached tools as they were. Its stub answers that it isn't available.
      const kept = isLive ? undefined : session.sentDefer.get(name);
      const defer = kept ?? this.shouldDefer(name, {
        isLive,
        explicitDefer: explicitDeferByName.get(name),
        policy,
      });
      if (isLive) session.sentDefer.set(name, defer);
      if (defer) {
        deferredCount++;
        deferredNames.add(name);
        if (isLive) liveDeferred.set(name, def);
      } else {
        eagerCount++;
      }
      outCustom.push(formatCustomTool(def, defer));
    }

    session.liveDeferred = liveDeferred;

    const keyed = [...outCustom.map((tool) => [`0:${tool.name}`, tool]), ...serverTools.map((tool) => [`1:${tool.name ?? tool.type}`, tool])];
    for (const key of keyed.map(([key]) => key).filter((key) => !session.order.has(key)).sort(cmpCodeUnits)) {
      session.order.set(key, session.order.size);
    }
    const outTools = keyed.sort(([a], [b]) => session.order.get(a) - session.order.get(b)).map(([, tool]) => tool);

    const loadedDeferred = collectLoadedDeferredTools(body?.messages, deferredNames);
    let incomingBytes = 0;
    for (const tool of customIncoming) incomingBytes += toolSchemaBytes(cleanCustomTool(tool));
    for (const tool of serverTools) incomingBytes += toolSchemaBytes(tool);

    let sentBytes = 0;
    for (const name of names) {
      if (!deferredNames.has(name) || loadedDeferred.has(name)) {
        sentBytes += toolSchemaBytes(session.superset.get(name));
      }
    }
    for (const tool of serverTools) sentBytes += toolSchemaBytes(tool);

    const loadedDeferredCount = loadedDeferred.size;
    const sentCount = eagerCount + loadedDeferredCount + serverTools.length;
    const outBody = { ...body, tools: outTools };
    const contextBreakdown = requestContextBreakdown(outBody, { loadedTools: loadedDeferred });
    const toolUsage = {
      active: true,
      estimated: false,
      totalCount: customIncoming.length + serverTools.length,
      eagerCount,
      loadedDeferredCount,
      sentCount,
      deferredCount: deferredCount - loadedDeferredCount,
      incomingBytes,
      sentBytes,
      ratio: incomingBytes > 0 ? Math.min(1, sentBytes / incomingBytes) : 1,
      ...(contextBreakdown && { breakdown: contextBreakdown }),
    };
    session.toolUsage = toolUsage;
    this.notifyToolUsage(session.key, toolUsage);

    return {
      body: outBody,
      active: true,
      eagerCount,
      deferredCount,
      disabledCount,
      loadedDeferredCount,
      sentCount,
      toolUsage,
      ...(contextBreakdown && { contextBreakdown }),
      availableTools: new Set(names),
    };
  }

  /**
   * Searches live deferred tools for `sessionKey` using regex (when applicable) and BM25 ranking,
   * breaking ties by `usageCounts` and canonical name. Disabled tools are strictly excluded.
   * The turn's MCP tools (`extraTools` carrying `mcpServer` or an MCP family) are always candidates, so search
   * and the turn's list come from the same catalog even when the last request didn't carry a server's tools.
   * `total_deferred` counts every candidate, `family_total` those the family filter keeps, and `unavailable`
   * names the configured servers (`mcpServers`: [{ name, family, reason }]) the filter names that have none.
   */
  search(sessionKey, { query = "", family = null, limit = MAX_SEARCH_RESULTS, extraTools = [], usageCounts = null, mcpServers = [] } = {}) {
    const cap = Math.max(1, Math.min(MAX_SEARCH_CAP, Math.floor(Number(limit)) || MAX_SEARCH_RESULTS));
    const session = this.getSession(sessionKey);
    const disabledSet = session?.policy?.disabledTools ?? null;
    const mergedUsage = usageCounts ?? session?.policy?.usageCounts ?? null;

    // Build candidate list strictly from live deferred tools.
    const byName = new Map();
    const fromTurn = (tool) => {
      if (!tool?.name || isSearchToolName(tool.name) || byName.has(tool.name)) return;
      if (setMatchesName(disabledSet, tool.name)) return;
      byName.set(tool.name, {
        name: tool.name,
        family: tool.family ?? inferToolFamily(tool.name),
        ...(typeof tool.mcpServer === "string" && { mcpServer: tool.mcpServer }),
        description: tool.shortDescription ?? tool.fullDescription ?? tool.description ?? "",
        parameters: tool.fullParameters ?? tool.parameters ?? tool.input_schema,
      });
    };
    const turnTools = Array.isArray(extraTools) ? extraTools : [];
    if (session && session.liveDeferred.size > 0) {
      for (const [name, def] of session.liveDeferred) {
        if (setMatchesName(disabledSet, name)) continue;
        byName.set(name, {
          name,
          family: inferToolFamily(name),
          description: def.description,
          parameters: def.input_schema,
        });
      }
      // The turn's MCP tools come from the catalog: one a request didn't carry yet is still found.
      for (const tool of turnTools) if (isMcpTool(tool)) fromTurn(tool);
    } else {
      // Before the gateway has observed a request (e.g. unit tests), the turn's deferred list is the catalog.
      for (const tool of turnTools) fromTurn(tool);
    }

    const fam = typeof family === "string" && family.trim() ? family.trim().toLowerCase() : null;
    const all = [...byName.values()];
    const candidates = all.filter((t) => {
      if (!fam) return true;
      const tf = String(t.family ?? "").toLowerCase();
      if (tf === fam) return true;
      if (fam === "mcp" && isMcpServerFamily(tf)) return true;
      if (tf === mcpServerFamilyId(fam)) return true;
      const server = typeof t.mcpServer === "string" ? t.mcpServer.trim().toLowerCase() : "";
      if (server && (server === fam || mcpServerSlug(server) === mcpServerSlug(fam))) return true;
      return false;
    });
    const unavailable = fam ? mcpUnavailable(fam, mcpServers, all) : [];
    const trimmed = String(query ?? "").trim();

    let hits = [];
    const regex = parseRegexQuery(trimmed);
    if (regex) {
      const matched = [];
      for (const tool of candidates) {
        const nameHit = regex.test(tool.name);
        const famHit = !nameHit && regex.test(String(tool.family ?? ""));
        const descHit = !nameHit && !famHit && regex.test(String(tool.description ?? ""));
        if (nameHit || famHit || descHit) {
          matched.push({
            tool,
            rank: nameHit ? 3 : famHit ? 2 : 1,
            usage: usageOf(mergedUsage, tool.name),
          });
        }
      }
      matched.sort((a, b) => b.rank - a.rank || b.usage - a.usage || cmpCodeUnits(a.tool.name, b.tool.name));
      hits = matched.slice(0, cap).map(({ tool }) => ({
        name: tool.name,
        family: tool.family,
        description: shortToolDescription(tool),
      }));
    }

    if (!hits.length) {
      hits = bm25Search(candidates, trimmed, {
        family: null, // Already filtered above.
        usageCounts: mergedUsage,
        limit: cap,
      }).map(({ name, family: f, description }) => ({
        name,
        family: f,
        description,
      }));
    }

    return {
      query: trimmed,
      total_deferred: all.length,
      family_total: candidates.length,
      ...(unavailable.length && { unavailable }),
      matches: hits,
      tool_references: hits.map((h) => h.name),
    };
  }
}
