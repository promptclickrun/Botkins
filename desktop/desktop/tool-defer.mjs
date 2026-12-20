// Deferred tool discovery & execution bridge (Tool Policy PR 2).
//
// Keeps each turn's prompt small and cache-stable by sending only "always" tools directly, while
// exposing "deferred" tools on demand either through a harness's native deferral mechanism
// (Copilot SDK `defer: "auto"`, Claude Code `_meta["anthropic/alwaysLoad"]`) or through the three
// bridge tools (`tool_search`, `tool_get`, `tool_call`). A turn never offers both native deferral
// and the bridge for the same tools.
import { randomUUID } from "node:crypto";
import { defineTool, PREPARE_INTERACTION } from "./providers/provider.mjs";
import { turnLive } from "./child-work.mjs";
import { privateQuestion, questionView } from "./ask.mjs";
import {
  familyForTool as familyFor,
  isMcpServerFamily,
  isToolVerifiedReadOnly,
  mcpServerFamilyId,
  mcpServerSlug,
  mcpServerSlugFromFamily,
  normalizeFamilyId,
  rawMcpOperationName,
} from "./tool-policy.mjs";
import { markBridgeManaged } from "./activity.mjs";

const isValidToolFamily = (value) => Boolean(normalizeFamilyId(value) || (typeof value === "string" && value.trim()));

export const BRIDGE_TOOL_NAMES = new Set(["tool_search", "tool_get", "tool_call"]);
export const MAX_SEARCH_RESULTS = 8;
export const MAX_BATCH_CALLS = 10;
export const MAX_PARALLEL_READS = 4;

// A dispatcher can mix reads and writes even when its outer tool is marked read-only.
export function parallelReadTool(tool) {
  return !!tool && tool.name !== "tool_call" && isToolVerifiedReadOnly(tool.name, tool) &&
    rawMcpOperationName(tool.name, tool).toUpperCase() !== "COMPOSIO_MULTI_EXECUTE_TOOL";
}
export const RECENT_RUN_LOOKBACK = 5;

function matchesFamilyFilter(tool, rawFamily) {
  if (!rawFamily) return true;
  const fam = String(rawFamily).trim().toLowerCase();
  if (!fam) return true;
  const tf = String(tool?.family ?? familyFor(tool?.name)).toLowerCase();
  if (tf === fam) return true;
  if (fam === "mcp" && isMcpServerFamily(tf)) return true;
  const normalized = normalizeFamilyId(fam);
  if (normalized && tf === normalized) return true;
  if (tf === mcpServerFamilyId(fam)) return true;
  const server = typeof tool?.mcpServer === "string" ? tool.mcpServer.trim().toLowerCase() : "";
  if (server && (server === fam || mcpServerSlug(server) === mcpServerSlug(fam))) return true;
  return false;
}

/** Whether a tool is an MCP server's tool, as a turn or the gateway names it (per-server family, Composio, or `mcpServer`). */
export function isMcpTool(tool) {
  if (typeof tool?.mcpServer === "string" && tool.mcpServer.trim()) return true;
  const family = String(tool?.family ?? "").toLowerCase();
  return family === "composio" || isMcpServerFamily(family);
}

/** Whether a search's family filter names this configured MCP server ({ name, family }): its family id, its name or its slug. */
function familyNamesServer(fam, server) {
  const family = String(server?.family ?? "").toLowerCase();
  if (!fam || !family) return false;
  if (fam === "mcp") return family !== "composio";
  return fam === family || mcpServerFamilyId(fam) === family || mcpServerSlug(fam) === mcpServerSlug(server.name);
}

/**
 * The configured MCP servers a family filter names that have no tool among `tools` (spec 3.9), so a search for
 * them says why instead of coming back empty. `servers` is [{ name, family, reason }] (McpApps.searchStatus).
 */
export function mcpUnavailable(rawFamily, servers, tools) {
  const fam = typeof rawFamily === "string" ? rawFamily.trim().toLowerCase() : "";
  if (!fam || !Array.isArray(servers) || !servers.length) return [];
  const out = [];
  for (const server of servers) {
    if (!familyNamesServer(fam, server)) continue;
    const family = String(server.family).toLowerCase();
    const has = (tools ?? []).some((tool) => {
      if (String(tool?.family ?? familyFor(tool?.name)).toLowerCase() === family) return true;
      return typeof tool?.mcpServer === "string" && tool.mcpServer === server.name;
    });
    if (!has) out.push({ server: server.name, reason: server.reason });
  }
  return out;
}

const ONE_LINE_MAX = 160;
const PROMPT_LINE_MAX_CHARS = 3200; // Well under ~1k tokens even with many families.

/** Tokenize identifiers (snake_case, kebab-case, camelCase, dot/slash) and prose into lowercase terms. */
export function tokenize(text) {
  if (!text) return [];
  const expanded = String(text)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  const raw = expanded.split(/[^a-z0-9]+/).filter((t) => t.length >= 1);
  // Also keep intact snake/dot identifiers so exact tool-name searches get a strong signal.
  const full = String(text)
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => /[_./-]/.test(t) && /^[a-z0-9_./-]+$/.test(t));
  return full.length ? [...raw, ...full] : raw;
}

/** Concise one-line description for `tool_search` results. */
export function shortToolDescription(tool) {
  const src = String(tool?.shortDescription ?? tool?.short_description ?? tool?.description ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!src) return "";
  if (tool?.shortDescription && src.length <= ONE_LINE_MAX) return src;
  const firstSentence = /^(.{12,155}?[.!?])(?:\s|$)/.exec(src);
  if (firstSentence) return firstSentence[1];
  if (src.length <= ONE_LINE_MAX) return src;
  const cut = src.lastIndexOf(" ", ONE_LINE_MAX - 1);
  return src.slice(0, cut > 40 ? cut : ONE_LINE_MAX - 1) + "…";
}

/** Full tool definition returned by `tool_get`, including full guidance and input examples. */
export function fullToolDefinition(tool) {
  const parameters = tool?.fullParameters ?? tool?.parameters ?? { type: "object", properties: {} };
  return {
    name: tool.name,
    family: tool.family ?? familyFor(tool.name),
    description: String(tool?.fullDescription ?? tool?.description ?? ""),
    parameters,
    ...(Array.isArray(tool?.inputExamples) && tool.inputExamples.length ? { input_examples: tool.inputExamples } : {}),
  };
}

/** Build searchable text for a tool (name, family, short description, full description, parameter names). */
function toolBodyText(tool) {
  const parts = [];
  if (tool?.fullDescription) parts.push(tool.fullDescription);
  else if (tool?.description) parts.push(tool.description);
  if (tool?.searchHint) parts.push(tool.searchHint);
  const props = (tool?.fullParameters ?? tool?.parameters)?.properties;
  if (props && typeof props === "object") {
    for (const [k, v] of Object.entries(props)) {
      parts.push(k);
      if (typeof v?.description === "string") parts.push(v.description.slice(0, 200));
    }
  }
  return parts.join(" ");
}

/**
 * In-memory BM25 search over candidate tools (fallback when SQLite FTS5 is unavailable, and also
 * used to score dynamically routed tools not present in `tool_catalog`).
 * Ranks strictly by BM25 relevance score, breaking ties by `usageCounts` for this bot, then name.
 */
export function bm25Search(tools, query, { family = null, usageCounts = null, limit = MAX_SEARCH_RESULTS } = {}) {
  const cap = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.floor(Number(limit)) || MAX_SEARCH_RESULTS));
  const fam = typeof family === "string" && family.trim() ? family.trim().toLowerCase() : null;
  const candidates = (Array.isArray(tools) ? tools : []).filter((t) => t?.name && matchesFamilyFilter(t, fam));
  if (!candidates.length) return [];

  const usageOf = (name) => {
    if (!usageCounts) return 0;
    if (usageCounts instanceof Map) return Number(usageCounts.get(name)?.count ?? usageCounts.get(name) ?? 0) || 0;
    const v = usageCounts[name];
    return Number(typeof v === "object" ? v?.count : v) || 0;
  };

  const trimmed = String(query ?? "").trim();
  if (!trimmed || trimmed === "*") {
    return candidates
      .slice()
      .sort((a, b) => usageOf(b.name) - usageOf(a.name) || a.name.localeCompare(b.name))
      .slice(0, cap)
      .map((t) => ({
        name: t.name,
        family: t.family ?? familyFor(t.name),
        description: shortToolDescription(t),
        score: 0,
      }));
  }

  const queryTerms = [...new Set(tokenize(trimmed))];
  if (!queryTerms.length) return [];

  const docs = candidates.map((tool) => {
    const nameTokens = tokenize(tool.name);
    const famTokens = tokenize(tool.family ?? familyFor(tool.name));
    const descTokens = tokenize(shortToolDescription(tool));
    const bodyTokens = tokenize(toolBodyText(tool));
    // Weighted term frequency map per document.
    const tf = new Map();
    const add = (list, weight) => {
      for (const tok of list) tf.set(tok, (tf.get(tok) ?? 0) + weight);
    };
    add(nameTokens, 4);
    add(famTokens, 2);
    add(descTokens, 2);
    add(bodyTokens, 1);
    const len = nameTokens.length * 4 + famTokens.length * 2 + descTokens.length * 2 + bodyTokens.length;
    return { tool, tf, len: Math.max(1, len), allTokens: [...tf.keys()] };
  });

  const N = docs.length;
  const avgdl = docs.reduce((sum, d) => sum + d.len, 0) / N;
  const k1 = 1.5;
  const b = 0.75;

  // Document frequency (supporting prefix matches like "cal" -> "calendar").
  const df = new Map();
  for (const term of queryTerms) {
    let count = 0;
    for (const doc of docs) {
      if (doc.tf.has(term) || doc.allTokens.some((tok) => tok.startsWith(term))) count++;
    }
    df.set(term, count);
  }

  const lowerQuery = trimmed.toLowerCase();
  const scored = [];
  for (const doc of docs) {
    let score = 0;
    const lowerName = doc.tool.name.toLowerCase();
    for (const term of queryTerms) {
      const n = df.get(term) ?? 0;
      if (n === 0) continue;
      let freq = doc.tf.get(term) ?? 0;
      if (freq === 0) {
        // Prefix match at half weight so partial words still work cleanly.
        for (const tok of doc.allTokens) {
          if (tok.startsWith(term)) freq += (doc.tf.get(tok) ?? 1) * 0.5;
        }
      }
      if (freq <= 0) continue;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (doc.len / avgdl))));
    }
    if (lowerName === lowerQuery) score += 10;
    else if (lowerName.includes(lowerQuery)) score += 3;
    if (score > 0) scored.push({ tool: doc.tool, score, usage: usageOf(doc.tool.name) });
  }

  // Rank by match relevance first (quantized to 1e-3 to allow clean tie-breaking), then bot tool_usage, then name.
  scored.sort((a, b) => {
    const diff = Math.round(b.score * 1000) - Math.round(a.score * 1000);
    if (diff !== 0) return diff;
    if (b.usage !== a.usage) return b.usage - a.usage;
    return a.tool.name.localeCompare(b.tool.name);
  });

  return scored.slice(0, cap).map(({ tool, score }) => ({
    name: tool.name,
    family: tool.family ?? familyFor(tool.name),
    description: shortToolDescription(tool),
    score,
  }));
}

/**
 * Search this turn's deferred tools: uses SQLite FTS5 when available, merges any turn-local tools
 * not in SQLite (e.g. dynamic MCP app tools), and falls back cleanly to in-memory BM25 otherwise.
 * Results are strictly constrained to `deferredTools` and ranked by match, then by bot `tool_usage`.
 */
export function searchDeferredTools({ sqlite = null, deferredTools = [], usageCounts = null, query = "", family = null, limit = MAX_SEARCH_RESULTS } = {}) {
  const cap = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.floor(Number(limit)) || MAX_SEARCH_RESULTS));
  const fam = typeof family === "string" && family.trim() ? family.trim().toLowerCase() : null;
  const filtered = deferredTools.filter((t) => t?.name && matchesFamilyFilter(t, fam));
  if (!filtered.length) return [];

  const usageOf = (name) => {
    if (!usageCounts) return 0;
    if (usageCounts instanceof Map) return Number(usageCounts.get(name)?.count ?? usageCounts.get(name) ?? 0) || 0;
    const v = usageCounts[name];
    return Number(typeof v === "object" ? v?.count : v) || 0;
  };

  const trimmed = String(query ?? "").trim();
  if (!trimmed || trimmed === "*") {
    return filtered
      .slice()
      .sort((a, b) => usageOf(b.name) - usageOf(a.name) || a.name.localeCompare(b.name))
      .slice(0, cap)
      .map((t) => ({ name: t.name, family: t.family ?? familyFor(t.name), description: shortToolDescription(t) }));
  }

  const byName = new Map(filtered.map((t) => [t.name, t]));
  const allowedNames = new Set(byName.keys());
  const ftsRows = sqlite?.hasToolCatalogFts?.()
    ? sqlite.searchToolCatalogFts(trimmed, { family: null, allowedNames, limit: Math.max(cap * 3, 24) })
    : null;

  if (Array.isArray(ftsRows)) {
    const scoredMap = new Map();
    const lowerQuery = trimmed.toLowerCase();
    for (const row of ftsRows) {
      const tool = byName.get(row.name);
      if (!tool) continue;
      let score = Number(row.score) || 0;
      const lowerName = tool.name.toLowerCase();
      if (lowerName === lowerQuery) score += 10;
      else if (lowerName.includes(lowerQuery)) score += 3;
      scoredMap.set(tool.name, { tool, score, usage: usageOf(tool.name) });
    }
    // Check if any allowed deferred tools aren't in SQLite's tool_catalog (e.g. dynamic MCP tools).
    const unindexed = filtered.filter((t) => !scoredMap.has(t.name) && !sqlite.getToolCatalogEntry?.(t.name));
    if (unindexed.length) {
      for (const hit of bm25Search(unindexed, trimmed, { family: fam, usageCounts, limit: cap })) {
        const tool = byName.get(hit.name);
        if (tool) scoredMap.set(tool.name, { tool, score: hit.score, usage: usageOf(tool.name) });
      }
    }
    const ranked = [...scoredMap.values()].sort((a, b) => {
      const diff = Math.round(b.score * 1000) - Math.round(a.score * 1000);
      if (diff !== 0) return diff;
      if (b.usage !== a.usage) return b.usage - a.usage;
      return a.tool.name.localeCompare(b.tool.name);
    });
    return ranked.slice(0, cap).map(({ tool }) => ({
      name: tool.name,
      family: tool.family ?? familyFor(tool.name),
      description: shortToolDescription(tool),
    }));
  }

  return bm25Search(filtered, trimmed, { family: fam, usageCounts, limit: cap }).map(({ name, family: f, description }) => ({
    name,
    family: f,
    description,
  }));
}

/**
 * Deterministic, cache-stable prompt line summarizing which tool families and MCP servers are
 * available on demand. Generated by Botkins (never taken from AGENTS.md), kept under ~1k tokens,
 * and changes only when the bot's deferred family or MCP server list changes.
 */
export function formatDeferredPromptLine(deferredToolsOrFamilies, { mode = "bridge", mcpServers = [] } = {}) {
  const families = new Set();
  const serverDisplayBySlug = new Map();
  for (const name of Array.isArray(mcpServers) ? mcpServers : []) {
    const clean = String(name ?? "").trim();
    if (!clean) continue;
    serverDisplayBySlug.set(mcpServerSlug(clean), clean);
  }
  const serverSlugsFromItems = new Set();
  for (const item of Array.isArray(deferredToolsOrFamilies) ? deferredToolsOrFamilies : []) {
    if (item && typeof item === "object" && typeof item.mcpServer === "string" && item.mcpServer.trim()) {
      const clean = item.mcpServer.trim();
      const slug = mcpServerSlug(clean);
      serverDisplayBySlug.set(slug, clean);
      serverSlugsFromItems.add(slug);
      continue;
    }
    const fam = typeof item === "string" ? item : (item?.family ?? (item?.name ? familyFor(item.name) : null));
    if (!fam || !isValidToolFamily(fam)) continue;
    if (isMcpServerFamily(fam)) {
      const slug = mcpServerSlugFromFamily(fam);
      if (slug) {
        serverSlugsFromItems.add(slug);
        if (!serverDisplayBySlug.has(slug)) serverDisplayBySlug.set(slug, slug);
      }
      continue;
    }
    families.add(fam);
  }
  const servers = [...new Set([...serverDisplayBySlug.values()])].sort((a, b) => a.localeCompare(b));
  // Drop generic "mcp" label when specific MCP server names are listed.
  if (servers.length) families.delete("mcp");
  const sortedFamilies = [...families].sort();
  if (!sortedFamilies.length && !servers.length) return "";

  const parts = [];
  if (sortedFamilies.length) parts.push(sortedFamilies.join(", "));
  if (servers.length) parts.push(`MCP servers: ${servers.join(", ")}`);
  const summary = parts.join("; ");

  let line = mode === "claude-gateway"
    ? `More tools are available on demand: ${summary}. Call tool_search to load matching tool schemas, then call those tools directly.`
    : `More tools, found on demand: ${summary}. Use tool_search, then tool_get or tool_call.`;
  if (line.length > PROMPT_LINE_MAX_CHARS) {
    line = line.slice(0, PROMPT_LINE_MAX_CHARS - 1) + "…";
  }
  return line;
}

export const TOOL_LOADING_VALUES = ["auto", "always", "deferred"];
/**
 * The global tool loading setting with no choice made: `"auto"`, which is `"deferred"` on the
 * Botkins harness and `"always"` on every other harness (toolLoadingFor). An install that saved
 * `"always"` or `"deferred"` keeps it: an earlier version wrote `"always"` into every install, so
 * a saved `"always"` can't be told from an intentional one and is kept as a choice.
 */
export const DEFAULT_TOOL_LOADING = "auto";
/** The harnesses whose turns load tools on demand under `"auto"`. */
export const AUTO_DEFERRED_HARNESSES = new Set(["botkins"]);
/** Normalizes the saved global tool loading setting: `"always"`, `"deferred"`, else `"auto"`. */
export const toolLoadingField = (value) => (TOOL_LOADING_VALUES.includes(value) ? value : DEFAULT_TOOL_LOADING);
/**
 * The tool loading a turn on `harnessId` (the runner's provider id: "botkins", "pi", "copilot",
 * "claude", ...) really gets: `"always"` or `"deferred"`. An explicit setting applies to every
 * harness; `"auto"` defers on the Botkins harness only.
 */
export function toolLoadingFor(settings, harnessId = "") {
  const value = toolLoadingField(settings?.toolLoading);
  if (value !== "auto") return value;
  return AUTO_DEFERRED_HARNESSES.has(String(harnessId ?? "")) ? "deferred" : "always";
}

/**
 * Resolve how deferred tools should be exposed on this turn:
 *  - `"all"`: load every allowed tool directly (no deferral, no bridge)
 *  - `"claude-gateway"`: cache-safe Anthropic `defer_loading: true` on the Claude gateway with
 *    client-side `tool_search` returning `tool_reference` blocks (Botkins, Copilot, Pi on Claude plan)
 *  - `"bridge"`: send only `"always"` tools directly + `tool_search` / `tool_get` / `tool_call` bridge
 *
 * Driven by the global `settings.toolLoading` setting through toolLoadingFor: `"auto"` (the default)
 * defers on the Botkins harness only, `"always"` and `"deferred"` apply to every harness. Native Copilot / Claude Code tool search are never selected by default
 * because they mutate the active tool list mid-session and invalidate prompt caches.
 */
export function resolveDeferralMode({ providerId = "", model = null, settings = null, hasDeferred = false, claudeGateway = true } = {}) {
  if (!hasDeferred) return "all";
  if (toolLoadingFor(settings, providerId) !== "deferred") return "all";

  const source = typeof model === "object" && model ? String(model.source ?? "") : "";
  // `claudeGateway: false`: the Botkins harness sends tools under its own names,
  // so the gateway can't mark them; the bridge finds them instead.
  const isClaudeGateway =
    claudeGateway &&
    ["copilot", "pi", "botkins"].includes(providerId) &&
    (source === "claude" || source === "botkins-claude");
  if (isClaudeGateway) return "claude-gateway";

  return "bridge";
}

/**
 * For routine and task runs, return the set of tool names used in the last N prior runs so they
 * are promoted to `"always"` for this run (still subject to `policyFor` disallowing off/denied).
 */
export function recentToolsForRun(state, { chat = null, run = null, task = null, limit = RECENT_RUN_LOOKBACK } = {}) {
  const pinned = new Set();
  if (!run || !state) return pinned;
  const isRoutine = run.scheduleId != null;
  const isTask = !!run.taskId;
  if (!isRoutine && !isTask) return pinned;

  const runs = Array.isArray(state.runs) ? state.runs : [];
  const cap = Math.max(1, Math.floor(Number(limit)) || RECENT_RUN_LOOKBACK);
  const matching = [];
  for (const prior of runs) {
    if (!prior || prior.id === run.id) continue;
    if (prior.status === "Working") continue;
    if (isRoutine) {
      if (prior.scheduleId !== run.scheduleId) continue;
      if (chat?.id && prior.chatId !== chat.id) continue;
    } else if (isTask) {
      if (!prior.taskId) continue;
      const sameTask = prior.taskId === run.taskId;
      const sameBot = !!(run.botId && prior.botId === run.botId);
      if (!sameTask && !sameBot) continue;
    }
    matching.push(prior);
  }
  matching.sort((a, b) => (Number(b.time) || 0) - (Number(a.time) || 0));

  for (const prior of matching.slice(0, cap)) {
    if (Array.isArray(prior.usedTools)) {
      for (const name of prior.usedTools) {
        if (typeof name === "string" && name && !BRIDGE_TOOL_NAMES.has(name)) pinned.add(name);
      }
    }
    if (Array.isArray(prior.steps)) {
      for (const step of prior.steps) {
        if (typeof step?.name === "string" && step.name && !BRIDGE_TOOL_NAMES.has(step.name)) {
          pinned.add(step.name);
        }
      }
    }
  }
  return pinned;
}

/** The bot's configured MCP servers with why each would have no tools, asked only when a search names a family. */
function mcpStatus(ws, bot, family, chat, task) {
  if (typeof family !== "string" || !family.trim()) return [];
  try {
    return ws?.mcpApps?.searchStatus?.(bot, chat, task) ?? [];
  } catch {
    return [];
  }
}

/**
 * A search result's counts (spec 3.9): `total_deferred` is every deferred tool in the turn whatever the family
 * filter, `family_total` those the filter keeps, and `unavailable` the configured MCP servers the filter names
 * that have no tools in the turn, each with why.
 */
function searchCounts(result, { ws, bot, chat = null, task = null, family, deferredTools }) {
  const fam = typeof family === "string" && family.trim() ? family.trim().toLowerCase() : null;
  const all = deferredTools.filter((t) => t?.name);
  const unavailable = fam ? mcpUnavailable(fam, mcpStatus(ws, bot, fam, chat, task), all) : [];
  return {
    ...result,
    total_deferred: all.length,
    family_total: fam ? all.filter((t) => matchesFamilyFilter(t, fam)).length : all.length,
    ...(unavailable.length && { unavailable }),
  };
}

/**
 * Build the `tool_search`, `tool_get`, and `tool_call` bridge tools for one turn.
 *
 * Security invariant: `tool_call` NEVER bypasses any check a tool would get when offered directly.
 * It checks BOTH:
 *   1. `ws.policyFor(bot, chat, run, task, name, { tool, family })` returns `"always"` or `"deferred"`, AND
 *   2. `name` is in `turnTools` — the exact tool list constructed by this turn's modules with their
 *      own live turn guards (read-only in routines/tasks, owner-only, panel/helper/member/channel cuts).
 */
export function createDeferralBridge({
  ws,
  bot,
  chat,
  run,
  task,
  turnTools = [],
  deferredTools = [],
  onInnerEvent = null,
} = {}) {
  if (run && onInnerEvent) {
    // Teammates record provider events on their own ask. Suppress the wrapper there, too.
    const ask = task?.childId && run.teamwork?.find(entry => entry.id === task.childId);
    markBridgeManaged(ask || run);
  }
  const turnMap = new Map(turnTools.filter((t) => t?.name && !BRIDGE_TOOL_NAMES.has(t.name)).map((t) => [t.name, t]));
  const deferredList = deferredTools.filter((t) => t?.name && turnMap.has(t.name));

  // A harness may show a prefixed name. Always prefer an exact match.
  const offeredName = (name) => {
    const raw = typeof name === "string" ? name.trim() : "";
    const bare = /^(?:mcp__botkins__|mcp__botkins_|botkins-)(.+)$/.exec(raw)?.[1];
    return !turnMap.has(raw) && bare && turnMap.has(bare) ? bare : raw;
  };
  const authorize = (name) => {
    const toolName = offeredName(name);
    if (!toolName) return { ok: false, error: "Tool name is required." };
    if (BRIDGE_TOOL_NAMES.has(toolName)) {
      return { ok: false, error: `${toolName} cannot be invoked recursively through tool_call.` };
    }
    const candidate = turnMap.get(toolName) ?? null;
    const decision = ws.policyFor(bot, chat, run, task, toolName, {
      ...(candidate ? { tool: candidate, family: candidate.family } : {}),
    });
    if (decision !== "always" && decision !== "deferred") {
      return { ok: false, error: `Tool "${toolName}" is not allowed in this turn (${decision}).` };
    }
    if (!candidate || typeof candidate.handler !== "function") {
      return { ok: false, error: `Tool "${toolName}" is not available in this turn.` };
    }
    return { ok: true, tool: candidate, name: toolName };
  };

  const checkActive = (signal) => {
    signal?.throwIfAborted();
    if (task?.stopped) throw new Error("Stopped by the user.");
  };
  const invokeOne = async (name, args, signal, prepared) => {
    checkActive(signal);
    if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
      throw new Error(`Arguments for "${name}" must be a JSON object.`);
    }
    const auth = authorize(name);
    if (!auth.ok) throw new Error(auth.error);
    const innerArgs = args ?? {};
    const innerCallId = "tc_" + randomUUID().replace(/-/g, "").slice(0, 12);
    onInnerEvent?.({
      type: "tool.execution_start",
      data: {
        toolCallId: innerCallId,
        toolName: auth.name,
        arguments: innerArgs,
        via: "tool_call",
      },
    });
    try {
      const result = prepared ? await prepared.finish(prepared.decision) : await auth.tool.handler(innerArgs, { toolCallId: innerCallId, signal });
      onInnerEvent?.({
        type: "tool.execution_complete",
        data: {
          toolCallId: innerCallId,
          toolName: auth.name,
          success: true,
          result: { content: result },
          via: "tool_call",
        },
      });
      return result;
    } catch (error) {
      const message = error?.message || String(error);
      onInnerEvent?.({
        type: "tool.execution_complete",
        data: {
          toolCallId: innerCallId,
          toolName: auth.name,
          success: false,
          error: { message },
          via: "tool_call",
        },
      });
      throw error;
    }
  };

  const toolSearch = defineTool("tool_search", {
    family: "core",
    defer: "never",
    shortDescription: "Search deferred tools available in this turn by keyword or family.",
    description:
      "Search deferred tools this bot can use in this turn. Returns up to 8 matches with each tool's name, family, and one-line description. Call tool_get(name) to inspect parameters or tool_call(name, args) to run a tool.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords describing what you need (or '*' with a family to list that family)." },
        family: { type: "string", description: "Optional tool family filter (e.g. routines, workflows, phone, panels)." },
      },
      required: ["query"],
    },
    handler: async ({ query, family } = {}) => {
      const usageCounts = ws.getToolUsage?.(bot.id) ?? {};
      const results = searchDeferredTools({
        sqlite: ws.sqlite,
        deferredTools: deferredList,
        usageCounts,
        query: String(query ?? ""),
        family: family ?? null,
        limit: MAX_SEARCH_RESULTS,
      });
      return searchCounts({ results }, { ws, bot, chat, task, family, deferredTools: deferredList });
    },
  });

  const toolGet = defineTool("tool_get", {
    family: "core",
    defer: "never",
    shortDescription: "Read the full definition, parameter schema, and examples of a tool.",
    description:
      "Return the full description, parameter schema, and input examples for a tool available in this turn.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact tool name from tool_search or your active tools." },
      },
      required: ["name"],
    },
    handler: async ({ name } = {}) => {
      const auth = authorize(name);
      if (!auth.ok) throw new Error(auth.error);
      return fullToolDefinition(auth.tool);
    },
  });

  const parallelRead = entry => parallelReadTool(turnMap.get(offeredName(entry?.name)));

  // Stop at a second write on one connector, a read, or a tool that cannot separate
  // preparation from execution. Only host-registered handlers can join the stage.
  const prepareStage = async (calls, signal, stageId, restoring) => {
    if (!task?.run || task.run !== run || task.author || task.childId || chat.helper || chat.channel || !ws.interactions?.stage) return [];
    const scopes = new Set();
    const entries = [];
    for (const call of calls) {
      const tool = turnMap.get(offeredName(call?.name));
      const scope = tool?.[PREPARE_INTERACTION];
      const args = call?.args ?? {};
      if (!scope || scopes.has(scope) || typeof args !== "object" || Array.isArray(args)) break;
      if (scope === "question" && privateQuestion(questionView(args))) break;
      if (scope !== "question") scopes.add(scope);
      entries.push({ tool, args });
    }
    if (restoring && entries.length !== calls.length) throw new Error("The saved tools are unavailable.");
    if (entries.length < 2) return [];
    const check = () => {
      checkActive(signal);
      if (!turnLive(ws, chat, task) || task.ended || ws.closing) throw new Error("This turn has ended.");
      for (const { tool } of entries) {
        const auth = authorize(tool.name);
        if (!auth.ok || auth.tool !== tool) throw new Error("This tool is no longer available. Request the group again.");
      }
    };
    check();
    const prepared = await Promise.all(entries.map(({ tool, args }) => tool.handler(structuredClone(args), { [PREPARE_INTERACTION]: true, signal })));
    const validate = () => { check(); for (const item of prepared) item.validate?.(); };
    validate();
    const identities = entries.map(({ tool }, i) => [tool[PREPARE_INTERACTION], prepared[i].binding ?? null]);
    if (restoring && JSON.stringify(identities) !== JSON.stringify(restoring.identities)) throw new Error("The connectors changed.");
    const batch = entries.length === calls.length ? { calls, identities } : undefined;
    const decisions = await ws.interactions.stage(chat, task, prepared, { signal, validate, stageId, batch });
    validate();
    return prepared.map((item, i) => ({ finish: item.finish, decision: decisions[i] }));
  };

  const invokeBatch = async (calls, signal, toolCallId, restoring) => {
    if (calls.some(call => offeredName(call?.name) === 'render_widget' && call.args?.layout))
      throw new Error('Review a widget with a single tool_call, not a batch, so its images reach you.');
    const results = new Array(calls.length);
    let next = 0;
    while (next < calls.length) {
      const start = next;
      const prepared = await prepareStage(calls.slice(start), signal, restoring?.stageId ?? (toolCallId ? `${toolCallId}:${start}` : undefined), restoring);
      if (restoring && prepared.length !== calls.length) throw new Error("Cannot safely restore this stage.");
      // Each write or unknown tool runs alone, after all earlier reads finish.
      let end = next + 1;
      if (prepared.length) end = start + prepared.length;
      else if (parallelRead(calls[next])) {
        while (end < calls.length && parallelRead(calls[end])) end++;
      }
      const worker = async () => {
        while (next < end) {
          const i = next++;
          const entry = calls[i];
          const name = typeof entry?.name === "string" ? entry.name.trim() : "";
          try {
            // Authorize when a slot opens, never when planning the batch.
            const result = await invokeOne(name, entry?.args, signal, prepared[i - start]);
            results[i] = { name, ok: true, result };
          } catch (error) {
            checkActive(signal);
            results[i] = { name, ok: false, error: error?.message || String(error) };
          }
        }
      };
      await Promise.all(Array.from({ length: prepared.length ? 1 : Math.min(end - next, MAX_PARALLEL_READS) }, worker));
    }
    return { results };
  };

  const toolCall = defineTool("tool_call", {
    family: "core",
    defer: "never",
    shortDescription: "Run one deferred tool (name + args) or a batch of up to 10 calls.",
    description:
      "Run a deferred tool available in this turn with the same permission and turn-kind checks as a direct call. Pass { name, args } for one call, or { calls: [{ name, args }, ...] } for a batch of up to 10 calls.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Tool name to invoke (for a single call)." },
        args: { type: "object", description: "Arguments object for the tool (for a single call)." },
        calls: {
          type: "array",
          maxItems: MAX_BATCH_CALLS,
          description: "Group independent reads together. Adjacent verified reads run in parallel. Other calls run alone in order. Results stay in request order.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              args: { type: "object" },
            },
            required: ["name"],
          },
        },
      },
    },
    handler: async ({ name, args, calls } = {}, { signal, toolCallId } = {}) => {
      if (Array.isArray(calls)) {
        if (!calls.length) throw new Error("calls must contain at least one tool call.");
        if (calls.length > MAX_BATCH_CALLS) {
          throw new Error(`At most ${MAX_BATCH_CALLS} tool calls are allowed in one batch.`);
        }
        return invokeBatch(calls, signal, toolCallId);
      }
      if (!name || typeof name !== "string") {
        throw new Error("Provide either { name, args } or { calls: [{ name, args }] }.");
      }
      return invokeOne(name, args, signal);
    },
  });

  if (task?.recovering && task.run === run) task.restoreBatch = (saved, signal) => invokeBatch(saved.calls, signal, undefined, saved);
  return [toolSearch, toolGet, toolCall];
}

/**
 * Builds the single always-loaded `tool_search` tool for the Claude gateway deferral path.
 * Queries the gateway's live per-session deferred catalog (covering Botkins tools, connected MCP
 * servers, and non-core built-ins, strictly excluding disabled tools) and returns `tool_references`
 * that `harness/claude.mjs` materializes into Anthropic `{ type: "tool_reference", tool_name }`
 * content blocks without mutating the cached `tools` array.
 */
export function createClaudeGatewaySearchTool({
  ws = null,
  bot = null,
  chat = null,
  task = null,
  sessionKey = null,
  gateway = null,
  deferredTools = [],
} = {}) {
  return defineTool("tool_search", {
    family: "core",
    defer: "never",
    skipPermission: true,
    shortDescription: "Search on-demand tools and load their schemas into this turn.",
    description:
      "Search on-demand tools (Botkins capabilities, connected MCP servers, Home Assistant, Composio apps, phone, browser, workflows, etc.) by keyword, family, or regex. Matching tools are loaded into your active tool set automatically via tool references so you can call them directly on your next step.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords, regex pattern (e.g. '/light|lamp/i' or 'Home_Assistant.*'), or '*' with a family to list that family.",
        },
        family: {
          type: "string",
          description: "Optional tool family or MCP server filter (e.g. routines, workflows, phone, browser, home_assistant, composio).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 12,
          description: "Maximum number of matching tools to load (default 8, max 12).",
        },
      },
      required: ["query"],
    },
    handler: async ({ query, family, limit } = {}) => {
      const usageCounts = bot?.id ? (ws?.getToolUsage?.(bot.id) ?? null) : null;
      if (gateway?.searchClaudeTools && sessionKey) {
        return gateway.searchClaudeTools(sessionKey, {
          query: String(query ?? ""),
          family: family ?? null,
          limit,
          extraTools: deferredTools,
          usageCounts,
          mcpServers: mcpStatus(ws, bot, family, chat, task),
        });
      }
      const results = searchDeferredTools({
        sqlite: ws?.sqlite ?? null,
        deferredTools,
        usageCounts,
        query: String(query ?? ""),
        family: family ?? null,
        limit: limit ?? MAX_SEARCH_RESULTS,
      });
      return searchCounts(
        {
          query: String(query ?? "").trim(),
          matches: results,
          tool_references: results.map((r) => r.name),
        },
        { ws, bot, chat, task, family, deferredTools },
      );
    },
  });
}
