// Botkins Router ("model-router-v1", desktop/desktop/router.mjs) for the window and the phone: its types, the trace
// line under a routed reply, and the pool grouped by provider for Settings. Plain data and words: no React, DOM or
// native code, and nothing imported from outside src/shared/.

export const ROUTER_PROVIDER = "botkins-router";
export const ROUTER_LEVELS = ["lite", "balanced", "ultra"] as const;
export type RouterLevel = (typeof ROUTER_LEVELS)[number];
export const ROUTER_TIERS = ["fast", "balanced", "frontier", "reviewer"] as const;
export type RouterTier = (typeof ROUTER_TIERS)[number];
export type RouterPattern = "single" | "cascade" | "critique";

/**
 * One pool model as saved. `tier` is its primary role and always equals `roles[0]`; `roles` is there only when it has
 * more than one, so an older client that reads `tier` alone still works. Read roles with `entryRoles`.
 */
export type RouterPoolEntry = { provider: string; model: string; source?: string; tier: RouterTier; roles?: RouterTier[] };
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
  /** Its primary role: `roles[0]`. */
  tier: RouterTier;
  /** Every role it has in the pool (or the suggested one when it is out). Older computers leave it out. */
  roles?: RouterTier[];
  suggestedTier: RouterTier;
  billing: "plan" | "api" | "credits" | "local";
  held?: { kind: string; until: number };
};
/** What Settings shows: the setting, the Decision model it pairs with, and every model it could use. */
export type RouterStatus = RouterSetting & {
  decisionModel: { provider: string; model: string } | null;
  ready: boolean;
  levels: RouterLevel[];
  models: RouterModel[];
  /** The computer takes `setRouter({ edit })`: one model's roles, refused when what the device showed has changed. Older computers leave it out. */
  atomicEdits?: boolean;
};
/** A model a routed turn ran on. */
export type RouterRunModel = { provider?: string; model: string; reasoningEffort?: string; role?: string; tier?: string; ok?: boolean };
/** The trace kept on a routed reply (`message.router`). */
export type RouterTrace = {
  level: RouterLevel;
  pattern: RouterPattern;
  parent?: RouterRunModel;
  workers?: RouterRunModel[];
  reason?: string;
  /** The policy rule that chose the pattern (router-policy/<level>.json), and that table's version. */
  rule?: string;
  policyVersion?: string;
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
  judge?: { accepted: boolean; p?: number; score?: number; error?: boolean };
  held?: string;
  routedTokens?: number;
};

/** One handoff of a turn (`run.route`): a router decision or worker, a judge's verdict, or a failover. */
export type RouteStepKind = "decision" | "draft" | "judge" | "escalate" | "frontier" | "review" | "critic" | "revise" | "repair" | "failover";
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
  /** A decision: the model the turn then runs on (by id), and its reasoning effort. `model` is the Decision model itself. */
  chose?: string;
  choseEffort?: string;
  /** A decision: the pattern it chose and why; a failover: "quota" or "signed_out". */
  pattern?: RouterPattern;
  reason?: string;
  /** A judge's confidence that the draft is good enough, 0 to 1. */
  p?: number;
  /** A judge step's 1-5 score (Botkins Router v2.2). */
  score?: number;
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
  fast: { label: "Fast", about: "Chat, lookups and first drafts" },
  balanced: { label: "Balanced", about: "Everyday coding and tool use" },
  frontier: { label: "Frontier", about: "Hard reasoning and escalations" },
  reviewer: { label: "Reviewer", about: "Checks other models' drafts" },
};
export const LEVEL_TEXT: Record<RouterLevel, { label: string; about: string }> = {
  lite: { label: "Lite", about: "Cheapest model that fits the work" },
  balanced: { label: "Balanced", about: "Workhorse model, escalates hard work" },
  ultra: { label: "Ultra", about: "Strong model, reviewed on hard work" },
};
const PATTERN_TEXT: Record<RouterPattern, string> = { single: "Single", cascade: "Cascade", critique: "Critique" };
const FALLBACK_TEXT: Record<string, string> = {
  "no-decision-model": "no Decision model",
  "decision-unavailable": "Decision model unavailable",
  "decision-timeout": "Decision model timed out",
  "decision-malformed": "Decision model answer unclear",
  "no-pool-model": "no pool model available",
  "too-few-reviewers": "too few reviewers",
  "no-distinct-escalation": "no stronger model to escalate to",
};
const LIMIT_TEXT: Record<string, string> = { depth: "recursion depth reached" };

export const isRouterChoice = (choice?: { provider?: string } | null) => choice?.provider === ROUTER_PROVIDER;

export const ROUTER_OFF_NOTE = "Chats, bots and defaults using Botkins Router will switch to individual models. Turning it back on won't restore those choices.";

/** Effort lives on a model choice, never in the pool or a bot or chat override. */
export function routerDefault(status: RouterStatus, model?: { provider?: string; model: string; reasoningEffort?: string }, draft?: string) {
  const selected = isRouterChoice(model);
  const levels = status.levels.filter((level) => ROUTER_LEVELS.includes(level));
  const level = levels.find((l) => l === (selected ? model?.reasoningEffort : draft)) ?? levels.find((l) => l === "balanced") ?? levels[0];
  const choice = (value: string) => {
    const reasoningEffort = levels.find((l) => l === value);
    return status.ready && reasoningEffort ? { provider: ROUTER_PROVIDER, model: "router", reasoningEffort } : undefined;
  };
  return { levels, selected, level, choice };
}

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
  critic: "Critic",
  revise: "Revise",
  repair: "Repair",
  failover: "Failover",
  reply: "Reply",
};
const WHY_TEXT: Record<string, string> = {
  "hard-work": "hard work",
  "needs-frontier": "needs a frontier model",
  "needs-balanced": "needs a workhorse model",
  "parent-fits": "no handoff needed",
  "short-or-unverifiable": "short or not checkable, so one model",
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
    case "decision": {
      const why = step.reason ? " · " + reasonWords(step.reason) : "";
      // The model the turn actually runs on, named: "Botkins Router" alone tells the person nothing.
      const picked = step.chose ? name(step.chose) + (step.choseEffort ? " (" + step.choseEffort + ")" : "") : "";
      if (step.status === "skipped" || failed) return (picked ? "Router stayed on " + picked : "Router stayed on the chat's model") + why;
      if (live) return "Router is choosing";
      const pattern = PATTERN_TEXT[step.pattern ?? "single"] ?? step.pattern;
      return (picked ? "Router picked " + picked + " · " + pattern : "Router chose " + pattern) + why;
    }
    case "judge": {
      // v2.2's judge scores 1-5 ("Draft accepted (4/5)"); older traces kept a probability.
      const p = typeof step.score === "number" ? " (" + step.score + "/5)" : typeof step.p === "number" ? " (" + step.p.toFixed(2) + ")" : "";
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
    case "critic":
      return live ? who + " is checking the changes" : failed ? who + " couldn't check the changes" : who + " checked the changes";
    case "repair":
      return live ? who + " is fixing the draft" : failed ? who + " couldn't fix the draft" : who + " fixed the draft";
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

/**
 * The roles of a pool entry or a listed model, in order, the first being its primary `tier`. The one place Settings
 * reads roles: an entry saved before multi-role (`tier` only) has that one role.
 */
export function entryRoles(entry: { tier?: RouterTier; roles?: RouterTier[] } | null | undefined): RouterTier[] {
  const roles = (entry?.roles ?? []).filter((r) => (ROUTER_TIERS as readonly string[]).includes(r));
  if (roles.length) return [...new Set(roles)];
  return entry?.tier && (ROUTER_TIERS as readonly string[]).includes(entry.tier) ? [entry.tier] : [];
}

/** A pool entry with these roles: `tier` is `roles[0]`, and `roles` is kept only when there is more than one. */
function withRoles(entry: RouterPoolEntry, roles: RouterTier[]): RouterPoolEntry {
  const { roles: _old, ...rest } = entry;
  return { ...rest, tier: roles[0], ...(roles.length > 1 && { roles }) };
}

/** The roles a model has after turning one role on or off. Turning off its last role leaves none (out of the pool). */
export function toggleRole(roles: RouterTier[], role: RouterTier): RouterTier[] {
  if (roles.includes(role)) return roles.filter((r) => r !== role);
  // Kept in the fixed order Fast, Balanced, Frontier, Reviewer, after the first: the primary role never moves.
  const [first, ...rest] = roles;
  if (!first) return [role];
  return [first, ...ROUTER_TIERS.filter((t) => t !== first && (rest.includes(t) || t === role))];
}

/**
 * The pool after toggling one model in or out, setting its single role (`tier`, as older screens do), or setting all
 * its roles (`roles`). An empty `roles` takes it out of the pool.
 */
export function changePool(pool: RouterPoolEntry[], model: RouterModel, change: { inPool?: boolean; tier?: RouterTier; roles?: RouterTier[] }): RouterPoolEntry[] {
  const same = (e: RouterPoolEntry) => e.provider === model.provider && e.model === model.model;
  const has = pool.some(same);
  if (change.inPool === false || (change.roles && !change.roles.length)) return pool.filter((e) => !same(e));
  const roles = change.roles ? entryRoles({ roles: change.roles }) : change.tier ? [change.tier] : null;
  if (!has && (change.inPool === true || roles)) {
    const start = roles ?? (entryRoles(model).length ? entryRoles(model) : [model.tier]);
    return [...pool, withRoles({ provider: model.provider, model: model.model, ...(model.source && { source: model.source }), tier: start[0] }, start)];
  }
  if (roles) return pool.map((e) => (same(e) ? withRoles(e, roles) : e));
  return pool;
}

/** A pool change on one model: in or out, a single role (older screens), or all its roles (empty takes it out). */
export type PoolChange = { inPool?: boolean; tier?: RouterTier; roles?: RouterTier[] };

/** The status as it shows right after a pool change, before the computer answers. */
export function optimisticStatus(status: RouterStatus, model: RouterModel, pool: RouterPoolEntry[]): RouterStatus {
  const same = (x: { provider: string; model: string }) => x.provider === model.provider && x.model === model.model;
  const entry = pool.find(same);
  return { ...status, pool, models: status.models.map((x) => (same(x) ? { ...x, inPool: !!entry, ...(entry && { tier: entry.tier, roles: entryRoles(entry) }) } : x)) };
}

/** A change to one model's roles, checked by the computer against what the device showed (`setRouter({ edit })`). */
export type RouterModelEdit = {
  provider: string;
  model: string;
  source?: string;
  roles: RouterTier[];
  /** What the person saw. `turnsOff`: the confirmation warned that this removal turns the router off. */
  expect: { roles: RouterTier[]; enabled: boolean; turnsOff?: boolean };
};

/**
 * One pool edit from Settings, on the desktop and the phone alike. Taking a model out (unticking it, or turning off
 * its last role) asks `confirmRemove` first and sends nothing when the person cancels.
 *
 * On a computer whose status says `atomicEdits` it sends one model's new roles with what the person saw (its
 * roles then, and whether the router was on); the computer changes only that model, keeps every other entry as it is
 * now, and refuses when what was shown has changed since. Without it (an older computer) it loads the computer's
 * status after the dialog (`latest()`) and sends the whole pool built from that, so a pool changed while the dialog
 * was open isn't overwritten. It sends nothing, and shows that fresh status, when the model's own membership or
 * roles changed meanwhile, or (for a removal) the router's on/off did.
 *
 * Either way, a removal turns the router off only when the confirmation said so (`removeQuestion` warns when the
 * model shown is the last one): one that became the last model meanwhile is refused, and the person confirms again.
 *
 * The new state shows at once. When the save fails, `refresh()` loads the computer's status again, never a snapshot
 * that may be stale. `send` resolves to the computer's status, or undefined (or a rejection) when it refused.
 * Resolves to the computer's status after the edit, or undefined when nothing is known yet (cancelled or reloading).
 */
export async function applyPoolEdit({
  shown,
  model,
  change,
  send,
  show,
  refresh,
  latest,
  confirmRemove,
}: {
  /** The status on screen when the person chose. */
  shown: RouterStatus;
  model: RouterModel;
  change: PoolChange;
  send: (patch: Partial<RouterSetting> | { edit: RouterModelEdit }) => Promise<RouterStatus | undefined>;
  show: (status: RouterStatus) => void;
  /** Loads the computer's status again (after a refused save). */
  refresh: () => void;
  /** The computer's status, loaded after the dialog (whole-pool fallback); undefined when it can't be read. */
  latest: () => Promise<RouterStatus | undefined>;
  confirmRemove: (model: RouterModel) => boolean | Promise<boolean>;
}): Promise<RouterStatus | undefined> {
  const atomic = shown.atomicEdits === true;
  const same = (e: { provider: string; model: string }) => e.provider === model.provider && e.model === model.model;
  const before = shown.pool.find(same);
  const pool = changePool(shown.pool, model, change);
  const after = pool.find(same);
  const removing = !!before && !after;
  if (removing && !(await confirmRemove(model))) return undefined;
  // What the confirmation said: the router turns off with this removal.
  const warned = removing && turnsOff(shown);
  const base = atomic ? shown : await latest().catch(() => undefined);
  if (!base) {
    refresh();
    return undefined;
  }
  if (!atomic) {
    const nowEntry = base.pool.find(same);
    const sameRoles = (a: RouterTier[], b: RouterTier[]) => a.length === b.length && a.every((r, i) => r === b[i]);
    const moved = !sameRoles(nowEntry ? entryRoles(nowEntry) : [], before ? entryRoles(before) : []) || (removing && base.enabled !== shown.enabled);
    // The last model out now, when the person wasn't warned of it: confirm the new consequence first.
    const newlyLast = removing && turnsOff(base) && !warned;
    if (moved || newlyLast) {
      show(base);
      return undefined;
    }
  }
  const nextPool = atomic ? pool : changePool(base.pool, model, change);
  show(optimisticStatus(base, model, nextPool));
  const patch = atomic
    ? { edit: { provider: model.provider, model: model.model, ...(model.source && { source: model.source }), roles: after ? entryRoles(after) : [], expect: { roles: before ? entryRoles(before) : [], enabled: shown.enabled, ...(warned && { turnsOff: true }) } } }
    : { pool: nextPool, ...(base.enabled && !nextPool.length && { enabled: false }) };
  const next = await send(patch).catch(() => undefined);
  if (next) show(next);
  else refresh();
  return next;
}

/** Whether taking a model out of this pool turns the router off: it is on, with one model left. */
const turnsOff = (status: Pick<RouterStatus, "pool" | "enabled">) => status.enabled && status.pool.length === 1;

/** The question before a model leaves the pool. Its last model out also turns the router off, and it says so. */
export const removeQuestion = (model: RouterModel, status: Pick<RouterStatus, "pool" | "enabled">) =>
  "Remove " + model.name + " from the Router pool? Routed chats stop using it." + (turnsOff(status) ? " It is the last model, so Botkins Router turns off." : "");

/** What the router is missing before it can run, in words, or "" when it can. */
export function routerSetupNote(status: Pick<RouterStatus, "enabled" | "pool" | "decisionModel">): string {
  if (!status.pool.length) return "Add at least one model to the pool.";
  if (!status.decisionModel) return "Set a Decision model, or every turn stays on one model.";
  if (!status.pool.some((e) => entryRoles(e).includes("frontier"))) return "Add a Frontier model so hard work can escalate.";
  return "";
}
