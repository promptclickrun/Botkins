// Prompt cache window status, countdown formatting, and labels, shared between Desktop
// (src/ChatView.tsx, src/ContextDetails.tsx, src/Usage.tsx) and Mobile
// (mobile/src/features/chat/ContextMeter.tsx, ContextSheet.tsx, settings/Usage.tsx).
// Pure and self-contained: no React, DOM, native APIs, or cross-file imports.

export type CacheTtlObserved = "5m" | "1h" | "auto" | "unknown";
export type CacheBreakReason = "compaction" | "model_switch" | "tool_set_change" | "new_session";
export type CacheWindowStatus = "warm" | "estimated" | "expired" | "broken" | "unknown";

/** Compact snapshot of a chat's active prompt cache window, carried on chat.context.cache and Usage > Context rows. */
export type ChatCacheState = {
  status: CacheWindowStatus;
  provider?: string;
  model?: string;
  ttlRequestedMs?: number | null;
  ttlObserved: CacheTtlObserved;
  expiresAt?: number | null;
  lastAt?: number;
  brokenReason?: CacheBreakReason | null;
  estimated?: boolean;
  ttlMismatch?: boolean;
  coldMisses?: number;
};

/** One row from workspace SQLite `cache_windows` (returned by `chatCache` / `botkins usage cache <chat>`). */
export type CacheWindowEntry = {
  chatId: string;
  sessionId: string | null;
  runId: string;
  provider: string;
  model: string;
  harness?: string | null;
  at: number;
  ttlRequestedMs: number | null;
  ttlObserved: CacheTtlObserved | null;
  writeTokens: number;
  write1hTokens: number;
  readTokens: number;
  inputTokens: number;
  expiresAt: number | null;
  eventKind: "request" | "break";
  breakReason: CacheBreakReason | null;
  coldMiss: boolean;
  ttlMismatch: boolean;
  estimated: boolean;
  scope?: "main" | "aux";
};

/** Full per-chat cache window report returned over Link (`chatCache`) and CLI (`botkins usage cache <chat>`). */
export type ChatCacheReport = {
  chatId: string;
  title: string;
  botId: string;
  botName: string;
  now: number;
  current: ChatCacheState;
  coldMisses: number;
  breaks: number;
  ttlMismatch: boolean;
  ttlMismatchCount: number;
  requests: number;
  rows: CacheWindowEntry[];
};

/** Flagged 1h-requested, 5m-only-write session summary shown on the Usage > Context tab. */
export type CacheTtlMismatchInfo = {
  chatId: string;
  title: string;
  provider: string;
  model: string;
  count: number;
};

export type ResolvedCacheWindow = {
  status: CacheWindowStatus;
  remainingMs: number | null;
  expiresAt: number | null;
  ttlObserved: CacheTtlObserved;
  ttlRequestedMs: number | null;
  estimated: boolean;
  brokenReason: CacheBreakReason | null;
  ttlMismatch: boolean;
  coldMisses: number;
};

/** Resolves a persisted ChatCacheState against the current wall-clock time `now`. */
export function resolveCacheState(state: ChatCacheState | null | undefined, now = Date.now()): ResolvedCacheWindow {
  if (!state || typeof state !== "object") {
    return {
      status: "unknown",
      remainingMs: null,
      expiresAt: null,
      ttlObserved: "unknown",
      ttlRequestedMs: null,
      estimated: false,
      brokenReason: null,
      ttlMismatch: false,
      coldMisses: 0,
    };
  }
  const ttlObserved: CacheTtlObserved =
    state.ttlObserved === "5m" || state.ttlObserved === "1h" || state.ttlObserved === "auto" || state.ttlObserved === "unknown"
      ? state.ttlObserved
      : "unknown";
  const ttlRequestedMs = typeof state.ttlRequestedMs === "number" && Number.isFinite(state.ttlRequestedMs) ? state.ttlRequestedMs : null;
  const expiresAt = typeof state.expiresAt === "number" && Number.isFinite(state.expiresAt) ? state.expiresAt : null;
  const brokenReason = state.brokenReason ?? null;
  const ttlMismatch = state.ttlMismatch === true;
  const coldMisses = typeof state.coldMisses === "number" && Number.isFinite(state.coldMisses) && state.coldMisses > 0 ? Math.round(state.coldMisses) : 0;

  if (state.status === "broken") {
    return {
      status: "broken",
      remainingMs: null,
      expiresAt: null,
      ttlObserved,
      ttlRequestedMs,
      estimated: false,
      brokenReason,
      ttlMismatch,
      coldMisses,
    };
  }

  const isEstimated = state.estimated === true || ttlObserved === "auto" || state.status === "estimated";
  if (state.status === "unknown" || (ttlObserved === "unknown" && !isEstimated && expiresAt === null)) {
    return {
      status: "unknown",
      remainingMs: null,
      expiresAt: null,
      ttlObserved: "unknown",
      ttlRequestedMs,
      estimated: false,
      brokenReason: null,
      ttlMismatch,
      coldMisses,
    };
  }

  if (isEstimated) {
    if (expiresAt !== null && now >= expiresAt) {
      return {
        status: "expired",
        remainingMs: 0,
        expiresAt,
        ttlObserved: ttlObserved === "unknown" ? "auto" : ttlObserved,
        ttlRequestedMs,
        estimated: true,
        brokenReason: null,
        ttlMismatch,
        coldMisses,
      };
    }
    return {
      status: "estimated",
      remainingMs: expiresAt !== null ? Math.max(0, expiresAt - now) : null,
      expiresAt,
      ttlObserved: ttlObserved === "unknown" ? "auto" : ttlObserved,
      ttlRequestedMs,
      estimated: true,
      brokenReason: null,
      ttlMismatch,
      coldMisses,
    };
  }

  if (expiresAt === null || now >= expiresAt || state.status === "expired") {
    return {
      status: "expired",
      remainingMs: 0,
      expiresAt,
      ttlObserved,
      ttlRequestedMs,
      estimated: false,
      brokenReason: null,
      ttlMismatch,
      coldMisses,
    };
  }

  return {
    status: "warm",
    remainingMs: Math.max(0, expiresAt - now),
    expiresAt,
    ttlObserved,
    ttlRequestedMs,
    estimated: false,
    brokenReason: null,
    ttlMismatch,
    coldMisses,
  };
}

/** Formats remaining TTL duration as compact minutes ("<1m", "5m", "52m", "60m"). */
export function formatCacheRemaining(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "0m";
  if (remainingMs < 60_000) return "<1m";
  return Math.round(remainingMs / 60_000) + "m";
}

/** Context meter inline text: "cache: 52m left" / "cache: expired" / "cache: broken" / "cache: est." / "cache: n/a". */
export function formatCacheStatus(state: ChatCacheState | null | undefined, now = Date.now()): string {
  const r = resolveCacheState(state, now);
  if (r.status === "warm" && r.remainingMs !== null) return "cache: " + formatCacheRemaining(r.remainingMs) + " left";
  if (r.status === "estimated") return "cache: est.";
  if (r.status === "expired") return "cache: expired";
  if (r.status === "broken") return "cache: broken";
  return "cache: n/a";
}

/** Short table/chip text: "52m left" / "expired" / "broken" / "est." / "n/a". */
export function formatCacheShort(state: ChatCacheState | null | undefined, now = Date.now()): string {
  const r = resolveCacheState(state, now);
  if (r.status === "warm" && r.remainingMs !== null) return formatCacheRemaining(r.remainingMs) + " left";
  if (r.status === "estimated") return "est.";
  if (r.status === "expired") return "expired";
  if (r.status === "broken") return "broken";
  return "n/a";
}

/** `[meter]` line format: "cache 52m left" / "cache expired" / "cache broken" / "cache est." / "cache n/a". */
export function formatCacheMeterLine(state: ChatCacheState | null | undefined, now = Date.now()): string {
  const r = resolveCacheState(state, now);
  if (r.status === "warm" && r.remainingMs !== null) return "cache " + formatCacheRemaining(r.remainingMs) + " left";
  if (r.status === "estimated") return "cache est.";
  if (r.status === "expired") return "cache expired";
  if (r.status === "broken") return "cache broken";
  return "cache n/a";
}

/** Human-readable TTL label ("5m", "1h", "24h", "auto", "n/a"). */
export function formatCacheTtl(ttlMs: number | null | undefined): string {
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) return "n/a";
  if (ttlMs >= 86_400_000 && ttlMs % 86_400_000 === 0) return Math.round(ttlMs / 86_400_000) + "d";
  if (ttlMs >= 3_600_000 && ttlMs % 3_600_000 === 0) return Math.round(ttlMs / 3_600_000) + "h";
  if (ttlMs >= 60_000) return Math.round(ttlMs / 60_000) + "m";
  return Math.round(ttlMs / 1000) + "s";
}

/** Plain label for why a cached prefix was broken. */
export function cacheBreakLabel(reason: CacheBreakReason | null | undefined): string {
  switch (reason) {
    case "compaction":
      return "Compaction";
    case "model_switch":
      return "Model switch";
    case "tool_set_change":
      return "Tool set changed";
    case "new_session":
      return "New session";
    default:
      return "Prefix changed";
  }
}

/** Semantic tone for cache badges and meter chips. */
export function cacheTone(state: ChatCacheState | null | undefined, now = Date.now()): "success" | "warning" | "muted" {
  const r = resolveCacheState(state, now);
  if (r.ttlMismatch || r.status === "broken") return "warning";
  if (r.status === "warm") return r.remainingMs !== null && r.remainingMs <= 120_000 ? "warning" : "success";
  return "muted";
}

/** Whether a live periodic ticker is needed to keep the cache countdown fresh on screen. */
export function cacheNeedsTick(state: ChatCacheState | null | undefined, now = Date.now()): boolean {
  const r = resolveCacheState(state, now);
  return (r.status === "warm" || r.status === "estimated") && r.expiresAt !== null && r.expiresAt > now;
}
