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
  /** An estimate against the frontier pool model, with the router's own overhead. Can be negative; null when unpriced. */
  savedUsd?: number | null;
  /** Why the pattern was held back (nesting depth or the job's worker budget), and what it would have been. */
  limit?: string;
  wanted?: RouterPattern;
  /** The routed job this belongs to (the run that began it), and how far down from it. */
  job?: string;
  depth?: number;
  /** Primary task domain used for benchmark-informed model affinity, when specialized. */
  domain?: "frontend" | "architecture" | "debug_review" | "general";
};

/** What the router noted on a run while it worked (`run.router`, desktop/router.mjs): the trace's facts and a few more. */
export type RouterRun = Partial<RouterTrace> & {
  level: RouterLevel;
  pattern: RouterPattern;
  domain?: "frontend" | "architecture" | "debug_review" | "general";
  judge?: { accepted: boolean; p?: number; error?: boolean };
  held?: string;
  routedTokens?: number;
};

/** One handoff of a turn (`run.route`): a router decision or worker, a judge's verdict, or a failover. */
export type RouteStepKind = "decision" | "draft" | "judge" | "escalate" | "frontier" | "review" | "revise" | "failover";
export type RouteStep = {
  id: string;
  kind: RouteStepKind;
  /** The model that did this step. For a failover, the model it moved to. */
  model?: string;
  provider?: string;
  reasoningEffort?: string;
  tier?: string;
  /** A failover's model it moved from, as a name. */
  from?: string;
  /** A failover's model it moved to, as a name, when known. */
  to?: string;
  started: number;
  finished?: number;
  /** "stopped": the turn ended or Botkins closed while the step ran. */
  status: "running" | "done" | "failed" | "stopped" | "skipped" | "accepted" | "rejected";
  /** A decision: the pattern it chose and why; a failover: "quota" or "signed_out". */
  pattern?: RouterPattern;
  reason?: string;
  /** A judge's confidence that the draft is good enough, 0 to 1. */
  p?: number;
  /** A worker's subagent id, to open it in Activity. */
  agentId?: string;
  /** Tokens, only when the model reported them. */
  input?: number;
  output?: number;
};
/** A turn's chat mode when it is not the default. */
export type TurnMode = "plan" | "yolo";
/** The parts of a run the route reads. */
export type RoutedRun = {
  id: string;
  time: number;
  finished?: number;
  status: string;
  model?: { model: string; provider?: string; reasoningEffort?: string };
  mode?: TurnMode;
  router?: RouterRun;
  route?: RouteStep[];
  usage?: { input?: number; output?: number; cost?: number; apiCost?: number };
};

export const TIER_TEXT: Record<RouterTier, { label: string; about: string }> = {
  fast: { label: "Fast / Draft", about: "Cheap and quick: chat, lookups and first drafts." },
  balanced: { label: "Balanced / Workhorse", about: "Everyday coding, analysis and tool use." },
  frontier: { label: "Frontier / Escalation", about: "Hard reasoning and tricky debugging. Used when the work needs it." },
  reviewer: { label: "Reviewer", about: "Checks drafts in Critique." },
};
export const LEVEL_TEXT: Record<RouterLevel, { label: string; about: string }> = {
  lite: { label: "Lite", about: "Cheapest that works. Escalates or adds reviewers only when the work clearly needs it." },
  balanced: { label: "Balanced", about: "A workhorse model, escalating to frontier for hard work (Cascade) and adding reviewers for large, risky work (Critique)." },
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
const LIMIT_TEXT: Record<string, string> = { depth: "recursion depth reached" };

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
  if (trace.limit) parts.push("held: " + (LIMIT_TEXT[trace.limit] ?? trace.limit.replace(/-/g, " ")));
  if (typeof trace.savedUsd === "number" && trace.savedUsd > 0) parts.push("saved ~" + usd(trace.savedUsd) + " (est.)");
  else if (typeof trace.savedUsd === "number" && trace.savedUsd < 0) parts.push("~" + usd(-trace.savedUsd) + " more (est.)");
  return parts.join(" · ");
}

const MODE_TEXT: Record<TurnMode, string> = { plan: "Plan", yolo: "YOLO" };
const ROLE_TEXT: Record<RouteStepKind | "reply", string> = {
  decision: "Decision",
  draft: "Draft",
  judge: "Judge",
  escalate: "Escalate",
  frontier: "Frontier",
  review: "Review",
  revise: "Revise",
  failover: "Failover",
  reply: "Reply",
};
const WHY_TEXT: Record<string, string> = {
  "hard-work": "hard work",
  "needs-frontier": "needs a frontier model",
  "needs-balanced": "needs a workhorse model",
  "parent-fits": "the chat's model is enough",
  "no-scores": "no scores from the Decision model",
  "plan-mode": "Plan mode keeps one model",
  plugins: "a plugin runs for this bot",
  "long-request": "the request is too long to hand off",
  command: "a command or a retry",
  superseded: "the turn moved on",
  quota: "usage limit reached",
  signed_out: "provider not signed in",
};
/** A reason code in words: "needs-frontier" reads "needs a frontier model". */
export const reasonWords = (reason?: string) => (reason ? WHY_TEXT[reason] ?? FALLBACK_TEXT[reason] ?? reason.replace(/-/g, " ") : "");
export const modeLabel = (mode?: TurnMode) => (mode ? MODE_TEXT[mode] : "");
export const stepRole = (kind: RouteStepKind | "reply") => ROLE_TEXT[kind] ?? kind;

/**
 * The divider a handoff leaves in the chat: "Claude Haiku 4.5 is drafting", "Draft judged not enough (0.41)",
 * "Claude Opus 4.5 took over". `name` turns a model id into its name.
 */
export function handoffLine(step: RouteStep, name: (model: string) => string = (m) => m): string {
  const who = step.model ? name(step.model) : "A model";
  const live = step.status === "running";
  const failed = step.status === "failed";
  if (step.status === "stopped") return step.kind === "decision" ? "Router stopped before it chose" : step.kind === "judge" ? "Judging stopped" : who + " was stopped";
  switch (step.kind) {
    case "decision":
      if (step.status === "skipped" || failed) return "Router stayed on the chat's model" + (step.reason ? " · " + reasonWords(step.reason) : "");
      if (live) return "Router is choosing";
      return "Router chose " + (PATTERN_TEXT[step.pattern ?? "single"] ?? step.pattern) + (step.reason ? " · " + reasonWords(step.reason) : "");
    case "judge": {
      const p = typeof step.p === "number" ? " (" + step.p.toFixed(2) + ")" : "";
      if (live) return "Judging the draft";
      return step.status === "accepted" ? "Draft accepted" + p : step.status === "rejected" ? "Draft judged not enough" + p : "The draft couldn't be judged";
    }
    case "draft":
      return live ? who + " is drafting" : failed ? who + " couldn't draft" : who + " drafted";
    case "escalate":
      return live ? who + " is taking over" : failed ? who + " couldn't take over" : who + " took over";
    case "frontier":
      return live ? who + " is on it" : failed ? who + " couldn't do it" : who + " did the work";
    case "review":
      return live ? who + " is reviewing" : failed ? who + "'s review failed" : who + " reviewed the draft";
    case "revise":
      return live ? who + " is revising" : failed ? who + " couldn't revise" : who + " revised the draft";
    case "failover": {
      const from = step.from || "The model";
      const to = step.to || who;
      return from + (step.reason === "quota" ? " reached its usage limit" : step.reason === "signed_out" ? "'s provider isn't signed in" : " couldn't answer") + ", so " + to + " took over";
    }
  }
}

/** Where a handoff that started at `at` goes in a turn's time-ordered events: a handoff starts its work, so on a tie it goes first. */
export const handoffSlot = (events: readonly { at: number; kind?: string }[], at: number) => {
  // After any handoff already placed at the same moment, so handoffs keep the order they were recorded in.
  const i = events.findIndex((event) => event.at > at || (event.at === at && event.kind !== "handoff"));
  return i < 0 ? events.length : i;
};

/** The tag at the end of a turn: "Claude Sonnet 4.5 · Plan · Router Balanced · Cascade". Empty when nothing is known. */
export function turnTag(run: RoutedRun, name: (model: string) => string = (m) => m): string {
  const workers = !run.route?.length ? (run.router?.workers ?? []) : [];
  const parts: string[] = [];
  if (run.model?.model) parts.push(name(run.model.model));
  if (run.mode) parts.push(MODE_TEXT[run.mode]);
  if (run.router) parts.push("Router " + (LEVEL_TEXT[run.router.level]?.label ?? run.router.level), PATTERN_TEXT[run.router.pattern] ?? run.router.pattern);
  const failovers = (run.route ?? []).filter((s) => s.kind === "failover").length;
  if (failovers) parts.push(failovers === 1 ? "Failover" : failovers + " failovers");
  // An older routed turn: its workers' models, as its router line said them.
  const names = workers.map((w) => name(w.model)).filter((m, i, all) => all.indexOf(m) === i);
  if (names.length) parts.push(names.join(" → "));
  return parts.join(" · ");
}

/** One row of a turn's route as the inspector lists it: each handoff in order, then the reply. */
export type RouteRow = { key: string; role: string; kind: RouteStepKind | "reply"; model?: string; effort?: string; tier?: string; status: RouteStep["status"]; line: string; ms?: number; tokens?: number; agentId?: string };

/** The rows of a turn's route: its handoffs in the order they started, then the reply on the chat's own model. */
export function routeRows(run: RoutedRun, name: (model: string) => string = (m) => m): RouteRow[] {
  const steps = [...(run.route ?? [])].sort((a, b) => a.started - b.started);
  // A turn routed before handoffs were recorded keeps only its workers (`run.router.workers`): no times, no order beyond theirs.
  if (!steps.length && run.router?.workers?.length) {
    const legacy: RouteRow[] = run.router.workers.map((w, i) => {
      const kind = (Object.keys(ROLE_TEXT).find((k) => w.role?.startsWith(k)) ?? "draft") as RouteStepKind;
      const ok = w.ok !== false;
      return { key: "worker-" + i, role: w.role ? w.role[0].toUpperCase() + w.role.slice(1) : stepRole(kind), kind, model: w.model, ...(w.reasoningEffort && { effort: w.reasoningEffort }), ...(w.tier && { tier: w.tier }), status: ok ? "done" : "failed", line: handoffLine({ id: "w" + i, kind, model: w.model, started: 0, status: ok ? "done" : "failed" }, name) };
    });
    // Its workers' times weren't kept, so the reply's own time isn't known either.
    return [...legacy, ...replyRow(run, undefined)];
  }
  const rows: RouteRow[] = steps.map((s) => ({
    key: s.id,
    role: stepRole(s.kind),
    kind: s.kind,
    ...(s.model && { model: s.model }),
    ...(s.reasoningEffort && { effort: s.reasoningEffort }),
    ...(s.tier && { tier: s.tier }),
    status: s.status,
    line: handoffLine(s, name),
    ...(s.finished !== undefined && { ms: Math.max(0, s.finished - s.started) }),
    ...((s.input || s.output) && { tokens: (s.input ?? 0) + (s.output ?? 0) }),
    ...(s.agentId && { agentId: s.agentId }),
  }));
  // The reply is written after the last handoff ended. When a handoff's end isn't known (a restart closed it), neither
  // is when the reply began: Botkins may have been closed for hours in between.
  const ends = steps.map((s) => s.finished);
  rows.push(...replyRow(run, ends.every((end) => end !== undefined) ? Math.max(run.time, ...(ends as number[])) : undefined));
  return rows;
}

/**
 * The reply's row, on the chat's own model, timed from `from` to the turn's end. None when the model isn't known.
 * A time is given only when it was measured: a turn that completed, from a known start.
 */
function replyRow(run: RoutedRun, from: number | undefined): RouteRow[] {
  if (!run.model?.model) return [];
  const done = run.status !== "Working";
  return [{
    key: "reply",
    role: stepRole("reply"),
    kind: "reply",
    model: run.model.model,
    ...(run.model.reasoningEffort && { effort: run.model.reasoningEffort }),
    status: !done ? "running" : run.status === "Completed" ? "done" : "failed",
    line: (run.router ? "The chat's own model wrote the reply" : "Wrote the reply") + (run.router?.boundary && run.router.boundary !== "new" ? " · picked again: " + run.router.boundary : ""),
    ...(run.status === "Completed" && from !== undefined && run.finished !== undefined && { ms: Math.max(0, run.finished - from) }),
  }];
}

/** A fuller hover or long-press text: why, the boundary, the decision model and the tokens saved. */
export function routerDetail(trace: RouterTrace): string {
  const lines: string[] = [];
  if (trace.reason) lines.push("Why: " + trace.reason.replace(/-/g, " "));
  if (trace.limit && trace.wanted) lines.push("Wanted " + (PATTERN_TEXT[trace.wanted] ?? trace.wanted) + ", held to " + (PATTERN_TEXT[trace.pattern] ?? trace.pattern) + ": " + (LIMIT_TEXT[trace.limit] ?? trace.limit));
  if (trace.depth) lines.push("Delegated work, " + trace.depth + (trace.depth === 1 ? " step" : " steps") + " from the routed reply");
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
