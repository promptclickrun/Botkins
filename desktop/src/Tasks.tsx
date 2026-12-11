import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitPullRequest,
  Inbox as InboxIcon,
  Kanban,
  Layers,
  List as ListIcon,
  MessageCircle,
  Paperclip,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  User,
  X,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import type { BotTask, Project, State, TaskActor, TaskPriority, TaskStatus } from "./types";
import { Folded, WorkBar, WorkNeeds, type WorkNav } from "./WorkBar";
import { ActorChip, TaskDrawer, type TaskDraft } from "./TaskDrawer";
import {
  actorDisplayName,
  actorKey,
  buildEpicRollups,
  buildTaskInbox,
  effectiveAssignee,
  effectiveOrchestrator,
  effectiveReviewers,
  extractPrUrl,
  PRIORITY_ORDER,
  reviewProgress,
  STATUS_ORDER,
  taskShortKey,
  type PersonOption,
  type TasksViewMode,
} from "./shared/taskViews";
import { boardPipelineId, canOfferEnableBypassAndRetry, findPipeline, gateBadge, pipelineLanes, stageChip } from "./shared/taskPipelines";
import { inSwimlane, matchesTaskFilter, NO_LANE, swimlanePatch, swimlanesOf, type TaskFilter } from "./shared/taskFactory";
import { SavedFiltersBar, SwimlanePicker, useSwimlanes } from "./TaskFactory";
import "./tasks.css";

const api = window.botkins;

const lanes: { status: TaskStatus; label: string; hint: string }[] = [
  { status: "later", label: "Later", hint: "Nothing put off" },
  { status: "ready", label: "Ready", hint: "Nothing waiting" },
  { status: "working", label: "Working", hint: "No bot is on a task" },
  { status: "review", label: "Review", hint: "Nothing in review" },
  { status: "done", label: "Done", hint: "Nothing done yet" },
];


const PRIORITIES: TaskPriority[] = ["low", "normal", "high", "urgent"];
const MOVABLE_STATUSES: TaskStatus[] = ["later", "ready", "review", "blocked", "done"];

export type TasksTarget = { taskId?: string; projectId?: string; view?: TasksViewMode; filter?: TaskFilter; n: number };

function encodeActor(actor: TaskActor | null | undefined): string {
  return actor ? `${actor.kind}:${actor.id}` : "";
}

function decodeActor(value: string): TaskActor | null {
  if (!value) return null;
  const idx = value.indexOf(":");
  if (idx <= 0) return null;
  const kind = value.slice(0, idx);
  const id = value.slice(idx + 1);
  if ((kind !== "bot" && kind !== "person") || !id) return null;
  return { kind, id };
}

function relativeTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d`;
  return new Date(ts).toLocaleDateString();
}

export default function TasksPage({
  state,
  target,
  openChat,
  work,
  fail,
}: {
  state: State;
  target?: TasksTarget;
  openChat: (id: string) => void;
  work: WorkNav;
  fail: (e: unknown) => void;
}) {
  const [view, setView] = useState<TasksViewMode>("board");
  const [editing, setEditing] = useState<BotTask | TaskDraft | null>(null);
  const [askChangesOnOpen, setAskChangesOnOpen] = useState(false);
  const [dragged, setDragged] = useState("");
  const [projectFilter, setProjectFilter] = useState<string>(""); // "" = all, "__none" = no project, else projectId
  const [epicFilter, setEpicFilter] = useState<string>("");
  // The conditions in force beyond project and epic ("task-factory-v1"): assignee, reviewer, stage, priority, stuck, blocked.
  const [conditions, setConditions] = useState<TaskFilter>({});
  const [swimlanes, setSwimlanes] = useSwimlanes();
  const [foldedLanes, setFoldedLanes] = useState<Record<string, boolean>>({});
  const [search, setSearch] = useState("");
  const [epicsStripOpen, setEpicsStripOpen] = useState(true);
  const [showDoneEpics, setShowDoneEpics] = useState(false);
  const [expandedEpicIds, setExpandedEpicIds] = useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmArchiveBulk, setConfirmArchiveBulk] = useState(false);

  const currentPersonId = state.team && "me" in state.team ? state.team.me.memberId : "owner";
  const people = useMemo<PersonOption[]>(() => {
    const raw = state.team?.people;
    if (Array.isArray(raw) && raw.length > 0) return raw;
    const members = state.team && "members" in state.team ? state.team.members : [];
    return [{ id: "owner", name: "You" }, ...members.map((m) => ({ id: m.id, name: m.name }))];
  }, [state.team]);

  const allActive = useMemo(() => (state.tasks ?? []).filter((t) => t.status !== "archived"), [state.tasks]);
  const epics = useMemo(() => allActive.filter((t) => t.kind === "epic"), [allActive]);
  const workerTasks = useMemo(() => allActive.filter((t) => t.kind !== "epic"), [allActive]);
  const projects = useMemo(
    () => [...(state.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    [state.projects],
  );
  const projectMap = useMemo(() => new Map<string, Project>(projects.map((p) => [p.id, p])), [projects]);
  const epicMap = useMemo(() => new Map<string, BotTask>(epics.map((e) => [e.id, e])), [epics]);
  const taskMap = useMemo(() => new Map<string, BotTask>(allActive.map((t) => [t.id, t])), [allActive]);

  const matchesProject = (t: BotTask) => {
    if (!projectFilter) return true;
    if (projectFilter === "__none") return !t.projectId;
    return t.projectId === projectFilter;
  };

  const visibleEpics = useMemo(() => epics.filter(matchesProject), [epics, projectFilter]);
  const openEpics = useMemo(() => visibleEpics.filter((e) => e.status !== "done"), [visibleEpics]);
  const doneEpics = useMemo(() => visibleEpics.filter((e) => e.status === "done"), [visibleEpics]);
  const shownEpics = useMemo(() => (showDoneEpics ? [...openEpics, ...doneEpics] : openEpics), [showDoneEpics, openEpics, doneEpics]);

  const queryLower = search.trim().toLowerCase();
  const visibleTasks = useMemo(
    () =>
      workerTasks.filter((t) => {
        if (!matchesProject(t)) return false;
        if (epicFilter && t.parentId !== epicFilter) return false;
        if (!matchesTaskFilter(t, conditions, { me: currentPersonId, reviewersOf: (x) => effectiveReviewers(x as BotTask, x.parentId ? epicMap.get(x.parentId) : undefined) })) return false;
        if (queryLower) {
          const hay = `${taskShortKey(t)} ${t.title} ${t.body ?? ""}`.toLowerCase();
          if (!hay.includes(queryLower)) return false;
        }
        return true;
      }),
    [workerTasks, projectFilter, epicFilter, conditions, currentPersonId, epicMap, queryLower],
  );

  const inboxItems = useMemo(
    () =>
      buildTaskInbox(
        workerTasks.filter(matchesProject),
        currentPersonId,
        state.requests ?? [],
        epicMap,
      ),
    [workerTasks, projectFilter, currentPersonId, state.requests, epicMap],
  );

  const epicRollups = useMemo(
    () => buildEpicRollups(allActive, shownEpics),
    [allActive, shownEpics],
  );

  useEffect(() => {
    if (!target?.n) return;
    if (target.projectId) {
      setProjectFilter(target.projectId);
      setEpicFilter("");
    }
    if (target.view) setView(target.view);
    if (target.filter) {
      const { project, epic, ...rest } = target.filter;
      if (project) setProjectFilter(project === NO_LANE ? "__none" : project);
      setEpicFilter(epic ?? "");
      setConditions(rest);
    }
    if (target.taskId) {
      const found = (state.tasks ?? []).find((t) => t.id === target.taskId);
      if (found) openTask(found);
    }
  }, [target?.n]);

  useEffect(() => {
    if (epicFilter && !shownEpics.some((e) => e.id === epicFilter)) setEpicFilter("");
  }, [epicFilter, shownEpics]);

  // Prune selection when visible list changes.
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(visibleTasks.map((t) => t.id));
      const next = new Set([...prev].filter((id) => valid.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [visibleTasks]);

  function openTask(t: BotTask, askChanges = false) {
    setAskChangesOnOpen(askChanges);
    setEditing(t);
  }

  function openNew(draft: TaskDraft) {
    setAskChangesOnOpen(false);
    setEditing({
      ...draft,
      projectId: draft.projectId ?? (projectFilter && projectFilter !== "__none" ? projectFilter : undefined),
      parentId: draft.kind === "epic" ? undefined : (draft.parentId ?? (epicFilter || undefined)),
    });
  }

  async function act(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (e) {
      fail(e);
    }
  }

  const isRunning = (t?: BotTask | null) => Boolean(t && t.status === "working" && !t.stoppedAt);
  const isOwner = state.remote?.using?.member !== true && !(state.team && "me" in state.team);

  async function enableBypassAndRetry(t: BotTask) {
    await act(async () => {
      await api.saveTask({
        id: t.id,
        title: t.title,
        body: t.body ?? "",
        priority: t.priority,
        botId: t.botId,
        ...(t.assignee !== undefined && { assignee: t.assignee }),
        shipBypassRules: true,
      });
      await api.moveTask(t.id, "ready");
    });
  }

  // Inline List edits
  async function inlinePatch(t: BotTask, patch: { status?: TaskStatus; priority?: TaskPriority; assignee?: TaskActor | null }) {
    try {
      if (patch.status !== undefined) {
        await api.moveTask(t.id, patch.status);
        return;
      }
      const nextAssignee = patch.assignee !== undefined ? patch.assignee : effectiveAssignee(t);
      await api.saveTask({
        id: t.id,
        kind: t.kind ?? "task",
        title: t.title,
        body: t.body,
        assignee: nextAssignee,
        botId: nextAssignee?.kind === "bot" ? nextAssignee.id : null,
        orchestrator: effectiveOrchestrator(t),
        reviewers: effectiveReviewers(t, t.parentId ? epicMap.get(t.parentId) : undefined),
        reviewRule: t.reviewRule,
        projectId: t.projectId ?? null,
        parentId: t.parentId ?? null,
        priority: patch.priority ?? t.priority,
        review: t.review,
      });
    } catch (e) {
      fail(e);
    }
  }

  // Multi-select bulk actions
  async function runBulk(kind: "assign" | "move" | "reviewer" | "archive", value?: string) {
    if (selectedIds.size === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const targets = [...selectedIds].map((id) => taskMap.get(id)).filter((t): t is BotTask => Boolean(t) && !isRunning(t));
      for (const t of targets) {
        if (kind === "archive") {
          await api.moveTask(t.id, "archived");
        } else if (kind === "move" && value) {
          await api.moveTask(t.id, value as TaskStatus);
        } else if (kind === "assign") {
          const actor = decodeActor(value ?? "");
          await inlinePatch(t, { assignee: actor });
        } else if (kind === "reviewer" && value) {
          const actor = decodeActor(value);
          if (!actor) continue;
          const cur = effectiveReviewers(t, t.parentId ? epicMap.get(t.parentId) : undefined);
          const next = cur.some((r) => actorKey(r) === actorKey(actor)) ? cur : [...cur, actor];
          await api.saveTask({
            id: t.id,
            kind: t.kind ?? "task",
            title: t.title,
            body: t.body,
            assignee: effectiveAssignee(t),
            botId: t.botId,
            orchestrator: effectiveOrchestrator(t),
            reviewers: next,
            reviewRule: t.reviewRule,
            projectId: t.projectId ?? null,
            parentId: t.parentId ?? null,
            priority: t.priority,
          });
        }
      }
      setSelectedIds(new Set());
      setConfirmArchiveBulk(false);
    } catch (e) {
      fail(e);
    } finally {
      setBulkBusy(false);
    }
  }

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllVisible = () => {
    const selectable = visibleTasks.filter((t) => !isRunning(t)).map((t) => t.id);
    setSelectedIds((prev) => (prev.size === selectable.length && selectable.length > 0 ? new Set() : new Set(selectable)));
  };

  const activeEpic = epicFilter ? epicMap.get(epicFilter) : undefined;
  // The Board's lanes come from a pipeline ("task-pipelines-v1") when the picked Epic or project is bound to one.
  const boardPipeline = findPipeline(
    state.workflows,
    boardPipelineId({ epic: activeEpic, project: projectFilter && projectFilter !== "__none" ? projectMap.get(projectFilter) : null }),
  );
  const pipelineOfTask = (t: BotTask) => (t.pipelineId ? findPipeline(state.workflows, t.pipelineId) : null);

  const boardCard = (t: BotTask) => {
    const assignee = effectiveAssignee(t);
    const bot = assignee?.kind === "bot" ? state.bots.find((b) => b.id === assignee.id) : undefined;
    const project = t.projectId ? projectMap.get(t.projectId) : undefined;
    const parentEpic = t.parentId ? epicMap.get(t.parentId) : undefined;
    const rev = reviewProgress(t, parentEpic);
    const orch = effectiveOrchestrator(t);
    const running = isRunning(t);
    return (
      <article
        key={t.id}
        className={"task-tile priority-" + t.priority + (dragged === t.id ? " dragging" : "")}
        draggable={!running}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          setDragged(t.id);
        }}
        onDragEnd={() => setDragged("")}
      >
        <button type="button" className="task-tile-open" onClick={() => openTask(t)}>
          <span className="task-tile-badges">
            <span className="task-key-badge subtle">{taskShortKey(t)}</span>
            {project && (
              <span className={"task-project-pill project-color " + (project.color ?? "")}>
                <span className="task-project-dot" aria-hidden="true" />
                {project.name}
              </span>
            )}
            {parentEpic && !epicFilter && (
              <span className="task-epic-pill">
                <Layers size={11} aria-hidden="true" />
                {parentEpic.title}
              </span>
            )}
            {!boardPipeline && (() => {
              const chip = stageChip(t, pipelineOfTask(t));
              return chip ? <span className={"task-stage-chip tone-" + chip.tone}>{chip.label}</span> : null;
            })()}
            {boardPipeline && t.gate && <span className={"task-stage-chip tone-" + (t.gate.waitingOn.some((a) => a.kind === "person") ? "warning" : "accent")}>{gateBadge(t.gate.kind)}</span>}
          </span>
          <span className="task-tile-title">{t.title}</span>
          <span className="task-meta">
            {bot ? (
              <BotAvatar bot={bot} size={20} badge={false} state={running ? "thinking" : "idle"} />
            ) : assignee?.kind === "person" ? (
              <span className="task-person-dot" aria-hidden="true">
                <User size={12} />
              </span>
            ) : (
              <span className="work-avatar-blank small" aria-hidden="true" />
            )}
            <small>{actorDisplayName(assignee, state.bots, people)}</small>
            {t.status === "review" && rev.reviewers.length > 0 && (
              <span className="task-reviewer-badge">
                {rev.reviewers.length > 1
                  ? `Review ${rev.approved.length}/${rev.reviewers.length}`
                  : `Review: ${actorDisplayName(rev.reviewers[0], state.bots, people)}`}
              </span>
            )}
            {t.status !== "review" && orch && (
              <span className="task-orch-badge">Orch: {actorDisplayName(orch, state.bots, people)}</span>
            )}
            {!!t.attachments?.length && (
              <span className="task-attach-badge" title={t.attachments.map((a) => a.name).join(", ")}>
                <Paperclip size={11} aria-hidden="true" />
                {t.attachments.length}
              </span>
            )}
            {!!t.updates?.length && (
              <span
                className="task-update-badge"
                title={t.updates[t.updates.length - 1]?.deliveryNote || `${t.updates.length} update${t.updates.length === 1 ? "" : "s"}`}
              >
                {t.updates[t.updates.length - 1]?.deliveryNote === "Delivered at the next turn."
                  ? "Next turn"
                  : `${t.updates.length} update${t.updates.length === 1 ? "" : "s"}`}
              </span>
            )}
            {t.priority !== "normal" && <em>{t.priority}</em>}
          </span>
        </button>
        {t.status === "done" ? (
          <div className="task-tile-actions">
            <button type="button" className="btn soft small" aria-label={"Reopen " + t.title} onClick={() => void act(() => api.moveTask(t.id, "ready"))}>
              Reopen
            </button>
          </div>
        ) : t.status === "review" ? (
          <div className="task-tile-actions">
            <button type="button" className="btn soft small" aria-label={"Request changes for " + t.title} onClick={() => openTask(t, true)}>
              Request changes
            </button>
            <button
              type="button"
              className="btn soft small"
              aria-label={"Approve " + t.title}
              onClick={() => void act(() => (t.gate && api.taskStageGate ? api.taskStageGate(t.id, "approve") : api.reviewTask ? api.reviewTask(t.id, "approved") : api.moveTask(t.id, "done")))}
            >
              {t.gate?.reason === "bring_in" ? "Bring in" : "Approve"}
            </button>
          </div>
        ) : t.status === "blocked" && isOwner && canOfferEnableBypassAndRetry(t, project) ? (
          <div className="task-tile-actions">
            <button type="button" className="btn primary small" aria-label={"Enable bypass and retry " + t.title} onClick={() => void enableBypassAndRetry(t)}>
              Enable bypass &amp; Retry
            </button>
            <button type="button" className="btn soft small" aria-label={"Retry " + t.title} onClick={() => void act(() => api.moveTask(t.id, "ready"))}>
              Retry
            </button>
          </div>
        ) : null}
      </article>
    );
  };

  // The filter in force, as one saved-filter value: project, epic and the conditions.
  const currentFilter: TaskFilter = {
    ...(projectFilter && { project: projectFilter === "__none" ? NO_LANE : projectFilter }),
    ...(epicFilter && { epic: epicFilter }),
    ...conditions,
  };
  function applyFilter(next: TaskFilter) {
    const { project, epic, ...rest } = next;
    setProjectFilter(project ? (project === NO_LANE ? "__none" : project) : "");
    setEpicFilter(epic && epic !== NO_LANE ? epic : "");
    setConditions(rest);
  }
  const filterStages = boardPipeline ? boardPipeline.stages.map((st) => ({ id: st.id, name: st.name })) : [];

  // Swimlanes ("task-factory-v1"): the Board's cards in rows by epic, assignee or priority, across every lane.
  const swimRows = (list: BotTask[]) =>
    swimlanesOf(list, swimlanes, {
      epicTitle: (id) => epicMap.get(id)?.title,
      actorName: (a) => actorDisplayName(a, state.bots, people),
    });
  /** A card dropped into a lane of a swimlane: its lane, and what the row says (priority, assignee or epic). */
  async function dropInto(taskId: string, row: string, moveLane: () => Promise<unknown>) {
    const t = taskMap.get(taskId);
    if (!t) return;
    await moveLane();
    if (swimlanes === "none" || inSwimlane(t, swimlanes, row)) return;
    const patch = swimlanePatch(swimlanes, row);
    if (!patch) return;
    const fresh = (state.tasks ?? []).find((x) => x.id === taskId) ?? t;
    if ("priority" in patch) return inlinePatch(fresh, { priority: patch.priority });
    if ("assignee" in patch) return inlinePatch(fresh, { assignee: patch.assignee });
    await api.saveTask({
      id: fresh.id,
      kind: fresh.kind ?? "task",
      title: fresh.title,
      body: fresh.body,
      assignee: effectiveAssignee(fresh),
      botId: fresh.botId,
      orchestrator: effectiveOrchestrator(fresh),
      reviewers: effectiveReviewers(fresh, fresh.parentId ? epicMap.get(fresh.parentId) : undefined),
      reviewRule: fresh.reviewRule,
      targetDate: fresh.targetDate ?? null,
      attachments: fresh.attachments,
      projectId: fresh.projectId ?? null,
      parentId: patch.parentId,
      priority: fresh.priority,
      review: fresh.review,
    });
  }

  const counted = lanes.map((lane) => ({
    ...lane,
    items: visibleTasks
      .filter((t) => (lane.status === "review" ? t.status === "review" : t.status === lane.status))
      .sort((a, b) => (lane.status === "done" ? b.updatedAt - a.updatedAt : PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || b.updatedAt - a.updatedAt)),
  }));

  const sortedListTasks = useMemo(
    () =>
      [...visibleTasks].sort(
        (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || b.updatedAt - a.updatedAt,
      ),
    [visibleTasks],
  );

  return (
    <div className="page work-page tasks-page">
      <WorkBar
        work={work}
        tab="Tasks"
        add={{
          label: "New task",
          run: () => openNew({ status: "ready", kind: "task" }),
        }}
        lede="Assign bots or people, route reviews, and track work across Board, List, Epics, and Inbox."
      />

      {/* Unified header: Project switcher, 4-view toggle, New epic */}
      <div className="tasks-unified-header" role="region" aria-label="Task controls">
        <div className="tasks-header-left">
          <select
            className="tasks-project-select"
            aria-label="Project switcher"
            value={projectFilter}
            onChange={(e) => {
              setProjectFilter(e.target.value);
              setEpicFilter("");
            }}
          >
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            {allActive.some((t) => !t.projectId) && projects.length > 0 && <option value="__none">No project</option>}
          </select>

          <div className="tasks-view-toggle" role="tablist" aria-label="Tasks view">
            <button type="button" role="tab" aria-selected={view === "board"} onClick={() => setView("board")}>
              <Kanban size={14} aria-hidden="true" />
              Board
            </button>
            <button type="button" role="tab" aria-selected={view === "list"} onClick={() => setView("list")}>
              <ListIcon size={14} aria-hidden="true" />
              List
            </button>
            <button type="button" role="tab" aria-selected={view === "epics"} onClick={() => setView("epics")}>
              <Layers size={14} aria-hidden="true" />
              Epics
              {openEpics.length > 0 && <span className="tasks-tab-count">{openEpics.length}</span>}
            </button>
            <button type="button" role="tab" aria-selected={view === "inbox"} onClick={() => setView("inbox")}>
              <InboxIcon size={14} aria-hidden="true" />
              Inbox
              {inboxItems.length > 0 && <span className="tasks-tab-count waiting">{inboxItems.length}</span>}
            </button>
          </div>
        </div>

        <div className="tasks-header-right">
          {view !== "inbox" && (
            <label className="tasks-search-box">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                placeholder="Filter tasks…"
                aria-label="Filter tasks"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
          )}
          <button type="button" className="btn soft small task-new-epic-btn" onClick={() => openNew({ status: "later", kind: "epic" })}>
            <Layers size={14} aria-hidden="true" />
            New epic
          </button>
        </div>
      </div>

      {/* Saved filters ("task-factory-v1"): All, built-in presets, the person's own, the conditions, Save */}
      {view !== "inbox" && view !== "epics" && (
        <div className="task-quick-filters">
          <SavedFiltersBar
            saved={state.settings.taskFilters}
            value={currentFilter}
            apply={applyFilter}
            save={async (next) => {
              try {
                await api.setPreferences({ taskFilters: next });
              } catch (e) {
                fail(e);
              }
            }}
            bots={state.bots}
            people={people}
            stages={filterStages}
            projectName={(id) => (id === NO_LANE ? "No project" : projectMap.get(id)?.name ?? "a project")}
            epicTitle={(id) => (id === NO_LANE ? "No epic" : epicMap.get(id)?.title ?? "an epic")}
          />
          {activeEpic && (
            <span className="task-active-epic-chip">
              <Layers size={12} aria-hidden="true" />
              {activeEpic.title}
              <button type="button" aria-label="Clear epic filter" onClick={() => setEpicFilter("")}>
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          )}
          {view === "board" && <SwimlanePicker value={swimlanes} pick={setSwimlanes} />}
        </div>
      )}

      {/* BOARD VIEW */}
      {view === "board" && (
        <>
          <WorkNeeds state={state} openChat={openChat} openTask={(t) => openTask(t)} requestChanges={(t) => openTask(t, true)} fail={fail} />

          {/* Collapsible Epics strip */}
          {visibleEpics.length > 0 && (
            <section className="epic-strip-section" aria-label="Epics">
              <header className="epic-strip-head">
                <div className="epic-strip-lead">
                  <button
                    type="button"
                    className="epic-strip-collapse-btn"
                    aria-expanded={epicsStripOpen}
                    onClick={() => setEpicsStripOpen((v) => !v)}
                  >
                    {epicsStripOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                    <Layers size={14} aria-hidden="true" />
                    <strong>Epics</strong>
                    <small>{openEpics.length}</small>
                  </button>
                  {epicsStripOpen && doneEpics.length > 0 && (
                    <button
                      type="button"
                      className={"task-filter-pill epic-done-toggle" + (showDoneEpics ? " active" : "")}
                      aria-pressed={showDoneEpics}
                      onClick={() => setShowDoneEpics((v) => !v)}
                    >
                      <Check size={12} aria-hidden="true" />
                      {showDoneEpics ? "Hide completed" : `Completed (${doneEpics.length})`}
                    </button>
                  )}
                </div>
                {activeEpic && (
                  <div className="epic-active-filter">
                    <button type="button" className="btn soft small" onClick={() => openTask(activeEpic)}>
                      Open epic
                    </button>
                    <button
                      type="button"
                      className="btn soft small"
                      onClick={() => openNew({ status: "ready", kind: "task", parentId: activeEpic.id, projectId: activeEpic.projectId })}
                    >
                      <Plus size={13} aria-hidden="true" /> Add child task
                    </button>
                    <button type="button" className="btn quiet small" onClick={() => setEpicFilter("")}>
                      <X size={13} aria-hidden="true" /> Clear
                    </button>
                  </div>
                )}
              </header>
              {epicsStripOpen && shownEpics.length > 0 && (
                <div className="epic-strip" role="list">
                  {epicRollups.map(({ epic, counts, percent }) => {
                    const orch = effectiveOrchestrator(epic);
                    const project = epic.projectId ? projectMap.get(epic.projectId) : undefined;
                    const selected = epicFilter === epic.id;
                    const isDone = epic.status === "done";
                    const allKidsDone = counts.total > 0 && counts.done === counts.total;
                    return (
                      <article key={epic.id} role="listitem" className={"epic-card" + (selected ? " selected" : "") + (isDone ? " done" : "")}>
                        <button
                          type="button"
                          className="epic-card-main"
                          aria-pressed={selected}
                          onClick={() => setEpicFilter((cur) => (cur === epic.id ? "" : epic.id))}
                        >
                          <div className="epic-card-top">
                            <span className={"epic-chip" + (isDone ? " done" : "")}>
                              {isDone ? <Check size={11} aria-hidden="true" /> : <Layers size={11} aria-hidden="true" />}
                              {isDone ? "Done" : taskShortKey(epic)}
                            </span>
                            {project && (
                              <span className={"task-project-pill project-color " + (project.color ?? "")}>
                                <span className="task-project-dot" aria-hidden="true" />
                                {project.name}
                              </span>
                            )}
                          </div>
                          <strong className="epic-card-title">{epic.title}</strong>
                          <div className="epic-progress">
                            <div className={"epic-progress-bar" + (isDone || allKidsDone ? " complete" : "")} aria-hidden="true">
                              <span style={{ width: percent + "%" }} />
                            </div>
                            <small>
                              {counts.done}/{counts.total} done
                              {!isDone && counts.review > 0 ? ` · ${counts.review} review` : ""}
                              {!isDone && counts.blocked > 0 ? ` · ${counts.blocked} blocked` : ""}
                            </small>
                          </div>
                        </button>
                        <div className="epic-card-foot">
                          <span className="epic-orch">
                            <small>{orch ? `Orch: ${actorDisplayName(orch, state.bots, people)}` : "No orchestrator"}</small>
                          </span>
                          <div className="epic-card-actions">
                            {epic.orchestrationChatId && (
                              <button
                                type="button"
                                className="btn quiet small"
                                title="Open Epic orchestration chat"
                                aria-label={"Open orchestration chat for " + epic.title}
                                onClick={() => openChat(epic.orchestrationChatId!)}
                              >
                                <MessageCircle size={13} />
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn quiet small"
                              title="Open epic drawer"
                              aria-label={"Open epic " + epic.title}
                              onClick={() => openTask(epic)}
                            >
                              <SlidersHorizontal size={13} />
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* One board per swimlane row ("task-factory-v1"); with no swimlanes, one board as before. */}
          {swimRows(boardPipeline ? visibleTasks.filter((t) => t.pipelineId === boardPipeline.id || (t.status === "done" && !t.pipelineId)) : visibleTasks).map((row) => {
            const folded = swimlanes !== "none" && !!foldedLanes[swimlanes + ":" + row.key];
            const rowTasks = row.tasks as BotTask[];
            const board = boardPipeline ? (
              <div className="task-board pipeline" role="list" aria-label={"Tasks by " + boardPipeline.name + " stage" + (swimlanes !== "none" ? ", " + row.label : "")}>
                {(pipelineLanes(boardPipeline, rowTasks) ?? []).map((lane, index, all) => {
                  const items = [...lane.tasks].sort((a, b) => (lane.id === "done" ? b.updatedAt - a.updatedAt : PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || b.updatedAt - a.updatedAt));
                  return (
                    <section
                      key={lane.id}
                      role="listitem"
                      className={"task-col stage-" + lane.mappedStatus + (dragged ? " drop" : "")}
                      aria-label={lane.name + ", " + items.length}
                      onDragOver={(e) => dragged && e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        const id = dragged;
                        if (id) void act(() => dropInto(id, row.key, () => (api.moveTaskStage && taskMap.get(id)?.stageId !== lane.id ? api.moveTaskStage(id, lane.id) : Promise.resolve())));
                        setDragged("");
                      }}
                    >
                      <header className="task-col-head">
                        <span className="task-col-count">{items.length}</span>
                        <strong>{lane.name}</strong>
                        {lane.id !== "done" && <span className="task-gate-badge" title={"Gate: " + lane.gateLabel}>{gateBadge(lane.gate)}</span>}
                        {index < all.length - 1 && <ChevronRight size={14} className="task-col-next" aria-hidden="true" />}
                      </header>
                      <div className="task-col-cards">
                        <Folded rows={items.map(boardCard)} limit={lane.id === "done" ? 4 : 12} />
                        {!items.length && <p className="task-col-empty">{dragged ? "Drop here" : lane.id === "done" ? "Finished work lands here." : lane.gateLabel + "."}</p>}
                        {index === 0 && swimlanes === "none" && (
                          <button type="button" className="task-col-add" onClick={() => openNew({ status: "ready", kind: "task" })}>
                            <Plus size={14} aria-hidden="true" />
                            Add task
                          </button>
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            ) : (
              <div className="task-board" role="list" aria-label={"Tasks by stage" + (swimlanes !== "none" ? ", " + row.label : "")}>
                {counted.map((lane, index) => {
                  const items = lane.items.filter((t) => rowTasks.includes(t));
                  const droppable = ["later", "ready", "done"].includes(lane.status);
                  // In a swimlane a card may also cross rows within its own lane (priority, assignee or epic).
                  const takes = droppable || swimlanes !== "none";
                  const adds = swimlanes === "none" && (lane.status === "later" || lane.status === "ready");
                  return (
                    <section
                      key={lane.status}
                      role="listitem"
                      className={"task-col stage-" + lane.status + (dragged && takes ? " drop" : "")}
                      aria-label={lane.label + ", " + items.length}
                      onDragOver={(e) => takes && dragged && e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        const id = dragged;
                        const from = taskMap.get(id);
                        if (id && from && (droppable || from.status === lane.status))
                          void act(() => dropInto(id, row.key, () => (droppable && from.status !== lane.status ? api.moveTask(id, lane.status) : Promise.resolve())));
                        setDragged("");
                      }}
                    >
                      <header className="task-col-head">
                        <span className="task-col-count">{items.length}</span>
                        <strong>{lane.label}</strong>
                        {index < counted.length - 1 && <ChevronRight size={14} className="task-col-next" aria-hidden="true" />}
                      </header>
                      <div className="task-col-cards">
                        <Folded rows={items.map(boardCard)} limit={lane.status === "done" ? 4 : 12} />
                        {!items.length && !adds && <p className="task-col-empty">{dragged && takes ? "Drop here" : swimlanes === "none" ? lane.hint : ""}</p>}
                        {adds && (
                          <button
                            type="button"
                            className="task-col-add"
                            onClick={() => openNew({ status: lane.status as "later" | "ready", kind: "task" })}
                          >
                            <Plus size={14} aria-hidden="true" />
                            Add task
                          </button>
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            );
            if (swimlanes === "none") return <div key={row.key}>{board}</div>;
            return (
              <section key={row.key} className={"task-swimlane" + (folded ? " folded" : "")} aria-label={row.label}>
                <button
                  type="button"
                  className="task-swimlane-head"
                  aria-expanded={!folded}
                  onClick={() => setFoldedLanes((prev) => ({ ...prev, [swimlanes + ":" + row.key]: !folded }))}
                >
                  {folded ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                  <strong>{row.label}</strong>
                  <span className="task-col-count">{row.tasks.length}</span>
                </button>
                {!folded && board}
              </section>
            );
          })}
          {swimlanes !== "none" && visibleTasks.length === 0 && <p className="task-col-empty">No tasks match the current filters.</p>}
        </>
      )}

      {/* LIST VIEW */}
      {view === "list" && (
        <section className="tasks-list-section" aria-label="Tasks table">
          {selectedIds.size > 0 && (
            <div className="tasks-bulk-bar" role="region" aria-label="Bulk actions">
              <strong>{selectedIds.size} selected</strong>
              <select
                aria-label="Bulk assign"
                defaultValue=""
                disabled={bulkBusy}
                onChange={(e) => {
                  const val = e.target.value;
                  e.target.value = "";
                  if (val === "__clear") void runBulk("assign", "");
                  else if (val) void runBulk("assign", val);
                }}
              >
                <option value="">Assign to…</option>
                <option value="__clear">Unassign</option>
                <optgroup label="Bots">
                  {state.bots.map((b) => (
                    <option key={"bot:" + b.id} value={"bot:" + b.id}>{b.name}</option>
                  ))}
                </optgroup>
                <optgroup label="People">
                  {people.map((p) => (
                    <option key={"person:" + p.id} value={"person:" + p.id}>{p.name}</option>
                  ))}
                </optgroup>
              </select>
              <select
                aria-label="Bulk move status"
                defaultValue=""
                disabled={bulkBusy}
                onChange={(e) => {
                  const val = e.target.value;
                  e.target.value = "";
                  if (val) void runBulk("move", val);
                }}
              >
                <option value="">Move to…</option>
                {MOVABLE_STATUSES.map((st) => (
                  <option key={st} value={st}>{st[0].toUpperCase() + st.slice(1)}</option>
                ))}
              </select>
              <select
                aria-label="Bulk add reviewer"
                defaultValue=""
                disabled={bulkBusy}
                onChange={(e) => {
                  const val = e.target.value;
                  e.target.value = "";
                  if (val) void runBulk("reviewer", val);
                }}
              >
                <option value="">Add reviewer…</option>
                <optgroup label="People">
                  {people.map((p) => (
                    <option key={"person:" + p.id} value={"person:" + p.id}>{p.name}</option>
                  ))}
                </optgroup>
                <optgroup label="Bots">
                  {state.bots.map((b) => (
                    <option key={"bot:" + b.id} value={"bot:" + b.id}>{b.name}</option>
                  ))}
                </optgroup>
              </select>
              {!confirmArchiveBulk ? (
                <button type="button" className="btn soft small" disabled={bulkBusy} onClick={() => setConfirmArchiveBulk(true)}>
                  <Archive size={13} aria-hidden="true" /> Archive
                </button>
              ) : (
                <>
                  <button type="button" className="btn danger small" disabled={bulkBusy} onClick={() => void runBulk("archive")}>
                    Confirm archive ({selectedIds.size})
                  </button>
                  <button type="button" className="btn quiet small" onClick={() => setConfirmArchiveBulk(false)}>
                    Cancel
                  </button>
                </>
              )}
              <button type="button" className="btn quiet small" onClick={() => { setSelectedIds(new Set()); setConfirmArchiveBulk(false); }}>
                Clear
              </button>
            </div>
          )}

          {sortedListTasks.length === 0 ? (
            <div className="tasks-empty-panel">
              <p>No tasks match the current filters.</p>
              <button type="button" className="btn primary small" onClick={() => openNew({ status: "ready", kind: "task" })}>
                <Plus size={14} aria-hidden="true" /> New task
              </button>
            </div>
          ) : (
            <div className="tasks-table-wrap">
              <table className="tasks-table">
                <thead>
                  <tr>
                    <th className="col-check">
                      <input
                        type="checkbox"
                        aria-label="Select all visible tasks"
                        checked={selectedIds.size > 0 && selectedIds.size === sortedListTasks.filter((t) => !isRunning(t)).length}
                        onChange={toggleAllVisible}
                      />
                    </th>
                    <th>Key</th>
                    <th>Title</th>
                    <th>Epic</th>
                    <th>Assignee</th>
                    <th>Orchestrator</th>
                    <th>Reviewers</th>
                    <th>Stage</th>
                    <th>Priority</th>
                    <th>Updated</th>
                    <th>Links</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedListTasks.map((t) => {
                    const running = isRunning(t);
                    const assignee = effectiveAssignee(t);
                    const orch = effectiveOrchestrator(t);
                    const parentEpic = t.parentId ? epicMap.get(t.parentId) : undefined;
                    const revs = effectiveReviewers(t, parentEpic);
                    const prUrl = extractPrUrl(t);
                    const checked = selectedIds.has(t.id);
                    return (
                      <tr key={t.id} className={checked ? "selected" : ""}>
                        <td className="col-check">
                          <input
                            type="checkbox"
                            aria-label={"Select " + t.title}
                            disabled={running}
                            checked={checked}
                            onChange={() => toggleSelect(t.id)}
                          />
                        </td>
                        <td className="col-key">
                          <span className="task-key-badge subtle">{taskShortKey(t)}</span>
                        </td>
                        <td className="col-title">
                          <button type="button" className="tasks-table-title-btn" onClick={() => openTask(t)}>
                            {t.title}
                          </button>
                        </td>
                        <td className="col-epic">
                          {parentEpic ? (
                            <button type="button" className="tasks-table-link" onClick={() => openTask(parentEpic)}>
                              {parentEpic.title}
                            </button>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td className="col-assignee">
                          <select
                            className="tasks-inline-select"
                            aria-label={"Assignee for " + t.title}
                            disabled={running}
                            value={encodeActor(assignee)}
                            onChange={(e) => void inlinePatch(t, { assignee: decodeActor(e.target.value) })}
                          >
                            <option value="">Unassigned</option>
                            <optgroup label="Bots">
                              {state.bots.map((b) => (
                                <option key={"bot:" + b.id} value={"bot:" + b.id}>{b.name}</option>
                              ))}
                            </optgroup>
                            <optgroup label="People">
                              {people.map((p) => (
                                <option key={"person:" + p.id} value={"person:" + p.id}>{p.name}</option>
                              ))}
                            </optgroup>
                          </select>
                        </td>
                        <td className="col-orch">
                          <ActorChip actor={orch} state={state} people={people} size={16} />
                        </td>
                        <td className="col-reviewers">
                          {revs.length > 0 ? (
                            <div className="tasks-reviewer-list">
                              {revs.slice(0, 2).map((r) => (
                                <ActorChip key={actorKey(r)} actor={r} state={state} people={people} size={15} />
                              ))}
                              {revs.length > 2 && <span className="task-actor-chip">+{revs.length - 2}</span>}
                            </div>
                          ) : (
                            <span className="muted">Auto</span>
                          )}
                        </td>
                        <td className="col-stage">
                          {pipelineOfTask(t) && t.stageId ? (
                            // A task in a pipeline: its stage, picked from the pipeline's own stages.
                            running ? (
                              <span className="task-stage-chip tone-accent">{stageChip(t, pipelineOfTask(t))?.label}</span>
                            ) : (
                              <select
                                className={"tasks-inline-select status-" + t.status}
                                aria-label={"Stage for " + t.title}
                                value={t.status === "done" ? "done" : t.stageId}
                                onChange={(e) => api.moveTaskStage && void act(() => api.moveTaskStage!(t.id, e.target.value))}
                              >
                                {pipelineOfTask(t)!.stages.map((st) => (
                                  <option key={st.id} value={st.id}>{st.name}</option>
                                ))}
                                <option value="done">Done</option>
                              </select>
                            )
                          ) : running ? (
                            <span className="task-status-pill status-working">working</span>
                          ) : (
                            <select
                              className={"tasks-inline-select status-" + t.status}
                              aria-label={"Stage for " + t.title}
                              value={t.status === "archived" ? "later" : t.status}
                              onChange={(e) => void inlinePatch(t, { status: e.target.value as TaskStatus })}
                            >
                              {MOVABLE_STATUSES.map((st) => (
                                <option key={st} value={st}>{st[0].toUpperCase() + st.slice(1)}</option>
                              ))}
                            </select>
                          )}
                        </td>
                        <td className="col-priority">
                          <select
                            className={"tasks-inline-select priority-" + t.priority}
                            aria-label={"Priority for " + t.title}
                            disabled={running}
                            value={t.priority}
                            onChange={(e) => void inlinePatch(t, { priority: e.target.value as TaskPriority })}
                          >
                            {PRIORITIES.map((p) => (
                              <option key={p} value={p}>{p[0].toUpperCase() + p.slice(1)}</option>
                            ))}
                          </select>
                        </td>
                        <td className="col-updated">
                          <span className="muted">{relativeTime(t.updatedAt)}</span>
                        </td>
                        <td className="col-links">
                          <div className="tasks-table-links">
                            {t.chatId && (
                              <button
                                type="button"
                                className="btn quiet small"
                                title="Open thread"
                                aria-label={"Open thread for " + t.title}
                                onClick={() => openChat(t.chatId!)}
                              >
                                <MessageCircle size={13} />
                              </button>
                            )}
                            {prUrl && (
                              <button
                                type="button"
                                className="btn quiet small"
                                title={prUrl}
                                aria-label={"Open pull request for " + t.title}
                                onClick={() => void api.openLink(prUrl)}
                              >
                                <GitPullRequest size={13} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* EPICS VIEW */}
      {view === "epics" && (
        <section className="tasks-epics-view" aria-label="Epics list">
          <div className="tasks-epics-bar">
            <strong>{openEpics.length} open epics</strong>
            {doneEpics.length > 0 && (
              <button
                type="button"
                className={"task-filter-pill" + (showDoneEpics ? " active" : "")}
                aria-pressed={showDoneEpics}
                onClick={() => setShowDoneEpics((v) => !v)}
              >
                <Check size={12} aria-hidden="true" />
                {showDoneEpics ? "Hide completed" : `Show completed (${doneEpics.length})`}
              </button>
            )}
          </div>
          {epicRollups.length === 0 ? (
            <div className="tasks-empty-panel">
              <p>No epics yet. Group related tasks under an epic with shared orchestration and progress roll-up.</p>
              <button type="button" className="btn primary small" onClick={() => openNew({ status: "later", kind: "epic" })}>
                <Layers size={14} aria-hidden="true" /> New epic
              </button>
            </div>
          ) : (
            <div className="tasks-epics-table">
              {epicRollups.map(({ epic, children, counts, percent, blockers }) => {
                const expanded = !!expandedEpicIds[epic.id];
                const orch = effectiveOrchestrator(epic);
                const proj = epic.projectId ? projectMap.get(epic.projectId) : undefined;
                return (
                  <article key={epic.id} className={"tasks-epic-row" + (epic.status === "done" ? " done" : "")}>
                    <div className="tasks-epic-row-main">
                      <button
                        type="button"
                        className="btn quiet small"
                        aria-expanded={expanded}
                        aria-label={(expanded ? "Collapse " : "Expand ") + epic.title}
                        onClick={() => setExpandedEpicIds((prev) => ({ ...prev, [epic.id]: !prev[epic.id] }))}
                      >
                        {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      </button>
                      <button type="button" className="tasks-epic-row-title" onClick={() => openTask(epic)}>
                        <span className="task-key-badge subtle">{taskShortKey(epic)}</span>
                        <strong>{epic.title}</strong>
                        {proj && (
                          <span className={"task-project-pill project-color " + (proj.color ?? "")}>
                            <span className="task-project-dot" aria-hidden="true" />
                            {proj.name}
                          </span>
                        )}
                      </button>
                      <div className="tasks-epic-row-progress">
                        <div className="epic-progress-bar" aria-hidden="true">
                          <span style={{ width: percent + "%" }} />
                        </div>
                        <small>{percent}% ({counts.done}/{counts.total})</small>
                      </div>
                      <div className="tasks-epic-row-stages">
                        {counts.working > 0 && <span className="stage-chip working">{counts.working} working</span>}
                        {counts.review > 0 && <span className="stage-chip review">{counts.review} review</span>}
                        {counts.ready > 0 && <span className="stage-chip ready">{counts.ready} ready</span>}
                        {counts.blocked > 0 && <span className="stage-chip blocked">{counts.blocked} blocked</span>}
                      </div>
                      <div className="tasks-epic-row-meta">
                        <ActorChip actor={orch} state={state} people={people} size={16} prefix="Orch" />
                        {epic.targetDate && (
                          <span className="task-target-date">
                            <Calendar size={12} aria-hidden="true" />
                            {epic.targetDate}
                          </span>
                        )}
                      </div>
                      <div className="tasks-epic-row-actions">
                        <button
                          type="button"
                          className="btn soft small"
                          onClick={() => openNew({ status: "ready", kind: "task", parentId: epic.id, projectId: epic.projectId })}
                        >
                          <Plus size={13} aria-hidden="true" /> Child
                        </button>
                        {epic.orchestrationChatId && (
                          <button
                            type="button"
                            className="btn quiet small"
                            title="Open orchestration chat"
                            onClick={() => openChat(epic.orchestrationChatId!)}
                          >
                            <MessageCircle size={14} />
                          </button>
                        )}
                      </div>
                    </div>

                    {expanded && (
                      <div className="tasks-epic-tree">
                        {blockers.length > 0 && (
                          <div className="tasks-epic-blockers">
                            <AlertTriangle size={13} aria-hidden="true" />
                            <strong>Blocking ({blockers.length}):</strong>
                            {blockers.map((b) => (
                              <button key={b.id} type="button" className="tasks-table-link" onClick={() => openTask(b)}>
                                {b.title}
                              </button>
                            ))}
                          </div>
                        )}
                        {children.length === 0 ? (
                          <p className="epic-children-empty">No child tasks yet.</p>
                        ) : (
                          <ul className="tasks-epic-child-tree">
                            {children.map((child) => {
                              const deps = (child.dependsOn ?? []).map((depId) => taskMap.get(depId)).filter(Boolean) as BotTask[];
                              return (
                                <li key={child.id}>
                                  <button type="button" className="tasks-epic-child-item" onClick={() => openTask(child)}>
                                    <span className={"epic-child-dot status-" + child.status} aria-hidden="true" />
                                    <span className="task-key-badge subtle">{taskShortKey(child)}</span>
                                    <span className="tasks-epic-child-title">{child.title}</span>
                                    <ActorChip actor={effectiveAssignee(child)} state={state} people={people} size={15} />
                                    <span className={"task-status-pill status-" + child.status}>{child.status}</span>
                                    {deps.length > 0 && (
                                      <small className="tasks-epic-deps">
                                        depends on: {deps.map((d) => `${taskShortKey(d)} (${d.status})`).join(", ")}
                                      </small>
                                    )}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* INBOX VIEW */}
      {view === "inbox" && (
        <section className="tasks-inbox-view" aria-label="Needs you inbox">
          {inboxItems.length === 0 ? (
            <div className="tasks-empty-panel">
              <p>Inbox is clear. Nothing is waiting on your review, assignment, or approval.</p>
            </div>
          ) : (
            <div className="tasks-inbox-list">
              {inboxItems.map((item) => {
                if (item.reason === "request") {
                  const b = state.bots.find((x) => x.id === item.requestBotId);
                  return (
                    <article key={item.id} className="tasks-inbox-card reason-request">
                      <div className="tasks-inbox-card-main">
                        <span className="tasks-inbox-badge reason-request">Approval / Question</span>
                        <strong>{item.requestTitle}</strong>
                        <small>{b ? `${b.name} is waiting on you` : item.summary}</small>
                      </div>
                      <div className="tasks-inbox-actions">
                        <button type="button" className="btn primary small" onClick={() => item.requestChatId && openChat(item.requestChatId)}>
                          <ExternalLink size={13} aria-hidden="true" /> Open chat
                        </button>
                      </div>
                    </article>
                  );
                }
                const t = item.task!;
                const assignee = effectiveAssignee(t);
                const proj = t.projectId ? projectMap.get(t.projectId) : undefined;
                return (
                  <article key={item.id} className={"tasks-inbox-card reason-" + item.reason}>
                    <button type="button" className="tasks-inbox-card-main" onClick={() => openTask(t)}>
                      <div className="tasks-inbox-meta">
                        <span className={"tasks-inbox-badge reason-" + item.reason}>
                          {item.reason === "review" ? "Review" : item.reason === "blocked" ? "Blocked" : "Assigned to you"}
                        </span>
                        <span className="task-key-badge subtle">{taskShortKey(t)}</span>
                        {proj && <span className="task-project-pill">{proj.name}</span>}
                        {t.priority !== "normal" && <span className={"priority-tag priority-" + t.priority}>{t.priority}</span>}
                      </div>
                      <strong>{t.title}</strong>
                      <small>{item.summary} · {actorDisplayName(assignee, state.bots, people)}</small>
                    </button>
                    <div className="tasks-inbox-actions">
                      {item.reason === "review" && (
                        <>
                          <button type="button" className="btn soft small" onClick={() => openTask(t, true)}>
                            <RotateCcw size={13} aria-hidden="true" /> {t.gate ? "Send back" : "Request changes"}
                          </button>
                          <button
                            type="button"
                            className="btn primary small"
                            onClick={() =>
                              void act(() =>
                                t.gate && api.taskStageGate
                                  ? api.taskStageGate(t.id, "approve")
                                  : api.reviewTask
                                    ? api.reviewTask(t.id, "approved")
                                    : api.moveTask(t.id, "done"),
                              )
                            }
                          >
                            <Check size={13} aria-hidden="true" /> {t.gate?.reason === "bring_in" ? "Bring in" : "Approve"}
                          </button>
                        </>
                      )}
                      {item.reason === "blocked" && (
                        <>
                          {t.chatId && (
                            <button type="button" className="btn soft small" onClick={() => openChat(t.chatId!)}>
                              <MessageCircle size={13} aria-hidden="true" /> Open chat
                            </button>
                          )}
                          {isOwner && canOfferEnableBypassAndRetry(t, proj) && (
                            <button type="button" className="btn primary small" onClick={() => void enableBypassAndRetry(t)}>
                              <RotateCcw size={13} aria-hidden="true" /> Enable bypass &amp; Retry
                            </button>
                          )}
                          <button
                            type="button"
                            className={"btn small " + (isOwner && canOfferEnableBypassAndRetry(t, proj) ? "soft" : "primary")}
                            onClick={() => void act(() => api.moveTask(t.id, "ready"))}
                          >
                            <RotateCcw size={13} aria-hidden="true" /> Retry
                          </button>
                        </>
                      )}
                      {item.reason === "assigned" && (
                        <>
                          <button type="button" className="btn soft small" onClick={() => openTask(t)}>
                            Open
                          </button>
                          <button type="button" className="btn primary small" onClick={() => void act(() => api.moveTask(t.id, "done"))}>
                            <Check size={13} aria-hidden="true" /> Mark done
                          </button>
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Slide-over Task Drawer */}
      <TaskDrawer
        state={state}
        people={people}
        projects={projects}
        epics={epics}
        epicMap={epicMap}
        editing={editing}
        initialAskChanges={askChangesOnOpen}
        onClose={() => setEditing(null)}
        onOpenTask={openTask}
        onOpenNew={openNew}
        openChat={openChat}
        fail={fail}
      />
    </div>
  );
}
