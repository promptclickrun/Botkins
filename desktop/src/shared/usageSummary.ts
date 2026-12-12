// Usage's compact summary, the first screen of Usage on the window (src/Usage.tsx) and the phone
// (mobile/src/features/usage/Summary.tsx): the periods, input and output as meters, and one line each
// for context and the prompt cache. Every figure is the report's own; a report from a computer
// without context or cache measurements gets no row for them. No chat is named.
// Pure and self-contained: no React, DOM or native code, and imports only from src/shared/.

import { type ChatCacheState, cacheNeedsTick, cacheTone, formatCacheShort, resolveCacheState } from "./cacheWindow";
import { contextDataStatus, count, formatContextTokens, percent, type Report, tokens } from "./usageView";

export type SummaryPeriod = { days: 1 | 7 | 30; label: string };

/** The periods the summary offers. Today needs the cost reports ("usage-cost-v2"); an older computer has 7 and 30 days. */
export function summaryPeriods(costReports: boolean): SummaryPeriod[] {
  const all: SummaryPeriod[] = [
    { days: 1, label: "Today" },
    { days: 7, label: "7 days" },
    { days: 30, label: "30 days" },
  ];
  return costReports ? all : all.filter((p) => p.days !== 1);
}

export type SummaryMeter = {
  id: "input" | "output";
  label: string;
  tokens: number;
  value: string;
  /** This side's share of the period's input and output tokens, 0 to 100. */
  percent: number;
  note: string;
  /** What a screen reader says for the meter. */
  valueText: string;
};

export type SummaryRow = { value: string; note: string; tone?: "success" | "warning" | "muted" };

export type UsageSummary = {
  state: "ready" | "empty" | "unreported";
  message?: string;
  meters: SummaryMeter[];
  /** Average context a turn, where the computer measures it. */
  context?: SummaryRow;
  /** The warmest prompt cache now, where the computer reports cache windows. */
  cache?: SummaryRow & { live: boolean; state?: ChatCacheState };
};

const plural = (n: number, one: string, many = one + "s") => count(n) + " " + (n === 1 ? one : many);

export function usageSummary(report: Report, now = Date.now()): UsageSummary {
  const t = report.totals;
  const input = t.input + t.cacheRead + (t.cacheWrite ?? 0);
  const output = t.output;
  const all = input + output;
  const extras = { context: contextRow(report), cache: cacheRow(report, now) };
  if (!t.turns) return { state: "empty", message: "No turns in this range.", meters: [], ...extras };
  if (!all) return { state: "unreported", message: "These turns didn't report token use.", meters: [], ...extras };
  const inShare = Math.round((input / all) * 100);
  const meter = (id: SummaryMeter["id"], label: string, amount: number, share: number, note: string): SummaryMeter => ({
    id,
    label,
    tokens: amount,
    value: tokens(amount),
    percent: share,
    note,
    valueText: tokens(amount) + " tokens, " + share + "% of this period's tokens",
  });
  return {
    state: "ready",
    meters: [
      meter("input", "Input", input, inShare, typeof t.cacheHitRate === "number" ? percent(t.cacheHitRate) + " read from cache" : "Sent to models"),
      meter("output", "Output", output, 100 - inShare, "Across " + plural(t.turns, "turn")),
    ],
    ...extras,
  };
}

function contextRow(report: Report): SummaryRow | undefined {
  const status = contextDataStatus(report);
  if (status.isLegacyHost) return undefined;
  const ctx = report.context;
  if (!ctx || !status.hasContext || ctx.avgContext === null) return { value: "Not measured", note: "Measured as turns finish", tone: "muted" };
  const peak = typeof ctx.peakContext === "number" ? "Peak " + formatContextTokens(ctx.peakContext) + " · " : "";
  return { value: formatContextTokens(ctx.avgContext), note: peak + plural(ctx.measuredChats, "chat") };
}

function cacheRow(report: Report, now: number): UsageSummary["cache"] {
  if (contextDataStatus(report).isLegacyHost) return undefined;
  const states = (report.byChatContext ?? []).map((row) => row.cache).filter((cache): cache is ChatCacheState => !!cache);
  let warm = 0, longest = 0, cold = false;
  let best: ChatCacheState | undefined, estimated: ChatCacheState | undefined;
  for (const cache of states) {
    const { status, remainingMs } = resolveCacheState(cache, now);
    if (status === "expired" || status === "broken") cold = true;
    if (status === "estimated") estimated ??= cache;
    if (status !== "warm" || remainingMs === null) continue;
    warm++;
    if (remainingMs > longest) {
      longest = remainingMs;
      best = cache;
    }
  }
  if (best) return { value: formatCacheShort(best, now), note: "Warmest of " + plural(warm, "warm chat"), tone: cacheTone(best, now), live: cacheNeedsTick(best, now), state: best };
  if (estimated) return { value: formatCacheShort(estimated, now), note: "Estimated window", tone: "muted", live: cacheNeedsTick(estimated, now), state: estimated };
  const misses = report.context?.coldMisses ?? 0;
  if (!cold && !misses) return undefined;
  return { value: misses > 0 ? plural(misses, "cold miss", "cold misses") : "Cold", note: "No warm cache now", tone: misses > 0 ? "warning" : "muted", live: false };
}
