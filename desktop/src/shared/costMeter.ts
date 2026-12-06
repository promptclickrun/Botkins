// What a chat's turns cost at API list price, for the context panel (src/ContextDetails.tsx, the
// phone's features/chat/ContextSheet.tsx) and the usage line under each reply. Pure: no React, DOM
// or native code. The phone re-exports it (mobile/src/features/chat/costMeter.ts).
//
// The rules are desktop/usage.mjs's, so the panel, /cost, the Usage page, the command line and the
// usage_report tool agree:
//   - A turn's API price is `usage.apiCost` unless `priced` is false. A turn from before pricing has
//     none: it is unpriced and shows "–", never $0.
//   - Billing kinds are never added into one spend. The API price is the one figure across kinds.
//   - The cache hit rate counts only turns that record `cacheWrite` (they count input one way).

export type Billing = "plan" | "api" | "credits" | "local" | "unknown";
export type CostUsage = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  aiCredits?: number;
  model?: string;
  durationMs?: number;
  apiCost?: number;
  priced?: boolean;
  billing?: "plan" | "api" | "credits" | "local";
  speed?: "fast" | "ultrafast";
  /** The API price by part, in USD (desktop/pricing addRequest). */
  apiParts?: { input: number; cacheRead: number; cacheWrite: number; output: number };
  /** What the cached tokens would have cost more as plain input, in USD. */
  cacheSaved?: number;
  /** Model requests in the turn. */
  requestCount?: number;
};
export type CostRun = { id: string; time: number; status?: string; usage?: CostUsage; model?: { provider?: string; harness?: string } };

// ── Words and numbers ─────────────────────────────────────────────────────────────────────────
/** Tokens as a short figure: "980", "2.0k", "80.4k", "76k", "1.62M" (the model meter's too). */
export function tokensShort(n: number) {
  const v = Math.max(0, Math.round(n || 0));
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 1 : 2) + "M";
  // "2.0k", "80.4k", "76k": one decimal under 100k, as the spec's line reads, except a round ten thousand.
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e5 || (v >= 1e4 && v % 1000 === 0) ? 0 : 1) + "k";
  return String(v);
}
/** USD at the precision a turn needs: "$0.082", "$1.94", "$212". "–" for an unknown price. */
export function usd(v: number | null | undefined) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "–";
  if (v === 0) return "$0.00";
  if (v < 0.001) return "<$0.001";
  if (v < 0.1) return "$" + v.toFixed(3);
  if (v < 100) return "$" + v.toFixed(2);
  return "$" + Math.round(v).toLocaleString("en-US");
}
/** AI credits: "4.1 credits". */
export const creditsText = (v: number) => (v >= 100 ? Math.round(v).toLocaleString("en-US") : String(Math.round(v * 10) / 10)) + (v === 1 ? " credit" : " credits");
export const percentText = (rate: number) => (rate > 0 && rate < 0.01 ? "<1%" : Math.round(rate * 100) + "%");

export const BILLING_LABELS: Record<Billing, string> = { plan: "Plan", api: "API", credits: "Copilot credits", local: "Local", unknown: "Not recorded" };
/** The badge tone of each billing kind (DESIGN.md semantic tones). */
export const BILLING_TONES: Record<Billing, "info" | "warning" | "success" | "neutral"> = { plan: "info", api: "warning", credits: "success", local: "neutral", unknown: "neutral" };
const BILLING_ORDER: Billing[] = ["api", "credits", "plan", "local", "unknown"];

// ── One turn ──────────────────────────────────────────────────────────────────────────────────
export const billingOf = (run: CostRun): Billing => run.usage?.billing ?? "unknown";
/** A turn's API price in USD, or null when unpriced (a model without a price, or a turn from before pricing). */
export const apiCostOf = (run: CostRun): number | null => {
  const u = run.usage;
  return u && typeof u.apiCost === "number" && Number.isFinite(u.apiCost) && u.priced !== false ? u.apiCost : null;
};
/** USD really charged, as desktop/usage.mjs runCost reads it: none for a plan or a local model. */
export function chargedOf(run: CostRun): number | null {
  const u = run.usage;
  if (!u || typeof u.cost !== "number" || !Number.isFinite(u.cost)) return null;
  if (u.billing === "plan" || u.billing === "local") return null;
  if (!u.billing && Number.isFinite(u.aiCredits) && run.model?.provider && run.model.provider !== "copilot") return null;
  const copilot = run.model?.provider === "copilot" || run.model?.harness === "copilot";
  if (copilot && !Number.isFinite(u.aiCredits)) return null;
  return u.cost;
}
/** All the input a turn read: uncached, read from the cache and written to it. */
export const inputOf = (u: CostUsage) => (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
/** A turn's cache hit rate, or null for a turn from before cache writes were counted. */
export const turnCacheRate = (u: CostUsage) => (Number.isFinite(u.cacheWrite) && inputOf(u) > 0 ? (u.cacheRead || 0) / inputOf(u) : null);

// ── A chat ────────────────────────────────────────────────────────────────────────────────────
export type KindTotal = { billing: Billing; turns: number; apiCost: number; apiPriced: number; charged: number; chargedTurns: number; aiCredits: number };
export type SparkPoint = { id: string; time: number; turn: number; apiCost: number | null; share: number; fast: boolean; current: boolean; tokensIn: number; tokensOut: number; billing: Billing };
export type ChatCost = {
  /** Finished turns that report usage, oldest first. */
  turns: number;
  /** The API price of every priced turn, and how many were priced. */
  apiCost: number;
  apiPriced: number;
  /** Totals of each billing kind, apart, most charged first. */
  byBilling: KindTotal[];
  /** The one billing kind of every turn, or "mixed". */
  billing: Billing | "mixed" | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheHitRate: number | null;
  /** What the cache saved at API price, over the turns that record it. */
  saved: number;
  savedKnown: boolean;
  /** The API price by part, over the turns that record it, as shares adding to 1 (null without). */
  split: { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
  /** The newest turn, its API price, and how it compares with the chat's average priced turn (a fraction, null without two priced turns). */
  latest: CostRun | null;
  latestApi: number | null;
  delta: number | null;
  /** One point per turn for the sparkline, oldest first, the newest highlighted. */
  points: SparkPoint[];
};

const round = (v: number) => Math.round(v * 1e9) / 1e9;

/** A chat's turns, totalled as the context panel and /cost show them. `runs` in any order; turns without usage are left out, and turns still working are left out unless `includeWorking` is set. */
export function chatCost(runs: CostRun[], { limit = 40, includeWorking = false }: { limit?: number; includeWorking?: boolean } = {}): ChatCost {
  const used = runs.filter((run) => run.usage && (includeWorking || run.status !== "Working")).slice().sort((a, b) => a.time - b.time);
  const kinds = new Map<Billing, KindTotal>();
  const out = { apiCost: 0, apiPriced: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, saved: 0, savedKnown: false };
  const measured = { input: 0, cacheRead: 0, cacheWrite: 0, any: false };
  const split = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let splitKnown = false;
  for (const run of used) {
    const u = run.usage!;
    const api = apiCostOf(run);
    const charged = chargedOf(run);
    const kind = billingOf(run);
    const total = kinds.get(kind) ?? { billing: kind, turns: 0, apiCost: 0, apiPriced: 0, charged: 0, chargedTurns: 0, aiCredits: 0 };
    kinds.set(kind, total);
    total.turns++;
    if (api !== null) {
      out.apiCost = round(out.apiCost + api);
      out.apiPriced++;
      total.apiCost = round(total.apiCost + api);
      total.apiPriced++;
    }
    if (charged !== null) {
      total.charged = round(total.charged + charged);
      total.chargedTurns++;
      if (Number.isFinite(u.aiCredits)) total.aiCredits = round(total.aiCredits + (u.aiCredits as number));
    }
    out.input += u.input || 0;
    out.output += u.output || 0;
    out.cacheRead += u.cacheRead || 0;
    out.cacheWrite += u.cacheWrite || 0;
    if (Number.isFinite(u.cacheWrite)) {
      measured.any = true;
      measured.input += u.input || 0;
      measured.cacheRead += u.cacheRead || 0;
      measured.cacheWrite += u.cacheWrite || 0;
    }
    if (typeof u.cacheSaved === "number" && api !== null) {
      out.saved = round(out.saved + u.cacheSaved);
      out.savedKnown = true;
    }
    if (u.apiParts && api !== null) {
      splitKnown = true;
      for (const key of ["input", "cacheRead", "cacheWrite", "output"] as const) split[key] += u.apiParts[key] || 0;
    }
  }
  const measuredAll = measured.input + measured.cacheRead + measured.cacheWrite;
  const splitSum = split.input + split.cacheRead + split.cacheWrite + split.output;
  const latest = used.at(-1) ?? null;
  const latestApi = latest ? apiCostOf(latest) : null;
  const priced = used.map(apiCostOf).filter((v): v is number => v !== null);
  const average = priced.length > 1 ? priced.reduce((a, b) => a + b, 0) / priced.length : null;
  const tail = used.slice(-limit);
  const offset = used.length - tail.length;
  const peak = Math.max(0, ...tail.map((run) => apiCostOf(run) ?? 0));
  const byBilling = [...kinds.values()].slice().sort((a, b) => BILLING_ORDER.indexOf(a.billing) - BILLING_ORDER.indexOf(b.billing));
  return {
    turns: used.length,
    apiCost: out.apiCost,
    apiPriced: out.apiPriced,
    byBilling,
    billing: byBilling.length === 0 ? null : byBilling.length === 1 ? byBilling[0].billing : "mixed",
    input: out.input,
    output: out.output,
    cacheRead: out.cacheRead,
    cacheWrite: out.cacheWrite,
    cacheHitRate: measured.any && measuredAll > 0 ? measured.cacheRead / measuredAll : null,
    saved: out.saved,
    savedKnown: out.savedKnown,
    split: splitKnown && splitSum > 0 ? { input: split.input / splitSum, cacheRead: split.cacheRead / splitSum, cacheWrite: split.cacheWrite / splitSum, output: split.output / splitSum } : null,
    latest,
    latestApi,
    delta: average && latestApi !== null ? Math.round((latestApi / average - 1) * 1e6) / 1e6 + 0 : null,
    points: tail.map((run, i) => {
      const api = apiCostOf(run);
      return {
        id: run.id,
        time: run.time,
        turn: offset + i + 1,
        apiCost: api,
        share: peak > 0 && api !== null ? api / peak : 0,
        fast: !!run.usage?.speed,
        current: run === latest,
        tokensIn: inputOf(run.usage!),
        tokensOut: run.usage!.output || 0,
        billing: billingOf(run),
      };
    }),
  };
}

/** "↓ 12% vs avg", "↑ 40% vs avg", "about avg": the newest turn against the chat's average. */
export function deltaText(delta: number | null) {
  if (delta === null) return "";
  if (Math.abs(delta) < 0.02) return "about avg";
  return (delta < 0 ? "↓ " : "↑ ") + Math.round(Math.abs(delta) * 100) + "% vs avg";
}
/** A sparkline point's tooltip: its tokens and price, ⚡ for fast mode. */
export function pointText(point: SparkPoint, index: number) {
  return "Turn " + (point.turn ?? index + 1) + (point.fast ? " ⚡" : "") + ": " + tokensShort(point.tokensIn) + " in · " + tokensShort(point.tokensOut) + " out · " + usd(point.apiCost) + " API";
}
/** The footnote under the cost, by billing kind. */
export function billingNote(billing: ChatCost["billing"]) {
  switch (billing) {
    case "plan":
      return "Covered by your plan. This shows how efficiently the turns ran, not what you were charged.";
    case "api":
      return "Billed through your API key at the provider's list price.";
    case "credits":
      return "Billed as GitHub Copilot AI credits ($0.01 each). The API price is shown for comparison.";
    case "local":
      return "A local model: nothing is charged. The API price is what a hosted model would cost.";
    case "mixed":
      return "This chat used more than one kind of billing. Each is shown on its own row and never added together.";
    case "unknown":
      return "These turns ran before Botkins recorded who paid for them.";
    default:
      return "";
  }
}
/** One billing kind's row under "This chat": its label and what it shows. */
export function kindRow(kind: KindTotal) {
  const value =
    kind.billing === "credits" && kind.aiCredits > 0
      ? creditsText(kind.aiCredits) + " · " + usd(kind.charged)
      : kind.billing === "api" && kind.chargedTurns > 0
        ? usd(kind.charged)
        : kind.apiPriced > 0
          ? usd(kind.apiCost) + " API"
          : "–";
  return { label: BILLING_LABELS[kind.billing] + " · " + kind.turns + (kind.turns === 1 ? " turn" : " turns"), value };
}

// ── The line under a reply ────────────────────────────────────────────────────────────────────
export type ChatLineMode = "tokens" | "cost";
/**
 * The faint line under a finished reply (Settings › Chat › Show usage under replies):
 * "80.4k in · 2.0k out · 92% cached · $0.082 API · chat $1.94". Copilot credits read "4.1 credits",
 * a metered key "$0.04". `chatApi` is the chat's API price up to and including this turn. Null
 * for a turn with no usage.
 */
export function chatLine(run: CostRun, mode: ChatLineMode, chatApi?: number | null): string | null {
  const u = run.usage;
  if (!u || run.status === "Working") return null;
  const parts = [tokensShort(inputOf(u)) + " in", tokensShort(u.output || 0) + " out"];
  const rate = turnCacheRate(u);
  if (rate !== null) parts.push(percentText(rate) + " cached");
  if (mode === "cost") {
    const billing = billingOf(run);
    const charged = chargedOf(run);
    if (billing === "credits" && Number.isFinite(u.aiCredits) && charged !== null) parts.push(creditsText(u.aiCredits as number));
    else if (billing === "api" && charged !== null) parts.push(usd(charged));
    else parts.push(apiCostOf(run) === null ? "– API" : usd(apiCostOf(run)) + " API");
    if (typeof chatApi === "number") parts.push("chat " + usd(chatApi));
  }
  return parts.join(" · ");
}
/** The chat's API price up to and including each turn, by run id: the "chat $…" of each line. */
export function runningApi(runs: CostRun[]): Map<string, number | null> {
  const out = new Map<string, number | null>();
  let sum = 0;
  let any = false;
  for (const run of runs.filter((r) => r.usage && r.status !== "Working").slice().sort((a, b) => a.time - b.time)) {
    const api = apiCostOf(run);
    if (api !== null) {
      sum = round(sum + api);
      any = true;
    }
    out.set(run.id, any ? sum : null);
  }
  return out;
}
