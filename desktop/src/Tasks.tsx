import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, FileText, Layers, MessageCircle, Paperclip, Play, Plus, RotateCcw, Send, SlidersHorizontal, Trash2, X } from "lucide-react";
import { Button } from "glisse";
import { BotAvatar } from "./Avatar";
import { RichText } from "./RichText";
import type { Attachment, BotTask, Project, State, TaskKind, TaskPriority, TaskReviewMode, TaskStatus } from "./types";
import { Folded, WorkBar, WorkNeeds, type WorkNav } from "./WorkBar";
import "./tasks.css";

const api = window.botkins;
// The board's columns, left to right: the phone's pipeline (Later and Ready, Working, Reviewing, Done). Needs you (person
// review or stuck) is drawn by WorkNeeds above them.
// Orchestrated bot-reviewed tasks (status === "review" with reviewerBotId) show in a Reviewing section so the person sees them without being asked to approve.
const lanes: { status: TaskStatus; label: string; hint: string }[] = [
  { status: "later", label: "Later", hint: "Nothing put off" },
  { status: "ready", label: "Ready", hint: "Nothing waiting for a bot" },
  { status: "working", label: "Working", hint: "No bot is on a task" },
  { status: "review", label: "Review", hint: "Nothing in review" },
  { status: "done", label: "Done", hint: "Nothing done yet" },
];
const priorities: TaskPriority[] = ["low", "normal", "high", "urgent"];

type TaskDraft = {
  status: "later" | "ready";
  kind?: TaskKind;
  projectId?: string;
  parentId?: string;
};

export type TasksTarget = { taskId?: string; projectId?: string; n: number };

function epicChildren(tasks: BotTask[], epicId: string): BotTask[] {
  return tasks.filter((t) => t.kind !== "epic" && t.parentId === epicId);
}

/** Bighelp's Kanban for Botkins: Epics strip + project-filterable tasks for bots, from Later to Done. */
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
  /** Work's tabs and tools, shown above the board. */
  work: WorkNav;
  fail: (e: unknown) => void;
}) {
  const [editing, setEditing] = useState<BotTask | TaskDraft | null>(null);
  const [changing, setChanging] = useState(false);
  const [changeNote, setChangeNote] = useState("");
  const [dragged, setDragged] = useState("");
  const [projectFilter, setProjectFilter] = useState<string>(""); // "" = all, "__none" = unassigned, else projectId
  const [epicFilter, setEpicFilter] = useState<string>("");
  const [showDoneEpics, setShowDoneEpics] = useState(false);
  const [formKind, setFormKind] = useState<TaskKind>("task");
  const [formProjectId, setFormProjectId] = useState<string>("");
  const [formParentId, setFormParentId] = useState<string>("");
  const [formOrchestratorId, setFormOrchestratorId] = useState<string>("");
  const [formReview, setFormReview] = useState<TaskReviewMode>("person");
  const [formAttachments, setFormAttachments] = useState<Attachment[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);

  const allActive = useMemo(() => (state.tasks ?? []).filter((t) => t.status !== "archived"), [state.tasks]);
  const epics = useMemo(() => allActive.filter((t) => t.kind === "epic"), [allActive]);
  const workerTasks = useMemo(() => allActive.filter((t) => t.kind !== "epic"), [allActive]);
  const projects = useMemo(
    () => [...(state.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    [state.projects],
  );
  const projectMap = useMemo(() => new Map<string, Project>(projects.map((p) => [p.id, p])), [projects]);
  const epicMap = useMemo(() => new Map<string, BotTask>(epics.map((e) => [e.id, e])), [epics]);

  const visibleEpics = useMemo(
    () =>
      epics.filter((t) => {
        if (!projectFilter) return true;
        if (projectFilter === "__none") return !t.projectId;
        return t.projectId === projectFilter;
      }),
    [epics, projectFilter],
  );
  const openEpics = useMemo(() => visibleEpics.filter((e) => e.status !== "done"), [visibleEpics]);
  const doneEpics = useMemo(() => visibleEpics.filter((e) => e.status === "done"), [visibleEpics]);
  const shownEpics = useMemo(() => (showDoneEpics ? [...openEpics, ...doneEpics] : openEpics), [showDoneEpics, openEpics, doneEpics]);

  // Deep-link handling from #mentions or Project pages.
  useEffect(() => {
    if (!target?.n) return;
    if (target.projectId) {
      setProjectFilter(target.projectId);
      setEpicFilter("");
    }
    if (target.taskId) {
      const found = (state.tasks ?? []).find((t) => t.id === target.taskId);
      if (found) openTask(found);
    }
  }, [target?.n]);

  useEffect(() => {
    if (editing) dialog.current?.showModal();
    else dialog.current?.close();
  }, [!!editing]);

  // Clear epicFilter if that epic was deleted, filtered out by project, or hidden as completed.
  useEffect(() => {
    if (epicFilter && !shownEpics.some((e) => e.id === epicFilter)) setEpicFilter("");
  }, [epicFilter, shownEpics]);

  const current = editing && "id" in editing ? state.tasks?.find((t) => t.id === editing.id) : undefined;
  const botName = (id?: string | null) => state.bots.find((b) => b.id === id)?.name ?? null;

  function syncFormState(item: BotTask | TaskDraft) {
    if ("id" in item) {
      const k: TaskKind = item.kind === "epic" ? "epic" : "task";
      setFormKind(k);
      setFormProjectId(item.projectId ?? "");
      setFormParentId(item.parentId ?? "");
      setFormOrchestratorId(item.orchestratorBotId ?? "");
      setFormReview(item.review ?? (item.orchestratorBotId ? "bot" : "person"));
      setFormAttachments(item.attachments ? [...item.attachments] : []);
    } else {
      const k: TaskKind = item.kind ?? "task";
      const parentEpic = item.parentId ? epicMap.get(item.parentId) : undefined;
      setFormKind(k);
      setFormProjectId(item.projectId ?? parentEpic?.projectId ?? (projectFilter && projectFilter !== "__none" ? projectFilter : ""));
      setFormParentId(k === "epic" ? "" : (item.parentId ?? epicFilter ?? ""));
      setFormOrchestratorId(parentEpic?.orchestratorBotId ?? "");
      setFormReview(parentEpic?.orchestratorBotId ? "bot" : "person");
      setFormAttachments([]);
    }
  }

  function openTask(t: BotTask, askChanges = false) {
    setChanging(askChanges);
    setChangeNote("");
    syncFormState(t);
    setEditing(t);
  }

  function openNew(draft: TaskDraft) {
    setChanging(false);
    setChangeNote("");
    syncFormState(draft);
    setEditing(draft);
  }

  function closeDialog() {
    setChanging(false);
    setChangeNote("");
    setEditing(null);
  }

  async function act(fn: () => Promise<unknown>, close = false) {
    try {
      await fn();
      if (close) closeDialog();
    } catch (e) {
      fail(e);
    }
  }

  const matchesProject = (t: BotTask) => {
    if (!projectFilter) return true;
    if (projectFilter === "__none") return !t.projectId;
    return t.projectId === projectFilter;
  };

  const activeEpic = epicFilter ? epicMap.get(epicFilter) : undefined;
  const visibleTasks = workerTasks.filter((t) => matchesProject(t) && (!epicFilter || t.parentId === epicFilter));

  const isRunning = (t?: BotTask | null) => Boolean(t && t.status === "working" && !t.stoppedAt);
  const currentRunning = isRunning(current);

  const card = (t: BotTask) => {
    const bot = state.bots.find((b) => b.id === t.botId);
    const project = t.projectId ? projectMap.get(t.projectId) : undefined;
    const parentEpic = t.parentId ? epicMap.get(t.parentId) : undefined;
    const reviewer = t.status === "review" && t.reviewerBotId ? botName(t.reviewerBotId) : null;
    const orchestrator = !reviewer && t.orchestratorBotId ? botName(t.orchestratorBotId) : null;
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
          {(project || (parentEpic && !epicFilter)) && (
            <span className="task-tile-badges">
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
            </span>
          )}
          <span className="task-tile-title">{t.title}</span>
          <span className="task-meta">
            {bot ? <BotAvatar bot={bot} size={20} badge={false} state={running ? "thinking" : "idle"} /> : <span className="work-avatar-blank small" aria-hidden="true" />}
            <small>{bot?.name ?? "Anyone"}</small>
            {reviewer && <span className="task-reviewer-badge">Reviewing: {reviewer}</span>}
            {orchestrator && <span className="task-orch-badge">Orch: {orchestrator}</span>}
            {!!t.attachments?.length && (
              <span className="task-attach-badge" title={t.attachments.map((a) => a.name).join(", ")}>
                <Paperclip size={11} aria-hidden="true" />
                {t.attachments.length}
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
        ) : reviewer ? (
          <div className="task-tile-actions">
            <button type="button" className="btn soft small" aria-label={"Request changes for " + t.title} onClick={() => openTask(t, true)}>
              Request changes
            </button>
            <button type="button" className="btn soft small" aria-label={"Approve " + t.title} onClick={() => void act(() => api.moveTask(t.id, "done"))}>
              Approve
            </button>
          </div>
        ) : null}
      </article>
    );
  };

  const counted = lanes.map((lane) => ({
    ...lane,
    items: visibleTasks
      .filter((t) => (lane.status === "review" ? t.status === "review" && Boolean(t.reviewerBotId) : t.status === lane.status))
      .sort((a, b) => (lane.status === "done" ? b.updatedAt - a.updatedAt : 0)),
  }));

  const currentChildren = current?.kind === "epic" ? epicChildren(allActive, current.id) : [];

  return (
    <div className="page work-page tasks-page">
      <WorkBar
        work={work}
        tab="Tasks"
        add={{
          label: "New task",
          run: () => openNew({ status: "ready", kind: "task" }),
        }}
        lede="Group work into epics and link tasks to projects."
      />
      <WorkNeeds state={state} openChat={openChat} openTask={(t) => openTask(t)} requestChanges={(t) => openTask(t, true)} fail={fail} />

      {/* Filter bar: Project filter + New epic button */}
      <div className="task-toolbar" role="region" aria-label="Task filters">
        <div className="task-filter-pills" role="group" aria-label="Filter by project">
          <button
            type="button"
            className={"task-filter-pill" + (!projectFilter ? " active" : "")}
            onClick={() => setProjectFilter("")}
          >
            All projects
          </button>
          {projects.map((p) => (
            <button
              key={p.id}
              type="button"
              className={"task-filter-pill project-color " + (p.color ?? "") + (projectFilter === p.id ? " active" : "")}
              onClick={() => setProjectFilter((cur) => (cur === p.id ? "" : p.id))}
            >
              <span className="task-project-dot" aria-hidden="true" />
              {p.name}
            </button>
          ))}
          {allActive.some((t) => !t.projectId) && projects.length > 0 && (
            <button
              type="button"
              className={"task-filter-pill" + (projectFilter === "__none" ? " active" : "")}
              onClick={() => setProjectFilter((cur) => (cur === "__none" ? "" : "__none"))}
            >
              No project
            </button>
          )}
        </div>
        <button type="button" className="btn soft small task-new-epic-btn" onClick={() => openNew({ status: "later", kind: "epic" })}>
          <Layers size={14} aria-hidden="true" />
          New epic
        </button>
      </div>

      {/* Epics strip above the Kanban board */}
      {visibleEpics.length > 0 && (
        <section className="epic-strip-section" aria-label="Epics">
          <header className="epic-strip-head">
            <div className="epic-strip-lead">
              <span className="epic-strip-label">
                <Layers size={14} aria-hidden="true" />
                <strong>Epics</strong>
                <small>{openEpics.length}</small>
              </span>
              {doneEpics.length > 0 && (
                <button
                  type="button"
                  className={"task-filter-pill epic-done-toggle" + (showDoneEpics ? " active" : "")}
                  aria-pressed={showDoneEpics}
                  onClick={() => setShowDoneEpics((v) => !v)}
                >
                  <Check size={12} aria-hidden="true" />
                  {showDoneEpics ? "Hide completed" : "Completed (" + doneEpics.length + ")"}
                </button>
              )}
            </div>
            {activeEpic && (
              <div className="epic-active-filter">
                <span>
                  Filtering by <strong>{activeEpic.title}</strong>
                </span>
                {activeEpic.status === "done" ? (
                  <button type="button" className="btn soft small" onClick={() => void act(() => api.moveTask(activeEpic.id, "later"))}>
                    <RotateCcw size={13} aria-hidden="true" /> Reopen
                  </button>
                ) : (
                  <button type="button" className="btn soft small epic-done-btn" onClick={() => void act(() => api.moveTask(activeEpic.id, "done"))}>
                    <Check size={13} aria-hidden="true" /> Mark done
                  </button>
                )}
                <button type="button" className="btn soft small" onClick={() => openTask(activeEpic)}>
                  Edit epic
                </button>
                <button type="button" className="btn soft small" onClick={() => openNew({ status: "ready", kind: "task", parentId: activeEpic.id, projectId: activeEpic.projectId })}>
                  <Plus size={13} aria-hidden="true" /> Add child task
                </button>
                <button type="button" className="btn quiet small" onClick={() => setEpicFilter("")}>
                  <X size={13} aria-hidden="true" /> Clear
                </button>
              </div>
            )}
          </header>
          {shownEpics.length > 0 && (
            <div className="epic-strip" role="list">
              {shownEpics.map((epic) => {
                const kids = epicChildren(allActive, epic.id);
                const done = kids.filter((k) => k.status === "done").length;
                const inReview = kids.filter((k) => k.status === "review").length;
                const working = kids.filter((k) => k.status === "working").length;
                const pct = kids.length ? Math.round((done / kids.length) * 100) : 0;
                const orch = state.bots.find((b) => b.id === epic.orchestratorBotId);
                const project = epic.projectId ? projectMap.get(epic.projectId) : undefined;
                const selected = epicFilter === epic.id;
                const isDone = epic.status === "done";
                const allKidsDone = kids.length > 0 && done === kids.length;
                return (
                  <article
                    key={epic.id}
                    role="listitem"
                    className={"epic-card" + (selected ? " selected" : "") + (isDone ? " done" : "")}
                  >
                    <button
                      type="button"
                      className="epic-card-main"
                      aria-pressed={selected}
                      onClick={() => setEpicFilter((cur) => (cur === epic.id ? "" : epic.id))}
                    >
                      <div className="epic-card-top">
                        <span className={"epic-chip" + (isDone ? " done" : "")}>
                          {isDone ? <Check size={11} aria-hidden="true" /> : <Layers size={11} aria-hidden="true" />}
                          {isDone ? "Done" : "Epic"}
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
                          <span style={{ width: (isDone && !kids.length ? 100 : pct) + "%" }} />
                        </div>
                        <small>
                          {done}/{kids.length} done
                          {!isDone && inReview > 0 ? " · " + inReview + " in review" : ""}
                          {!isDone && working > 0 ? " · " + working + " working" : ""}
                        </small>
                      </div>
                    </button>
                    <div className="epic-card-foot">
                      <span className="epic-orch">
                        {orch ? (
                          <>
                            <BotAvatar bot={orch} size={18} badge={false} />
                            <small>Orch: {orch.name}</small>
                          </>
                        ) : (
                          <small>No orchestrator</small>
                        )}
                      </span>
                      <div className="epic-card-actions">
                        {isDone ? (
                          <button
                            type="button"
                            className="btn quiet small"
                            title="Reopen epic"
                            aria-label={"Reopen epic " + epic.title}
                            onClick={() => void act(() => api.moveTask(epic.id, "later"))}
                          >
                            <RotateCcw size={13} />
                          </button>
                        ) : allKidsDone ? (
                          <button
                            type="button"
                            className="btn soft small epic-done-btn"
                            title="Mark epic done"
                            onClick={() => void act(() => api.moveTask(epic.id, "done"))}
                          >
                            <Check size={13} aria-hidden="true" /> Mark done
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn quiet small"
                            title="Mark epic done"
                            aria-label={"Mark epic done: " + epic.title}
                            onClick={() => void act(() => api.moveTask(epic.id, "done"))}
                          >
                            <Check size={13} />
                          </button>
                        )}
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
                          title="Edit epic"
                          aria-label={"Edit epic " + epic.title}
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

      {/* The pipeline, left to right: each column is a stage, and a task moves along it. Drag a task to Later, Ready or Done. */}
      <div className="task-board" role="list" aria-label="Tasks by stage">
        {counted.map((lane, index) => {
          const droppable = ["later", "ready", "done"].includes(lane.status);
          const adds = lane.status === "later" || lane.status === "ready";
          return (
            <section
              key={lane.status}
              role="listitem"
              className={"task-col stage-" + lane.status + (dragged && droppable ? " drop" : "")}
              aria-label={lane.label + ", " + lane.items.length}
              onDragOver={(e) => droppable && dragged && e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (droppable && dragged) void act(() => api.moveTask(dragged, lane.status));
                setDragged("");
              }}
            >
              <header className="task-col-head">
                <span className="task-col-count">{lane.items.length}</span>
                <strong>{lane.label}</strong>
                {index < counted.length - 1 && <ChevronRight size={14} className="task-col-next" aria-hidden="true" />}
              </header>
              <div className="task-col-cards">
                {/* Done keeps its newest few in view; the rest fold away, as the phone's done toggle does. */}
                <Folded rows={lane.items.map(card)} limit={lane.status === "done" ? 4 : 12} />
                {!lane.items.length && !adds && <p className="task-col-empty">{dragged && droppable ? "Drop here" : lane.hint}</p>}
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

      <dialog ref={dialog} onCancel={closeDialog} className="task-dialog">
        {editing && (
          <form
            key={current?.id ?? "new-" + formKind}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const isEpic = formKind === "epic";
              const orchestratorBotId = formOrchestratorId || null;
              const review: TaskReviewMode =
                formReview === "auto"
                  ? "auto"
                  : orchestratorBotId
                    ? (formReview === "person" ? "person" : "bot")
                    : formReview === "bot"
                      ? "person"
                      : formReview;
              void act(
                () =>
                  api.saveTask({
                    id: current?.id,
                    kind: formKind,
                    title: String(f.get("title")),
                    body: String(f.get("body") ?? ""),
                    botId: isEpic ? null : (String(f.get("bot") ?? "") || null),
                    orchestratorBotId,
                    projectId: formProjectId || null,
                    parentId: isEpic ? null : (formParentId || null),
                    priority: String(f.get("priority")) as TaskPriority,
                    review,
                    attachments: formAttachments,
                    ...(!current && { status: editing.status as "later" | "ready" }),
                  }),
                true,
              );
            }}
          >
            <div className="sectionhead">
              <h2>{current ? (formKind === "epic" ? "Epic" : "Task") : (formKind === "epic" ? "New epic" : "New task")}</h2>
              <button type="button" aria-label="Close" onClick={closeDialog}>
                <X size={18} />
              </button>
            </div>
            {current?.kind === "epic" && current.status === "done" && (
              <p className="epic-done-banner">
                <Check size={14} aria-hidden="true" />
                <span>This epic is done. Reopen it anytime.</span>
              </p>
            )}
            {current?.status === "review" && current.reviewerBotId && (
              <p className="task-review-banner">
                Reviewing: <strong>{botName(current.reviewerBotId) ?? "Reviewer bot"}</strong> · Reviews run in a dedicated chat so main chats stay unblocked. You can still approve or send it back.
              </p>
            )}
            {current?.status === "blocked" && <p role="alert">Stuck: {current.problem}</p>}
            {current?.result && current.status !== "working" && (
              <div className="task-result panel-prose">
                <small>Result</small>
                <RichText text={current.result} />
              </div>
            )}
            {current?.status === "review" && changing && (
              <div className="task-change-box">
                <label>
                  Changes requested
                  <textarea
                    rows={3}
                    maxLength={4000}
                    autoFocus
                    placeholder="Tell the bot what to fix or change. It will continue in the same chat."
                    value={changeNote}
                    onChange={(e) => setChangeNote(e.target.value)}
                  />
                </label>
                <div className="actionrow">
                  <button type="button" className="btn soft small" onClick={() => setChanging(false)}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn primary small"
                    disabled={!changeNote.trim()}
                    onClick={() => void act(() => api.moveTask(current.id, "ready", { note: changeNote.trim() }), true)}
                  >
                    <Send size={14} /> Send back to Ready
                  </button>
                </div>
              </div>
            )}

            <div className="pref-columns">
              <label>
                Type
                <select
                  name="kind"
                  value={formKind}
                  disabled={currentRunning}
                  onChange={(e) => {
                    const next = e.target.value as TaskKind;
                    setFormKind(next);
                    if (next === "epic") setFormParentId("");
                  }}
                >
                  <option value="task">Task</option>
                  <option value="epic">Epic</option>
                </select>
              </label>
              <label>
                Priority
                <select name="priority" defaultValue={current?.priority ?? "normal"} disabled={currentRunning}>
                  {priorities.map((p) => (
                    <option key={p} value={p}>
                      {p[0].toUpperCase() + p.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label>
              Title
              <input name="title" required maxLength={160} defaultValue={current?.title} autoFocus={!current && !changing} disabled={currentRunning} />
            </label>
            <label>
              Details
              <textarea name="body" rows={6} maxLength={100000} defaultValue={current?.body} disabled={currentRunning} />
            </label>

            <div className="task-attachments-box">
              <div className="task-attachments-head">
                <small>Attachments{formAttachments.length ? ` (${formAttachments.length})` : ""}</small>
                {!currentRunning && (
                  <button
                    type="button"
                    className="btn soft small"
                    disabled={formAttachments.length >= 10}
                    onClick={() =>
                      void api
                        .chooseFiles()
                        .then((picked) => {
                          if (!picked?.length) return;
                          setFormAttachments((prev) => {
                            const seen = new Set(prev.map((a) => a.path));
                            const merged = [...prev];
                            for (const file of picked) {
                              if (merged.length >= 10 || seen.has(file.path)) continue;
                              seen.add(file.path);
                              merged.push(file);
                            }
                            return merged;
                          });
                        })
                        .catch(fail)
                    }
                  >
                    <Paperclip size={13} aria-hidden="true" /> Attach files
                  </button>
                )}
              </div>
              {formAttachments.length > 0 ? (
                <ul className="task-attachments-list">
                  {formAttachments.map((file) => (
                    <li key={file.path} className="task-attachment-chip">
                      <FileText size={13} aria-hidden="true" />
                      <span title={file.path}>{file.name}</span>
                      {!currentRunning && (
                        <button
                          type="button"
                          aria-label={"Remove " + file.name}
                          onClick={() => setFormAttachments((prev) => prev.filter((item) => item.path !== file.path))}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="epic-children-empty">Attach full plans, specs, or reference files (up to 10).</p>
              )}
            </div>

            <div className="pref-columns">
              <label>
                Project
                <select
                  name="project"
                  value={formProjectId}
                  disabled={currentRunning}
                  onChange={(e) => setFormProjectId(e.target.value)}
                >
                  <option value="">No project</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              {formKind !== "epic" ? (
                <label>
                  Epic
                  <select
                    name="parent"
                    value={formParentId}
                    disabled={currentRunning}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setFormParentId(nextId);
                      const picked = epicMap.get(nextId);
                      if (picked) {
                        if (!formProjectId && picked.projectId) setFormProjectId(picked.projectId);
                        if (!formOrchestratorId && picked.orchestratorBotId) {
                          setFormOrchestratorId(picked.orchestratorBotId);
                          if (formReview === "person") setFormReview("bot");
                        }
                      }
                    }}
                  >
                    <option value="">Standalone task</option>
                    {epics
                      .filter((ep) => ep.id !== current?.id && (ep.status !== "done" || ep.id === formParentId))
                      .map((ep) => (
                        <option key={ep.id} value={ep.id}>
                          {ep.title + (ep.status === "done" ? " (Done)" : "")}
                        </option>
                      ))}
                  </select>
                </label>
              ) : (
                <div />
              )}
            </div>

            <div className="pref-columns">
              {formKind !== "epic" ? (
                <label>
                  Assignee bot
                  <select name="bot" defaultValue={current?.botId ?? state.bots[0]?.id ?? ""} disabled={currentRunning}>
                    <option value="">Anyone</option>
                    {state.bots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <label>
                {formKind === "epic" ? "Orchestrator bot" : "Reviewer / orchestrator"}
                <select
                  name="orchestrator"
                  value={formOrchestratorId}
                  disabled={currentRunning}
                  onChange={(e) => {
                    const next = e.target.value;
                    setFormOrchestratorId(next);
                    if (next && formReview === "person") setFormReview("bot");
                    if (!next && formReview === "bot") setFormReview("person");
                  }}
                >
                  <option value="">None (person reviews)</option>
                  {state.bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </label>
              {formKind !== "epic" && (
                <label>
                  Review mode
                  <select
                    name="review"
                    value={formReview}
                    disabled={currentRunning}
                    onChange={(e) => setFormReview(e.target.value as TaskReviewMode)}
                  >
                    <option value="person">Person reviews</option>
                    <option value="bot" disabled={!formOrchestratorId && !(current?.parentId && epicMap.get(current.parentId)?.orchestratorBotId)}>
                      Orchestrator bot reviews
                    </option>
                    <option value="creator">Creator bot reviews</option>
                    <option value="auto">Auto-accept to Done</option>
                  </select>
                </label>
              )}
            </div>

            {current?.kind === "epic" && (
              <div className="epic-children-box">
                <div className="epic-children-head">
                  <small>Child tasks ({currentChildren.length})</small>
                  <button
                    type="button"
                    className="btn soft small"
                    onClick={() => openNew({ status: "ready", kind: "task", parentId: current.id, projectId: current.projectId })}
                  >
                    <Plus size={13} /> Add child task
                  </button>
                </div>
                {currentChildren.length > 0 ? (
                  <ul className="epic-children-list">
                    {currentChildren.map((child) => (
                      <li key={child.id}>
                        <button type="button" className="epic-child-row" onClick={() => openTask(child)}>
                          <span className={"epic-child-dot status-" + child.status} aria-hidden="true" />
                          <span className="epic-child-title">{child.title}</span>
                          <small>{botName(child.botId) ?? "Unassigned"} · {child.status}</small>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="epic-children-empty">No tasks in this epic yet.</p>
                )}
              </div>
            )}

            {!!current?.history?.length && (
              <div className="task-history">
                <small>History</small>
                <ul>
                  {current.history.slice(-8).reverse().map((h, idx) => (
                    <li key={h.at + "-" + idx}>
                      <span>
                        <strong>{h.byName ?? h.by}</strong> {h.from} → {h.to}
                      </span>
                      {h.note && <p>{h.note}</p>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="actionrow task-actions">
              {current?.chatId && (
                <button type="button" onClick={() => openChat(current.chatId!)}>
                  <MessageCircle size={15} /> Open chat
                </button>
              )}
              {current?.orchestrationChatId && (
                <button type="button" onClick={() => openChat(current.orchestrationChatId!)}>
                  <MessageCircle size={15} /> Orchestration chat
                </button>
              )}
              {current?.reviewChatId && current.reviewChatId !== current.orchestrationChatId && (
                <button type="button" onClick={() => openChat(current.reviewChatId!)}>
                  <MessageCircle size={15} /> Review chat
                </button>
              )}
              {current && current.kind === "epic" && current.status !== "done" && (
                <Button variant="glass" className="lg-compact" icon={<Check size={15} />} onClick={() => void act(() => api.moveTask(current.id, "done"), true)}>
                  Mark done
                </Button>
              )}
              {current && current.kind === "epic" && current.status === "done" && (
                <Button variant="glass" className="lg-compact" icon={<RotateCcw size={15} />} onClick={() => void act(() => api.moveTask(current.id, "later"), true)}>
                  Reopen
                </Button>
              )}
              {current && current.kind !== "epic" && ["later", "ready", "blocked"].includes(current.status) && current.botId && (
                <button type="button" onClick={() => void act(() => api.startTask(current.id), true)}>
                  <Play size={15} /> Start now
                </button>
              )}
              {current && current.kind !== "epic" && current.status === "review" && (
                <>
                  <button type="button" onClick={() => void act(() => api.moveTask(current.id, "done"), true)}>
                    <Check size={15} /> Approve
                  </button>
                  <button type="button" onClick={() => setChanging((v) => !v)}>
                    <RotateCcw size={15} /> Request changes
                  </button>
                  <button type="button" onClick={() => void act(() => api.moveTask(current.id, "later"), true)}>
                    Move to Later
                  </button>
                </>
              )}
              {current && current.kind !== "epic" && current.status === "done" && (
                <Button variant="glass" className="lg-compact" icon={<RotateCcw size={15} />} onClick={() => void act(() => api.moveTask(current.id, "ready"), true)}>
                  Reopen
                </Button>
              )}
              {current && current.kind !== "epic" && current.status === "blocked" && (
                <Button variant="glass" className="lg-compact" icon={<RotateCcw size={15} />} onClick={() => void act(() => api.moveTask(current.id, "ready"), true)}>
                  Retry
                </Button>
              )}
              {current && !currentRunning && (
                <Button variant="glass" destructive className="lg-compact" icon={<Trash2 size={15} />} onClick={() => void act(() => api.deleteTask(current.id), true)}>
                  Delete
                </Button>
              )}
              {!currentRunning && (
                <Button type="submit" variant="filled" className="lg-compact">
                  {current ? "Save" : formKind === "epic" ? "Add epic" : "Add task"}
                </Button>
              )}
            </div>
          </form>
        )}
      </dialog>
    </div>
  );
}
