// Factory polish ("task-factory-v1"): pipeline throughput and stuck tasks, Board swimlanes, and saved task filters.
// Plain logic shared by the computer's window and the phone (mobile/src/features/work/factory.ts re-exports it). It keeps
// no imports so both apps (and node's test runner) load it alone. The computer's own copy of the stats and the filter checks is
// desktop/link/task-factory.mjs (used by the CLI and push alerts); test/factory-polish.test.mjs keeps the two the same.

export type FactoryActor = { kind: "bot" | "person" | "external"; id: string };
export type FactoryStageEntry = { stageId: string; name: string; enteredAt: number; exitedAt?: number; outcome?: string };
export type FactoryTask = {
  id: string;
  kind?: "task" | "epic";
  title?: string;
  status: string;
  priority?: "low" | "normal" | "high" | "urgent";
  projectId?: string;
  parentId?: string;
  pipelineId?: string;
  stageId?: string;
  stageHistory?: FactoryStageEntry[];
  gate?: { stageId: string; kind: string; waitingOn: FactoryActor[]; since: number; reason?: string };
  botId?: string | null;
  assignee?: FactoryActor;
  reviewers?: FactoryActor[];
  reviewerBotId?: string;
  review?: string;
  orchestrator?: FactoryActor;
  orchestratorBotId?: string;
  createdBy?: string;
  createdByPerson?: string;
  updatedAt: number;
  createdAt?: number;
};

export const TASK_FACTORY_CAPABILITY = "task-factory-v1";
/** A task that sits this long in one stage (or waits this long at a gate) is stuck. */
export const STUCK_AFTER_MS = 24 * 3_600_000;
/** Cycle times count the stage visits that ended in this window. */
export const CYCLE_WINDOW_MS = 30 * 86_400_000;
/** Throughput counts the tasks finished in this window (and the one before it, for the change). */
export const THROUGHPUT_WINDOW_MS = 7 * 86_400_000;
export const MAX_SAVED_FILTERS = 24;
export const MAX_FILTER_NAME = 40;

// ---------------------------------------------------------------- stats

export type StageCycle = { stageId: string; name: string; visits: number; medianMs: number; averageMs: number };
export type StuckReason = "blocked" | "gate" | "idle";
export type StuckTask<T> = { task: T; reason: StuckReason; forMs: number; stageName?: string };
export type FactoryStats<T> = {
  /** Open tasks (not done, not archived, not epics). */
  open: number;
  /** Tasks finished in the last `throughputWindowMs`, and in the window before it. */
  throughput: { done: number; previous: number; windowMs: number };
  /** Per stage, in the order first seen (pipeline order when one is given). */
  stages: StageCycle[];
  /** Median time from a task's first stage to Done, over tasks finished in the cycle window. */
  leadMedianMs: number | null;
  stuck: StuckTask<T>[];
};

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

/** When a task was finished: its last stage exit, else its last update. Null while it is open. */
export function doneAt(task: FactoryTask): number | null {
  if (task.status !== "done") return null;
  const exits = (task.stageHistory ?? []).map((h) => h.exitedAt ?? 0).filter((n) => n > 0);
  return exits.length ? Math.max(...exits) : task.updatedAt;
}

/** The stage visit a task is in now: the last history entry with no exit. */
export function currentVisit(task: FactoryTask): FactoryStageEntry | null {
  const history = task.stageHistory ?? [];
  for (let i = history.length - 1; i >= 0; i--) if (!history[i].exitedAt) return history[i];
  return null;
}

/**
 * Whether a task is stuck, and why: blocked; waiting at a gate longer than `stuckMs`; or sitting in one stage
 * (or, with no pipeline, in Working or Review) longer than `stuckMs`. Later and Ready tasks wait on purpose.
 */
export function stuckOf<T extends FactoryTask>(task: T, { now = Date.now(), stuckMs = STUCK_AFTER_MS }: { now?: number; stuckMs?: number } = {}): StuckTask<T> | null {
  if (task.kind === "epic" || task.status === "done" || task.status === "archived" || task.status === "later") return null;
  const visit = currentVisit(task);
  const since = visit?.enteredAt ?? task.updatedAt;
  if (task.status === "blocked") return { task, reason: "blocked", forMs: Math.max(0, now - task.updatedAt), ...(visit && { stageName: visit.name }) };
  if (task.gate && now - task.gate.since >= stuckMs) return { task, reason: "gate", forMs: now - task.gate.since, ...(visit && { stageName: visit.name }) };
  if (task.status === "ready" && !visit) return null;
  if (now - since >= stuckMs) return { task, reason: "idle", forMs: now - since, ...(visit && { stageName: visit.name }) };
  return null;
}

/**
 * Throughput, cycle time per stage and stuck tasks over `tasks` (filter them to a project or pipeline first).
 * `stageOrder` puts the stages in a pipeline's order; stages not in it follow in the order first seen.
 */
export function factoryStats<T extends FactoryTask>(
  tasks: readonly T[],
  {
    now = Date.now(),
    stuckMs = STUCK_AFTER_MS,
    cycleWindowMs = CYCLE_WINDOW_MS,
    throughputWindowMs = THROUGHPUT_WINDOW_MS,
    stageOrder = [],
  }: { now?: number; stuckMs?: number; cycleWindowMs?: number; throughputWindowMs?: number; stageOrder?: readonly { id: string; name: string }[] } = {},
): FactoryStats<T> {
  let open = 0;
  let done = 0;
  let previous = 0;
  const durations = new Map<string, { name: string; values: number[] }>();
  for (const stage of stageOrder) durations.set(stage.id, { name: stage.name, values: [] });
  const leads: number[] = [];
  const stuck: StuckTask<T>[] = [];
  for (const task of tasks) {
    if (task.kind === "epic" || task.status === "archived") continue;
    const finished = doneAt(task);
    if (finished === null) open++;
    else if (now - finished <= throughputWindowMs) done++;
    else if (now - finished <= 2 * throughputWindowMs) previous++;
    for (const visit of task.stageHistory ?? []) {
      if (!visit.exitedAt || now - visit.exitedAt > cycleWindowMs || visit.exitedAt < visit.enteredAt) continue;
      const slot = durations.get(visit.stageId) ?? { name: visit.name, values: [] };
      slot.values.push(visit.exitedAt - visit.enteredAt);
      durations.set(visit.stageId, slot);
    }
    const first = task.stageHistory?.[0]?.enteredAt;
    if (finished !== null && first && now - finished <= cycleWindowMs && finished >= first) leads.push(finished - first);
    const isStuck = stuckOf(task, { now, stuckMs });
    if (isStuck) stuck.push(isStuck);
  }
  const stages: StageCycle[] = [];
  for (const [stageId, { name, values }] of durations) {
    if (!values.length) continue;
    stages.push({ stageId, name, visits: values.length, medianMs: median(values), averageMs: Math.round(values.reduce((a, b) => a + b, 0) / values.length) });
  }
  const rank: Record<StuckReason, number> = { blocked: 0, gate: 1, idle: 2 };
  stuck.sort((a, b) => rank[a.reason] - rank[b.reason] || b.forMs - a.forMs);
  return { open, throughput: { done, previous, windowMs: throughputWindowMs }, stages, leadMedianMs: leads.length ? median(leads) : null, stuck };
}

/** A stuck task's reason in words. */
export function stuckLabel(item: { reason: StuckReason; forMs: number; stageName?: string }): string {
  const span = shortSpan(item.forMs);
  if (item.reason === "blocked") return "Blocked" + (item.stageName ? " in " + item.stageName : "");
  if (item.reason === "gate") return "Waiting at " + (item.stageName ? item.stageName + "'s" : "its") + " gate for " + span;
  return (item.stageName ? "In " + item.stageName : "Not moved") + " for " + span;
}

/** Throughput as a phrase, with its change: "5 done this week, 2 more than last". */
export function throughputLabel(t: { done: number; previous: number; windowMs: number }): string {
  const days = Math.round(t.windowMs / 86_400_000);
  const span = days === 7 ? "this week" : "in " + days + " days";
  const delta = t.done - t.previous;
  const change = !t.previous && !t.done ? "" : delta === 0 ? ", same as before" : delta > 0 ? ", " + delta + " more than before" : ", " + -delta + " fewer than before";
  return t.done + " done " + span + change;
}

/** A duration as a short phrase: "4 min", "3 h", "2 d". */
export function shortSpan(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return Math.max(1, min) + " min";
  const h = Math.round(min / 60);
  if (h < 48) return h + " h";
  return Math.round(h / 24) + " d";
}

// ---------------------------------------------------------------- swimlanes

export type SwimlaneMode = "none" | "epic" | "assignee" | "priority";
export const SWIMLANE_MODES: { id: SwimlaneMode; label: string }[] = [
  { id: "none", label: "None" },
  { id: "epic", label: "By epic" },
  { id: "assignee", label: "By assignee" },
  { id: "priority", label: "By priority" },
];
export const isSwimlaneMode = (value: unknown): value is SwimlaneMode => SWIMLANE_MODES.some((m) => m.id === value);

export type Swimlane<T> = { key: string; label: string; tasks: T[] };
const PRIORITIES = ["urgent", "high", "normal", "low"] as const;
const PRIORITY_WORDS: Record<(typeof PRIORITIES)[number], string> = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
/** The swimlane key of "no epic" and "unassigned". */
export const NO_LANE = "__none";

function assigneeOf(task: FactoryTask): FactoryActor | null {
  if (task.kind === "epic") return null;
  if (task.assignee) return task.assignee;
  return task.botId ? { kind: "bot", id: task.botId } : null;
}

/**
 * The Board's swimlanes: rows that cut across every lane. By epic (by title, then "No epic"), by assignee (by name,
 * then "Unassigned"), or by priority (Urgent to Low). Only rows with a task show. `none` is one row with every task.
 */
export function swimlanesOf<T extends FactoryTask>(
  tasks: readonly T[],
  mode: SwimlaneMode,
  { epicTitle = () => undefined, actorName = (a) => a.id }: { epicTitle?: (id: string) => string | undefined; actorName?: (actor: FactoryActor) => string } = {},
): Swimlane<T>[] {
  if (mode === "none") return [{ key: "all", label: "All tasks", tasks: [...tasks] }];
  const rows = new Map<string, Swimlane<T>>();
  const add = (key: string, label: string, task: T) => {
    const row = rows.get(key) ?? { key, label, tasks: [] };
    row.tasks.push(task);
    rows.set(key, row);
  };
  for (const task of tasks) {
    if (mode === "priority") add(task.priority ?? "normal", PRIORITY_WORDS[task.priority ?? "normal"], task);
    else if (mode === "epic") {
      const title = task.parentId ? epicTitle(task.parentId) : undefined;
      if (task.parentId && title) add(task.parentId, title, task);
      else add(NO_LANE, "No epic", task);
    } else {
      const actor = assigneeOf(task);
      if (actor) add(actor.kind + ":" + actor.id, actorName(actor), task);
      else add(NO_LANE, "Unassigned", task);
    }
  }
  const list = [...rows.values()];
  if (mode === "priority") return list.sort((a, b) => PRIORITIES.indexOf(a.key as never) - PRIORITIES.indexOf(b.key as never));
  return list.sort((a, b) => (a.key === NO_LANE ? 1 : 0) - (b.key === NO_LANE ? 1 : 0) || a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}

/**
 * What a card dropped into another swimlane changes besides its lane: its priority, its assignee, or its epic.
 * Null when the row says nothing to change (the same row, or `none`).
 */
export function swimlanePatch(mode: SwimlaneMode, key: string): { priority: "low" | "normal" | "high" | "urgent" } | { assignee: FactoryActor | null } | { parentId: string | null } | null {
  if (mode === "priority") return (PRIORITIES as readonly string[]).includes(key) ? { priority: key as (typeof PRIORITIES)[number] } : null;
  if (mode === "epic") return { parentId: key === NO_LANE ? null : key };
  if (mode === "assignee") {
    if (key === NO_LANE) return { assignee: null };
    const at = key.indexOf(":");
    const kind = key.slice(0, at);
    return kind === "bot" || kind === "person" || kind === "external" ? { assignee: { kind, id: key.slice(at + 1) } } : null;
  }
  return null;
}

/** Whether a dropped task is already in a swimlane (so only its lane changes). */
export function inSwimlane(task: FactoryTask, mode: SwimlaneMode, key: string): boolean {
  if (mode === "none") return true;
  if (mode === "priority") return (task.priority ?? "normal") === key;
  if (mode === "epic") return (task.parentId ?? NO_LANE) === key || (key === NO_LANE && !task.parentId);
  const actor = assigneeOf(task);
  return actor ? actor.kind + ":" + actor.id === key : key === NO_LANE;
}

// ---------------------------------------------------------------- saved filters

/** "me" is whoever is looking: the owner, or the team member on this device. */
export type FilterActor = "me" | "none" | `bot:${string}` | `person:${string}`;
export type TaskFilter = {
  project?: string;
  epic?: string;
  assignee?: FilterActor;
  reviewer?: FilterActor;
  /** Statuses (later, ready, working, review, blocked, done) or pipeline stage ids. Any one matches. */
  stages?: string[];
  priorities?: ("low" | "normal" | "high" | "urgent")[];
  stuck?: boolean;
  blocked?: boolean;
};
export type SavedTaskFilter = { id: string; name: string; filter: TaskFilter; builtin?: boolean };

export const BUILTIN_TASK_FILTERS: SavedTaskFilter[] = [
  { id: "builtin:mine", name: "Assigned to me", builtin: true, filter: { assignee: "me" } },
  { id: "builtin:review", name: "Waiting on review", builtin: true, filter: { stages: ["review"] } },
  { id: "builtin:stuck", name: "Stuck", builtin: true, filter: { stuck: true } },
  { id: "builtin:unassigned", name: "Unassigned", builtin: true, filter: { assignee: "none" } },
  { id: "builtin:urgent", name: "High and urgent", builtin: true, filter: { priorities: ["high", "urgent"] } },
];

const STATUSES = ["later", "ready", "working", "review", "blocked", "done"];
const actorOk = (value: unknown): value is FilterActor => value === "me" || value === "none" || (typeof value === "string" && /^(bot|person):[^\s]{1,120}$/.test(value));
const idOk = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 160;

/** A filter with only the fields it may have, each checked; anything else is dropped. */
export function cleanTaskFilter(raw: unknown): TaskFilter {
  const f = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: TaskFilter = {};
  if (idOk(f.project)) out.project = f.project;
  if (idOk(f.epic)) out.epic = f.epic;
  if (actorOk(f.assignee)) out.assignee = f.assignee;
  if (actorOk(f.reviewer)) out.reviewer = f.reviewer;
  if (Array.isArray(f.stages)) {
    const stages = [...new Set(f.stages.filter(idOk))].slice(0, 16);
    if (stages.length) out.stages = stages;
  }
  if (Array.isArray(f.priorities)) {
    const priorities = [...new Set(f.priorities.filter((p): p is "low" | "normal" | "high" | "urgent" => (PRIORITIES as readonly unknown[]).includes(p)))];
    if (priorities.length) out.priorities = priorities;
  }
  if (f.stuck === true) out.stuck = true;
  if (f.blocked === true) out.blocked = true;
  return out;
}

/** The person's saved filters, checked: at most MAX_SAVED_FILTERS, names trimmed, ids unique, built-in ids refused. */
export function cleanSavedFilters(raw: unknown): SavedTaskFilter[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SavedTaskFilter[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { id, name, filter } = item as Record<string, unknown>;
    if (!idOk(id) || id.startsWith("builtin:") || seen.has(id)) continue;
    const label = typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, MAX_FILTER_NAME) : "";
    if (!label) continue;
    seen.add(id);
    out.push({ id, name: label, filter: cleanTaskFilter(filter) });
    if (out.length >= MAX_SAVED_FILTERS) break;
  }
  return out;
}

/** The built-in presets, then the person's own. */
export const allFilters = (saved: readonly SavedTaskFilter[] | undefined): SavedTaskFilter[] => [...BUILTIN_TASK_FILTERS, ...cleanSavedFilters(saved ?? [])];

/** Two filters are the same when they hold the same conditions. */
export function sameFilter(a: TaskFilter, b: TaskFilter): boolean {
  const norm = (f: TaskFilter) => JSON.stringify(Object.entries(cleanTaskFilter(f)).sort(([x], [y]) => x.localeCompare(y)));
  return norm(a) === norm(b);
}

/**
 * A preset applied over the filter in force: it keeps the project and epic in view unless it names its own, so
 * "Stuck" inside a project shows that project's stuck tasks.
 */
export function withPreset(current: TaskFilter, preset: TaskFilter): TaskFilter {
  const clean = cleanTaskFilter(preset);
  return cleanTaskFilter({
    ...(current.project && !clean.project && { project: current.project }),
    ...(current.epic && !clean.epic && { epic: current.epic }),
    ...clean,
  });
}
/** Whether a preset is the one in force (over the project and epic in view, as withPreset applies it). */
export const presetActive = (current: TaskFilter, preset: TaskFilter): boolean => sameFilter(withPreset(current, preset), current);
/** The filter in force with only its project and epic: what All shows. */
export const scopeOf = (current: TaskFilter): TaskFilter => cleanTaskFilter({ project: current.project, epic: current.epic });

/** Whether a filter has anything in it. */
export const isEmptyFilter = (f: TaskFilter | null | undefined): boolean => !f || Object.keys(cleanTaskFilter(f)).length === 0;

export type FilterContext = {
  /** "owner" or the member id of whoever is looking. */
  me: string;
  now?: number;
  stuckMs?: number;
  /** A task's reviewers as the app works them out (legacy fields included). */
  reviewersOf?: (task: FactoryTask) => FactoryActor[];
};

const actorMatches = (actor: FactoryActor | null, want: FilterActor, me: string): boolean => {
  if (want === "none") return !actor;
  if (!actor) return false;
  if (want === "me") return actor.kind === "person" && (actor.id === me || (me === "owner" && actor.id === "person"));
  return actor.kind + ":" + actor.id === want;
};

/** A task's reviewers with no epic or project in view (the same as taskViews.effectiveReviewers and link/task-roles.mjs). */
function reviewersOf(task: FactoryTask): FactoryActor[] {
  if (Array.isArray(task.reviewers)) return task.reviewers;
  if (task.review === "auto") return [];
  if (task.reviewerBotId) return [{ kind: "bot", id: task.reviewerBotId }];
  if (task.review === "bot") {
    const orch = task.orchestrator ?? (task.orchestratorBotId ? { kind: "bot" as const, id: task.orchestratorBotId } : null);
    if (orch) return [orch];
  }
  if (task.review === "creator" && task.createdBy && task.createdBy !== "person" && task.createdBy !== "owner") return [{ kind: "bot", id: task.createdBy }];
  if (task.review === "person" || !task.review) {
    const p = task.createdByPerson ?? (task.createdBy?.startsWith("m_") ? task.createdBy : "owner");
    return [{ kind: "person", id: p === "person" ? "owner" : p }];
  }
  return [];
}

/** Whether a task passes a filter. Every field that is set must hold. */
export function matchesTaskFilter(task: FactoryTask, filter: TaskFilter, ctx: FilterContext): boolean {
  if (task.kind === "epic") return false;
  if (filter.project && (filter.project === NO_LANE ? !!task.projectId : task.projectId !== filter.project)) return false;
  if (filter.epic && (filter.epic === NO_LANE ? !!task.parentId : task.parentId !== filter.epic)) return false;
  if (filter.assignee && !actorMatches(assigneeOf(task), filter.assignee, ctx.me)) return false;
  if (filter.reviewer) {
    const reviewers = ctx.reviewersOf ? ctx.reviewersOf(task) : reviewersOf(task);
    const ok = filter.reviewer === "none" ? !reviewers.length : reviewers.some((r) => actorMatches(r, filter.reviewer!, ctx.me)) || (filter.reviewer === "me" && !!task.gate?.waitingOn?.some((a) => actorMatches(a, "me", ctx.me)));
    if (!ok) return false;
  }
  if (filter.stages?.length && !filter.stages.some((s) => (STATUSES.includes(s) ? task.status === s : task.stageId === s))) return false;
  if (filter.priorities?.length && !filter.priorities.includes(task.priority ?? "normal")) return false;
  if (filter.blocked && task.status !== "blocked") return false;
  if (filter.stuck && !stuckOf(task, { now: ctx.now, stuckMs: ctx.stuckMs })) return false;
  return true;
}

/** A saved filter's contents in words, for its tooltip and the CLI. */
export function describeFilter(
  filter: TaskFilter,
  { projectName = (id) => id, epicTitle = (id) => id, actorName = (a) => a }: { projectName?: (id: string) => string; epicTitle?: (id: string) => string; actorName?: (a: FilterActor) => string } = {},
): string {
  const parts: string[] = [];
  const who = (a: FilterActor) => (a === "me" ? "me" : a === "none" ? "nobody" : actorName(a));
  if (filter.project) parts.push(filter.project === NO_LANE ? "no project" : "project " + projectName(filter.project));
  if (filter.epic) parts.push(filter.epic === NO_LANE ? "no epic" : "epic " + epicTitle(filter.epic));
  if (filter.assignee) parts.push("assigned to " + who(filter.assignee));
  if (filter.reviewer) parts.push("reviewed by " + who(filter.reviewer));
  if (filter.stages?.length) parts.push("in " + filter.stages.join(" or "));
  if (filter.priorities?.length) parts.push(filter.priorities.join(" or ") + " priority");
  if (filter.blocked) parts.push("blocked");
  if (filter.stuck) parts.push("stuck");
  return parts.length ? parts.join(", ") : "every task";
}

/** A new saved filter's id. */
export const newFilterId = (now = Date.now(), rand = Math.random()): string => "tf_" + now.toString(36) + Math.floor(rand * 1e6).toString(36);

/** The saved list with one filter added (a filter of the same name is replaced), renamed or removed. */
export function saveFilter(list: readonly SavedTaskFilter[], name: string, filter: TaskFilter, id = newFilterId()): SavedTaskFilter[] {
  const label = name.replace(/\s+/g, " ").trim().slice(0, MAX_FILTER_NAME);
  if (!label) return [...list];
  const same = list.find((f) => f.name.toLowerCase() === label.toLowerCase());
  const entry = { id: same?.id ?? id, name: label, filter: cleanTaskFilter(filter) };
  return cleanSavedFilters(same ? list.map((f) => (f.id === same.id ? entry : f)) : [...list, entry]);
}
export const renameFilter = (list: readonly SavedTaskFilter[], id: string, name: string): SavedTaskFilter[] => {
  const label = name.replace(/\s+/g, " ").trim().slice(0, MAX_FILTER_NAME);
  return label ? cleanSavedFilters(list.map((f) => (f.id === id ? { ...f, name: label } : f))) : [...list];
};
export const removeFilter = (list: readonly SavedTaskFilter[], id: string): SavedTaskFilter[] => list.filter((f) => f.id !== id);
