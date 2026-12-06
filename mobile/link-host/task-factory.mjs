// Factory polish on the computer ("task-factory-v1"): pipeline throughput and stuck tasks, the person's saved task
// filters (a synced setting, `settings.taskFilters`), and whom a task newly waits on (for the Inbox push).
// The window and the phone show the same rules from desktop/src/shared/taskFactory.ts; desktop/test/factory-polish.test.mjs
// keeps the two the same. No Node-only imports: the phone's tests import this too.

import { taskAssignee, taskNeedsSpecificPerson, taskReviewers } from "./task-roles.mjs";

export const TASK_FACTORY_CAPABILITY = "task-factory-v1";
export const STUCK_AFTER_MS = 24 * 3_600_000;
export const CYCLE_WINDOW_MS = 30 * 86_400_000;
export const THROUGHPUT_WINDOW_MS = 7 * 86_400_000;
export const MAX_SAVED_FILTERS = 24;
export const MAX_FILTER_NAME = 40;
export const NO_LANE = "__none";

const PRIORITIES = ["urgent", "high", "normal", "low"];
const STATUSES = ["later", "ready", "working", "review", "blocked", "done"];

export const BUILTIN_TASK_FILTERS = Object.freeze([
  { id: "builtin:mine", name: "Assigned to me", builtin: true, filter: { assignee: "me" } },
  { id: "builtin:review", name: "Waiting on review", builtin: true, filter: { stages: ["review"] } },
  { id: "builtin:stuck", name: "Stuck", builtin: true, filter: { stuck: true } },
  { id: "builtin:unassigned", name: "Unassigned", builtin: true, filter: { assignee: "none" } },
  { id: "builtin:urgent", name: "High and urgent", builtin: true, filter: { priorities: ["high", "urgent"] } },
]);

// ---------------------------------------------------------------- stats

const median = (values) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

export function doneAt(task) {
  if (task?.status !== "done") return null;
  const exits = (task.stageHistory ?? []).map((h) => h.exitedAt ?? 0).filter((n) => n > 0);
  return exits.length ? Math.max(...exits) : task.updatedAt;
}

export function currentVisit(task) {
  const history = task?.stageHistory ?? [];
  for (let i = history.length - 1; i >= 0; i--) if (!history[i].exitedAt) return history[i];
  return null;
}

/** Whether a task is stuck: blocked, at a gate past `stuckMs`, or in one stage past `stuckMs`. */
export function stuckOf(task, { now = Date.now(), stuckMs = STUCK_AFTER_MS } = {}) {
  if (!task || task.kind === "epic" || task.status === "done" || task.status === "archived" || task.status === "later") return null;
  const visit = currentVisit(task);
  const since = visit?.enteredAt ?? task.updatedAt;
  const stage = visit ? { stageName: visit.name } : {};
  if (task.status === "blocked") return { task, reason: "blocked", forMs: Math.max(0, now - task.updatedAt), ...stage };
  if (task.gate && now - task.gate.since >= stuckMs) return { task, reason: "gate", forMs: now - task.gate.since, ...stage };
  if (task.status === "ready" && !visit) return null;
  if (now - since >= stuckMs) return { task, reason: "idle", forMs: now - since, ...stage };
  return null;
}

/** Throughput, cycle time per stage, lead time and stuck tasks over `tasks`. */
export function factoryStats(tasks, { now = Date.now(), stuckMs = STUCK_AFTER_MS, cycleWindowMs = CYCLE_WINDOW_MS, throughputWindowMs = THROUGHPUT_WINDOW_MS, stageOrder = [] } = {}) {
  let open = 0;
  let done = 0;
  let previous = 0;
  const durations = new Map();
  for (const stage of stageOrder) durations.set(stage.id, { name: stage.name, values: [] });
  const leads = [];
  const stuck = [];
  for (const task of tasks ?? []) {
    if (!task || task.kind === "epic" || task.status === "archived") continue;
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
  const stages = [];
  for (const [stageId, { name, values }] of durations) {
    if (!values.length) continue;
    stages.push({ stageId, name, visits: values.length, medianMs: median(values), averageMs: Math.round(values.reduce((a, b) => a + b, 0) / values.length) });
  }
  const rank = { blocked: 0, gate: 1, idle: 2 };
  stuck.sort((a, b) => rank[a.reason] - rank[b.reason] || b.forMs - a.forMs);
  return { open, throughput: { done, previous, windowMs: throughputWindowMs }, stages, leadMedianMs: leads.length ? median(leads) : null, stuck };
}

// ---------------------------------------------------------------- saved filters

const actorOk = (value) => value === "me" || value === "none" || (typeof value === "string" && /^(bot|person):[^\s]{1,120}$/.test(value));
const idOk = (value) => typeof value === "string" && value.length > 0 && value.length <= 160;

export function cleanTaskFilter(raw) {
  const f = raw && typeof raw === "object" ? raw : {};
  const out = {};
  if (idOk(f.project)) out.project = f.project;
  if (idOk(f.epic)) out.epic = f.epic;
  if (actorOk(f.assignee)) out.assignee = f.assignee;
  if (actorOk(f.reviewer)) out.reviewer = f.reviewer;
  if (Array.isArray(f.stages)) {
    const stages = [...new Set(f.stages.filter(idOk))].slice(0, 16);
    if (stages.length) out.stages = stages;
  }
  if (Array.isArray(f.priorities)) {
    const priorities = [...new Set(f.priorities.filter((p) => PRIORITIES.includes(p)))];
    if (priorities.length) out.priorities = priorities;
  }
  if (f.stuck === true) out.stuck = true;
  if (f.blocked === true) out.blocked = true;
  return out;
}

/** The saved filters as read from anywhere: never throws, drops what isn't a filter. */
export function cleanSavedFilters(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { id, name, filter } = item;
    if (!idOk(id) || id.startsWith("builtin:") || seen.has(id)) continue;
    const label = typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, MAX_FILTER_NAME) : "";
    if (!label) continue;
    seen.add(id);
    out.push({ id, name: label, filter: cleanTaskFilter(filter) });
    if (out.length >= MAX_SAVED_FILTERS) break;
  }
  return out;
}

/**
 * Validates the person's saved task filters (`settings.taskFilters`, synced like the Threads chip order):
 * a list of { id, name, filter }. Throws on a value that is not a list or is too long; drops bad entries.
 */
export function taskFiltersField(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_SAVED_FILTERS * 2) throw new Error("Invalid saved task filters");
  if (JSON.stringify(value).length > 64_000) throw new Error("Saved task filters are too large");
  return cleanSavedFilters(value);
}

const assigneeOf = (task) => taskAssignee(task);
const actorMatches = (actor, want, me) => {
  if (want === "none") return !actor;
  if (!actor) return false;
  if (want === "me") return actor.kind === "person" && (actor.id === me || (me === "owner" && actor.id === "person"));
  return actor.kind + ":" + actor.id === want;
};

/** Whether a task passes a filter (the same rules as the window's matchesTaskFilter). */
export function matchesTaskFilter(task, filter, { me = "owner", now = Date.now(), stuckMs = STUCK_AFTER_MS, reviewersOf = (t) => taskReviewers(t) } = {}) {
  if (!task || task.kind === "epic") return false;
  if (filter.project && (filter.project === NO_LANE ? !!task.projectId : task.projectId !== filter.project)) return false;
  if (filter.epic && (filter.epic === NO_LANE ? !!task.parentId : task.parentId !== filter.epic)) return false;
  if (filter.assignee && !actorMatches(assigneeOf(task), filter.assignee, me)) return false;
  if (filter.reviewer) {
    const reviewers = reviewersOf(task);
    const ok = filter.reviewer === "none" ? !reviewers.length : reviewers.some((r) => actorMatches(r, filter.reviewer, me)) || (filter.reviewer === "me" && !!task.gate?.waitingOn?.some((a) => actorMatches(a, "me", me)));
    if (!ok) return false;
  }
  if (filter.stages?.length && !filter.stages.some((s) => (STATUSES.includes(s) ? task.status === s : task.stageId === s))) return false;
  if (filter.priorities?.length && !filter.priorities.includes(task.priority ?? "normal")) return false;
  if (filter.blocked && task.status !== "blocked") return false;
  if (filter.stuck && !stuckOf(task, { now, stuckMs })) return false;
  return true;
}

// ---------------------------------------------------------------- whom a task waits on

/** Why a task waits on a person, in words for a notification. Null when it doesn't. */
export function waitReason(task, personId, opts = {}) {
  if (!taskNeedsSpecificPerson(task, personId, opts)) return null;
  if (task.status === "blocked") return "blocked";
  if (task.status === "review") {
    if (task.gate?.reason === "bring_in") return "bring_in";
    if (task.gate?.kind === "person_approval" || task.gate?.reason === "setup") return "approval";
    if (task.gate?.reason === "work") return "assigned";
    return "review";
  }
  return "assigned";
}

/**
 * The people each task newly waits on since the last look, as { key, taskId, person, reason }. A key is
 * the task, the person, the reason and the stage, so the same wait is told once and a new one (sent back,
 * the next gate) is told again. `people` is every person who may be told: "owner" and the member ids.
 */
export function inboxWaits(tasks, people, opts = {}) {
  const out = [];
  for (const task of tasks ?? []) {
    if (!task || task.kind === "epic" || task.status === "done" || task.status === "archived") continue;
    for (const person of people) {
      const reason = waitReason(task, person, opts.optsFor ? opts.optsFor(task) : {});
      if (!reason) continue;
      // The owner is told of blocked tasks by the turn's own failure alert; a member only of their own.
      if (reason === "blocked" && person === "owner") continue;
      out.push({ key: [task.id, person, reason, task.stageId ?? task.status, task.gate?.since ?? ""].join(" "), taskId: task.id, person, reason });
    }
  }
  return out;
}

const REASON_TITLE = {
  review: "Ready for your review",
  approval: "Waiting for your approval",
  bring_in: "Ready to bring in",
  assigned: "Assigned to you",
  blocked: "Blocked",
};
/** A task wait's notification title. */
export const waitTitle = (reason) => REASON_TITLE[reason] ?? "A task needs you";
