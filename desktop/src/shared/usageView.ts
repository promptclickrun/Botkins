// What the Usage screen shows, as plain data and words, for the window (src/Usage.tsx), the phone
// (mobile/src/features/settings/Usage.tsx) and the usage export (src/shared/usageExport.ts).
// Pure and self-contained: no React, DOM, native code, or cross-file imports.

import type { CacheTtlMismatchInfo, ChatCacheState } from "./cacheWindow";

export type ContextPartTone = "accent" | "info" | "warning" | "success";
export type ContextPartTotals = {
  system: number;
  tools: number;
  subagents: number;
  conversation: number;
};
export type ContextPartKey = keyof ContextPartTotals;
export type ContextChatExtreme = {
  chatId: string;
  title: string;
  botId: string;
  botName: string;
  avgFirstTokenMs: number;
  ttftTurns: number;
};
export type ContextSummary = {
  measuredChats: number;
  measuredTurns: number;
  contextTurns: number;
  avgContext: number | null;
  peakContext: number | null;
  system: number | null;
  tools: number | null;
  subagents: number | null;
  conversation: number | null;
  shares: { system: number; tools: number; subagents: number; conversation: number } | null;
  overheadPct: number | null;
  overheadTokens: number | null;
  ttftTurns: number;
  avgFirstTokenMs: number | null;
  p50FirstTokenMs: number | null;
  p95FirstTokenMs: number | null;
  fastestChat: ContextChatExtreme | null;
  slowestChat: ContextChatExtreme | null;
  coldMisses?: number;
  ttlMismatchSessions?: number;
  ttlMismatches?: CacheTtlMismatchInfo[];
  sums?: ContextPartTotals & { ttftMs: number };
  samples?: { firstTokenMs: number[] };
};
export type ChatContextRow = {
  chatId: string;
  title: string;
  botId: string;
  botName: string;
  turns: number;
  contextTurns: number;
  avgContext: number | null;
  peakContext: number | null;
  system: number | null;
  tools: number | null;
  subagents: number | null;
  conversation: number | null;
  overheadPct: number | null;
  ttftTurns: number;
  avgFirstTokenMs: number | null;
  p50FirstTokenMs: number | null;
  cache?: ChatCacheState | null;
  coldMisses?: number;
  ttlMismatch?: boolean;
  ttlMismatchCount?: number;
  sums?: ContextPartTotals & { ttftMs: number };
  samples?: { firstTokenMs: number[] };
};
export type ContextSortKey = "context" | "overhead" | "ttft" | "coldMisses";
export const CONTEXT_SORTS = [
  { id: "context", label: "Largest context", shortLabel: "Context" },
  { id: "overhead", label: "Highest overhead", shortLabel: "Overhead" },
  { id: "ttft", label: "Slowest TTFT", shortLabel: "TTFT" },
  { id: "coldMisses", label: "Most cold misses", shortLabel: "Cold misses" },
] as const;
export type ContextSplitPart = {
  key: ContextPartKey;
  label: string;
  tone: ContextPartTone;
  tokens: number;
  share: number;
  percent: number;
};
export type TtftBucket = {
  date: string;
  label: string;
  avgMs: number | null;
  share: number;
  isLatest: boolean;
  hasData: boolean;
};

/** Compact token format matching Option B: "950", "6.7k", "19.2k", "274.1k", "983k", "1M". */
export function formatContextTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  const rounded = Math.round(value);
  if (rounded < 1000) return String(rounded);
  if (rounded < 999_950) return (rounded / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return (rounded / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
}

/** Human-readable TTFT duration matching Option B: "420ms", "1.6s", "12.4s", "1m 12s". */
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

/** A usage report's totals, as desktop/usage.mjs makes them. */
export type Totals = {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite?: number;
  cost: number;
  aiCredits?: number;
  priced: number;
  cacheHitRate?: number | null;
  performance?: Performance;
  /** API list price of the priced turns, and how many were priced ("usage-cost-v2"; absent from an older computer). */
  apiCost?: number;
  apiPriced?: number;
  /** Each billing kind apart: never added into one spend. */
  billing?: Partial<Record<BillingKind, { turns: number; apiCost: number; apiPriced: number; cost: number; priced: number; aiCredits: number }>>;
  fastTurns?: number;
  fastApiCost?: number;
  longContext?: number;
  longContextCost?: number;
  cacheSaved?: number;
  unpriced?: number;
};
export type BillingKind = "plan" | "api" | "credits" | "local" | "unknown";
export type UsageGroup = "day" | "week" | "month";
/** A rule-based tip (desktop/usage.mjs savingTips): its kind and its sentence with the numbers. */
/** `perHost`: the tip is about one computer's own setting, so a report of several computers says whose it is. */
export type SavingTip = { kind: "cache" | "fast" | "long" | "unpriced"; text: string; model?: string; botId?: string; perHost?: boolean };
export type TopChat = Totals & { chatId: string; title: string; botId: string; botName: string };
/** How the turns of a row went. Older computers leave it out. */
export type Performance = {
  medianMs: number | null;
  firstTokenMs: number | null;
  firstTokenSamples?: number;
  /** Median prompt tokens of a turn's first model request ("prompt-size-v1"); null when no turn recorded it. */
  firstPromptTokens?: number | null;
  firstPromptSamples?: number;
  /** Median tool-schema tokens a first request carried in full, an estimate; null when no turn recorded it. */
  toolSchemaTokens?: number | null;
  toolSchemaSamples?: number;
  /** The samples behind the three medians, sorted, so reports from several computers pool them. Older computers leave it out. */
  samples?: { firstTokenMs?: number[]; firstPromptTokens?: number[]; toolSchemaTokens?: number[] };
  /** Medians merged without every computer's samples: a weighted average of their medians, shown with "≈". */
  approximate?: ("firstTokenMs" | "firstPromptTokens" | "toolSchemaTokens")[];
  toolsPerTurn: number | null;
  finished: number;
  failed: number;
  stopped: number;
  interrupted: number;
};
export type Report = {
  days: number;
  /** The custom range the report covers, and whether its chart is by hour or by day. */
  range?: TimeRange;
  bucket?: "hour" | "day";
  totals: Totals;
  byDay: (Totals & { date: string; harnessTokens?: Record<string, number>; avgFirstTokenMs?: number | null; ttftSamples?: number; ttftSumMs?: number })[];
  byModel: (Totals & { model: string; provider?: string })[];
  byBot: (Totals & { botId: string; name: string })[];
  byHarness?: (Totals & { harness: string; label: string })[];
  bySource?: (Totals & { source: string; label: string })[];
  byHour?: { hour: number; turns: number; tokens: number }[];
  harnesses?: { id: string; label: string }[];
  bots?: { id: string; name: string }[];
  harness?: string;
  /** "usage-cost-v2": the series by `group`, the ten most expensive chats and the tips. */
  group?: UsageGroup;
  byGroup?: (Totals & { key: string })[];
  topChats?: TopChat[];
  tips?: SavingTip[];
  botId?: string;
  chatId?: string;
  billing?: BillingKind;
  /** Decision-model calls and their estimated savings ("decision-savings-v1"). Absent with none, or from an older computer. */
  decisions?: DecisionSummary | null;
  /** Cross-chat context breakdown and TTFT summary. Absent from an older computer. */
  context?: ContextSummary;
  /** Per-chat context breakdown and TTFT rows. Absent from an older computer. */
  byChatContext?: ChatContextRow[];
};

/** One side of the decision-routing figures: calls, their spend at API price, and what they saved (estimated). */
export type DecisionSide = {
  calls: number;
  input: number;
  output: number;
  apiCost: number;
  apiPriced: number;
  cost: number;
  priced: number;
  /** Frontier turns the decision model let Botkins skip. */
  avoided: number;
  routingSavedTokens: number;
  /** Tokens served by a cheaper non-frontier model via Botkins Router (distinct from avoided turns). */
  routingRoutedTokens?: number;
  /** Estimated USD saved: only from avoided turns with a known price (`savedPriced`); `savedUnpriced` had none. */
  routingSavedUsd: number;
  savedPriced: number;
  savedUnpriced: number;
  /** Botkins Router turns, with or without a decision call (`calls` counts only the calls). */
  routedTurns?: number;
  /** Botkins Router turns under 30 characters that kept their plan without a decision call. */
  keptPlan?: number;
  /** Botkins Router turns whose decision call timed out and kept the previous plan. */
  keptOnTimeout?: number;
  /** Pool models a router plan left out as held or failing lately. */
  healthSkipped?: number;
  /** Router plans that fell back to Single on a healthy model because a model in them was unhealthy. */
  healthFallbacks?: number;
  billing?: Partial<Record<BillingKind, { calls: number; apiCost: number; apiPriced: number; cost: number; priced: number }>>;
};
export type DecisionSummary = DecisionSide & {
  estimated: true;
  bySurface: { coordinator: DecisionSide; workflow: DecisionSide; router?: DecisionSide; computer?: DecisionSide };
  byKind: Partial<Record<"route" | "wake" | "workflow" | "router" | "test" | "computer", DecisionSide>>;
};

/** Tokens in short: "940", "12.4k", "1.2M". */
const shortTokens = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, "") + "k" : String(Math.round(n)));
/** A side's estimated USD saved, or "–" when none of its avoided turns had a price. */
export const savedUsd = (side: DecisionSide) => (side.savedPriced ? usd(side.routingSavedUsd) : "–");
/** The router's keep-plan and health counters in words: "12 decision calls skipped · 3 models skipped · 1 fallback to Single". */
/** Routed turns on a side: its own count, or its calls for a report from before v2.3 (every routed turn had a call). */
const routedTurns = (side?: DecisionSide) => (side ? side.routedTurns || side.calls : 0);
export const routerHealthNote = (side: DecisionSide) => {
  const kept = side.keptPlan ?? 0;
  const timeouts = side.keptOnTimeout ?? 0;
  const skipped = side.healthSkipped ?? 0;
  const fallbacks = side.healthFallbacks ?? 0;
  return (
    kept + (kept === 1 ? " decision call" : " decision calls") + " skipped · " +
    timeouts + (timeouts === 1 ? " timeout" : " timeouts") + " kept the plan · " +
    skipped + (skipped === 1 ? " unhealthy model" : " unhealthy models") + " skipped · " +
    fallbacks + (fallbacks === 1 ? " fallback" : " fallbacks") + " to Single"
  );
};
const sideNote = (side: DecisionSide) => (side.calls ? side.avoided + " of " + side.calls + " calls skipped a turn · " + savedUsd(side) + " saved" : "None");

/**
 * Decision routing at a glance: what the decision model saved (estimated), what its calls cost, and the Coordinator
 * and Workflows apart. Empty when the report has no decision calls.
 */
export function decisionMetrics(report: Report) {
  const d = report.decisions;
  if (!d || !(d.calls || d.routedTurns)) return [];
  return [
    { id: "decision-saved", label: "Est. saved by decision routing", value: savedUsd(d), note: shortTokens(d.routingSavedTokens) + " tokens · " + d.avoided + (d.avoided === 1 ? " turn" : " turns") + " avoided" + (d.savedUnpriced ? " · " + d.savedUnpriced + " unpriced" : "") },
    { id: "decision-calls", label: "Decision calls", value: count(d.calls), note: (d.apiPriced ? usd(d.apiCost) : "–") + " API price · " + shortTokens(d.input + d.output) + " tokens" },
    { id: "decision-coordinator", label: "Coordinator routing", value: savedUsd(d.bySurface.coordinator), note: sideNote(d.bySurface.coordinator) },
    { id: "decision-workflow", label: "Workflow gates", value: savedUsd(d.bySurface.workflow), note: sideNote(d.bySurface.workflow) },
    ...(d.bySurface.computer?.calls ? [{ id: "decision-computer", label: "Computer use", value: count(d.bySurface.computer.calls),
      note: (d.bySurface.computer.apiPriced ? usd(d.bySurface.computer.apiCost) : "–") + " API price · action checks" }] : []),
    // Botkins Router ("model-router-v1"): routed turns and what they saved against the frontier pool model.
    ...(routedTurns(d.bySurface.router)
      ? [
          { id: "decision-router", label: "Botkins Router", value: savedUsd(d.bySurface.router!), note: routedTurns(d.bySurface.router) + (routedTurns(d.bySurface.router) === 1 ? " routed turn" : " routed turns") + " · " + shortTokens(d.bySurface.router!.routingRoutedTokens ?? d.bySurface.router!.routingSavedTokens) + " tokens served by cheaper models" },
          { id: "decision-router-health", label: "Router plan health", value: count((d.bySurface.router!.keptPlan ?? 0) + (d.bySurface.router!.keptOnTimeout ?? 0)) + " kept", note: routerHealthNote(d.bySurface.router!) },
        ]
      : []),
  ];
}

/** The tabs of Usage, in order. The phone shows them as a menu. */
export const USAGE_TABS = [
  { id: "overview", label: "Overview" },
  { id: "context", label: "Context" },
  { id: "harnesses", label: "Harnesses" },
  { id: "models", label: "Models" },
  { id: "bots", label: "Bots" },
  { id: "activity", label: "Activity" },
  { id: "limits", label: "Plans & limits" },
] as const;
export type UsageTab = (typeof USAGE_TABS)[number]["id"];
export const isUsageTab = (value: unknown): value is UsageTab => USAGE_TABS.some((tab) => tab.id === value);
export const tabLabel = (tab: UsageTab) => USAGE_TABS.find((item) => item.id === tab)!.label;

// ── Brand colors ──────────────────────────────────────────────────────────────────────────────
// Each harness and provider is drawn in its brand's color. Where a brand is black and white
// (Codex, OpenCode, Pi, Grok, Cursor), a chart can't tell them apart by that, so it gets a quiet
// color of its own, the same in every chart, beside its real mark.
const BRAND: Record<string, string> = {
  botkins: "#E8638F",
  claude: "#D97757",
  codex: "#10A37F",
  copilot: "#8534F3",
  pi: "#3B6FD8",
  opencode: "#6B6560",
  grok: "#3D3D3D",
  kiro: "#9046FF",
  cursor: "#4A4A4A",
  antigravity: "#4285F4",
  fx: "#E8A945",
  openrouter: "#6467F2",
  foundry: "#0078D4",
  "openai-api": "#5B7083",
  unknown: "#9A9A98",
};
const ALIASES: Record<string, string> = { claudeAgent: "claude", anthropic: "claude", openai: "codex", chatgpt: "codex", github: "copilot" };
const SPARE = ["#BB6776", "#70834B", "#548376", "#E5484D", "#C847E0", "#14B8A6", "#EF6F2E", "#5B5FE6"];
const hash = (text: string) => [...text].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 7);
/** The color a harness or provider is drawn in. One unknown to the app gets a steady color from its name. */
export function brandColor(id: string | undefined): string {
  const key = id ? (ALIASES[id] ?? id) : "unknown";
  return BRAND[key] ?? SPARE[hash(key) % SPARE.length];
}
/** The mark id of a harness or provider (src/shared/providerMarks.ts). */
export const markOf = (id: string | undefined) => (id ? (ALIASES[id] ?? id) : "");
/** A neutral color for bots and sources, which have no brand: steady per name. */
export const quietColor = (key: string) => SPARE[hash(key) % SPARE.length];
export const SOURCE_COLORS: Record<string, string> = { chat: "#548376", routine: "#E8A945", task: "#BB6776", workflow: "#5B5FE6", panel: "#70834B", upkeep: "#7A6FA0" };

// ── Words and numbers ─────────────────────────────────────────────────────────────────────────
export const tokens = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "K" : String(Math.round(n)));
export const money = (n: number) => (n > 0 && n < 0.01 ? "<$0.01" : "$" + (n >= 100 ? n.toFixed(0) : n.toFixed(2)));
export const percent = (rate: number) => (rate > 0 && rate < 0.01 ? "<1%" : Math.round(rate * 100) + "%");
export const count = (n: number) => Math.round(n).toLocaleString("en-US");
/** A time span as people say it: "850 ms", "12.4 s", "3.2 min". */
export function duration(ms: number | null | undefined) {
  if (typeof ms !== "number") return "—";
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60_000) return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + " s";
  return (ms / 60_000).toFixed(1) + " min";
}
export const rate = (totals: Totals) => (typeof totals.cacheHitRate === "number" ? percent(totals.cacheHitRate) : "—");
export const costPerTurn = (totals: Totals) => (totals.priced ? money(totals.cost / totals.priced) : "—");
export const cost = (totals: Totals) => (totals.priced ? money(totals.cost) : "—");
/** The share of turns that ended well, or "—" without performance data. */
export function cleanShare(totals: Totals) {
  const p = totals.performance;
  if (!p) return "—";
  const all = p.finished + p.failed + p.stopped + p.interrupted;
  return all ? percent(p.finished / all) : "—";
}
export const toolsPerTurn = (totals: Totals) => (typeof totals.performance?.toolsPerTurn === "number" ? totals.performance.toolsPerTurn.toFixed(1) : "—");
export const dayLabel = (date: string) => new Date(date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
export const hourLabel = (hour: number) => (hour === 0 ? "12a" : hour < 12 ? hour + "a" : hour === 12 ? "12p" : hour - 12 + "p");

// ── The comparison rows ───────────────────────────────────────────────────────────────────────
/** One row of a comparison table: whose it is, its color and mark, and its numbers. */
export type CompareRow = { key: string; label: string; color: string; mark?: string; totals: Totals };
export type Grouping = "harnesses" | "models" | "bots";
/** The rows a breakdown tab compares, largest first, as the report has them. */
export function compareRows(report: Report, grouping: Grouping, modelName: (id: string, provider?: string) => string = (id) => id): CompareRow[] {
  if (grouping === "harnesses") return (report.byHarness ?? []).map((row) => ({ key: row.harness, label: row.label, color: brandColor(row.harness), mark: markOf(row.harness), totals: row }));
  if (grouping === "models")
    return report.byModel.map((row) => ({ key: (row.provider ?? "") + "\n" + row.model, label: row.model === "auto" ? "Auto" : modelName(row.model, row.provider), color: brandColor(row.provider ?? "unknown"), mark: markOf(row.provider), totals: row }));
  return report.byBot.map((row) => ({ key: row.botId, label: row.name, color: quietColor(row.botId || row.name), totals: row }));
}
/** Formats a row's TTFT cell, tagging low-sample medians (n < 5) so single-turn outliers are obvious. */
const approx = (t: Totals, key: "firstTokenMs" | "firstPromptTokens" | "toolSchemaTokens") => (t.performance?.approximate?.includes(key) ? "≈" : "");
const firstTokenText = (t: Totals) => {
  const ms = t.performance?.firstTokenMs;
  if (ms == null) return "—";
  const text = approx(t, "firstTokenMs") + duration(ms);
  const n = t.performance?.firstTokenSamples;
  return typeof n === "number" && n > 0 && n < 5 ? `${text} (${n})` : text;
};
/** A token median with its sample count when low (n < 5), or "—" when no turn recorded it (unavailable, never 0). */
const sampledTokens = (value: number | null | undefined, n: number | undefined, mark = "") => {
  if (value == null) return "—";
  const text = mark + tokens(value);
  return typeof n === "number" && n > 0 && n < 5 ? `${text} (${n})` : text;
};
const firstPromptText = (t: Totals) => sampledTokens(t.performance?.firstPromptTokens, t.performance?.firstPromptSamples, approx(t, "firstPromptTokens"));
const toolSchemaText = (t: Totals) => sampledTokens(t.performance?.toolSchemaTokens, t.performance?.toolSchemaSamples, approx(t, "toolSchemaTokens"));
/** The columns of a comparison table, with how each reads a row. */
export const COMPARE_COLUMNS: { id: string; label: string; value: (t: Totals) => string; measure?: (t: Totals) => number | null }[] = [
  { id: "turns", label: "Turns", value: (t) => count(t.turns), measure: (t) => t.turns },
  { id: "tokens", label: "Tokens", value: (t) => tokens(t.input + t.output), measure: (t) => t.input + t.output },
  { id: "cache", label: "Cache hit", value: rate, measure: (t) => t.cacheHitRate ?? null },
  { id: "cost", label: "Cost", value: cost, measure: (t) => (t.priced ? t.cost : null) },
  { id: "perTurn", label: "Cost / turn", value: costPerTurn },
  { id: "typical", label: "Typical turn", value: (t) => duration(t.performance?.medianMs), measure: (t) => t.performance?.medianMs ?? null },
  { id: "first", label: "First token", value: firstTokenText, measure: (t) => t.performance?.firstTokenMs ?? null },
  { id: "firstPrompt", label: "First prompt", value: firstPromptText, measure: (t) => t.performance?.firstPromptTokens ?? null },
  { id: "toolSchema", label: "Tool schemas", value: toolSchemaText, measure: (t) => t.performance?.toolSchemaTokens ?? null },
  { id: "tools", label: "Tools / turn", value: toolsPerTurn },
  { id: "clean", label: "Clean finish", value: cleanShare },
];
/**
 * A row's subtitle on a phone's breakdown tab: turns, tokens, cache hit and typical turn; on the
 * Harnesses tab also a second line with first token, first prompt and tool schemas ("—" when unrecorded).
 */
export function compareSubtitle(totals: Totals, grouping: string): string {
  const pick = (ids: string[]) => ids.map((id) => COMPARE_COLUMNS.find((c) => c.id === id)!).map((c) => c.value(totals) + " " + c.label.toLowerCase()).join(" · ");
  const base = pick(["turns", "tokens", "cache", "typical"]);
  return grouping === "harnesses" ? base + "\n" + pick(["first", "firstPrompt", "toolSchema"]) : base;
}
/** The charts a breakdown tab draws: one bar per row for each measure. */
export const COMPARE_CHARTS = [
  { id: "tokens", title: "Tokens", note: "Input and output, all turns." },
  { id: "cache", title: "Cache hit rate", note: "Share of all input read from the prompt cache. Older turns without cache data are left out." },
  { id: "typical", title: "Typical turn", note: "Median time from start to finish." },
  { id: "first", title: "Time to first token", note: "Median wait for the first text, thought, or tool call. Only newer turns record it." },
] as const;

/** Bars for one chart: each row's value and how full its bar is, with rows that have no value left out. */
export function chartBars(rows: CompareRow[], measure: (t: Totals) => number | null, value: (t: Totals) => string) {
  const known = rows.map((row) => ({ row, amount: measure(row.totals) })).filter((item): item is { row: CompareRow; amount: number } => typeof item.amount === "number");
  const isRate = known.every((item) => item.amount <= 1) && known.some((item) => item.amount > 0 && item.amount < 1);
  const max = isRate ? 1 : Math.max(0, ...known.map((item) => item.amount));
  return known.map(({ row, amount }) => ({ key: row.key, label: row.label, color: row.color, mark: row.mark, share: max > 0 ? amount / max : 0, text: value(row.totals) }));
}

/** Each day's share of tokens per harness, for the share-over-time chart: the harnesses in order, and per day the shares (0 to 1) adding to 1. */
export function harnessShares(report: Report) {
  const order = (report.byHarness ?? []).map((row) => row.harness);
  const days = report.byDay.map((day) => {
    const amounts = order.map((id) => day.harnessTokens?.[id] ?? 0);
    const sum = amounts.reduce((a, b) => a + b, 0);
    return { date: day.date, shares: amounts.map((amount) => (sum ? amount / sum : 0)), sum };
  });
  return { harnesses: order.map((id) => ({ id, label: report.byHarness!.find((row) => row.harness === id)!.label, color: brandColor(id) })), days };
}

/** How turns ended, for the Activity tab's outcome bar. */
export function outcomes(totals: Totals) {
  const p = totals.performance;
  if (!p) return [];
  return [
    { id: "finished", label: "Finished", amount: p.finished, color: "#58A373" },
    { id: "failed", label: "Failed", amount: p.failed, color: "#D9534F" },
    { id: "stopped", label: "Stopped", amount: p.stopped, color: "#E8A945" },
    { id: "interrupted", label: "Interrupted", amount: p.interrupted, color: "#9A9A98" },
  ].filter((item) => item.amount > 0);
}

/** The five figures at the top of Overview. */
export function overviewMetrics(report: Report) {
  const t = report.totals;
  const best = (report.byHarness ?? []).filter((row) => typeof row.cacheHitRate === "number").sort((a, b) => (b.cacheHitRate ?? 0) - (a.cacheHitRate ?? 0))[0];
  const p = t.performance;
  const problems = p ? [p.failed && p.failed + " failed", p.stopped && p.stopped + " stopped", p.interrupted && p.interrupted + " interrupted"].filter(Boolean).join(" · ") : "";
  return [
    { id: "turns", label: "Turns", value: count(t.turns), note: report.byHarness?.length ? report.byHarness.length + (report.byHarness.length === 1 ? " harness" : " harnesses") : "" },
    { id: "cost", label: "Cost", value: cost(t), note: t.priced && t.priced < t.turns ? "From " + count(t.priced) + " priced turns" : "" },
    { id: "cache", label: "Cache hit rate", value: rate(t), note: best && (report.byHarness?.length ?? 0) > 1 ? "Best: " + best.label + " " + percent(best.cacheHitRate!) : typeof t.cacheHitRate === "number" ? "Of all input" : "" },
    { id: "typical", label: "Typical turn", value: duration(p?.medianMs), note: p ? "Median, start to finish" : "" },
    { id: "clean", label: "Finished cleanly", value: cleanShare(t), note: problems || (p ? "No failures" : "") },
  ];
}

// ── FinOps: API price, billing kinds, groups and prices ("usage-cost-v2") ──────────────────────
/** The ranges Usage offers. Today is the cost reports' (an older computer has 7, 30 and 90). */
export const RANGES = [
  { days: 1, label: "Today" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
] as const;
export const GROUPS: { id: UsageGroup; label: string }[] = [
  { id: "day", label: "By day" },
  { id: "week", label: "By week" },
  { id: "month", label: "By month" },
];
export const BILLING_NAMES: Record<BillingKind, string> = { plan: "Plan", api: "API", credits: "Credits", local: "Local", unknown: "Not recorded" };
/** USD at the precision the cost figures use: "<$0.001", "$0.082", "$1.94", "$212". */
export const usd = (n: number) => (n > 0 && n < 0.001 ? "<$0.001" : n < 0.1 ? "$" + n.toFixed(3) : n < 100 ? "$" + n.toFixed(2) : "$" + Math.round(n).toLocaleString("en-US"));
export const apiPrice = (t: Totals) => (t.apiPriced ? usd(t.apiCost ?? 0) : "–");
export const apiPerTurn = (t: Totals) => (t.apiPriced ? usd((t.apiCost ?? 0) / t.apiPriced) : "–");
/** Whether a report has the cost reports (a computer from before has none of it). */
export const hasCost = (report: Report) => typeof report.totals.apiCost === "number" && !!report.totals.billing;

const credits = (n: number) => (n >= 100 ? count(n) : String(Math.round(n * 10) / 10));

/**
 * The five billing figures at the top of Overview, each kind apart: the API price of all turns, what
 * API keys billed, Copilot credits, what plans covered (at API price), and the cache with its saving.
 */
export function billingMetrics(report: Report) {
  const t = report.totals;
  const b = t.billing ?? {};
  const providers = (kind: BillingKind) => {
    const names = [...new Set(report.byModel.filter((row) => row.billing?.[kind]?.turns && row.provider).map((row) => row.provider as string))];
    return names.slice(0, 2).map(providerName).join(", ");
  };
  return [
    { id: "api", label: "API price of all turns", value: apiPrice(t), note: t.apiPriced && t.apiPriced < t.turns ? count(t.apiPriced) + " of " + count(t.turns) + " turns priced" : "At list price, whoever paid" },
    { id: "keys", label: "Billed on API keys", value: b.api?.priced ? usd(b.api.cost) : "–", note: providers("api") || (b.api?.turns ? count(b.api.turns) + " turns" : "None") },
    { id: "credits", label: "Copilot credits", value: b.credits?.aiCredits ? credits(b.credits.aiCredits) : "–", note: b.credits?.priced ? usd(b.credits.cost) : "None" },
    { id: "plans", label: "Covered by plans", value: b.plan?.apiPriced ? usd(b.plan.apiCost) : "–", note: providers("plan") || (b.plan?.turns ? "At API price" : "None") },
    { id: "cache", label: "Cache hit rate", value: rate(t), note: t.cacheSaved ? "saved " + usd(t.cacheSaved) : "Of all input" },
  ];
}
const PROVIDER_NAMES: Record<string, string> = { claude: "Claude", codex: "ChatGPT", copilot: "Copilot", openrouter: "OpenRouter", foundry: "Foundry", openai: "OpenAI", opencode: "OpenCode" };
const providerName = (id: string) => PROVIDER_NAMES[id] ?? id;

/** One bar per group, API price stacked as input-and-cache under output, by its share of all tokens. */
export function groupBars(report: Report) {
  const rows = report.byGroup ?? report.byDay.map((day) => ({ ...day, key: day.date }));
  const peak = Math.max(0, ...rows.map((row) => row.apiCost ?? 0));
  return rows.map((row) => {
    const api = row.apiCost ?? 0;
    const tokensAll = row.input + row.cacheRead + (row.cacheWrite ?? 0) + row.output;
    const outShare = tokensAll ? row.output / tokensAll : 0;
    return { key: row.key, label: groupLabel(row.key, report.group ?? "day"), share: peak ? api / peak : 0, outShare, text: row.apiPriced ? usd(api) : "–", turns: row.turns, priced: row.apiPriced ?? 0, billing: row.billing ?? {} };
  });
}
/** A group's name: "Dec 5", "Week of Nov 30", "Dec 2026". */
export function groupLabel(key: string, group: UsageGroup) {
  if (group === "month") return new Date(key + "-15T12:00:00Z").toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
  const day = dayLabel(key);
  return group === "week" ? "Week of " + day : day;
}
/** A bar's tooltip: its turns, tokens and price, each billing kind apart. */
export function groupTitle(bar: ReturnType<typeof groupBars>[number]) {
  const kinds = (Object.entries(bar.billing) as [BillingKind, { turns: number; apiCost: number; apiPriced: number }][]).filter(([, k]) => k.turns).map(([kind, k]) => BILLING_NAMES[kind] + " " + (k.apiPriced ? usd(k.apiCost) : "–"));
  return bar.label + ": " + bar.turns + (bar.turns === 1 ? " turn" : " turns") + ", " + bar.text + " API" + (kinds.length ? " (" + kinds.join(", ") + ")" : "");
}

/** Overview's second row beside the billing figures: their Cost and Cache hit rate are already there, so they go. */
export const plainMetrics = (report: Report) => (hasCost(report) ? overviewMetrics(report).filter((m) => m.id !== "cost" && m.id !== "cache") : overviewMetrics(report));

/** The bots at a glance: turns, API price per turn and in all, largest first. */
export function botCostRows(report: Report) {
  return report.byBot
    .filter((row) => row.turns)
    .slice()
    .sort((a, b) => (b.apiCost ?? 0) - (a.apiCost ?? 0) || b.turns - a.turns)
    .map((row) => ({ key: row.botId, label: row.name, color: quietColor(row.botId || row.name), turns: count(row.turns), perTurn: apiPerTurn(row), api: apiPrice(row), share: row.apiCost ?? 0 }));
}
/** The models at a glance: their billing kind, fast mode's share of turns and of price, cache, and API price. Unpriced models are one row. */
export function modelCostRows(report: Report, modelName: (id: string, provider?: string) => string = (id) => id) {
  const priced = report.byModel.filter((row) => row.apiPriced);
  const unpriced = report.byModel.filter((row) => !row.apiPriced && row.turns);
  const rows = priced
    .slice()
    .sort((a, b) => (b.apiCost ?? 0) - (a.apiCost ?? 0))
    .map((row) => {
      const kinds = (Object.keys(row.billing ?? {}) as BillingKind[]).filter((kind) => row.billing?.[kind]?.turns);
      return {
        key: (row.provider ?? "") + "\n" + row.model,
        label: modelName(row.model, row.provider),
        color: brandColor(row.provider ?? "unknown"),
        mark: markOf(row.provider),
        billing: kinds.length === 1 ? BILLING_NAMES[kinds[0]] : kinds.length ? "Mixed" : "",
        fast: row.fastTurns ? percent(row.fastTurns / row.turns) + " · " + percent((row.fastApiCost ?? 0) / (row.apiCost || 1)) + " of price" : "–",
        cache: rate(row),
        api: apiPrice(row),
        share: row.apiCost ?? 0,
      };
    });
  return { rows, unpriced: unpriced.length };
}
export const TIP_TITLES: Record<SavingTip["kind"], string> = { cache: "Cache", fast: "Fast mode", long: "Long context", unpriced: "Unpriced models" };

/** The Prices view ("usage-cost-v2"), as the computer sends it (desktop/pricing/index.mjs priceInfo). */
export type Rates = { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; cacheWrite1h?: number | null };
export type PriceInfo = {
  source: { kind: "shipped" | "litellm"; name: string; fetchedAt?: number };
  models: number;
  overrides: ({ model: string; input: number; output: number; cacheRead?: number; cacheWrite?: number })[];
  model?: string;
  price?: (Rates & { key: string; override: boolean; fast?: Rates; ultrafast?: Rates; tiers?: (Rates & { above: number })[] }) | null;
};
/** "$4 / $20 per 1M": a rate's input and output. */
export const perMillion = (v: number | null | undefined) => (typeof v === "number" ? "$" + (v >= 1 ? Number(v.toFixed(2)) : Number(v.toFixed(4))) : "–");
/** What the Prices view says of its source: "LiteLLM, refreshed daily · Dec 5". */
export const priceSource = (info: PriceInfo) => info.source.name + (info.source.fetchedAt ? " · " + new Date(info.source.fetchedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "") + " · " + count(info.models) + " models";
/** An override as a person types it: each a price per 1M tokens, input and output required. Null with a sentence when it can't be. */
export function checkOverride(fields: { model: string; input: string; output: string; cacheRead?: string; cacheWrite?: string }): { model: string; prices: { input: number; output: number; cacheRead?: number; cacheWrite?: number } } | string {
  const model = fields.model.trim();
  if (!model || model.length > 200) return "Name the model, as a turn records it.";
  const num = (v: string | undefined, name: string, required: boolean): number | undefined | string => {
    if (v === undefined || v.trim() === "") return required ? "Give the " + name + " price per 1M tokens." : undefined;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 100_000 ? n : "The " + name + " price is a number from 0 to 100000.";
  };
  const input = num(fields.input, "input", true), output = num(fields.output, "output", true), cacheRead = num(fields.cacheRead, "cache read", false), cacheWrite = num(fields.cacheWrite, "cache write", false);
  for (const v of [input, output, cacheRead, cacheWrite]) if (typeof v === "string") return v;
  return { model, prices: { input: input as number, output: output as number, ...(cacheRead !== undefined && { cacheRead: cacheRead as number }), ...(cacheWrite !== undefined && { cacheWrite: cacheWrite as number }) } };
}

// ── Exports ───────────────────────────────────────────────────────────────────────────────────
export type ExportFormat = "csv" | "png" | "html";
export type ExportScope = "view" | "full";
export type ExportOrientation = "portrait" | "landscape";
/** What a usage export is asked for. `view` is this tab with these filters; `full` is every tab, every harness. */
export type UsageExportRequest = { days: number; harness?: string; botId?: string; range?: TimeRange; tab: UsageTab; scope: ExportScope; format: ExportFormat; orientation?: ExportOrientation; dark?: boolean };
export const EXPORT_FORMATS: { id: ExportFormat; label: string; note: string }[] = [
  { id: "csv", label: "CSV", note: "A table for a spreadsheet" },
  { id: "png", label: "PNG", note: "A picture of the report" },
  { id: "html", label: "HTML", note: "A web page with the charts" },
];
export const EXPORT_SCOPES: { id: ExportScope; label: string; note: string }[] = [
  { id: "view", label: "This view", note: "The tab, range and harness you have open" },
  { id: "full", label: "Full report", note: "Every tab, all harnesses, in the range" },
];
export const EXPORT_ORIENTATIONS: { id: ExportOrientation; label: string; note: string }[] = [
  { id: "portrait", label: "Portrait", note: "As the phone shows it" },
  { id: "landscape", label: "Landscape", note: "As the computer shows it" },
];
/** A request as the computer takes it, or a sentence saying what is wrong. */
export function checkExportRequest(value: unknown): UsageExportRequest | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Choose what to export.";
  const v = value as Record<string, unknown>;
  if (![1, 7, 30, 90].includes(v.days as number)) return "Choose today, 7, 30 or 90 days.";
  if (!isUsageTab(v.tab)) return "Choose a tab to export.";
  if (v.scope !== "view" && v.scope !== "full") return "Choose this view or the full report.";
  if (!EXPORT_FORMATS.some((f) => f.id === v.format)) return "Choose CSV, PNG or HTML.";
  if (v.harness !== undefined && v.harness !== null && v.harness !== "" && (typeof v.harness !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(v.harness))) return "Choose a harness.";
  if (v.botId !== undefined && v.botId !== null && v.botId !== "" && (typeof v.botId !== "string" || !/^[\w.:-]{1,200}$/.test(v.botId))) return "Choose a bot.";
  if (v.orientation !== undefined && v.orientation !== "portrait" && v.orientation !== "landscape") return "Choose portrait or landscape.";
  const r = v.range as Record<string, unknown> | undefined | null;
  if (r !== undefined && r !== null && (typeof r !== "object" || !Number.isFinite(r.from) || !Number.isFinite(r.to) || (r.to as number) <= (r.from as number))) return "Choose a start and an end.";
  return {
    ...(r && { range: { from: r.from as number, to: r.to as number } }),
    days: v.days as number,
    tab: v.tab,
    scope: v.scope,
    format: v.format as ExportFormat,
    ...(typeof v.harness === "string" && v.harness && v.scope === "view" && { harness: v.harness }),
    ...(typeof v.botId === "string" && v.botId && v.scope === "view" && { botId: v.botId }),
    ...(v.format !== "csv" && { orientation: (v.orientation as ExportOrientation) ?? "landscape" }),
    ...(v.dark === true && { dark: true }),
  };
}
/** The file name of an export. */
export function exportName(request: UsageExportRequest, ext = request.format) {
  const span = request.range ? stamp(request.range.from) + "-to-" + stamp(request.range.to) : request.days + "d";
  const what = request.scope === "full" ? "full" : request.tab + (request.harness ? "-" + request.harness : "");
  const shape = request.format === "csv" ? "" : "-" + (request.orientation ?? "landscape");
  return "botkins-usage-" + span + "-" + what + shape + "." + ext;
}

// ── Time ranges ───────────────────────────────────────────────────────────────────────────────
/** A custom range, ms since 1970. */
export type TimeRange = { from: number; to: number };
/** A saved view's range: a preset, a span back from now, or fixed times. */
export type ViewRange = { days: 1 | 7 | 30 | 90 } | { last: number } | TimeRange;
/** A saved view of Usage (synced as the `usageViews` preference). */
export type UsageView = { id: string; name: string; tab: UsageTab; harness?: string; range: ViewRange };
const MIN = 60_000;
const HOUR_MS = 60 * MIN;
const DAY_MS = 24 * HOUR_MS;
/** The shortest and longest custom range. */
export const RANGE_MIN_MS = 5 * MIN;
export const RANGE_MAX_MS = 90 * DAY_MS;
/** The quick spans of the custom picker, back from now. */
export const QUICK_SPANS: { label: string; ms: number }[] = [
  { label: "Last hour", ms: HOUR_MS },
  { label: "Last 6 hours", ms: 6 * HOUR_MS },
  { label: "Last 24 hours", ms: DAY_MS },
  { label: "Last 3 days", ms: 3 * DAY_MS },
  { label: "Last 14 days", ms: 14 * DAY_MS },
];
/** What is wrong with a custom range, or "" when it can be shown. */
export function rangeProblem(range: TimeRange, now = Date.now()) {
  if (!Number.isFinite(range.from) || !Number.isFinite(range.to)) return "Choose a start and an end.";
  if (range.to <= range.from) return "The end must come after the start.";
  if (range.to - range.from < RANGE_MIN_MS) return "Choose a range of at least five minutes.";
  if (range.to - range.from > RANGE_MAX_MS + HOUR_MS) return "Choose a range of 90 days at most.";
  if (range.from > now + MIN) return "The start can't be in the future.";
  return "";
}
/** The custom range a saved view stands for now, or null for a preset. */
export function viewRange(range: ViewRange, now = Date.now()): TimeRange | null {
  if ("days" in range) return null;
  if ("last" in range) return { from: now - range.last, to: now };
  return { from: range.from, to: range.to };
}
const pad2 = (n: number) => String(n).padStart(2, "0");
const stamp = (t: number) => {
  const d = new Date(t);
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + "-" + pad2(d.getHours()) + pad2(d.getMinutes());
};
/** A span as people say it: "1 hour", "6 hours", "3 days", "2 days 4 hours". */
export function spanLabel(ms: number) {
  const days = Math.floor(ms / DAY_MS);
  const hours = Math.round((ms - days * DAY_MS) / HOUR_MS);
  const minutes = Math.round(ms / MIN);
  if (ms < HOUR_MS) return minutes + (minutes === 1 ? " minute" : " minutes");
  if (!days) return hours + (hours === 1 ? " hour" : " hours");
  return days + (days === 1 ? " day" : " days") + (hours ? " " + hours + (hours === 1 ? " hour" : " hours") : "");
}
/** A custom range in words, for its chip and the export: "Dec 4, 2:00 PM – Dec 5, 3:30 PM". */
export function rangeLabel(range: TimeRange, locale?: string) {
  const sameDay = new Date(range.from).toDateString() === new Date(range.to).toDateString();
  const day = (t: number) => new Date(t).toLocaleDateString(locale, { month: "short", day: "numeric" });
  const time = (t: number) => new Date(t).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  return sameDay ? day(range.from) + ", " + time(range.from) + " – " + time(range.to) : day(range.from) + ", " + time(range.from) + " – " + day(range.to) + ", " + time(range.to);
}
/** How a saved view's range reads: "30 days", "Last 6 hours", or its dates. */
export function viewRangeLabel(range: ViewRange) {
  if ("days" in range) return range.days === 1 ? "Today" : range.days + " days";
  if ("last" in range) return "Last " + spanLabel(range.last);
  return rangeLabel(range);
}
/** A new view's id. */
export const newViewId = () => "v" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
/** The chart's label for a bucket of a report: "Dec 5" for a day, "2 PM" for an hour. */
export function bucketLabel(key: string) {
  if (key.includes("T")) {
    const hour = Number(key.slice(11, 13));
    return hour === 0 ? "12 AM" : hour < 12 ? hour + " AM" : hour === 12 ? "12 PM" : hour - 12 + " PM";
  }
  return dayLabel(key);
}

// ── Unified multi-host report merging ─────────────────────────────────────────────────────────
const MERGE_BILLING_KINDS: BillingKind[] = ["plan", "api", "credits", "local", "unknown"];
type BillingBucket = NonNullable<Totals["billing"]>[BillingKind];

/** The median of a list, rounded as desktop/usage.mjs rounds it. */
function medianOf(list: number[]): number | null {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/** Nearest-rank percentile on a sorted ascending array of numbers, or null when empty. */
export function percentileSorted(sorted: readonly number[], p: number): number | null {
  if (!sorted.length) return null;
  if (sorted.length === 1) return Math.round(sorted[0]);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index]);
}

// ── Cross-chat Context & TTFT view helpers (Option 2) ─────────────────────────────────────────
const CONTEXT_PART_META: Record<ContextPartKey, { label: string; tone: ContextPartTone }> = {
  conversation: { label: "Conversation", tone: "accent" },
  system: { label: "System prompt", tone: "info" },
  tools: { label: "Tool definitions", tone: "warning" },
  subagents: { label: "Subagent definitions", tone: "success" },
};
const CONTEXT_ROW_ORDER: readonly ContextPartKey[] = ["conversation", "system", "tools", "subagents"];
const CONTEXT_SEGMENT_ORDER: readonly ContextPartKey[] = ["system", "tools", "subagents", "conversation"];

/** Inspects whether a report has context breakdown, TTFT, or comes from a legacy host without these fields. */
export function contextDataStatus(report: Report) {
  const isLegacyHost = report.context === undefined && report.byChatContext === undefined;
  const hasContext = (report.context?.contextTurns ?? 0) > 0 && typeof report.context?.avgContext === "number" && report.context.avgContext > 0;
  const hasTtft = (report.context?.ttftTurns ?? 0) > 0 && typeof report.context?.avgFirstTokenMs === "number";
  const hasCache =
    (report.context?.coldMisses ?? 0) > 0 ||
    (report.context?.ttlMismatchSessions ?? 0) > 0 ||
    (report.byChatContext ?? []).some((row) => !!row.cache || (row.coldMisses ?? 0) > 0);
  return { isLegacyHost, hasContext, hasTtft, hasCache, hasAny: hasContext || hasTtft || hasCache };
}

/** Top-to-bottom proportional rows for the cross-chat context split card (Conversation, System, Tools, Subagents). */
export function contextSplitRows(summary: ContextSummary | undefined): ContextSplitPart[] {
  if (!summary || !(summary.contextTurns > 0) || !summary.shares) return [];
  return CONTEXT_ROW_ORDER.map((key) => {
    const share = Math.max(0, Math.min(1, summary.shares![key] ?? 0));
    return {
      key,
      label: CONTEXT_PART_META[key].label,
      tone: CONTEXT_PART_META[key].tone,
      tokens: summary[key] ?? 0,
      share,
      percent: Math.round(share * 100),
    };
  });
}

/** Left-to-right segments for the 100%-normalized cross-chat stacked bar (System, Tools, Subagents, Conversation). */
export function contextSplitSegments(summary: ContextSummary | undefined): ContextSplitPart[] {
  if (!summary || !(summary.contextTurns > 0) || !summary.shares) return [];
  return CONTEXT_SEGMENT_ORDER.map((key) => {
    const share = Math.max(0, Math.min(1, summary.shares![key] ?? 0));
    return {
      key,
      label: CONTEXT_PART_META[key].label,
      tone: CONTEXT_PART_META[key].tone,
      tokens: summary[key] ?? 0,
      share,
      percent: Math.round(share * 100),
    };
  });
}

/** Left-to-right segments for a single chat's 4-color mini split bar (System, Tools, Subagents, Conversation). */
export function chatSplitSegments(row: ChatContextRow): ContextSplitPart[] {
  if (!(row.contextTurns > 0)) return [];
  const total = (row.system ?? 0) + (row.tools ?? 0) + (row.subagents ?? 0) + (row.conversation ?? 0);
  if (!(total > 0)) return [];
  return CONTEXT_SEGMENT_ORDER.map((key) => {
    const value = row[key] ?? 0;
    const share = Math.max(0, Math.min(1, value / total));
    return {
      key,
      label: CONTEXT_PART_META[key].label,
      tone: CONTEXT_PART_META[key].tone,
      tokens: value,
      share,
      percent: Math.round(share * 100),
    };
  });
}

/** Sorts per-chat context rows by Largest context (default), Highest overhead, or Slowest TTFT. */
export function sortChatContextRows(rows: readonly ChatContextRow[], sort: ContextSortKey): ChatContextRow[] {
  const num = (value: number | null | undefined) => (typeof value === "number" && Number.isFinite(value) ? value : -1);
  return [...rows].sort((a, b) => {
    if (sort === "overhead") {
      return num(b.overheadPct) - num(a.overheadPct) || num(b.avgContext) - num(a.avgContext) || b.turns - a.turns || a.title.localeCompare(b.title) || a.chatId.localeCompare(b.chatId);
    }
    if (sort === "ttft") {
      return num(b.avgFirstTokenMs) - num(a.avgFirstTokenMs) || num(b.p50FirstTokenMs) - num(a.p50FirstTokenMs) || b.turns - a.turns || a.title.localeCompare(b.title) || a.chatId.localeCompare(b.chatId);
    }
    if (sort === "coldMisses") {
      return num(b.coldMisses) - num(a.coldMisses) || num(b.avgContext) - num(a.avgContext) || b.turns - a.turns || a.title.localeCompare(b.title) || a.chatId.localeCompare(b.chatId);
    }
    return num(b.avgContext) - num(a.avgContext) || num(b.peakContext) - num(a.peakContext) || b.turns - a.turns || a.title.localeCompare(b.title) || a.chatId.localeCompare(b.chatId);
  });
}

/** Daily or hourly average TTFT chart series with range-average dashed line share and latest-bucket highlight. */
export function ttftSeries(report: Report): { buckets: TtftBucket[]; avgMs: number | null; maxMs: number; avgShare: number; hasData: boolean } {
  const days = report.byDay ?? [];
  const validValues = days
    .map((d) => (typeof d.avgFirstTokenMs === "number" && Number.isFinite(d.avgFirstTokenMs) && d.avgFirstTokenMs >= 0 ? d.avgFirstTokenMs : null))
    .filter((v): v is number => v !== null);
  const avgMs = typeof report.context?.avgFirstTokenMs === "number" && Number.isFinite(report.context.avgFirstTokenMs)
    ? report.context.avgFirstTokenMs
    : validValues.length
      ? Math.round(validValues.reduce((s, v) => s + v, 0) / validValues.length)
      : null;
  if (!validValues.length && avgMs === null) {
    return { buckets: [], avgMs: null, maxMs: 0, avgShare: 0, hasData: false };
  }
  const maxMs = Math.max(1, avgMs ?? 0, ...validValues);
  const avgShare = avgMs !== null ? Math.max(0, Math.min(1, avgMs / maxMs)) : 0;
  let latestIndex = -1;
  for (let i = days.length - 1; i >= 0; i--) {
    const v = days[i]?.avgFirstTokenMs;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      latestIndex = i;
      break;
    }
  }
  const buckets: TtftBucket[] = days.map((d, i) => {
    const avg = typeof d.avgFirstTokenMs === "number" && Number.isFinite(d.avgFirstTokenMs) && d.avgFirstTokenMs >= 0 ? Math.round(d.avgFirstTokenMs) : null;
    return {
      date: d.date,
      label: bucketLabel(d.date),
      avgMs: avg,
      share: avg !== null ? Math.max(0, Math.min(1, avg / maxMs)) : 0,
      isLatest: i === latestIndex,
      hasData: avg !== null,
    };
  });
  return { buckets, avgMs, maxMs, avgShare, hasData: validValues.length > 0 };
}

function mergeNumber(a: number | undefined, b: number | undefined): number {
  return (Number(a) || 0) + (Number(b) || 0);
}

function mergePerformance(entries: { turns: number; perf?: Performance }[]): Performance | undefined {
  const valid = entries.filter((e): e is { turns: number; perf: Performance } => !!e.perf);
  if (!valid.length) return undefined;
  let medianWeight = 0;
  let medianWeighted = 0;
  // A median of several computers' turns is taken from all their samples. A computer too old to send
  // them gives only its median and count: the merge is then a weighted average of medians, marked approximate.
  type Sampled = "firstTokenMs" | "firstPromptTokens" | "toolSchemaTokens";
  const COUNT: Record<Sampled, "firstTokenSamples" | "firstPromptSamples" | "toolSchemaSamples"> = { firstTokenMs: "firstTokenSamples", firstPromptTokens: "firstPromptSamples", toolSchemaTokens: "toolSchemaSamples" };
  const pooled = (key: Sampled, w: (p: Performance) => number) => {
    const pool: number[] = [];
    let weighted = 0;
    let count = 0;
    let exact = true;
    for (const { perf: p } of valid) {
      const value = p[key];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const n = p[COUNT[key]] ?? w(p);
      if (!(n > 0)) continue;
      const list = p.samples?.[key];
      if (Array.isArray(list) && list.length === n) pool.push(...list);
      else exact = false;
      weighted += value * n;
      count += n;
    }
    if (!count) return { value: null, count: 0, exact: true };
    return exact ? { value: medianOf(pool), count, exact, pool: pool.sort((a, b) => a - b) } : { value: Math.round(weighted / count), count, exact };
  };
  let toolsWeight = 0;
  let toolsWeighted = 0;
  let finished = 0;
  let failed = 0;
  let stopped = 0;
  let interrupted = 0;
  for (const { turns, perf: p } of valid) {
    const w = Math.max(1, (p.finished || 0) + (p.failed || 0) + (p.stopped || 0) + (p.interrupted || 0) || turns);
    if (typeof p.medianMs === "number" && Number.isFinite(p.medianMs)) {
      medianWeighted += p.medianMs * w;
      medianWeight += w;
    }
    if (typeof p.toolsPerTurn === "number" && Number.isFinite(p.toolsPerTurn)) {
      toolsWeighted += p.toolsPerTurn * w;
      toolsWeight += w;
    }
    finished += p.finished || 0;
    failed += p.failed || 0;
    stopped += p.stopped || 0;
    interrupted += p.interrupted || 0;
  }
  const weightOf = (p: Performance) => (typeof p.firstTokenMs === "number" ? Math.max(1, (p.finished || 0) + (p.failed || 0) + (p.stopped || 0) + (p.interrupted || 0)) : 0);
  const first = pooled("firstTokenMs", weightOf);
  const prompt = pooled("firstPromptTokens", () => 0);
  const schema = pooled("toolSchemaTokens", () => 0);
  const approximate = (["firstTokenMs", "firstPromptTokens", "toolSchemaTokens"] as const).filter((key, i) => ![first, prompt, schema][i].exact);
  return {
    medianMs: medianWeight ? Math.round(medianWeighted / medianWeight) : null,
    firstTokenMs: first.value,
    ...(first.count ? { firstTokenSamples: first.count } : {}),
    firstPromptTokens: prompt.value,
    firstPromptSamples: prompt.count,
    toolSchemaTokens: schema.value,
    toolSchemaSamples: schema.count,
    ...(first.pool || prompt.pool || schema.pool ? { samples: { firstTokenMs: first.pool ?? [], firstPromptTokens: prompt.pool ?? [], toolSchemaTokens: schema.pool ?? [] } } : {}),
    ...(approximate.length ? { approximate } : {}),
    toolsPerTurn: toolsWeight ? Math.round((toolsWeighted / toolsWeight) * 10) / 10 : null,
    finished,
    failed,
    stopped,
    interrupted,
  };
}

function mergeTotals(list: Totals[]): Totals {
  let turns = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cacheMeasuredIn = 0;
  let cacheMeasuredRead = 0;
  let cacheSaved = 0;
  let cost = 0;
  let priced = 0;
  let apiCost = 0;
  let apiPriced = 0;
  let unpriced = 0;
  let aiCredits = 0;
  let fastTurns = 0;
  let fastApiCost = 0;
  let longContext = 0;
  let longContextCost = 0;
  let hasBilling = false;
  const billing: Partial<Record<BillingKind, NonNullable<BillingBucket>>> = {};

  for (const t of list) {
    turns += t.turns || 0;
    input += t.input || 0;
    output += t.output || 0;
    cacheRead += t.cacheRead || 0;
    cacheWrite += t.cacheWrite || 0;
    cacheSaved += t.cacheSaved || 0;
    cost += t.cost || 0;
    priced += t.priced || 0;
    apiCost += t.apiCost || 0;
    apiPriced += t.apiPriced || 0;
    unpriced += t.unpriced || 0;
    aiCredits += t.aiCredits || 0;
    fastTurns += t.fastTurns || 0;
    fastApiCost += t.fastApiCost || 0;
    longContext += t.longContext || 0;
    longContextCost += t.longContextCost || 0;
    if (typeof t.cacheHitRate === "number" && Number.isFinite(t.cacheHitRate)) {
      const denom = (t.input || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0);
      if (denom > 0) {
        cacheMeasuredIn += denom;
        cacheMeasuredRead += t.cacheHitRate * denom;
      }
    }
    if (t.billing) {
      hasBilling = true;
      for (const kind of MERGE_BILLING_KINDS) {
        const b = t.billing[kind];
        if (!b) continue;
        const cur = billing[kind] ?? { turns: 0, apiCost: 0, apiPriced: 0, cost: 0, priced: 0, aiCredits: 0 };
        cur.turns += b.turns || 0;
        cur.apiCost += b.apiCost || 0;
        cur.apiPriced += b.apiPriced || 0;
        cur.cost += b.cost || 0;
        cur.priced += b.priced || 0;
        cur.aiCredits += b.aiCredits || 0;
        billing[kind] = cur;
      }
    }
  }
  const performance = mergePerformance(list.map((t) => ({ turns: t.turns || 0, perf: t.performance })));
  // Preserve cost-report metadata (`apiCost: 0` when at least one host supports usage-cost-v2, and `billing` when present)
  // so `hasCost(merged)` stays true for zero-turn combined reports too.
  const anyApiCost = list.some((t) => typeof t.apiCost === "number");
  return {
    turns,
    input,
    output,
    cacheRead,
    ...(cacheWrite ? { cacheWrite } : {}),
    cacheHitRate: cacheMeasuredIn > 0 ? cacheMeasuredRead / cacheMeasuredIn : null,
    ...(cacheSaved ? { cacheSaved } : {}),
    cost,
    priced,
    ...(anyApiCost || apiPriced || apiCost ? { apiCost, apiPriced } : {}),
    ...(unpriced ? { unpriced } : {}),
    ...(aiCredits ? { aiCredits } : {}),
    ...(fastTurns ? { fastTurns, fastApiCost } : {}),
    ...(longContext ? { longContext, longContextCost } : {}),
    ...(hasBilling ? { billing } : {}),
    ...(performance ? { performance } : {}),
  };
}

function mergeDecisionSide(list: (DecisionSide | undefined)[]): DecisionSide {
  const out: DecisionSide = {
    calls: 0,
    input: 0,
    output: 0,
    apiCost: 0,
    apiPriced: 0,
    cost: 0,
    priced: 0,
    avoided: 0,
    routingSavedTokens: 0,
    routingRoutedTokens: 0,
    routingSavedUsd: 0,
    savedPriced: 0,
    savedUnpriced: 0,
    routedTurns: 0,
    keptPlan: 0,
    keptOnTimeout: 0,
    healthSkipped: 0,
    healthFallbacks: 0,
  };
  const billing: NonNullable<DecisionSide["billing"]> = {};
  let hasBilling = false;
  for (const s of list) {
    if (!s) continue;
    out.calls += s.calls || 0;
    out.input += s.input || 0;
    out.output += s.output || 0;
    out.apiCost += s.apiCost || 0;
    out.apiPriced += s.apiPriced || 0;
    out.cost += s.cost || 0;
    out.priced += s.priced || 0;
    out.avoided += s.avoided || 0;
    out.routingSavedTokens += s.routingSavedTokens || 0;
    out.routingRoutedTokens = (out.routingRoutedTokens || 0) + (s.routingRoutedTokens || 0);
    out.routingSavedUsd += s.routingSavedUsd || 0;
    out.savedPriced += s.savedPriced || 0;
    out.savedUnpriced += s.savedUnpriced || 0;
    out.routedTurns = (out.routedTurns || 0) + (s.routedTurns || 0);
    out.keptPlan = (out.keptPlan || 0) + (s.keptPlan || 0);
    out.keptOnTimeout = (out.keptOnTimeout || 0) + (s.keptOnTimeout || 0);
    out.healthSkipped = (out.healthSkipped || 0) + (s.healthSkipped || 0);
    out.healthFallbacks = (out.healthFallbacks || 0) + (s.healthFallbacks || 0);
    if (s.billing) {
      hasBilling = true;
      for (const kind of MERGE_BILLING_KINDS) {
        const b = s.billing[kind];
        if (!b) continue;
        const cur = billing[kind] ?? { calls: 0, apiCost: 0, apiPriced: 0, cost: 0, priced: 0 };
        cur.calls += b.calls || 0;
        cur.apiCost += b.apiCost || 0;
        cur.apiPriced += b.apiPriced || 0;
        cur.cost += b.cost || 0;
        cur.priced += b.priced || 0;
        billing[kind] = cur;
      }
    }
  }
  if (hasBilling) out.billing = billing;
  return out;
}

function mergeDecisions(list: (DecisionSummary | null | undefined)[]): DecisionSummary | undefined {
  const present = list.filter((d): d is DecisionSummary => !!d && (d.calls > 0 || (d.routedTurns ?? 0) > 0));
  if (!present.length) return undefined;
  const base = mergeDecisionSide(present);
  const byKind: DecisionSummary["byKind"] = {};
  for (const k of ["route", "wake", "workflow", "router", "test", "computer"] as const) {
    const merged = mergeDecisionSide(present.map((d) => d.byKind?.[k]));
    if (merged.calls > 0 || (merged.routedTurns ?? 0) > 0) byKind[k] = merged;
  }
  return {
    ...base,
    estimated: true,
    bySurface: {
      coordinator: mergeDecisionSide(present.map((d) => d.bySurface?.coordinator)),
      workflow: mergeDecisionSide(present.map((d) => d.bySurface?.workflow)),
      router: mergeDecisionSide(present.map((d) => d.bySurface?.router)),
      ...(byKind.computer && { computer: mergeDecisionSide(present.map((d) => d.bySurface?.computer)) }),
    },
    byKind,
  };
}

export type HostTaggedReport<R extends Report = Report> = {
  hostId: string;
  hostName: string;
  isPrimary?: boolean;
  report: R;
  /** Optional helper to scope bot/chat IDs for non-primary hosts so bot rows never collide across computers. */
  scopeId?: (rawId: string) => string;
};

/**
 * Combines Usage reports from multiple computers in Unified mode into one clean aggregate Report.
 * Preserves billing-kind separation, pooled performance medians (approximate only with a host too old to send samples), decision savings, and per-host bot identity.
 */
export function mergeUsageReports<R extends Report>(entries: HostTaggedReport<R>[]): R | undefined {
  if (!entries.length) return undefined;
  if (entries.length === 1) {
    const only = entries[0];
    if (!only.scopeId || only.isPrimary) {
      if (only.report.botId === "__other_host__") {
        const { botId: _drop, ...rest } = only.report;
        return rest as R;
      }
      return only.report;
    }
    const scope = only.scopeId;
    const { botId: onlyBotId, ...restOnly } = only.report;
    return {
      ...restOnly,
      ...(onlyBotId && onlyBotId !== "__other_host__" ? { botId: scope(onlyBotId) } : {}),
      ...(only.report.bots ? { bots: only.report.bots.map((b) => ({ ...b, id: scope(b.id) })) } : {}),
      byBot: only.report.byBot.map((b) => ({ ...b, botId: scope(b.botId) })),
      ...(only.report.topChats && { topChats: only.report.topChats.map((c) => ({ ...c, chatId: scope(c.chatId), botId: scope(c.botId) })) }),
      ...(only.report.byChatContext && {
        byChatContext: only.report.byChatContext.map((c) => ({
          ...c,
          chatId: scope(c.chatId),
          botId: c.botId ? scope(c.botId) : c.botId,
        })),
      }),
      ...(only.report.context && {
        context: {
          ...only.report.context,
          ...(only.report.context.ttlMismatches && {
            ttlMismatches: only.report.context.ttlMismatches.map((m) => ({ ...m, chatId: scope(m.chatId) })),
          }),
          fastestChat: only.report.context.fastestChat
            ? {
                ...only.report.context.fastestChat,
                chatId: scope(only.report.context.fastestChat.chatId),
                botId: only.report.context.fastestChat.botId ? scope(only.report.context.fastestChat.botId) : only.report.context.fastestChat.botId,
              }
            : null,
          slowestChat: only.report.context.slowestChat
            ? {
                ...only.report.context.slowestChat,
                chatId: scope(only.report.context.slowestChat.chatId),
                botId: only.report.context.slowestChat.botId ? scope(only.report.context.slowestChat.botId) : only.report.context.slowestChat.botId,
              }
            : null,
        },
      }),
    } as R;
  }
  const first = entries[0].report;
  const order = (a: Totals, b: Totals) => b.input + b.output - (a.input + a.output) || b.turns - a.turns;

  // byDay (including weighted per-bucket TTFT sums/counts)
  const dayMap = new Map<string, { totals: Totals[]; harnessTokens: Record<string, number>; anyDayTtft: boolean; ttftSumMs: number; ttftSamples: number }>();
  for (const { report } of entries) {
    for (const d of report.byDay ?? []) {
      const bucket = dayMap.get(d.date) ?? { totals: [], harnessTokens: {}, anyDayTtft: false, ttftSumMs: 0, ttftSamples: 0 };
      bucket.totals.push(d);
      if (d.harnessTokens) {
        for (const [h, tok] of Object.entries(d.harnessTokens)) {
          bucket.harnessTokens[h] = mergeNumber(bucket.harnessTokens[h], tok);
        }
      }
      if (d.avgFirstTokenMs !== undefined) {
        bucket.anyDayTtft = true;
        if (typeof d.avgFirstTokenMs === "number" && Number.isFinite(d.avgFirstTokenMs) && d.avgFirstTokenMs >= 0) {
          const sampleCount = typeof d.ttftSamples === "number" && d.ttftSamples > 0 ? d.ttftSamples : Math.max(1, d.turns || 1);
          const sumMs = typeof d.ttftSumMs === "number" && Number.isFinite(d.ttftSumMs) ? d.ttftSumMs : d.avgFirstTokenMs * sampleCount;
          bucket.ttftSumMs += sumMs;
          bucket.ttftSamples += sampleCount;
        }
      }
      dayMap.set(d.date, bucket);
    }
  }
  const byDay = [...dayMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, b]) => ({
      date,
      ...mergeTotals(b.totals),
      ...(Object.keys(b.harnessTokens).length ? { harnessTokens: b.harnessTokens } : {}),
      ...(b.anyDayTtft
        ? {
            avgFirstTokenMs: b.ttftSamples > 0 ? Math.round(b.ttftSumMs / b.ttftSamples) : null,
            ...(b.ttftSamples > 0 ? { ttftSamples: b.ttftSamples, ttftSumMs: b.ttftSumMs } : {}),
          }
        : {}),
    }));

  // byGroup
  const groupMap = new Map<string, Totals[]>();
  for (const { report } of entries) {
    for (const g of report.byGroup ?? []) {
      const list = groupMap.get(g.key) ?? [];
      list.push(g);
      groupMap.set(g.key, list);
    }
  }
  const byGroup = groupMap.size
    ? [...groupMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([key, list]) => ({ key, ...mergeTotals(list) }))
    : undefined;

  // byModel (keyed by provider + model)
  const modelMap = new Map<string, { model: string; provider?: string; rows: Totals[] }>();
  for (const { report } of entries) {
    for (const m of report.byModel ?? []) {
      const key = (m.provider ?? "") + "\0" + m.model;
      const cur = modelMap.get(key) ?? { model: m.model, ...(m.provider ? { provider: m.provider } : {}), rows: [] };
      cur.rows.push(m);
      modelMap.set(key, cur);
    }
  }
  const byModel = [...modelMap.values()]
    .map(({ model, provider, rows }) => ({ model, ...(provider ? { provider } : {}), ...mergeTotals(rows) }))
    .sort(order);

  // byBot (scoped by host so two bots with the same id/name on different hosts stay distinct; suffix name on collision)
  const botNameHosts = new Map<string, Set<string>>();
  const noteBotName = (hostId: string, name: string | undefined) => {
    if (!name) return;
    const key = name.toLowerCase();
    const set = botNameHosts.get(key) ?? new Set<string>();
    set.add(hostId);
    botNameHosts.set(key, set);
  };
  for (const { hostId, report } of entries) {
    for (const b of report.byBot ?? []) noteBotName(hostId, b.name);
    for (const b of report.bots ?? []) noteBotName(hostId, b.name);
    for (const c of report.byChatContext ?? []) noteBotName(hostId, c.botName);
  }
  const displayBotName = (name: string, hostName: string) =>
    (botNameHosts.get(name.toLowerCase())?.size ?? 0) > 1 ? name + " · " + hostName : name;
  const botMap = new Map<string, { botId: string; name: string; rows: Totals[] }>();
  for (const { hostName, isPrimary, report, scopeId } of entries) {
    for (const b of report.byBot ?? []) {
      const scopedBotId = !isPrimary && scopeId ? scopeId(b.botId) : b.botId;
      const displayName = displayBotName(b.name, hostName);
      const cur = botMap.get(scopedBotId) ?? { botId: scopedBotId, name: displayName, rows: [] };
      cur.rows.push(b);
      botMap.set(scopedBotId, cur);
    }
  }
  const byBot = [...botMap.values()]
    .map(({ botId, name, rows }) => ({ botId, name, ...mergeTotals(rows) }))
    .sort(order);

  // bots picker options (across all hosts, scoped for non-primary hosts)
  const pickerBotsMap = new Map<string, string>();
  let anyPickerBots = false;
  for (const { hostName, isPrimary, report, scopeId } of entries) {
    if (!report.bots) continue;
    anyPickerBots = true;
    for (const b of report.bots) {
      const scopedBotId = !isPrimary && scopeId ? scopeId(b.id) : b.id;
      pickerBotsMap.set(scopedBotId, displayBotName(b.name, hostName));
    }
  }
  const bots = anyPickerBots
    ? [...pickerBotsMap.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    : undefined;

  // byHarness
  const harnessMap = new Map<string, { harness: string; label: string; rows: Totals[] }>();
  for (const { report } of entries) {
    for (const h of report.byHarness ?? []) {
      const cur = harnessMap.get(h.harness) ?? { harness: h.harness, label: h.label, rows: [] };
      cur.rows.push(h);
      harnessMap.set(h.harness, cur);
    }
  }
  const byHarness = harnessMap.size
    ? [...harnessMap.values()].map(({ harness, label, rows }) => ({ harness, label, ...mergeTotals(rows) })).sort(order)
    : undefined;

  // bySource
  const sourceMap = new Map<string, { source: string; label: string; rows: Totals[] }>();
  for (const { report } of entries) {
    for (const s of report.bySource ?? []) {
      const cur = sourceMap.get(s.source) ?? { source: s.source, label: s.label, rows: [] };
      cur.rows.push(s);
      sourceMap.set(s.source, cur);
    }
  }
  const bySource = sourceMap.size
    ? [...sourceMap.values()].map(({ source, label, rows }) => ({ source, label, ...mergeTotals(rows) })).sort((a, b) => b.turns - a.turns)
    : undefined;

  // byHour
  let hasHour = false;
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, turns: 0, tokens: 0 }));
  for (const { report } of entries) {
    if (!report.byHour?.length) continue;
    hasHour = true;
    for (const h of report.byHour) {
      if (h.hour >= 0 && h.hour < 24) {
        byHour[h.hour].turns += h.turns || 0;
        byHour[h.hour].tokens += h.tokens || 0;
      }
    }
  }

  // harnesses picker options
  const harnessesMap = new Map<string, string>();
  let anyHarnesses = false;
  for (const { report } of entries) {
    if (!report.harnesses) continue;
    anyHarnesses = true;
    for (const h of report.harnesses) harnessesMap.set(h.id, h.label);
  }
  const harnesses = anyHarnesses
    ? [...harnessesMap.entries()].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label))
    : undefined;

  // topChats (top 10 across all hosts by apiCost then turns)
  const topChatsList: TopChat[] = [];
  let anyTopChats = false;
  for (const { hostName, isPrimary, report, scopeId } of entries) {
    if (!report.topChats) continue;
    anyTopChats = true;
    for (const c of report.topChats) {
      const dupBot = (botNameHosts.get(c.botName.toLowerCase())?.size ?? 0) > 1;
      topChatsList.push({
        ...c,
        chatId: !isPrimary && scopeId ? scopeId(c.chatId) : c.chatId,
        botId: !isPrimary && scopeId ? scopeId(c.botId) : c.botId,
        botName: dupBot ? c.botName + " · " + hostName : c.botName,
      });
    }
  }
  const topChats = anyTopChats
    ? topChatsList.sort((a, b) => (b.apiCost ?? 0) - (a.apiCost ?? 0) || b.turns - a.turns).slice(0, 10)
    : undefined;

  // tips (deduplicated by text, prefixed when a tip is one computer's own: a cache tip names a bot, a perHost tip a setting)
  const seenTips = new Set<string>();
  const tips: SavingTip[] = [];
  let anyTips = false;
  for (const { hostName, report } of entries) {
    if (!report.tips) continue;
    anyTips = true;
    for (const tip of report.tips) {
      const text = tip.kind === "cache" || tip.perHost ? hostName + ": " + tip.text : tip.text;
      if (seenTips.has(text)) continue;
      seenTips.add(text);
      tips.push({ ...tip, text });
    }
  }

  const decisions = mergeDecisions(entries.map((e) => e.report.decisions));

  // Cross-chat context breakdown & TTFT: combine raw sums, turn counts, max peak, and pooled sorted TTFT samples.
  const anyContext = entries.some((e) => e.report.context !== undefined || e.report.byChatContext !== undefined);
  let mergedByChatContext: ChatContextRow[] | undefined;
  let mergedContext: ContextSummary | undefined;
  if (anyContext) {
    type ChatAcc = {
      chatId: string;
      title: string;
      botId: string;
      botName: string;
      turns: number;
      contextTurns: number;
      peakContext: number;
      system: number;
      tools: number;
      subagents: number;
      conversation: number;
      ttftTurns: number;
      ttftSumMs: number;
      ttftPool: number[];
      allTtftSamples: boolean;
      p50Weighted: number;
      p50Weight: number;
      cache?: ChatCacheState | null;
      hasCache: boolean;
      coldMisses: number;
      ttlMismatch: boolean;
      ttlMismatchCount: number;
    };
    const chatCtxMap = new Map<string, ChatAcc>();
    let anyChatCtx = false;
    for (const { hostName, isPrimary, report, scopeId } of entries) {
      if (!report.byChatContext) continue;
      anyChatCtx = true;
      for (const row of report.byChatContext) {
        const scopedChatId = !isPrimary && scopeId ? scopeId(row.chatId) : row.chatId;
        const scopedBotId = !isPrimary && scopeId && row.botId ? scopeId(row.botId) : row.botId;
        const botName = displayBotName(row.botName, hostName);
        const acc = chatCtxMap.get(scopedChatId) ?? {
          chatId: scopedChatId,
          title: row.title,
          botId: scopedBotId,
          botName,
          turns: 0,
          contextTurns: 0,
          peakContext: 0,
          system: 0,
          tools: 0,
          subagents: 0,
          conversation: 0,
          ttftTurns: 0,
          ttftSumMs: 0,
          ttftPool: [],
          allTtftSamples: true,
          p50Weighted: 0,
          p50Weight: 0,
          cache: undefined,
          hasCache: false,
          coldMisses: 0,
          ttlMismatch: false,
          ttlMismatchCount: 0,
        };
        acc.turns += row.turns || 0;
        if (row.cache !== undefined || typeof row.coldMisses === "number") {
          acc.hasCache = true;
          if (row.cache && (!acc.cache || (row.cache.lastAt ?? 0) >= (acc.cache.lastAt ?? 0))) acc.cache = row.cache;
          acc.coldMisses += row.coldMisses || 0;
          if (row.ttlMismatch) acc.ttlMismatch = true;
          acc.ttlMismatchCount += row.ttlMismatchCount || 0;
        }
        const cTurns = row.contextTurns || 0;
        if (cTurns > 0) {
          acc.contextTurns += cTurns;
          acc.system += row.sums ? row.sums.system : (row.system ?? 0) * cTurns;
          acc.tools += row.sums ? row.sums.tools : (row.tools ?? 0) * cTurns;
          acc.subagents += row.sums ? row.sums.subagents : (row.subagents ?? 0) * cTurns;
          acc.conversation += row.sums ? row.sums.conversation : (row.conversation ?? 0) * cTurns;
          if (typeof row.peakContext === "number" && row.peakContext > acc.peakContext) acc.peakContext = row.peakContext;
        }
        const tTurns = row.ttftTurns || 0;
        if (tTurns > 0) {
          acc.ttftTurns += tTurns;
          acc.ttftSumMs += row.sums ? row.sums.ttftMs : (row.avgFirstTokenMs ?? 0) * tTurns;
          const samples = row.samples?.firstTokenMs;
          if (Array.isArray(samples) && samples.length === tTurns) {
            acc.ttftPool.push(...samples);
          } else {
            acc.allTtftSamples = false;
          }
          if (typeof row.p50FirstTokenMs === "number" && Number.isFinite(row.p50FirstTokenMs)) {
            acc.p50Weighted += row.p50FirstTokenMs * tTurns;
            acc.p50Weight += tTurns;
          }
        }
        chatCtxMap.set(scopedChatId, acc);
      }
    }
    if (anyChatCtx) {
      mergedByChatContext = sortChatContextRows(
        [...chatCtxMap.values()].map((acc) => {
          const totalSum = acc.system + acc.tools + acc.subagents + acc.conversation;
          const hasCtx = acc.contextTurns > 0 && totalSum > 0;
          const sortedPool = acc.allTtftSamples && acc.ttftPool.length ? [...acc.ttftPool].sort((a, b) => a - b) : null;
          return {
            chatId: acc.chatId,
            title: acc.title,
            botId: acc.botId,
            botName: acc.botName,
            turns: acc.turns,
            contextTurns: acc.contextTurns,
            avgContext: hasCtx ? Math.round(totalSum / acc.contextTurns) : null,
            peakContext: hasCtx ? acc.peakContext : null,
            system: hasCtx ? Math.round(acc.system / acc.contextTurns) : null,
            tools: hasCtx ? Math.round(acc.tools / acc.contextTurns) : null,
            subagents: hasCtx ? Math.round(acc.subagents / acc.contextTurns) : null,
            conversation: hasCtx ? Math.round(acc.conversation / acc.contextTurns) : null,
            overheadPct: hasCtx ? Math.round(((acc.system + acc.tools + acc.subagents) / totalSum) * 100) : null,
            ttftTurns: acc.ttftTurns,
            avgFirstTokenMs: acc.ttftTurns > 0 ? Math.round(acc.ttftSumMs / acc.ttftTurns) : null,
            p50FirstTokenMs: acc.ttftTurns > 0 ? (sortedPool ? medianOf(sortedPool) : (acc.p50Weight > 0 ? Math.round(acc.p50Weighted / acc.p50Weight) : null)) : null,
            ...(acc.hasCache
              ? {
                  cache: acc.cache ?? null,
                  coldMisses: acc.coldMisses,
                  ...(acc.ttlMismatch && { ttlMismatch: true, ttlMismatchCount: acc.ttlMismatchCount }),
                }
              : {}),
            sums: {
              system: acc.system,
              tools: acc.tools,
              subagents: acc.subagents,
              conversation: acc.conversation,
              ttftMs: acc.ttftSumMs,
            },
            ...(sortedPool ? { samples: { firstTokenMs: sortedPool } } : {}),
          };
        }),
        "context",
      );
    }

    let measuredTurns = 0;
    let contextTurns = 0;
    let peakContext = 0;
    let sysSum = 0;
    let toolsSum = 0;
    let subSum = 0;
    let convSum = 0;
    let ttftTurns = 0;
    let ttftSumMs = 0;
    let fallbackChats = 0;
    const ttftPool: number[] = [];
    let allTtftSamples = true;
    let p50Weighted = 0;
    let p50Weight = 0;
    let p95Weighted = 0;
    let p95Weight = 0;
    let anyCacheMetrics = false;
    let totalColdMisses = 0;
    let totalMismatchSessions = 0;
    const mergedMismatches: CacheTtlMismatchInfo[] = [];
    const fallbackExtremes: ContextChatExtreme[] = [];

    for (const { hostName, isPrimary, report, scopeId } of entries) {
      const c = report.context;
      if (!c) continue;
      if (typeof c.coldMisses === "number" || typeof c.ttlMismatchSessions === "number") {
        anyCacheMetrics = true;
        totalColdMisses += c.coldMisses || 0;
        totalMismatchSessions += c.ttlMismatchSessions || 0;
        for (const m of c.ttlMismatches ?? []) {
          mergedMismatches.push({
            ...m,
            chatId: !isPrimary && scopeId ? scopeId(m.chatId) : m.chatId,
          });
        }
      }
      measuredTurns += c.measuredTurns || 0;
      const cTurns = c.contextTurns || 0;
      if (cTurns > 0) {
        contextTurns += cTurns;
        sysSum += c.sums ? c.sums.system : (c.system ?? 0) * cTurns;
        toolsSum += c.sums ? c.sums.tools : (c.tools ?? 0) * cTurns;
        subSum += c.sums ? c.sums.subagents : (c.subagents ?? 0) * cTurns;
        convSum += c.sums ? c.sums.conversation : (c.conversation ?? 0) * cTurns;
        if (typeof c.peakContext === "number" && c.peakContext > peakContext) peakContext = c.peakContext;
      }
      const tTurns = c.ttftTurns || 0;
      if (tTurns > 0) {
        ttftTurns += tTurns;
        ttftSumMs += c.sums ? c.sums.ttftMs : (c.avgFirstTokenMs ?? 0) * tTurns;
        const samples = c.samples?.firstTokenMs;
        if (Array.isArray(samples) && samples.length === tTurns) {
          ttftPool.push(...samples);
        } else {
          allTtftSamples = false;
        }
        if (typeof c.p50FirstTokenMs === "number" && Number.isFinite(c.p50FirstTokenMs)) {
          p50Weighted += c.p50FirstTokenMs * tTurns;
          p50Weight += tTurns;
        }
        if (typeof c.p95FirstTokenMs === "number" && Number.isFinite(c.p95FirstTokenMs)) {
          p95Weighted += c.p95FirstTokenMs * tTurns;
          p95Weight += tTurns;
        }
      }
      if (!report.byChatContext) {
        fallbackChats += c.measuredChats || 0;
        for (const extreme of [c.fastestChat, c.slowestChat]) {
          if (!extreme) continue;
          fallbackExtremes.push({
            ...extreme,
            chatId: !isPrimary && scopeId ? scopeId(extreme.chatId) : extreme.chatId,
            botId: !isPrimary && scopeId && extreme.botId ? scopeId(extreme.botId) : extreme.botId,
            botName: displayBotName(extreme.botName, hostName),
          });
        }
      }
    }

    const totalSum = sysSum + toolsSum + subSum + convSum;
    const hasCtx = contextTurns > 0 && totalSum > 0;
    const sortedTtft = allTtftSamples && ttftPool.length ? [...ttftPool].sort((a, b) => a - b) : null;
    const extremeMap = new Map<string, ContextChatExtreme>();
    for (const row of mergedByChatContext ?? []) {
      if (row.avgFirstTokenMs !== null) {
        extremeMap.set(row.chatId, {
          chatId: row.chatId,
          title: row.title,
          botId: row.botId,
          botName: row.botName,
          avgFirstTokenMs: row.avgFirstTokenMs,
          ttftTurns: row.ttftTurns,
        });
      }
    }
    for (const ex of fallbackExtremes) {
      if (!extremeMap.has(ex.chatId)) extremeMap.set(ex.chatId, ex);
    }
    const sortedExtremes = [...extremeMap.values()].sort(
      (a, b) => a.avgFirstTokenMs - b.avgFirstTokenMs || a.title.localeCompare(b.title) || a.chatId.localeCompare(b.chatId),
    );
    mergedContext = {
      measuredChats: (mergedByChatContext?.length ?? 0) + fallbackChats,
      measuredTurns,
      contextTurns,
      avgContext: hasCtx ? Math.round(totalSum / contextTurns) : null,
      peakContext: hasCtx ? peakContext : null,
      system: hasCtx ? Math.round(sysSum / contextTurns) : null,
      tools: hasCtx ? Math.round(toolsSum / contextTurns) : null,
      subagents: hasCtx ? Math.round(subSum / contextTurns) : null,
      conversation: hasCtx ? Math.round(convSum / contextTurns) : null,
      shares: hasCtx
        ? {
            system: sysSum / totalSum,
            tools: toolsSum / totalSum,
            subagents: subSum / totalSum,
            conversation: convSum / totalSum,
          }
        : null,
      overheadPct: hasCtx ? Math.round(((sysSum + toolsSum + subSum) / totalSum) * 100) : null,
      overheadTokens: hasCtx ? Math.round((sysSum + toolsSum + subSum) / contextTurns) : null,
      ttftTurns,
      avgFirstTokenMs: ttftTurns > 0 ? Math.round(ttftSumMs / ttftTurns) : null,
      p50FirstTokenMs: ttftTurns > 0 ? (sortedTtft ? medianOf(sortedTtft) : (p50Weight > 0 ? Math.round(p50Weighted / p50Weight) : null)) : null,
      p95FirstTokenMs: ttftTurns > 0 ? (sortedTtft ? percentileSorted(sortedTtft, 95) : (p95Weight > 0 ? Math.round(p95Weighted / p95Weight) : null)) : null,
      fastestChat: sortedExtremes[0] ?? null,
      slowestChat: sortedExtremes.length > 1 ? sortedExtremes[sortedExtremes.length - 1] : null,
      ...(anyCacheMetrics
        ? {
            coldMisses: totalColdMisses,
            ttlMismatchSessions: totalMismatchSessions,
            ...(mergedMismatches.length ? { ttlMismatches: mergedMismatches } : {}),
          }
        : {}),
      sums: {
        system: sysSum,
        tools: toolsSum,
        subagents: subSum,
        conversation: convSum,
        ttftMs: ttftSumMs,
      },
      ...(sortedTtft ? { samples: { firstTokenMs: sortedTtft } } : {}),
    };
  }

  let mergedBotId: string | undefined;
  for (const { isPrimary, report, scopeId } of entries) {
    if (report.botId && report.botId !== "__other_host__") {
      mergedBotId = !isPrimary && scopeId ? scopeId(report.botId) : report.botId;
      break;
    }
  }
  const { botId: _firstBotId, ...baseFirst } = first;

  return {
    ...baseFirst,
    ...(mergedBotId ? { botId: mergedBotId } : {}),
    totals: mergeTotals(entries.map((e) => e.report.totals)),
    byDay,
    ...(byGroup ? { byGroup } : {}),
    byModel,
    byBot,
    ...(byHarness ? { byHarness } : {}),
    ...(bySource ? { bySource } : {}),
    ...(hasHour ? { byHour } : {}),
    ...(harnesses ? { harnesses } : {}),
    ...(bots ? { bots } : {}),
    ...(topChats ? { topChats } : {}),
    ...(anyTips ? { tips } : {}),
    ...(decisions ? { decisions } : { decisions: undefined }),
    ...(mergedContext ? { context: mergedContext } : {}),
    ...(mergedByChatContext ? { byChatContext: mergedByChatContext } : {}),
  } as R;
}
