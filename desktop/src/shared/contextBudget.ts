// Context window budget (4-way breakdown + dual-scale bar math) and per-turn TTFT stats/sparkline,
// shared between Desktop (src/ContextDetails.tsx) and Mobile (mobile/src/features/chat/ContextSheet.tsx).
// Keep pure: no React, DOM, Electron, or React Native imports.

export type ContextWindowData = {
  current: number;
  limit: number;
  system?: number;
  tools?: number;
  subagents?: number;
  conversation?: number;
  messages?: number;
  toolCount?: number;
  subagentCount?: number;
  updatedAt?: number;
};

export type BudgetPartKey = "conversation" | "system" | "tools" | "subagents" | "other";
export type BudgetPartTone = "accent" | "info" | "warning" | "success" | "faint";

export type BudgetPart = {
  key: BudgetPartKey;
  label: string;
  tone: BudgetPartTone;
  tokens: number;
  /** Fraction of used context, 0..1. */
  share: number;
  /** Rounded percentage of used context, 0..100. */
  percent: number;
  /** Subtle sub-count when available, such as "38 msgs", "29 tools", or "4 agents". */
  subcount?: string;
};

export type ContextBudget = {
  current: number;
  limit: number;
  free: number;
  /** Overall context window fill percentage, 0..100. */
  percent: number;
  /** True when breakdown buckets are available and used tokens > 0. */
  hasBreakdown: boolean;
  /** Left-to-right segments for the zoomed 100%-normalized bar (overhead first, conversation last). */
  segments: BudgetPart[];
  /** Top-to-bottom breakdown rows (Conversation, System prompt, Tool definitions, Subagent definitions). */
  rows: BudgetPart[];
  messages?: number;
};

export type TtftRun = {
  id: string;
  time: number;
  firstTokenMs?: number;
  status?: string;
};

export type TtftPoint = {
  id: string;
  time: number;
  ms: number;
  /** Bar height share relative to sparkline max, 0..1. */
  share: number;
  latest: boolean;
  turnNumber: number;
};

export type ChatTtft = {
  count: number;
  avgMs: number | null;
  p50Ms: number | null;
  latestMs: number | null;
  maxMs: number;
  /** Average reference line height relative to sparkline max, 0..1. */
  avgShare: number;
  points: TtftPoint[];
};

export const TTFT_SPARK_MAX = 24;

const nonNeg = (value: number | undefined): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

const countLabel = (value: number | undefined, singular: string, plural: string): string | undefined => {
  const n = nonNeg(value);
  if (n === undefined) return undefined;
  return `${n.toLocaleString("en-US")} ${n === 1 ? singular : plural}`;
};

/** Compact token format matching Option B: "950", "6.7k", "19.2k", "274.1k", "983k", "1M". */
export function formatContextTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  const rounded = Math.round(value);
  if (rounded < 1000) return String(rounded);
  if (rounded < 999_950) return (rounded / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return (rounded / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
}

/** Scales non-negative integer buckets proportionally so they sum to `target`. */
function scaleToTotal(values: number[], target: number): number[] {
  const sum = values.reduce((acc, v) => acc + v, 0);
  if (target <= 0 || sum <= 0) return values.map(() => 0);
  const scale = target / sum;
  const raw = values.map((v) => v * scale);
  const floored = raw.map((v) => Math.floor(v));
  const rem = target - floored.reduce((acc, v) => acc + v, 0);
  const order = values.map((_, i) => i).sort((a, b) => (raw[b] - floored[b]) - (raw[a] - floored[a]));
  for (let i = 0; i < rem; i++) floored[order[i]]++;
  return floored;
}

function makePart(key: BudgetPartKey, label: string, tone: BudgetPartTone, tokens: number, total: number, subcount?: string): BudgetPart {
  const share = total > 0 ? Math.max(0, Math.min(1, tokens / total)) : 0;
  return {
    key,
    label,
    tone,
    tokens,
    share,
    percent: Math.round(share * 100),
    ...(subcount && { subcount }),
  };
}

/**
 * Computes the Option B dual-scale context budget for both Desktop and Mobile.
 * Falls back cleanly (`hasBreakdown: false`) when a host reports no breakdown or 0 used tokens.
 */
export function contextBudget(context: ContextWindowData): ContextBudget {
  const current = nonNeg(context.current) ?? 0;
  const limit = nonNeg(context.limit) ?? 0;
  const free = Math.max(0, limit - current);
  const percent = limit > 0 ? Math.min(100, Math.round((current / limit) * 100)) : 0;
  const messages = nonNeg(context.messages);
  const toolCount = nonNeg(context.toolCount);
  const subagentCount = nonNeg(context.subagentCount);

  const rawSystem = nonNeg(context.system);
  const rawTools = nonNeg(context.tools);
  const rawSubagents = nonNeg(context.subagents);
  const rawConversation = nonNeg(context.conversation);

  const hasAny = rawSystem !== undefined || rawTools !== undefined || rawSubagents !== undefined || rawConversation !== undefined;
  if (!hasAny || current <= 0) {
    return {
      current,
      limit,
      free,
      percent,
      hasBreakdown: false,
      segments: [],
      rows: [],
      ...(messages !== undefined && { messages }),
    };
  }

  const msgNote = countLabel(messages, "msg", "msgs");
  const toolNote = countLabel(toolCount, "tool", "tools");
  const agentNote = subagentCount && subagentCount > 0 ? countLabel(subagentCount, "agent", "agents") : undefined;

  // Full 4-way breakdown when `subagents` is present.
  if (rawSubagents !== undefined) {
    let sys = rawSystem ?? 0;
    let tools = rawTools ?? 0;
    let subs = rawSubagents;
    const overhead = sys + tools + subs;
    let conv: number;
    if (overhead > current) {
      [sys, tools, subs] = scaleToTotal([sys, tools, subs], current);
      conv = 0;
    } else {
      conv = current - overhead;
    }

    const conversationPart = makePart("conversation", "Conversation", "accent", conv, current, msgNote);
    const systemPart = makePart("system", "System prompt", "info", sys, current);
    const toolsPart = makePart("tools", "Tool definitions", "warning", tools, current, toolNote);
    const subagentsPart = makePart("subagents", "Subagent definitions", "success", subs, current, agentNote);

    return {
      current,
      limit,
      free,
      percent,
      hasBreakdown: true,
      segments: [systemPart, toolsPart, subagentsPart, conversationPart],
      rows: [conversationPart, systemPart, toolsPart, subagentsPart],
      ...(messages !== undefined && { messages }),
    };
  }

  // Graceful fallback for older hosts that send only 3-part breakdown without `subagents`.
  const entries: { key: BudgetPartKey; label: string; tone: BudgetPartTone; value: number; subcount?: string }[] = [];
  if (rawConversation !== undefined) entries.push({ key: "conversation", label: "Conversation", tone: "accent", value: rawConversation, subcount: msgNote });
  if (rawSystem !== undefined) entries.push({ key: "system", label: "System prompt", tone: "info", value: rawSystem });
  if (rawTools !== undefined) entries.push({ key: "tools", label: "Tool definitions", tone: "warning", value: rawTools, subcount: toolNote });

  const sum = entries.reduce((acc, e) => acc + e.value, 0);
  if (sum > current) {
    const scaled = scaleToTotal(entries.map((e) => e.value), current);
    entries.forEach((e, i) => { e.value = scaled[i]; });
  } else if (sum < current) {
    entries.push({ key: "other", label: "Other", tone: "faint", value: current - sum });
  }

  const partsByKey = new Map<BudgetPartKey, BudgetPart>();
  for (const e of entries) {
    partsByKey.set(e.key, makePart(e.key, e.label, e.tone, e.value, current, e.subcount));
  }

  const rowOrder: BudgetPartKey[] = ["conversation", "system", "tools", "other"];
  const segOrder: BudgetPartKey[] = ["system", "tools", "other", "conversation"];
  return {
    current,
    limit,
    free,
    percent,
    hasBreakdown: true,
    rows: rowOrder.map((k) => partsByKey.get(k)).filter((p): p is BudgetPart => p !== undefined),
    segments: segOrder.map((k) => partsByKey.get(k)).filter((p): p is BudgetPart => p !== undefined),
    ...(messages !== undefined && { messages }),
  };
}

/** Computes mean (Avg), median (p50), latest, and per-turn sparkline points from a chat's runs. */
export function chatTtft(runs: readonly TtftRun[], options: { limit?: number } = {}): ChatTtft {
  const limit = Math.max(1, Math.floor(options.limit ?? TTFT_SPARK_MAX));
  const valid = runs
    .map((run, index) => ({ run, index }))
    .filter(({ run }) => typeof run.firstTokenMs === "number" && Number.isFinite(run.firstTokenMs) && run.firstTokenMs >= 0)
    .sort((a, b) => (a.run.time - b.run.time) || (a.index - b.index))
    .map(({ run }) => run);

  if (!valid.length) {
    return { count: 0, avgMs: null, p50Ms: null, latestMs: null, maxMs: 0, avgShare: 0, points: [] };
  }

  const values = valid.map((r) => Math.round(r.firstTokenMs!));
  const sum = values.reduce((acc, v) => acc + v, 0);
  const avgMs = Math.round(sum / values.length);
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const p50Ms = sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  const latestMs = values[values.length - 1];

  const recentStart = Math.max(0, valid.length - limit);
  const recent = valid.slice(recentStart);
  const recentValues = values.slice(recentStart);
  const maxMs = Math.max(1, avgMs, ...recentValues);
  const avgShare = Math.max(0, Math.min(1, avgMs / maxMs));

  const points: TtftPoint[] = recent.map((run, i) => {
    const ms = recentValues[i];
    return {
      id: run.id,
      time: run.time,
      ms,
      share: Math.max(0, Math.min(1, ms / maxMs)),
      latest: i === recent.length - 1,
      turnNumber: recentStart + i + 1,
    };
  });

  return { count: valid.length, avgMs, p50Ms, latestMs, maxMs, avgShare, points };
}

/** Human-readable TTFT duration: "420ms", "1.8s", "12.4s", "1m 12s". */
export function formatTtft(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "–";
  const rounded = Math.round(ms);
  if (rounded < 1000) return `${rounded}ms`;
  if (rounded < 9950) return `${(rounded / 1000).toFixed(1)}s`;
  if (rounded < 59_950) return `${(rounded / 1000).toFixed(1).replace(/\.0$/, "")}s`;
  const totalSec = Math.round(rounded / 1000);
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/** Accessible single-turn TTFT label for sparkline hover, focus, and tap captions. */
export function ttftPointText(point: TtftPoint): string {
  return `Turn ${point.turnNumber}${point.latest ? " (latest)" : ""}: ${formatTtft(point.ms)}`;
}
