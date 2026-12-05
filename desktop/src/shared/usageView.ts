// What the Usage screen shows, as plain data and words, for the window (src/Usage.tsx), the phone
// (mobile/src/features/settings/Usage.tsx) and the usage export (src/shared/usageExport.ts).
// Pure: no React, DOM or native code.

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
};
/** How the turns of a row went. Older computers leave it out. */
export type Performance = {
  medianMs: number | null;
  firstTokenMs: number | null;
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
  byDay: (Totals & { date: string; harnessTokens?: Record<string, number> })[];
  byModel: (Totals & { model: string; provider?: string })[];
  byBot: (Totals & { botId: string; name: string })[];
  byHarness?: (Totals & { harness: string; label: string })[];
  bySource?: (Totals & { source: string; label: string })[];
  byHour?: { hour: number; turns: number; tokens: number }[];
  harnesses?: { id: string; label: string }[];
  harness?: string;
};

/** The tabs of Usage, in order. The phone shows them as a menu. */
export const USAGE_TABS = [
  { id: "overview", label: "Overview" },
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
  botkins: "#A83519",
  claude: "#D97757",
  codex: "#10A37F",
  copilot: "#8534F3",
  pi: "#3B6FD8",
  omp: "#0E9AA7",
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
export const SOURCE_COLORS: Record<string, string> = { chat: "#548376", routine: "#E8A945", task: "#BB6776", workflow: "#5B5FE6", panel: "#70834B" };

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
/** The columns of a comparison table, with how each reads a row. */
export const COMPARE_COLUMNS: { id: string; label: string; value: (t: Totals) => string; measure?: (t: Totals) => number | null }[] = [
  { id: "turns", label: "Turns", value: (t) => count(t.turns), measure: (t) => t.turns },
  { id: "tokens", label: "Tokens", value: (t) => tokens(t.input + t.output), measure: (t) => t.input + t.output },
  { id: "cache", label: "Cache hit", value: rate, measure: (t) => t.cacheHitRate ?? null },
  { id: "cost", label: "Cost", value: cost, measure: (t) => (t.priced ? t.cost : null) },
  { id: "perTurn", label: "Cost / turn", value: costPerTurn },
  { id: "typical", label: "Typical turn", value: (t) => duration(t.performance?.medianMs), measure: (t) => t.performance?.medianMs ?? null },
  { id: "first", label: "First token", value: (t) => duration(t.performance?.firstTokenMs), measure: (t) => t.performance?.firstTokenMs ?? null },
  { id: "tools", label: "Tools / turn", value: toolsPerTurn },
  { id: "clean", label: "Clean finish", value: cleanShare },
];
/** The charts a breakdown tab draws: one bar per row for each measure. */
export const COMPARE_CHARTS = [
  { id: "tokens", title: "Tokens", note: "Input and output, all turns." },
  { id: "cache", title: "Cache hit rate", note: "Share of all input read from the prompt cache. Older turns without cache data are left out." },
  { id: "typical", title: "Typical turn", note: "Median time from start to finish." },
  { id: "first", title: "Time to first token", note: "Median wait for the first word. Only newer turns record it." },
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

// ── Exports ───────────────────────────────────────────────────────────────────────────────────
export type ExportFormat = "csv" | "png" | "html";
export type ExportScope = "view" | "full";
export type ExportOrientation = "portrait" | "landscape";
/** What a usage export is asked for. `view` is this tab with these filters; `full` is every tab, every harness. */
export type UsageExportRequest = { days: number; harness?: string; range?: TimeRange; tab: UsageTab; scope: ExportScope; format: ExportFormat; orientation?: ExportOrientation; dark?: boolean };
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
  if (![7, 30, 90].includes(v.days as number)) return "Choose 7, 30 or 90 days.";
  if (!isUsageTab(v.tab)) return "Choose a tab to export.";
  if (v.scope !== "view" && v.scope !== "full") return "Choose this view or the full report.";
  if (!EXPORT_FORMATS.some((f) => f.id === v.format)) return "Choose CSV, PNG or HTML.";
  if (v.harness !== undefined && v.harness !== null && v.harness !== "" && (typeof v.harness !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(v.harness))) return "Choose a harness.";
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
export type ViewRange = { days: 7 | 30 | 90 } | { last: number } | TimeRange;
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
  if ("days" in range) return range.days + " days";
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
