// Each MCP server's last good tool list, kept in workspace.db (`mcp_tool_catalog`, `mcp_server_state`,
// `mcp_tool_catalog_fts`; desktop/workspace-sqlite.mjs) and mirrored in memory. A turn's MCP tools come
// from here, never from whether a connection is up: a cold, slow or idle-closed server keeps its tools
// listed, and only a call needs the connection (spec: wiki projects/botkins/mcp-connection-lifecycle-and-tool-visibility.md, 3.2).
//
//   - `replace(ident, tools)` runs on every successful tools/list and on tools/list_changed. It is the one
//     way rows change for a listing server: a failed or timed-out list changes nothing.
//   - Rows survive a restart. They go when the server is removed or its plugin uninstalled (`remove`,
//     `removePrefix`), and are only hidden (by the caller) while it is off.
//   - A server whose settings changed (`server_key` differs) is still served from its old rows until a list succeeds.
//
// Rows hold no secret: a tool's definition is what the server says of its own tools, `server_key` is a
// hash of the settings, and `last_error` is a short scrubbed reason. `fail_key` is the settings hash the last
// failure counted under (it can differ from `server_key`, which changes only when a list succeeds), so the
// backoff for new settings survives a restart.
import { createHash } from "node:crypto";

/** Rows older than this get a background list at the next turn that uses the server, without waiting for it. */
export const STALE_LIST_MS = 24 * 60 * 60_000;
const MAX_ERROR = 160;
/** Backoff for background work after n failures in a row: 30 s × 2^(n-1), at most 10 min, ±20% (spec 3.5). */
const BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 10 * 60_000;
/** Failures that say nothing about whether the server is up (a bad argument, a tool it dropped) don't back it off. */
const NO_BACKOFF = new Set(["mcp_protocol", "mcp_tool_missing"]);

export function backoffMs(failures, random = Math.random) {
  const base = Math.min(BACKOFF_MS * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS);
  return Math.round(base * (0.8 + 0.4 * random()));
}

const str = (value) => (typeof value === "string" ? value : "");

const ERROR_WORDS = { mcp_unreachable: "unreachable", mcp_auth: "needs sign-in", mcp_timeout: "timing out", mcp_protocol: "failing", mcp_tool_missing: "failing" };
const clockTime = (at) => {
  const date = new Date(Number(at));
  return Number.isFinite(date.getTime()) ? String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0") : "";
};

/**
 * Why a configured server has no tool in a turn, for a tool_search that names its family (spec 3.9), from its
 * catalog rows (`tools`, null when never listed) and its `mcp_server_state` row. Never a secret: `last_error` is scrubbed.
 */
export function unavailableReason({ tools = null, state = null, enabled = true, off = false } = {}) {
  if (!enabled) return "switched off in Settings > MCP servers";
  if (off) return "off for this bot";
  const code = state?.last_error_code;
  const since = code && state?.last_error_at ? clockTime(state.last_error_at) : "";
  const why = code ? (ERROR_WORDS[code] ?? "failing") + (since ? " since " + since : "") + (state.last_error ? ": " + str(state.last_error).slice(0, MAX_ERROR) : "") : "";
  if (!Array.isArray(tools)) return "no tools listed yet" + (why ? " (" + why + ")" : "");
  if (!tools.length) return "it lists no tools";
  return "its tools aren't available in this turn" + (why ? " (" + why + ")" : "");
}

/** What is kept of a tool: what a turn and a view need, never the rest of `_meta`. */
export function storedDefinition(tool) {
  const meta = {};
  if (tool?._meta?.ui && typeof tool._meta.ui === "object") meta.ui = tool._meta.ui;
  if (typeof tool?._meta?.["ui/resourceUri"] === "string") meta["ui/resourceUri"] = tool._meta["ui/resourceUri"];
  return {
    name: tool.name,
    ...(typeof tool.title === "string" && { title: tool.title }),
    ...(typeof tool.description === "string" && { description: tool.description }),
    inputSchema: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object", properties: {} },
    ...(tool.outputSchema && typeof tool.outputSchema === "object" && { outputSchema: tool.outputSchema }),
    ...(tool.annotations && typeof tool.annotations === "object" && { annotations: tool.annotations }),
    ...(Object.keys(meta).length && { _meta: meta }),
  };
}

function searchText(proxy, definition) {
  const parts = [proxy, proxy.replace(/[_-]+/g, " "), str(definition.title), str(definition.description).slice(0, 500)];
  const props = definition.inputSchema?.properties;
  if (props && typeof props === "object") for (const [key, value] of Object.entries(props)) parts.push(key, typeof value?.description === "string" ? value.description.slice(0, 200) : "");
  return parts.filter(Boolean).join(" ");
}

export class McpCatalog {
  /** `store` is the SqliteWorkspaceStore (null on the JSON backend: memory only). `proxy(name, tool)` is the model's name of a tool. */
  constructor({ store = null, proxy, now = Date.now, random = Math.random } = {}) {
    this.store = store;
    this.proxy = proxy;
    this.now = now;
    this.random = random;
    /** server id → { key, name, family, listedAt, tools: [definition] } */
    this.servers = new Map();
    /** server id → mcp_server_state row */
    this.states = new Map();
    this.load();
  }
  load() {
    this.servers.clear();
    this.states.clear();
    let loaded = { tools: [], states: [] };
    try {
      loaded = this.store?.loadMcpCatalog?.() ?? loaded;
    } catch {
      // An unreadable catalog starts empty; the next lists fill it again.
    }
    for (const row of loaded.tools) {
      let definition;
      try {
        definition = JSON.parse(row.definition_json);
      } catch {
        continue;
      }
      const entry = this.servers.get(row.server_id) ?? { key: row.server_key, name: row.server_name, family: row.family, listedAt: 0, tools: [] };
      entry.tools.push(definition);
      entry.listedAt = Math.max(entry.listedAt, Number(row.listed_at) || 0);
      this.servers.set(row.server_id, entry);
    }
    for (const row of loaded.states) this.states.set(row.server_id, { ...row });
    // A server that listed no tools has a state row and no tool rows: it was still listed.
    for (const [id, state] of this.states) {
      if (!this.servers.has(id) && state.last_list_at) this.servers.set(id, { key: state.server_key, name: id, family: "", listedAt: Number(state.last_list_at) || 0, tools: [] });
    }
  }
  /** The stored definitions of a server's tools, or null when it was never listed. */
  toolsFor(id) {
    return this.servers.get(id)?.tools ?? null;
  }
  has(id) {
    return this.servers.has(id);
  }
  /** Whether the rows were listed under other settings than `key` (still served until a list succeeds). */
  stale(id, key) {
    const entry = this.servers.get(id);
    return !!entry && entry.key !== key;
  }
  /** Whether the last good list is older than STALE_LIST_MS. */
  old(id, now = this.now()) {
    const entry = this.servers.get(id);
    return !!entry && now - entry.listedAt > STALE_LIST_MS;
  }
  state(id) {
    return this.states.get(id) ?? null;
  }
  ids() {
    return [...new Set([...this.servers.keys(), ...this.states.keys()])];
  }
  /**
   * A successful tools/list of a server: { id, key, name, family }. The tools it returned replace the
   * server's rows (what it no longer returns is deleted), in one transaction.
   */
  replace({ id, key, name, family }, tools, at = this.now()) {
    const seen = new Set();
    const definitions = [];
    const rows = [];
    for (const tool of Array.isArray(tools) ? tools : []) {
      if (!tool || typeof tool.name !== "string" || !tool.name || seen.has(tool.name)) continue;
      seen.add(tool.name);
      const definition = storedDefinition(tool);
      const json = JSON.stringify(definition);
      const proxy = this.proxy(name, tool.name);
      definitions.push(definition);
      rows.push({
        server_key: key,
        server_name: name,
        tool_name: tool.name,
        proxy_name: proxy,
        family,
        short_description: (str(definition.description) || str(definition.title) || tool.name).replace(/\s+/g, " ").slice(0, 200),
        definition_json: json,
        hash: createHash("sha256").update(json).digest("hex"),
        listed_at: at,
        search_text: searchText(proxy, definition),
      });
    }
    const state = { ...(this.states.get(id) ?? {}), server_id: id, server_key: key, fail_key: key, last_list_at: at, last_ok_at: at, last_error: null, last_error_code: null, last_error_at: null, failures: 0, next_retry_at: null };
    this.store?.replaceMcpServerTools?.(id, rows, state);
    this.servers.set(id, { key, name, family, listedAt: at, tools: definitions });
    this.states.set(id, state);
  }
  /**
   * A connect, list or call failed: the rows stay, the state says why, and background work backs off
   * (`next_retry_at`). Failures under other settings (`key`) don't count. `reason` must already be scrubbed.
   */
  failed({ id, key }, code, reason, at = this.now()) {
    const prev = this.states.get(id) ?? {};
    const sameSettings = (prev.fail_key ?? prev.server_key ?? key) === key;
    const before = sameSettings ? Number(prev.failures) || 0 : 0;
    const counts = !NO_BACKOFF.has(code);
    const failures = counts ? before + 1 : before;
    const state = {
      ...prev,
      server_id: id,
      server_key: prev.server_key ?? key,
      fail_key: key,
      last_error: str(reason).replace(/\s+/g, " ").slice(0, MAX_ERROR),
      last_error_code: code,
      last_error_at: at,
      failures,
      next_retry_at: counts ? at + backoffMs(failures, this.random) : sameSettings ? (prev.next_retry_at ?? null) : null,
    };
    this.states.set(id, state);
    try {
      this.store?.setMcpServerState?.(id, state);
    } catch {
      // The state is advice for Settings and backoff; the call's own error is what matters.
    }
  }
  /** Whether background work for a server under these settings waits (its `next_retry_at` is still ahead). */
  backingOff({ id, key }, at = this.now()) {
    const state = this.states.get(id);
    if (!state?.next_retry_at || (state.fail_key ?? state.server_key) !== key) return false;
    return state.next_retry_at > at;
  }
  /** A call or connect succeeded. */
  ok({ id, key }, at = this.now()) {
    const prev = this.states.get(id);
    if (prev && !prev.failures && prev.last_ok_at && at - prev.last_ok_at < 60_000) return;
    const state = { ...(prev ?? {}), server_id: id, server_key: prev?.server_key ?? key, fail_key: key, last_ok_at: at, failures: 0, last_error: null, last_error_code: null, last_error_at: null, next_retry_at: null };
    this.states.set(id, state);
    try {
      this.store?.setMcpServerState?.(id, state);
    } catch {}
  }
  /** One tool the server disowned goes, when its list couldn't be fetched again. Settings that changed meanwhile keep their rows. */
  dropTool({ id, key }, toolName) {
    const entry = this.servers.get(id);
    if (!entry || entry.key !== key || !entry.tools.some((tool) => tool?.name === toolName)) return;
    entry.tools = entry.tools.filter((tool) => tool?.name !== toolName);
    try {
      this.store?.deleteMcpServerTool?.(id, toolName);
    } catch {}
  }
  /** A server is removed: its rows and its state go. */
  remove(id) {
    this.servers.delete(id);
    this.states.delete(id);
    this.store?.deleteMcpServer?.(id);
  }
  /** Every server whose id starts so (a plugin's servers, `plugin-mcp:<pluginId>:`). */
  removePrefix(prefix) {
    for (const id of this.ids()) if (id.startsWith(prefix)) this.remove(id);
  }
}
