// Per-connector Background Sync policy ("allow" | "deny", unset defaults to "allow").
// Denied connectors stay usable in interactive chats, while proactive sweeps, unattended routines,
// panel refreshes, and upkeep passes never read them (enforced in code, never prompt-only).

import { MCP_URL as COMPOSIO_MCP_URL, composioServer } from "./composio.mjs";
import { personalAccountPerson } from "./continuity-guard.mjs";

export const BACKGROUND_SYNC_CAPABILITY = "background-sync-v1";
export const BACKGROUND_SYNC_VALUES = ["allow", "deny"];
export const BACKGROUND_SYNC_MAC_SOURCES = ["imessage", "mail"];
export const COMPOSIO_META_TOOLS = new Set([
  "COMPOSIO_MULTI_EXECUTE_TOOL",
  "COMPOSIO_SEARCH_TOOLS",
  "COMPOSIO_MANAGE_CONNECTIONS",
]);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_COMPOSIO_SLUGS = 200;

export const defaultBackgroundSync = () => ({ mac: {}, composio: {} });

/** Normalizes a backgroundSync value: omitted/null/empty returns undefined (treated as "allow"). */
export function normalizeBackgroundSync(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "allow" || value === "deny") return value;
  throw new Error("Choose allow or deny for background sync.");
}

/** Normalizes a Composio toolkit slug to lowercase, or returns "" when invalid. */
export function normalizeToolkitSlug(value) {
  if (typeof value !== "string") return "";
  const slug = value.trim().toLowerCase();
  return SLUG_RE.test(slug) ? slug : "";
}

/** Validates and normalizes `settings.backgroundSync` (`{ mac, composio }`). */
export function backgroundSyncField(value, current = defaultBackgroundSync()) {
  const baseMac = {};
  if (current?.mac && typeof current.mac === "object") {
    for (const source of BACKGROUND_SYNC_MAC_SOURCES) {
      if (current.mac[source] === "allow" || current.mac[source] === "deny") baseMac[source] = current.mac[source];
    }
  }
  const baseComposio = {};
  if (current?.composio && typeof current.composio === "object") {
    for (const [raw, setting] of Object.entries(current.composio).slice(0, MAX_COMPOSIO_SLUGS)) {
      const slug = normalizeToolkitSlug(raw);
      if (slug && (setting === "allow" || setting === "deny")) baseComposio[slug] = setting;
    }
  }
  if (value === undefined || value === null) return { mac: baseMac, composio: baseComposio };
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid backgroundSync settings.");

  const mac = value.mac === undefined ? baseMac : {};
  if (value.mac !== undefined) {
    if (!value.mac || typeof value.mac !== "object" || Array.isArray(value.mac)) {
      throw new Error("Invalid backgroundSync.mac settings.");
    }
    for (const [source, raw] of Object.entries(value.mac)) {
      if (!BACKGROUND_SYNC_MAC_SOURCES.includes(source)) throw new Error("Unknown Mac source: " + source);
      const setting = normalizeBackgroundSync(raw);
      if (setting) mac[source] = setting;
    }
  }

  const composio = value.composio === undefined ? baseComposio : {};
  if (value.composio !== undefined) {
    if (!value.composio || typeof value.composio !== "object" || Array.isArray(value.composio)) {
      throw new Error("Invalid backgroundSync.composio settings.");
    }
    const entries = Object.entries(value.composio);
    if (entries.length > MAX_COMPOSIO_SLUGS) throw new Error("Too many Composio backgroundSync entries.");
    for (const [rawSlug, rawSetting] of entries) {
      const slug = normalizeToolkitSlug(rawSlug);
      if (!slug) throw new Error("Invalid Composio toolkit slug.");
      const setting = normalizeBackgroundSync(rawSetting);
      if (setting) composio[slug] = setting;
    }
  }

  return { mac, composio };
}

/** True when a turn runs without a person present: proactive sweeps, routines, panel refreshes, or upkeep passes. */
export function isBackgroundTurn(_chat, run) {
  return Boolean(run?.proactive || run?.scheduleId != null || run?.panelId != null || run?.upkeep || run?.inbox?.unattended);
}

/** Whether an MCP server is allowed during background turns. Unset defaults to allowed. */
export function isMcpServerAllowedInBackground(server) {
  return server?.backgroundSync !== "deny";
}

/** Effective backgroundSync value for an MCP server ("allow" | "deny"). */
export function mcpServerBackgroundSync(server) {
  return server?.backgroundSync === "deny" ? "deny" : "allow";
}

/** Whether a Mac source ("imessage" | "mail") is allowed during background turns. Unset defaults to allowed. */
export function isMacSourceAllowedInBackground(settings, source) {
  return settings?.backgroundSync?.mac?.[source] !== "deny";
}

/** Effective backgroundSync value for a Mac source ("allow" | "deny"). */
export function macSourceBackgroundSync(settings, source) {
  return settings?.backgroundSync?.mac?.[source] === "deny" ? "deny" : "allow";
}

/** True when a remote MCP server config points to Composio's MCP endpoint, regardless of display name or ID. */
export function isComposioEndpoint(config) {
  if (!config || typeof config !== "object") return false;
  if (config.type === "stdio") return false;
  if (typeof config.url !== "string") return false;
  const trimmed = config.url.trim();
  if (!trimmed) return false;
  if (trimmed.replace(/\/+$/, "").toLowerCase() === COMPOSIO_MCP_URL) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
    if (host === "connect.composio.dev" && (path === "/mcp" || path.startsWith("/mcp/"))) return true;
    if (host === "backend.composio.dev" && (path === "/mcp" || path.endsWith("/mcp") || path.includes("/mcp/"))) return true;
  } catch {
    return false;
  }
  return false;
}

/**
 * Whether an MCP server object represents a Composio server.
 * Identifies Composio canonically by endpoint URL or workspace `composioServer()` identity
 * across renamed UUID-backed connections and direct/plugin configs, with name/id fallback for unit fixtures.
 */
export function isComposioServer(server, servers) {
  if (!server || typeof server !== "object") return false;
  if (isComposioEndpoint(server) || isComposioEndpoint(server._directConfig)) return true;
  if (Array.isArray(servers) && !server._directConfig && server === composioServer(servers)) return true;
  return server.id === "composio" || String(server.name || "").trim().toLowerCase() === "composio";
}

/** Finds the canonical Composio server record in a workspace server list. */
export function findComposioServer(servers) {
  if (!Array.isArray(servers)) return undefined;
  return composioServer(servers) ?? servers.find((server) => isComposioServer(server, servers));
}

/** Set of normalized Composio toolkit slugs set to "deny" in workspace settings. */
export function deniedComposioToolkits(settings) {
  const denied = new Set();
  const map = settings?.backgroundSync?.composio;
  if (!map || typeof map !== "object") return denied;
  for (const [raw, value] of Object.entries(map)) {
    if (value !== "deny") continue;
    const slug = normalizeToolkitSlug(raw);
    if (slug) denied.add(slug);
  }
  return denied;
}

/** Effective backgroundSync value for a Composio toolkit slug ("allow" | "deny"). */
export function composioToolkitBackgroundSync(settings, slug) {
  const clean = normalizeToolkitSlug(slug);
  if (!clean) return "allow";
  return settings?.backgroundSync?.composio?.[clean] === "deny" ? "deny" : "allow";
}

/** Whether a Composio toolkit may be read in background turns (checks both the Composio server and the toolkit slug). */
export function isComposioToolkitAllowedInBackground(ws, slug) {
  const servers = ws?.integrations?.servers ?? [];
  const composio = findComposioServer(servers);
  if (composio && !isMcpServerAllowedInBackground(composio)) return false;
  const clean = normalizeToolkitSlug(slug);
  if (!clean) return true;
  return !deniedComposioToolkits(ws?.state?.settings).has(clean);
}

/** Returns the matching denied slug if `name` belongs to a denied Composio toolkit, else "". */
export function matchDeniedComposioSlug(name, deniedSlugs) {
  if (!deniedSlugs?.size || typeof name !== "string") return "";
  const stripped = name.trim().replace(/^composio__/i, "");
  if (!stripped) return "";
  const upper = stripped.toUpperCase();
  if (COMPOSIO_META_TOOLS.has(upper) || upper.startsWith("COMPOSIO_")) return "";
  const lower = stripped.toLowerCase();
  const compactName = lower.replace(/[-_]/g, "");
  for (const slug of deniedSlugs) {
    if (lower === slug || lower.startsWith(slug + "_") || lower.startsWith(slug + "-")) return slug;
    const compactSlug = slug.replace(/[-_]/g, "");
    if (compactSlug && (lower === compactSlug || lower.startsWith(compactSlug + "_") || compactName === compactSlug)) {
      return slug;
    }
  }
  return "";
}

/** Returns the denied Composio toolkit slug for a direct Composio tool call in background, or "". */
export function composioToolBlockedInBackground(settings, toolName) {
  const denied = deniedComposioToolkits(settings);
  if (!denied.size) return "";
  return matchDeniedComposioSlug(toolName, denied);
}

function collectDeniedFromValue(value, denied, found) {
  if (!value) return;
  if (typeof value === "string") {
    const matched = matchDeniedComposioSlug(value, denied);
    if (matched) found.add(matched);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDeniedFromValue(item, denied, found);
    return;
  }
  if (typeof value === "object") {
    for (const key of ["tool_slug", "toolSlug", "slug", "name", "toolkit", "toolkit_slug", "toolkitSlug", "app", "appName"]) {
      if (typeof value[key] === "string") collectDeniedFromValue(value[key], denied, found);
    }
    for (const key of ["toolkits", "apps", "tools", "queries"]) {
      if (Array.isArray(value[key])) collectDeniedFromValue(value[key], denied, found);
    }
  }
}

/**
 * Inspects arguments to a Composio meta-tool (`COMPOSIO_MULTI_EXECUTE_TOOL`, `COMPOSIO_SEARCH_TOOLS`,
 * `COMPOSIO_MANAGE_CONNECTIONS`) during background turns and returns any referenced denied toolkit slugs.
 */
export function composioMetaToolDeniedSlugs(settings, toolName, args) {
  const bare = String(toolName || "").replace(/^composio__/i, "").toUpperCase();
  if (!COMPOSIO_META_TOOLS.has(bare)) return [];
  const denied = deniedComposioToolkits(settings);
  if (!denied.size) return [];
  const found = new Set();
  if (args && typeof args === "object") {
    if (bare === "COMPOSIO_MULTI_EXECUTE_TOOL") {
      collectDeniedFromValue(args.tools, denied, found);
      for (const key of ["tool_slug", "toolSlug", "name", "slug", "toolkit", "toolkit_slug", "app", "toolkits", "apps"]) {
        collectDeniedFromValue(args[key], denied, found);
      }
    } else if (bare === "COMPOSIO_SEARCH_TOOLS") {
      for (const key of ["toolkits", "toolkit", "toolkit_slug", "toolkitSlug", "app", "apps", "queries"]) {
        collectDeniedFromValue(args[key], denied, found);
      }
    } else if (bare === "COMPOSIO_MANAGE_CONNECTIONS") {
      for (const key of ["toolkits", "toolkit", "toolkit_slug", "toolkitSlug", "app", "apps"]) {
        collectDeniedFromValue(args[key], denied, found);
      }
    }
  }
  return [...found];
}

function isDeniedToolRecord(item, denied) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  for (const key of ["tool_slug", "toolSlug", "slug", "name", "toolkit", "toolkit_slug", "toolkitSlug", "app", "appName"]) {
    if (typeof item[key] === "string" && matchDeniedComposioSlug(item[key], denied)) return true;
  }
  return false;
}

function stripDeniedJson(value, denied, depth = 0) {
  if (depth > 16 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value
      .filter((item) => !isDeniedToolRecord(item, denied))
      .map((item) => stripDeniedJson(item, denied, depth + 1));
  }
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    if (isDeniedToolRecord(inner, denied)) continue;
    out[key] = stripDeniedJson(inner, denied, depth + 1);
  }
  return out;
}

/** Strips denied toolkit tool entries from a `COMPOSIO_SEARCH_TOOLS` MCP result during background turns. */
export function filterComposioSearchResult(settings, result) {
  const denied = deniedComposioToolkits(settings);
  if (!denied.size || !result || typeof result !== "object") return result;
  const next = { ...result };
  if (result.structuredContent && typeof result.structuredContent === "object") {
    next.structuredContent = stripDeniedJson(result.structuredContent, denied);
  }
  if (Array.isArray(result.content)) {
    next.content = result.content.map((part) => {
      if (part?.type !== "text" || typeof part.text !== "string") return part;
      try {
        const parsed = JSON.parse(part.text);
        const filtered = stripDeniedJson(parsed, denied);
        return { ...part, text: JSON.stringify(filtered) };
      } catch {
        return part;
      }
    });
  }
  return next;
}

/** Shared server predicate for background turns (proactive sweeps, unattended routines, and upkeep passes). */
export function allowBackgroundServer(ws, bot, server) {
  if (!server) return false;
  const servers = ws?.integrations?.servers ?? [];
  const canonicalComposio = findComposioServer(servers);
  if (typeof server === "string") {
    const found = servers.find((item) => item.name === server);
    if (found && !isMcpServerAllowedInBackground(found)) return false;
    if (found && isComposioServer(found, servers) && canonicalComposio && !isMcpServerAllowedInBackground(canonicalComposio)) return false;
    return ws?.mcpServerPolicy?.(bot, server)?.setting !== "off";
  }
  if (!isMcpServerAllowedInBackground(server)) return false;
  if (isComposioServer(server, servers) && canonicalComposio && !isMcpServerAllowedInBackground(canonicalComposio)) return false;
  return ws?.mcpServerPolicy?.(bot, server.name)?.setting !== "off";
}

/**
 * Route the whole allowed catalog through the host so each result has provenance.
 * Enforces `backgroundSync !== "deny"` across MCP servers, Mac sources, and Composio toolkits
 * (including Composio meta-tools inside `mcpApps.invoke()`).
 */
export async function prepareBackgroundTools(ws, bot, chat, run, task, { extraServers = [], localTools } = {}) {
  const allowServer = (server) => allowBackgroundServer(ws, bot, server);
  // The chat's person's accounts only; a turn whose people may not use MCP gets none of the stored servers.
  const access = ws.accessForTurn?.(chat, task);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true, allowServer, extraServers, person: personalAccountPerson(ws, chat, task), stored: access?.mcp !== false });
  const mcp = ws.mcpApps.tools(bot, chat, run, task, routed);
  const local = localTools ?? ws.mac.tools(bot, chat, run, task);
  return [...local, ...mcp].filter((tool) =>
    ["always", "deferred"].includes(ws.policyFor(bot, chat, run, task, tool.name, { tool, family: tool.family })));
}

export function prepareUpkeepTools(ws, bot, chat, run, task) {
  return prepareBackgroundTools(ws, bot, chat, { ...run, upkeep: true }, task);
}
