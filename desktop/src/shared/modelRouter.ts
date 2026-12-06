// Botkins Router ("model-router-v1", desktop/desktop/router.mjs) for the window and the phone: its types, the trace
// line under a routed reply, and the pool grouped by provider for Settings. Plain data and words: no React, DOM or
// native code, and nothing imported from outside src/shared/.

export const ROUTER_PROVIDER = "botkins-router";
export const ROUTER_LEVELS = ["lite", "balanced", "ultra"] as const;
export type RouterLevel = (typeof ROUTER_LEVELS)[number];
export const ROUTER_TIERS = ["fast", "balanced", "frontier", "reviewer"] as const;
export type RouterTier = (typeof ROUTER_TIERS)[number];
export type RouterPattern = "single" | "cascade" | "critique";

/** One pool model as saved. */
export type RouterPoolEntry = { provider: string; model: string; source?: string; tier: RouterTier };
/** The router setting as saved (`settings.router`). Off by default. */
export type RouterSetting = { enabled: boolean; pool: RouterPoolEntry[]; preferPlan: boolean };
/** A model the router could use, as `routerStatus` lists it. */
export type RouterModel = {
  provider: string;
  providerName: string;
  model: string;
  name: string;
  source?: string;
  available: boolean;
  inPool: boolean;
  tier: RouterTier;
  suggestedTier: RouterTier;
  billing: "plan" | "api" | "credits" | "local";
  held?: { kind: string; until: number };
};
/** What Settings shows: the setting, the Decision model it pairs with, and every model it could use. */
export type RouterStatus = RouterSetting & { decisionModel: { provider: string; model: string } | null; ready: boolean; levels: RouterLevel[]; models: RouterModel[] };
/** A model a routed turn ran on. */
export type RouterRunModel = { provider?: string; model: string; reasoningEffort?: string; role?: string; tier?: string; ok?: boolean };
/** The trace kept on a routed reply (`message.router`). */
export type RouterTrace = {
  level: RouterLevel;
  pattern: RouterPattern;
  parent?: RouterRunModel;
  workers?: RouterRunModel[];
  reason?: string;
  fallback?: string;
  boundary?: string;
  decision?: { model: string; latencyMs?: number };
  savedTokens?: number;
  savedUsd?: number | null;
};

export const TIER_TEXT: Record<RouterTier, { label: string; about: string }> = {
  fast: { label: "Fast / Draft", about: "Cheap and quick: chat, lookups and first drafts." },
  balanced: { label: "Balanced / Workhorse", about: "Everyday coding, analysis and tool use." },
  frontier: { label: "Frontier / Escalation", about: "Hard reasoning and tricky debugging. Used when the work needs it." },
  reviewer: { label: "Reviewer", about: "Checks drafts in Critique (Ultra)." },
};
export const LEVEL_TEXT: Record<RouterLevel, { label: string; about: string }> = {
  lite: { label: "Lite", about: "Cheapest that works. Escalates only when the work clearly needs it." },
  balanced: { label: "Balanced", about: "A workhorse model, escalating to frontier for hard work (Cascade)." },
  ultra: { label: "Ultra", about: "A strong model, and for hard work a draft checked by two reviewers (Critique)." },
};
const PATTERN_TEXT: Record<RouterPattern, string> = { single: "Single", cascade: "Cascade", critique: "Critique" };
const FALLBACK_TEXT: Record<string, string> = {
  "no-decision-model": "no Decision model",
  "decision-unavailable": "Decision model unavailable",
  "decision-timeout": "Decision model timed out",
  "decision-malformed": "Decision model answer unclear",
  "no-pool-model": "no pool model available",
  "too-few-reviewers": "too few reviewers",
};

export const isRouterChoice = (choice?: { provider?: string } | null) => choice?.provider === ROUTER_PROVIDER;

function usd(n: number) {
  return "$" + (n < 0.01 ? n.toFixed(4) : n.toFixed(2));
}

/** The short line under a routed reply: "Botkins Router · Balanced · Cascade · Sonnet → Opus high · saved ~$0.04". */
export function routerLabel(trace: RouterTrace, name: (model: string) => string = (m) => m): string {
  const parts = ["Botkins Router", LEVEL_TEXT[trace.level]?.label ?? trace.level, PATTERN_TEXT[trace.pattern] ?? trace.pattern];
  const models = [trace.parent, ...(trace.workers ?? [])].filter((m): m is RouterRunModel => !!m?.model).map((m) => name(m.model) + (m.reasoningEffort ? " " + m.reasoningEffort : ""));
  const unique = models.filter((m, i) => models.indexOf(m) === i);
  if (unique.length) parts.push(unique.join(" → "));
  if (trace.fallback) parts.push("fell back: " + (FALLBACK_TEXT[trace.fallback] ?? trace.fallback.replace(/-/g, " ")));
  if (typeof trace.savedUsd === "number" && trace.savedUsd > 0) parts.push("saved ~" + usd(trace.savedUsd));
  return parts.join(" · ");
}

/** A fuller hover or long-press text: why, the boundary, the decision model and the tokens saved. */
export function routerDetail(trace: RouterTrace): string {
  const lines: string[] = [];
  if (trace.reason) lines.push("Why: " + trace.reason.replace(/-/g, " "));
  if (trace.boundary && trace.boundary !== "new") lines.push("Parent model picked again: " + trace.boundary);
  if (trace.decision) lines.push("Decided by " + trace.decision.model + (trace.decision.latencyMs !== undefined ? " in " + trace.decision.latencyMs + " ms" : ""));
  if (typeof trace.savedTokens === "number" && trace.savedTokens > 0) lines.push("Est. " + trace.savedTokens.toLocaleString("en-US") + " tokens not run on the frontier model");
  return lines.join("\n");
}

/** The router's models grouped by provider, in the order listed, for the pool picker. */
export function poolGroups(models: RouterModel[]): { provider: string; name: string; models: RouterModel[] }[] {
  const out: { provider: string; name: string; models: RouterModel[] }[] = [];
  for (const m of models) {
    let g = out.find((x) => x.provider === m.provider);
    if (!g) out.push((g = { provider: m.provider, name: m.providerName, models: [] }));
    g.models.push(m);
  }
  return out;
}

/** The pool after toggling one model in or out, or changing its tier. */
export function changePool(pool: RouterPoolEntry[], model: RouterModel, change: { inPool?: boolean; tier?: RouterTier }): RouterPoolEntry[] {
  const same = (e: RouterPoolEntry) => e.provider === model.provider && e.model === model.model;
  const has = pool.some(same);
  if (change.inPool === false) return pool.filter((e) => !same(e));
  if (change.inPool === true && !has) return [...pool, { provider: model.provider, model: model.model, ...(model.source && { source: model.source }), tier: change.tier ?? model.tier }];
  if (change.tier) return pool.map((e) => (same(e) ? { ...e, tier: change.tier! } : e));
  return pool;
}

/** What the router is missing before it can run, in words, or "" when it can. */
export function routerSetupNote(status: Pick<RouterStatus, "enabled" | "pool" | "decisionModel">): string {
  if (!status.pool.length) return "Choose at least one model for the pool.";
  if (!status.decisionModel) return "No Decision model is set: routed chats stay on one model and skip Cascade and Critique. Set one under Decision model.";
  if (!status.pool.some((e) => e.tier === "frontier")) return "Add a Frontier model so hard work can escalate, and savings can be estimated.";
  return "";
}
