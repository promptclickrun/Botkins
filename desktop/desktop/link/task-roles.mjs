// Shared task Actor roles, review-decision evaluation, and view helpers.
// Platform-neutral: used by desktop, mobile, and link-host (mirrored via link:sync).

export const TASK_ROLES_CAPABILITY = "task-roles-v1";
export const TASK_INTERJECT_CAPABILITY = "task-interject-v1";
export const TASK_UPDATE_KINDS = ["update", "correction", "details", "priority", "title", "attachments", "target_date", "reviewers", "gate", "send_back"];
export const MAX_TASK_UPDATE_CHARS = 4000;
export const ACTOR_KINDS = ["bot", "person", "external"];
export const REVIEW_RULES = ["all", "any"];

/**
 * Normalizes an Actor (`{ kind: "bot" | "person" | "external", id: string }`) or null.
 * Returns null for empty / invalid values when `strict` is false; throws when `strict` is true.
 */
export function normalizeActor(value, { strict = false, label = "actor" } = {}) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    if (strict) throw new Error(`Invalid ${label}: expected { kind, id }.`);
    return null;
  }
  const kind = value.kind === "bot" || value.kind === "person" || value.kind === "external" ? value.kind : null;
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!kind || !id || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id)) {
    if (strict) throw new Error(`Invalid ${label}: expected kind ("bot", "person", or "external") and non-empty id.`);
    return null;
  }
  return { kind, id: kind === "person" && (id === "person" || id === "me") ? "owner" : id };
}

/** Stable map key for an Actor (used as keys in `reviewDecisions`). */
export function actorKey(actor) {
  const norm = normalizeActor(actor);
  return norm ? `${norm.kind}:${norm.id}` : "";
}

export function sameActor(a, b) {
  const na = normalizeActor(a);
  const nb = normalizeActor(b);
  if (!na || !nb) return !na && !nb;
  return na.kind === nb.kind && na.id === nb.id;
}

/** Deduplicates a list of Actors preserving order. */
export function normalizeActorList(list, { strict = false, max = 20, label = "reviewers" } = {}) {
  if (list === undefined) return undefined;
  if (list === null) return [];
  if (!Array.isArray(list)) {
    if (strict) throw new Error(`Invalid ${label}: expected a list of actors.`);
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const actor = normalizeActor(item, { strict, label });
    if (!actor) continue;
    const key = actorKey(actor);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(actor);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Default person id for a task/epic/project when a human role has no explicit person picked:
 * whoever created/set up the task, epic, or project (falls back to "owner").
 */
export function defaultPersonId(task, { epic = null, project = null } = {}) {
  const isPersonId = (id) => typeof id === "string" && id.trim() && (id === "owner" || id === "person" || id.startsWith("m_"));
  for (const candidate of [task?.createdByPerson, task?.createdBy, epic?.createdByPerson, epic?.createdBy, project?.createdBy]) {
    if (isPersonId(candidate)) return candidate === "person" ? "owner" : candidate;
  }
  return "owner";
}

/**
 * Effective assignee Actor on a task (reading new `assignee` first, falling back to legacy `botId`).
 */
export function taskAssignee(task) {
  if (!task || task.kind === "epic") return null;
  const direct = normalizeActor(task.assignee);
  if (direct) return direct;
  if (typeof task.botId === "string" && task.botId) return { kind: "bot", id: task.botId };
  return null;
}

/**
 * Effective orchestrator Actor on a task (reading `orchestrator` first, falling back to legacy `orchestratorBotId`).
 */
export function taskOrchestrator(task) {
  if (!task) return null;
  const direct = normalizeActor(task.orchestrator);
  if (direct) return direct;
  if (typeof task.orchestratorBotId === "string" && task.orchestratorBotId) return { kind: "bot", id: task.orchestratorBotId };
  return null;
}

/**
 * Effective reviewers list on a task (reading `reviewers` first, else synthesizing from legacy fields).
 * Note: returns [] when review mode is "auto" and no explicit reviewers are set.
 */
export function taskReviewers(task, { epic = null, project = null, isBot = null } = {}) {
  if (!task) return [];
  if (Array.isArray(task.reviewers)) {
    return normalizeActorList(task.reviewers) ?? [];
  }
  if (task.review === "auto") return [];
  if (typeof task.reviewerBotId === "string" && task.reviewerBotId) {
    return [{ kind: "bot", id: task.reviewerBotId }];
  }
  if (task.review === "bot") {
    const orch = taskOrchestrator(task) ?? (epic ? taskOrchestrator(epic) : null);
    if (orch) return [orch];
  }
  if (task.review === "creator") {
    const creator = task.createdBy;
    if (creator && creator !== "person" && creator !== "owner") {
      if (!isBot || isBot(creator)) return [{ kind: "bot", id: creator }];
    }
  }
  if (task.review === "person" || !task.review) {
    return [{ kind: "person", id: defaultPersonId(task, { epic, project }) }];
  }
  return [];
}

/** Effective reviewRule on a task: "all" (default) or "any". */
export function taskReviewRule(task) {
  return task?.reviewRule === "any" ? "any" : "all";
}

/**
 * Evaluates current review decisions against `reviewers` and `reviewRule`.
 * Returns:
 * - `outcome`: "approved" | "changes_requested" | "pending"
 * - `pending`: Actor[] reviewers who haven't approved yet
 * - `approved`: Actor[] reviewers who approved
 * - `rejected`: Actor[] reviewers who requested changes
 */
export function evaluateReviewState(task, opts = {}) {
  const reviewers = taskReviewers(task, opts);
  const rule = taskReviewRule(task);
  const decisions = task?.reviewDecisions && typeof task.reviewDecisions === "object" ? task.reviewDecisions : {};
  const approved = [];
  const rejected = [];
  const pending = [];
  for (const reviewer of reviewers) {
    const key = actorKey(reviewer);
    const entry = decisions[key];
    if (entry?.decision === "approved") approved.push(reviewer);
    else if (entry?.decision === "changes_requested") rejected.push(reviewer);
    else pending.push(reviewer);
  }
  let outcome = "pending";
  if (rejected.length > 0) outcome = "changes_requested";
  else if (reviewers.length === 0) outcome = "approved";
  else if (rule === "any" && approved.length > 0) outcome = "approved";
  else if (rule === "all" && approved.length === reviewers.length) outcome = "approved";
  return { outcome, rule, reviewers, approved, rejected, pending };
}

/** Whether `personId` (e.g. "owner" or member id "m_...") is currently assigned to this task. */
export function isAssignedToPerson(task, personId) {
  if (!task || !personId || task.kind === "epic") return false;
  const assignee = taskAssignee(task);
  return Boolean(assignee && assignee.kind === "person" && assignee.id === personId);
}

/** Whether `personId` is listed as a reviewer on this task. */
export function isReviewerPerson(task, personId, opts = {}) {
  if (!task || !personId) return false;
  return taskReviewers(task, opts).some((actor) => actor.kind === "person" && actor.id === personId);
}

/** Whether `personId` is listed as the orchestrator of this task. */
export function isOrchestratorPerson(task, personId) {
  if (!task || !personId) return false;
  const orch = taskOrchestrator(task);
  return Boolean(orch && orch.kind === "person" && orch.id === personId);
}

/** Whether a team member `memberId` has a direct role on `task` (creator, assignee, reviewer, or orchestrator). */
export function memberCanAccessTask(task, memberId, opts = {}) {
  if (!task || !memberId || memberId === "owner") return Boolean(memberId === "owner");
  return (!task.teamProposal && task.createdBy === memberId) || task.createdByPerson === memberId || isAssignedToPerson(task, memberId) || isReviewerPerson(task, memberId, opts) || isOrchestratorPerson(task, memberId) ||
    // A task pipeline's gate that waits on this member ("task-pipelines-v1").
    (Array.isArray(task.gate?.waitingOn) && task.gate.waitingOn.some((a) => a?.kind === "person" && a.id === memberId));
}

/** Whether a team member `memberId` may interject on `task` (owner, creator, orchestrator, or reviewer only). */
export function memberCanInterjectTask(task, memberId, opts = {}) {
  if (!task || !memberId) return false;
  if (memberId === "owner") return true;
  if ((!task.teamProposal && task.createdBy === memberId) || task.createdByPerson === memberId) return true;
  if (isOrchestratorPerson(task, memberId)) return true;
  if (opts.epic && (opts.epic.createdBy === memberId || opts.epic.createdByPerson === memberId || isOrchestratorPerson(opts.epic, memberId))) return true;
  if (isReviewerPerson(task, memberId, opts)) return true;
  if (Array.isArray(task.reviewers) && task.reviewers.some((r) => r?.kind === "person" && r.id === memberId)) return true;
  return false;
}

/**
 * Whether `task` currently needs attention from `personId` ("owner" or member id):
 * - Task is blocked (and either person is owner, assignee, orchestrator, or reviewer)
 * - Task is in review and `personId` is a pending human reviewer (or owner on a legacy human-review task)
 * - Task is assigned directly to `personId` and is in ready/working/later? (Inbox surfaces ready/working/review/blocked human-assigned tasks; excludes done/archived)
 */
export function taskNeedsSpecificPerson(task, personId = "owner", opts = {}) {
  if (!task || task.kind === "epic" || task.status === "archived" || task.status === "done") return false;
  if (task.status === "blocked") {
    if (personId === "owner") return true;
    return memberCanAccessTask(task, personId, opts);
  }
  if (task.status === "review") {
    // A task pipeline's gate names whom it waits on ("task-pipelines-v1"): an approval, a review, a Bring in.
    if (Array.isArray(task.gate?.waitingOn)) {
      if (!task.gate.waitingOn.some((a) => a?.kind === "person" && a.id === personId)) return false;
      return !task.gate.kind.startsWith("reviewers") || !task.reviewDecisions?.["person:" + personId];
    }
    const state = evaluateReviewState(task, opts);
    const hasPendingPerson = state.pending.some((r) => r.kind === "person" && r.id === personId);
    if (hasPendingPerson) return true;
    // Legacy compatibility: review task with no bot reviewer and no explicit reviewers needs owner.
    if (personId === "owner" && !task.reviewerBotId && state.reviewers.length === 0 && task.review !== "auto") return true;
    return false;
  }
  if (isAssignedToPerson(task, personId) && (task.status === "ready" || task.status === "working")) {
    return true;
  }
  return false;
}

/**
 * Short display key for a task (e.g. "T-4A2F" or "E-9B1C"), deterministic from its id.
 */
export function taskShortKey(task) {
  const prefix = task?.kind === "epic" ? "E" : "T";
  const clean = String(task?.id ?? "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 4).toUpperCase();
  return `${prefix}-${clean || "0000"}`;
}
