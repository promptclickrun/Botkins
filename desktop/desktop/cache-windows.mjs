// Prompt cache window tracking across all providers and harnesses (#843).
// Records one row per model request (and prefix-breaking events) in workspace SQLite `cache_windows`
// with zero prompt text, computes TTL expiry/refresh, detects 1h->5m downgrades once per session,
// counts TTL-expired cold misses, and formats cache status for context meters, `[meter]`, Usage > Context,
// Link RPCs, and `botkins usage cache <chat>`.

import { createHash } from "node:crypto";
import { canonicalModelId } from "./model-ids.mjs";
import { normalizeHarnessEngine } from "./harness/engines.mjs";

export const TTL_5M_MS = 5 * 60_000;
export const TTL_1H_MS = 60 * 60_000;
export const TTL_24H_MS = 24 * 60 * 60_000;
/** Conservative estimate for providers with automatic server-side prompt caching (OpenAI, Gemini, etc.). */
export const AUTO_CACHE_EST_MS = 5 * 60_000;
/** Minimum prompt size where OpenAI / Gemini implicit server-side caching engages. */
const AUTO_CACHE_MIN_TOKENS = 1024;

export const BREAK_REASONS = new Set(["compaction", "model_switch", "tool_set_change", "new_session"]);

const nonNegInt = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/**
 * True when `rowModel` belongs to the same model (or resolved version / Claude alias) as `primaryModel`.
 * Used to distinguish main-agent requests from helper/sub-model calls (for example Haiku alongside Opus).
 */
export function isSameModelFamily(rowModel, primaryModel) {
  const norm = (value) => String(value ?? "").trim().toLowerCase().split("/").at(-1) ?? "";
  const row = norm(rowModel);
  const primary = norm(primaryModel);
  if (!row || !primary || primary === "auto" || primary === "default") return true;
  if (row === primary || canonicalModelId(row) === canonicalModelId(primary)) return true;
  const startsWithDelim = (a, b) => a.startsWith(b) && /^[-:@.]/.test(a.slice(b.length));
  if (startsWithDelim(row, primary) || startsWithDelim(primary, row)) return true;
  if ((primary === "opus" || primary === "sonnet" || primary === "haiku") && (row.includes("claude-" + primary) || row.includes("-" + primary + "-") || row.endsWith("-" + primary))) {
    return true;
  }
  return false;
}

/** True when provider/model speaks Anthropic explicit ephemeral caching (5m / 1h TTL). */
function isAnthropicCacheTarget({ provider, model, api }) {
  if (api === "anthropic-messages") return true;
  const p = String(provider ?? "").toLowerCase();
  const m = String(model ?? "").toLowerCase();
  if (p === "claude" || p === "anthropic") return true;
  if (m.includes("claude")) return true;
  return false;
}

/** True when provider/model uses automatic server-side prompt caching with no exact reported TTL. */
function isAutoCacheTarget({ provider, model, api }) {
  if (api === "openai-responses" || api === "openai-completions" || api === "google-generative-ai") {
    const p = String(provider ?? "").toLowerCase();
    if (p === "ollama" || p === "lmstudio" || p === "local") return false;
  }
  const p = String(provider ?? "").toLowerCase();
  const m = String(model ?? "").toLowerCase();
  if (["codex", "chatgpt", "openai", "google", "gemini", "deepseek", "xai", "grok", "moonshot", "kimi", "minimax"].includes(p)) {
    return true;
  }
  if (/^(?:gpt-|o[134](?:$|-)|chatgpt-|gemini-|deepseek|grok-|kimi-|qwen)/i.test(m.split("/").at(-1) ?? "")) {
    return true;
  }
  return false;
}

/**
 * Classifies how a provider/model handles prompt caching and what TTL Botkins requested (if explicit).
 * Returns `{ mode: 'explicit' | 'auto' | 'unknown', ttlRequestedMs: number | null, estimated: boolean, estTtlMs: number | null }`.
 */
export function classifyProviderCache({ provider = "", model = "", harness = "", api = "", cacheRetention = null, ttlRequestedMs = undefined } = {}) {
  const explicitRequested =
    ttlRequestedMs === null
      ? null
      : Number.isFinite(ttlRequestedMs) && ttlRequestedMs > 0
        ? Math.floor(ttlRequestedMs)
        : undefined;

  if (isAnthropicCacheTarget({ provider, model, api })) {
    let requested = explicitRequested;
    if (requested === undefined) {
      const p = String(provider ?? "").toLowerCase();
      const h = String(harness ?? "").toLowerCase();
      // Both built-in harnesses and Pi can set the cache_control TTL on Anthropic Messages.
      const botkinsControlsTtl =
        normalizeHarnessEngine(h) !== undefined ||
        h === "pi" ||
        api === "anthropic-messages" ||
        p === "anthropic";
      if (botkinsControlsTtl && cacheRetention === "long") requested = TTL_1H_MS;
      else if (botkinsControlsTtl && cacheRetention === "short") requested = TTL_5M_MS;
      else requested = null;
    }
    return { mode: "explicit", ttlRequestedMs: requested, estimated: false, estTtlMs: null };
  }

  if (isAutoCacheTarget({ provider, model, api })) {
    let requested = explicitRequested ?? null;
    if (requested === null && cacheRetention === "long" && String(provider ?? "").toLowerCase() === "copilot") {
      requested = TTL_24H_MS;
    }
    const estTtlMs = requested === TTL_24H_MS ? TTL_24H_MS : AUTO_CACHE_EST_MS;
    return { mode: "auto", ttlRequestedMs: requested, estimated: true, estTtlMs };
  }

  return { mode: "unknown", ttlRequestedMs: explicitRequested ?? null, estimated: false, estTtlMs: null };
}

/**
 * Deterministic short hash of a session's active tool/MCP/skill surface (opaque hex digest; stores no prompt text).
 * Returns null when no tool metadata is supplied.
 */
export function toolSetHash({ tools, mcpServers, skills } = {}) {
  if (!tools && !mcpServers && !skills) return null;
  const toolNames = Array.isArray(tools)
    ? tools
        .map((t) => (typeof t === "string" ? t : String(t?.name ?? t?.function?.name ?? "")))
        .filter(Boolean)
        .sort()
    : [];
  const serverNames =
    mcpServers && typeof mcpServers === "object" && !Array.isArray(mcpServers)
      ? Object.keys(mcpServers).sort()
      : Array.isArray(mcpServers)
        ? mcpServers.map((s) => String(s)).sort()
        : [];
  const skillNames = Array.isArray(skills)
    ? skills.map((s) => (typeof s === "string" ? s : String(s?.name ?? ""))).filter(Boolean).sort()
    : [];
  const payload = JSON.stringify({ t: toolNames, m: serverNames, s: skillNames });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/**
 * Pure transition for one model request against its prefix's previous row (or a newer chat-level break).
 * Returns `{ breakRow: object | null, row: object, priorExpired: boolean, coldMiss: boolean, ttlMismatch: boolean, isFirstSessionMismatch: boolean }`.
 */
export function computeCacheWindowRow(input, prevRow = null, { hasSessionMismatch = false } = {}) {
  const chatId = String(input.chatId ?? "");
  const sessionId = input.sessionId ? String(input.sessionId) : null;
  const runId = String(input.runId ?? "");
  const provider = String(input.provider ?? "unknown");
  const model = String(input.model ?? "unknown");
  const harness = input.harness ? normalizeHarnessEngine(input.harness) ?? String(input.harness) : null;
  const scope = input.scope === "aux" ? "aux" : "main";
  const at = Number.isFinite(input.at) ? Math.floor(input.at) : Date.now();
  const writeTokens = nonNegInt(input.writeTokens);
  const write1hTokens = Math.min(writeTokens, nonNegInt(input.write1hTokens));
  const readTokens = nonNegInt(input.readTokens);
  const inputTokens = nonNegInt(input.inputTokens);
  const toolHash = input.toolSetHash ? String(input.toolSetHash) : null;

  // Auxiliary/helper requests (such as a Haiku side-call during an Opus turn) never inherit the main
  // agent's long cache retention assumption unless they explicitly requested a TTL of their own.
  const policy = classifyProviderCache({
    provider,
    model,
    harness,
    api: input.api,
    cacheRetention: scope === "aux" ? null : input.cacheRetention,
    ttlRequestedMs: input.ttlRequestedMs,
  });

  // Detect implicit prefix breaks (new session or tool-set change) on the main prefix only.
  // Model switches are recorded explicitly via `recordBreak({ reason: "model_switch" })` on real switches,
  // never inferred from multi-model requests inside a turn.
  let implicitBreakReason = null;
  const prevWasRequest = prevRow && prevRow.event_kind !== "break";
  if (scope === "main" && prevWasRequest && prevRow.expires_at != null && at < prevRow.expires_at) {
    if (prevRow.session_id && sessionId && prevRow.session_id !== sessionId) {
      implicitBreakReason = "new_session";
    } else if (prevRow.tool_set_hash && toolHash && prevRow.tool_set_hash !== toolHash) {
      implicitBreakReason = "tool_set_change";
    }
  }

  const breakRow = implicitBreakReason
    ? {
        chat_id: chatId,
        session_id: sessionId,
        run_id: (runId || "req") + ":break:" + implicitBreakReason,
        provider,
        model,
        harness,
        at: Math.max(0, at - 1),
        ttl_requested_ms: null,
        ttl_observed: null,
        write_tokens: 0,
        write_1h_tokens: 0,
        read_tokens: 0,
        input_tokens: 0,
        expires_at: null,
        event_kind: "break",
        break_reason: implicitBreakReason,
        cold_miss: 0,
        ttl_mismatch: 0,
        estimated: 0,
        tool_set_hash: toolHash,
        scope: "main",
      }
    : null;

  const effectivePrev = breakRow ?? prevRow;
  const prevActive = effectivePrev && effectivePrev.event_kind !== "break" ? effectivePrev : null;
  const priorExpired = Boolean(prevActive && prevActive.expires_at != null && at >= prevActive.expires_at);
  const coldMiss = Boolean(scope === "main" && priorExpired && readTokens === 0);

  let mode = policy.mode;
  let estTtlMs = policy.estTtlMs;
  if (mode === "unknown") {
    if (writeTokens > 0 || write1hTokens > 0) mode = "explicit";
    else if (readTokens > 0) {
      mode = "auto";
      estTtlMs = AUTO_CACHE_EST_MS;
    }
  }

  let ttlObserved = "unknown";
  let expiresAt = null;
  let estimated = false;
  let ttlMismatch = false;

  if (mode === "explicit") {
    if (write1hTokens > 0) {
      ttlObserved = "1h";
      expiresAt = at + TTL_1H_MS;
    } else if (writeTokens > 0) {
      ttlObserved = "5m";
      expiresAt = at + TTL_5M_MS;
      if (scope === "main" && policy.ttlRequestedMs === TTL_1H_MS) ttlMismatch = true;
    } else if (readTokens > 0) {
      // Cache hit refreshes the timer using the TTL currently in effect for this prefix.
      const inherited =
        prevActive && (prevActive.ttl_observed === "1h" || prevActive.ttl_observed === "5m")
          ? prevActive.ttl_observed
          : policy.ttlRequestedMs === TTL_1H_MS
            ? "1h"
            : "5m";
      ttlObserved = inherited;
      expiresAt = at + (inherited === "1h" ? TTL_1H_MS : TTL_5M_MS);
    } else if (priorExpired) {
      // Request after TTL expiry with neither a hit nor a new cache write stays expired.
      ttlObserved = prevActive?.ttl_observed === "1h" || prevActive?.ttl_observed === "5m" ? prevActive.ttl_observed : "5m";
      expiresAt = null;
    } else {
      ttlObserved = "unknown";
      expiresAt = null;
    }
  } else if (mode === "auto") {
    const totalInput = inputTokens + readTokens + writeTokens;
    if (readTokens > 0 || totalInput >= AUTO_CACHE_MIN_TOKENS) {
      ttlObserved = "auto";
      estimated = true;
      expiresAt = at + (estTtlMs ?? AUTO_CACHE_EST_MS);
    } else {
      ttlObserved = "unknown";
      estimated = false;
      expiresAt = null;
    }
  } else {
    ttlObserved = "unknown";
    estimated = false;
    expiresAt = null;
  }

  const row = {
    chat_id: chatId,
    session_id: sessionId,
    run_id: runId,
    provider,
    model,
    harness,
    at,
    ttl_requested_ms: policy.ttlRequestedMs,
    ttl_observed: ttlObserved,
    write_tokens: writeTokens,
    write_1h_tokens: write1hTokens,
    read_tokens: readTokens,
    input_tokens: inputTokens,
    expires_at: expiresAt,
    event_kind: "request",
    break_reason: null,
    cold_miss: coldMiss ? 1 : 0,
    ttl_mismatch: ttlMismatch ? 1 : 0,
    estimated: estimated ? 1 : 0,
    tool_set_hash: toolHash,
    scope,
  };

  return {
    breakRow,
    row,
    priorExpired,
    coldMiss,
    ttlMismatch,
    isFirstSessionMismatch: Boolean(scope === "main" && ttlMismatch && !hasSessionMismatch),
  };
}

/** Converts a raw SQLite `cache_windows` row into the camelCase JSON shape returned over Link and CLI. */
export function formatCacheRow(row) {
  if (!row) return null;
  return {
    chatId: row.chat_id,
    sessionId: row.session_id ?? null,
    runId: row.run_id ?? "",
    provider: row.provider,
    model: row.model,
    ...(row.harness ? { harness: normalizeHarnessEngine(row.harness) ?? row.harness } : {}),
    at: row.at,
    ttlRequestedMs: row.ttl_requested_ms ?? null,
    ttlObserved: row.ttl_observed ?? null,
    writeTokens: row.write_tokens ?? 0,
    write1hTokens: row.write_1h_tokens ?? 0,
    readTokens: row.read_tokens ?? 0,
    inputTokens: row.input_tokens ?? 0,
    expiresAt: row.expires_at ?? null,
    eventKind: row.event_kind === "break" ? "break" : "request",
    breakReason: row.break_reason ?? null,
    coldMiss: Boolean(row.cold_miss),
    ttlMismatch: Boolean(row.ttl_mismatch),
    estimated: Boolean(row.estimated),
    scope: row.scope === "aux" ? "aux" : "main",
  };
}

/** Derives a compact `ChatCacheState` snapshot from a chat's latest row and optional counters. */
export function stateFromRow(row, { now = Date.now(), coldMisses = 0, sessionMismatch = false } = {}) {
  if (!row) {
    return {
      status: "unknown",
      ttlObserved: "unknown",
      expiresAt: null,
      ...(coldMisses > 0 && { coldMisses }),
    };
  }
  const mismatch = Boolean(row.ttl_mismatch || sessionMismatch);
  if (row.event_kind === "break") {
    return {
      status: "broken",
      provider: row.provider,
      model: row.model,
      ttlRequestedMs: row.ttl_requested_ms ?? null,
      ttlObserved: "unknown",
      expiresAt: null,
      lastAt: row.at,
      brokenReason: row.break_reason ?? null,
      estimated: false,
      ...(mismatch && { ttlMismatch: true }),
      ...(coldMisses > 0 && { coldMisses }),
    };
  }
  const ttlObserved = row.ttl_observed || "unknown";
  const estimated = Boolean(row.estimated || ttlObserved === "auto");
  const expiresAt = Number.isFinite(row.expires_at) ? row.expires_at : null;
  let status = "unknown";
  if (ttlObserved === "unknown" && !estimated && expiresAt === null) {
    status = "unknown";
  } else if (estimated) {
    status = expiresAt !== null && now >= expiresAt ? "expired" : "estimated";
  } else if (expiresAt !== null && now < expiresAt) {
    status = "warm";
  } else {
    status = "expired";
  }
  return {
    status,
    provider: row.provider,
    model: row.model,
    ttlRequestedMs: row.ttl_requested_ms ?? null,
    ttlObserved,
    expiresAt,
    lastAt: row.at,
    brokenReason: null,
    estimated,
    ...(mismatch && { ttlMismatch: true }),
    ...(coldMisses > 0 && { coldMisses }),
  };
}

/** Formats a `ChatCacheState` (or raw row) for the `[meter]` line: "cache 52m left" | "cache expired" | "cache broken" | "cache est." | "cache n/a". */
export function meterCacheText(state, now = Date.now()) {
  if (!state || typeof state !== "object") return "cache n/a";
  if (state.status === "broken") return "cache broken";
  const ttlObserved = state.ttlObserved ?? "unknown";
  const estimated = Boolean(state.estimated || ttlObserved === "auto" || state.status === "estimated");
  const expiresAt = Number.isFinite(state.expiresAt) ? state.expiresAt : null;
  if (state.status === "unknown" || (ttlObserved === "unknown" && !estimated && expiresAt === null)) {
    return "cache n/a";
  }
  if (estimated) {
    return expiresAt !== null && now >= expiresAt ? "cache expired" : "cache est.";
  }
  if (expiresAt === null || now >= expiresAt || state.status === "expired") {
    return "cache expired";
  }
  const remainingMs = Math.max(0, expiresAt - now);
  const span = remainingMs < 60_000 ? "<1m" : Math.round(remainingMs / 60_000) + "m";
  return "cache " + span + " left";
}

/**
 * Stateful tracker backed by workspace SQLite (`cache_windows` table) with an automatic in-memory
 * fallback for test workspaces running without SQLite.
 */
export class CacheWindowTracker {
  constructor({ sqlite = null, log = () => {} } = {}) {
    this.sqlite = sqlite;
    this.log = log;
    /** In-memory fallback when no SQLite store is attached (tests / JSON mode). */
    this.memory = new Map();
    /** Sessions where the 1h-requested, 5m-only-write warning was already logged once. */
    this.flaggedSessions = new Set();
  }

  _sessionKey(chatId, sessionId) {
    return String(chatId ?? "") + "\0" + String(sessionId ?? "");
  }

  _latestMainRaw(chatId) {
    if (this.sqlite?.latestCacheWindow) return this.sqlite.latestCacheWindow(chatId);
    const list = this.memory.get(chatId) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].scope !== "aux") return list[i];
    }
    return null;
  }

  /** Only project an accepted follow-up until its own usage arrives. Never write a speculative hit. */
  previewFollowUp(chatId, { sessionId, toolSetHash, provider, model, live }, now = Date.now()) {
    // Botkins writes the batch at turn end. A steer can arrive after a newer step, even on the first turn.
    const prev = this._latestMainRaw(chatId);
    let current = live;
    if (!live || (prev && prev.at >= live.lastAt)) {
      if (!prev || prev.event_kind !== "request" || prev.session_id !== sessionId) return null;
      if (prev.tool_set_hash && prev.tool_set_hash !== toolSetHash) return null;
      current = stateFromRow(prev, { now });
    }
    if (current.provider !== provider || !isSameModelFamily(current.model, model)) return null;
    if (!(current.lastAt <= now && now < current.expiresAt)) return null;
    return { lastAt: now, expiresAt: now + (current.expiresAt - current.lastAt) };
  }

  /** A parked session has no turn listener. Only its current main prefix can be warmed. */
  recordWarming({ chatId, sessionId, model, at, readTokens, writeTokens, write1hTokens, inputTokens }) {
    const prev = this._latestMainRaw(chatId);
    if (!prev || prev.event_kind !== "request" || prev.session_id !== sessionId || normalizeHarnessEngine(prev.harness) !== "botkins") return null;
    if (!Number.isFinite(at) || prev.at >= at || !model || !isSameModelFamily(prev.model, model)) return null;
    if (!(readTokens > 0 || writeTokens > 0)) return null;
    return this.recordRequest({
      chatId, sessionId, runId: "warm:" + at, at, provider: prev.provider, model: prev.model,
      harness: prev.harness, toolSetHash: prev.tool_set_hash, ttlRequestedMs: prev.ttl_requested_ms,
      readTokens, writeTokens, write1hTokens, inputTokens,
    }).state;
  }

  _prevForPrefix({ chatId, provider, model, scope }) {
    let prefixRow = null;
    if (this.sqlite?.latestPrefixCacheWindow) {
      prefixRow = this.sqlite.latestPrefixCacheWindow(chatId, provider, model, scope);
    } else {
      const list = this.memory.get(chatId) ?? [];
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i];
        if (r.event_kind === "request" && (r.scope === "aux" ? "aux" : "main") === scope && r.provider === provider && r.model === model) {
          prefixRow = r;
          break;
        }
      }
    }
    if (scope === "aux") return prefixRow;
    let breakRow = null;
    if (this.sqlite?.latestBreakCacheWindow) {
      breakRow = this.sqlite.latestBreakCacheWindow(chatId);
    } else {
      const list = this.memory.get(chatId) ?? [];
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].event_kind === "break" && list[i].scope !== "aux") {
          breakRow = list[i];
          break;
        }
      }
    }
    if (breakRow && (!prefixRow || breakRow.at >= prefixRow.at)) return breakRow;
    return prefixRow;
  }

  _hasSessionMismatch(chatId, sessionId) {
    if (this.sqlite?.hasSessionTtlMismatch) return this.sqlite.hasSessionTtlMismatch(chatId, sessionId);
    const key = this._sessionKey(chatId, sessionId);
    if (this.flaggedSessions.has(key)) return true;
    const list = this.memory.get(chatId) ?? [];
    const found = list.some((r) => r.scope !== "aux" && (r.session_id ?? "") === (sessionId ?? "") && r.ttl_mismatch === 1);
    if (found) this.flaggedSessions.add(key);
    return found;
  }

  _insertRaw(row) {
    if (this.sqlite?.insertCacheWindow) {
      this.sqlite.insertCacheWindow(row);
      return;
    }
    const list = this.memory.get(row.chat_id) ?? [];
    const idx = list.findIndex((r) => r.chat_id === row.chat_id && r.at === row.at && r.run_id === row.run_id);
    if (idx >= 0) list[idx] = row;
    else list.push(row);
    list.sort((a, b) => a.at - b.at);
    if (list.length > 2000) list.splice(0, list.length - 2000);
    this.memory.set(row.chat_id, list);
  }

  _listRaw(chatId, limit = 100) {
    if (this.sqlite?.listCacheWindows) return this.sqlite.listCacheWindows(chatId, { limit });
    const list = this.memory.get(chatId) ?? [];
    return [...list].reverse().slice(0, limit);
  }

  _listRangeRaw(fromMs, toMs) {
    if (this.sqlite?.listCacheWindowsSince) return this.sqlite.listCacheWindowsSince(fromMs, toMs);
    const out = [];
    for (const list of this.memory.values()) {
      for (const r of list) {
        if (r.at >= fromMs && r.at <= toMs) out.push(r);
      }
    }
    out.sort((a, b) => a.at - b.at);
    return out;
  }

  /** A single usage event. Keep prefix transitions in order, including across auxiliary
   * requests, and compute the visible state only at the last main request. */
  recordBatch(requests) {
    const lastMain = requests.findLastIndex((row) => row.scope === "main");
    const write = () => {
      let state = null;
      for (const [index, row] of requests.entries()) {
        const result = this.recordRequest(row, { includeState: index === lastMain });
        if (index === lastMain) state = result.state;
      }
      return state;
    };
    return requests.length > 1 && this.sqlite?.writeCacheBatch ? this.sqlite.writeCacheBatch(write) : write();
  }

  /**
   * Records one model request into `cache_windows`, keyed by `(chat, provider, model, scope)`.
   * Auxiliary/helper rows (`scope: "aux"`, or non-primary models when `primaryModel` is given) are stored
   * for telemetry without creating breaks, firing false TTL mismatches, or replacing the chat's active window.
   */
  recordRequest(input, { includeState = true } = {}) {
    if (!input?.chatId) return null;
    const chatId = String(input.chatId);
    const sessionId = input.sessionId ? String(input.sessionId) : null;
    const provider = String(input.provider ?? "unknown");
    const model = String(input.model ?? "unknown");
    const scope =
      input.scope === "aux" || input.agentId || input.helper
        ? "aux"
        : input.scope === "main"
          ? "main"
          : input.primaryModel && !isSameModelFamily(model, input.primaryModel)
            ? "aux"
            : "main";
    const prev = this._prevForPrefix({ chatId, provider, model, scope });
    const alreadyFlagged = scope === "main" ? this._hasSessionMismatch(chatId, sessionId) : false;
    const computed = computeCacheWindowRow({ ...input, scope }, prev, { hasSessionMismatch: alreadyFlagged });
    if (computed.breakRow) this._insertRaw(computed.breakRow);
    this._insertRaw(computed.row);
    if (computed.isFirstSessionMismatch) {
      if (!this.sqlite?.hasSessionTtlMismatch) this.flaggedSessions.add(this._sessionKey(chatId, sessionId));
      try {
        this.log(
          `cache-windows: 1h prompt cache was requested for ${computed.row.provider}/${computed.row.model} (chat ${chatId}${sessionId ? `, session ${sessionId}` : ""}), but the provider only wrote 5m cache entries (${computed.row.write_tokens} tokens).`,
        );
      } catch {}
    }
    if (!includeState) return { ...computed, scope, state: null };
    const state =
      scope === "aux"
        ? this.chatState(chatId, computed.row.at)
        : stateFromRow(computed.row, {
            now: computed.row.at,
            coldMisses: this._coldMissCount(chatId),
            sessionMismatch: Boolean(computed.ttlMismatch || alreadyFlagged),
          });
    return {
      ...computed,
      scope,
      state,
    };
  }

  /**
   * Records an explicit prefix-breaking event (compaction, model_switch, tool_set_change, new_session).
   * The chat's main window becomes `broken` with no countdown until a later main request warms a fresh cache.
   */
  recordBreak({ chatId, sessionId = null, runId = "", provider = "unknown", model = "unknown", harness = null, reason, at = Date.now(), toolSetHash: hash = null }) {
    if (!chatId || !BREAK_REASONS.has(reason)) return null;
    const id = String(chatId);
    const prev = this._latestMainRaw(id);
    // Avoid duplicate consecutive breaks (and never add a second `new_session` break right after `compaction`).
    if (prev && prev.event_kind === "break") {
      if (prev.break_reason === reason || (prev.break_reason === "compaction" && reason === "new_session")) {
        return stateFromRow(prev, { now: at, coldMisses: this._coldMissCount(id) });
      }
    }
    const ts = Number.isFinite(at) ? Math.floor(at) : Date.now();
    const resolvedProvider = provider !== "unknown" ? String(provider) : prev?.provider ?? "unknown";
    const resolvedModel = model !== "unknown" ? String(model) : prev?.model ?? "unknown";
    const row = {
      chat_id: id,
      session_id: sessionId ? String(sessionId) : prev?.session_id ?? null,
      run_id: (runId ? String(runId) + ":" : "") + "break:" + reason + ":" + ts,
      provider: resolvedProvider,
      model: resolvedModel,
      harness: harness ? String(harness) : prev?.harness ?? null,
      at: ts,
      ttl_requested_ms: null,
      ttl_observed: null,
      write_tokens: 0,
      write_1h_tokens: 0,
      read_tokens: 0,
      input_tokens: 0,
      expires_at: null,
      event_kind: "break",
      break_reason: reason,
      cold_miss: 0,
      ttl_mismatch: 0,
      estimated: 0,
      tool_set_hash: hash ? String(hash) : null,
      scope: "main",
    };
    this._insertRaw(row);
    return stateFromRow(row, { now: ts, coldMisses: this._coldMissCount(id) });
  }

  _coldMissCount(chatId) {
    if (this.sqlite?.countRecentColdMisses) return this.sqlite.countRecentColdMisses(chatId);
    const rows = this._listRaw(chatId, 500);
    let count = 0;
    for (const r of rows) if (r.scope !== "aux" && r.cold_miss) count++;
    return count;
  }

  /** Returns the live `ChatCacheState` for a chat's main prompt window at wall-clock `now`. */
  chatState(chatId, now = Date.now()) {
    const latest = this._latestMainRaw(chatId);
    if (!latest) return stateFromRow(null, { now });
    const sessionMismatch = latest.event_kind !== "break" && this._hasSessionMismatch(chatId, latest.session_id);
    return stateFromRow(latest, { now, coldMisses: this._coldMissCount(chatId), sessionMismatch });
  }

  /** Builds the full `ChatCacheReport` JSON for Link `chatCache` and `botkins usage cache <chat>`. */
  chatReport(chatId, { title = "", botId = "", botName = "", limit = 100, now = Date.now() } = {}) {
    const most = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 100));
    const allRows = this._listRaw(chatId, Math.max(most, 500));
    let coldMisses = 0;
    let breaks = 0;
    let ttlMismatchCount = 0;
    let requests = 0;
    let latestMain = null;
    for (const r of allRows) {
      if (r.scope !== "aux" && !latestMain) latestMain = r;
      if (r.event_kind === "break") {
        if (r.scope !== "aux") breaks++;
      } else {
        requests++;
      }
      if (r.scope !== "aux" && r.cold_miss) coldMisses++;
      if (r.scope !== "aux" && r.ttl_mismatch) ttlMismatchCount++;
    }
    const sessionMismatch = latestMain && latestMain.event_kind !== "break" ? this._hasSessionMismatch(chatId, latestMain.session_id) : false;
    const current = stateFromRow(latestMain, { now, coldMisses, sessionMismatch });
    return {
      chatId,
      title,
      botId,
      botName,
      now,
      current,
      coldMisses,
      breaks,
      ttlMismatch: ttlMismatchCount > 0,
      ttlMismatchCount,
      requests,
      rows: allRows.slice(0, most).map(formatCacheRow),
    };
  }

  *_usageTotals(fromMs, toMs, chatIds, harness) {
    if (this.sqlite?.cacheWindowTotals) {
      yield* this.sqlite.cacheWindowTotals(fromMs, toMs, chatIds, harness);
      return;
    }
    const byChat = new Map();
    for (const r of this._listRangeRaw(fromMs, toMs)) {
      if (r.scope === "aux" || (chatIds && !chatIds.has(r.chat_id))) continue;
      if (harness !== undefined && r.harness && r.harness !== harness) continue;
      let acc = byChat.get(r.chat_id);
      if (!acc) {
        acc = { chatId: r.chat_id, coldMisses: 0, ttlMismatchCount: 0, requests: 0, breaks: 0, sessions: new Set() };
        byChat.set(r.chat_id, acc);
      }
      acc.latest = r;
      if (r.event_kind === "break") acc.breaks++;
      else acc.requests++;
      if (r.cold_miss) acc.coldMisses++;
      if (r.ttl_mismatch) {
        acc.ttlMismatchCount++;
        acc.sessions.add(r.session_id ?? "");
        acc.lastMismatch = r;
      }
    }
    for (const acc of byChat.values()) yield { ...acc, mismatchSessions: acc.sessions.size };
  }

  /**
   * Aggregates cache-window metrics across chats in `[fromMs, toMs]` for `usageReport()` (Usage > Context tab).
   * Returns `{ coldMisses, ttlMismatchSessions, ttlMismatches, byChat: Map<chatId, { cache, coldMisses, ttlMismatch, ttlMismatchCount, requests, breaks }> }`.
   */
  usageSummary({ fromMs, toMs, chatIds = null, harness = undefined, chatTitles = null, now = Date.now() } = {}) {
    const outByChat = new Map();
    const ttlMismatches = [];
    let ttlMismatchSessions = 0;
    let totalColdMisses = 0;
    for (const acc of this._usageTotals(fromMs ?? 0, toMs ?? now, chatIds, harness)) {
      const { chatId } = acc;
      totalColdMisses += acc.coldMisses;
      ttlMismatchSessions += acc.mismatchSessions;
      if (acc.lastMismatch) {
        ttlMismatches.push({
          chatId,
          title: chatTitles?.get?.(chatId) ?? "Chat",
          provider: acc.lastMismatch.provider,
          model: acc.lastMismatch.model,
          count: acc.ttlMismatchCount,
        });
      }
      const latestGlobal = this._latestMainRaw(chatId) ?? acc.latest;
      const latestSessionMismatch =
        latestGlobal && latestGlobal.event_kind !== "break"
          ? this._hasSessionMismatch(chatId, latestGlobal.session_id)
          : acc.ttlMismatchCount > 0;
      const cache = stateFromRow(latestGlobal, {
        now,
        coldMisses: acc.coldMisses,
        sessionMismatch: latestSessionMismatch,
      });
      outByChat.set(chatId, {
        cache,
        coldMisses: acc.coldMisses,
        ttlMismatch: acc.ttlMismatchCount > 0,
        ttlMismatchCount: acc.ttlMismatchCount,
        requests: acc.requests,
        breaks: acc.breaks,
      });
    }

    ttlMismatches.sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
    return {
      coldMisses: totalColdMisses,
      ttlMismatchSessions,
      ttlMismatches,
      byChat: outByChat,
    };
  }

  /** Removes rows older than `cutoffMs` when the workspace prunes history. */
  pruneBefore(cutoffMs, limit) {
    if (!Number.isFinite(cutoffMs)) return 0;
    if (this.sqlite?.pruneCacheWindowsBefore) return this.sqlite.pruneCacheWindowsBefore(cutoffMs, limit);
    let removed = 0;
    for (const [chatId, list] of this.memory) {
      const kept = list.filter((r) => r.at >= cutoffMs);
      removed += list.length - kept.length;
      if (kept.length) this.memory.set(chatId, kept);
      else this.memory.delete(chatId);
    }
    return removed;
  }
}
