// Slide-over Task Drawer for Desktop: full editable Actor roles (assignee, orchestrator, reviewers + rule),
// description, working notes, linked thread transcript preview/jump, PR summary, review actions, and history.
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { usePanelRows } from "./windowHistory";
import { FrostCard } from "./FrostSheet";
import A2uiSurface from "./A2uiSurface";
import { statusSurface } from "./shared/statusSurface";
import {
  Bot as BotIcon,
  Check,
  ExternalLink,
  FileText,
  GitPullRequest,
  Layers,
  MessageCircle,
  Paperclip,
  Play,
  Plus,
  RotateCcw,
  Send,
  StickyNote,
  Trash2,
  User,
  X,
} from "lucide-react";
import { Button } from "glisse";
import { BotAvatar } from "./Avatar";
import { RichText } from "./RichText";
import { useAsk } from "./Pages";
import { More } from "./SettingsRows";
import { StopExternalTask } from "./StopExternalTask";
import { externalActors } from "./shared/externalActors";
import { useExternalActors } from "./useExternalActors";
import type {
  Attachment,
  BotTask,
  Project,
  State,
  TaskActor,
  TaskKind,
  TaskPriority,
  TaskReviewMode,
  TaskReviewRule,
  TaskStatus,
  TaskWorkingNote,
} from "./types";
import {
  actorDisplayName,
  actorKey,
  effectiveAssignee,
  effectiveOrchestrator,
  effectiveReviewRule,
  effectiveReviewers,
  extractPrUrl,
  reviewProgress,
  sameActor,
  taskShortKey,
  type PersonOption,
} from "./shared/taskViews";
import { canOfferEnableBypassAndRetry, draftReviewers, findPipeline, pipelineIdOf } from "./shared/taskPipelines";
import { PipelinePicker, TaskPipelinePanel } from "./TaskPipeline";

const api = window.botkins;
const priorities: TaskPriority[] = ["low", "normal", "high", "urgent"];
/** A stage in words: "working" reads "Working". */
const statusLabel = (status: string) => (status ? status[0].toUpperCase() + status.slice(1) : "");
const statusOptions: TaskStatus[] = ["later", "ready", "review", "blocked", "done"];

export type TaskDraft = {
  status: "later" | "ready";
  kind?: TaskKind;
  projectId?: string;
  parentId?: string;
  /** Who a new task goes to at first; the primary bot without one. */
  botId?: string;
};

function encodeActor(actor: TaskActor | null | undefined): string {
  return actor ? `${actor.kind}:${actor.id}` : "";
}

function decodeActor(value: string): TaskActor | null {
  if (!value) return null;
  const idx = value.indexOf(":");
  if (idx <= 0) return null;
  const kind = value.slice(0, idx);
  const id = value.slice(idx + 1);
  if ((kind !== "bot" && kind !== "person" && kind !== "external") || !id) return null;
  return { kind, id };
}

export function ActorChip({
  actor,
  state,
  people,
  size = 18,
  prefix,
}: {
  actor: TaskActor | null | undefined;
  state: State;
  people: readonly PersonOption[];
  size?: number;
  prefix?: string;
}) {
  if (!actor) return <span className="task-actor-chip empty">Unassigned</span>;
  const bot = actor.kind === "bot" ? state.bots.find((b) => b.id === actor.id) : undefined;
  const label = actorDisplayName(actor, state.bots, people);
  return (
    <span className={"task-actor-chip kind-" + actor.kind}>
      {bot ? (
        <BotAvatar bot={bot} size={size} badge={false} />
      ) : actor.kind === "bot" ? (
        <BotIcon size={Math.max(12, size - 4)} aria-hidden="true" />
      ) : (
        <User size={Math.max(12, size - 4)} aria-hidden="true" />
      )}
      <span>{prefix ? `${prefix}: ${label}` : label}</span>
    </span>
  );
}

export function TaskDrawer({
  state,
  people,
  projects,
  epics,
  epicMap,
  editing,
  initialAskChanges,
  onClose,
  onOpenTask,
  onOpenNew,
  openChat,
  fail,
}: {
  state: State;
  people: readonly PersonOption[];
  projects: readonly Project[];
  epics: readonly BotTask[];
  epicMap: ReadonlyMap<string, BotTask>;
  editing: BotTask | TaskDraft | null;
  initialAskChanges: boolean;
  onClose: () => void;
  onOpenTask: (task: BotTask, askChanges?: boolean) => void;
  onOpenNew: (draft: TaskDraft) => void;
  openChat: (chatId: string) => void;
  fail: (e: unknown) => void;
}) {
  const current = editing && "id" in editing ? state.tasks?.find((t) => t.id === editing.id) : undefined;
  const isNew = Boolean(editing && !current);
  const currentRunning = Boolean(current && current.status === "working" && !current.stoppedAt);

  const [kind, setKind] = useState<TaskKind>("task");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [priority, setPriority] = useState<TaskPriority>("normal");
  const [status, setStatus] = useState<TaskStatus>("ready");
  const [projectId, setProjectId] = useState("");
  const [parentId, setParentId] = useState("");
  const [assignee, setAssignee] = useState<TaskActor | null>(null);
  const [orchestrator, setOrchestrator] = useState<TaskActor | null>(null);
  const [chosenReviewers, setReviewers] = useState<TaskActor[] | null>(null);
  const [reviewRule, setReviewRule] = useState<TaskReviewRule>("all");
  const [targetDate, setTargetDate] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [changing, setChanging] = useState(false);
  const [changeNote, setChangeNote] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [notes, setNotes] = useState<TaskWorkingNote[]>([]);
  const [reviewerPicker, setReviewerPicker] = useState("");
  const dialogs = useAsk();
  const [saving, setSaving] = useState(false);
  const [updateText, setUpdateText] = useState("");
  const [updateKind, setUpdateKind] = useState<"update" | "correction">("update");
  const [sendingUpdate, setSendingUpdate] = useState(false);
  const [updateFeedback, setUpdateFeedback] = useState<string | null>(null);
  // A pipeline for a new task (empty: its Epic's or project's, if any) or an Epic's bound pipeline ("task-pipelines-v1").
  const [pipelineId, setPipelineId] = useState("");
  const [shipBypass, setShipBypass] = useState<"inherit" | "bypass" | "require">("inherit");
  const [retryingBypass, setRetryingBypass] = useState(false);
  const isOwner = state.remote?.using?.member !== true && !(state.team && "me" in state.team);

  const editKey = current ? current.id : editing ? "new:" + (editing.kind ?? "task") + ":" + (editing.parentId ?? "") + ":" + (editing.projectId ?? "") : "";
  const directory = useExternalActors(state.remote?.using, isOwner ? editKey : undefined);
  const external = externalActors(directory.agents, state.bots, "tasks", current?.id, projectId);
  const externalOptions = external.length > 0 && <optgroup label="External agents">
    {external.map(agent => <option key={agent.id} value={"external:" + agent.id}>{agent.name}</option>)}
  </optgroup>;

  useEffect(() => {
    if (!editing) return;
    setConfirmDelete(false);
    setChanging(initialAskChanges);
    setChangeNote("");
    setUpdateText("");
    setUpdateKind("update");
    setUpdateFeedback(null);
    if (current) {
      const parentEpic = current.parentId ? epicMap.get(current.parentId) : undefined;
      setKind(current.kind === "epic" ? "epic" : "task");
      setTitle(current.title);
      setBody(current.body ?? "");
      setPriority(current.priority);
      setStatus(current.status === "archived" ? "later" : current.status);
      setProjectId(current.projectId ?? "");
      setParentId(current.parentId ?? "");
      setAssignee(effectiveAssignee(current));
      setOrchestrator(effectiveOrchestrator(current));
      setReviewers(effectiveReviewers(current, parentEpic));
      setReviewRule(effectiveReviewRule(current));
      setTargetDate(current.targetDate ?? "");
      setAttachments(current.attachments ? [...current.attachments] : []);
      setPipelineId(current.pipelineId ?? "");
      setShipBypass(current.shipBypassRules === true ? "bypass" : current.shipBypassRules === false ? "require" : "inherit");
    } else if (!("id" in editing)) {
      const k: TaskKind = editing.kind ?? "task";
      const parentEpic = editing.parentId ? epicMap.get(editing.parentId) : undefined;
      setKind(k);
      setTitle("");
      setBody("");
      setPriority("normal");
      setStatus(editing.status);
      setProjectId(editing.projectId ?? parentEpic?.projectId ?? "");
      setParentId(k === "epic" ? "" : (editing.parentId ?? ""));
      const defaultBot = editing.botId ?? state.bots[0]?.id;
      setAssignee(k === "epic" ? null : (defaultBot ? { kind: "bot", id: defaultBot } : null));
      setOrchestrator(parentEpic ? effectiveOrchestrator(parentEpic) : null);
      setReviewers(null);
      setReviewRule("all");
      setTargetDate("");
      setAttachments([]);
      setPipelineId("");
      setShipBypass("inherit");
    }
  }, [editKey, initialAskChanges]);

  // Fetch working notes for the opened task.
  useEffect(() => {
    let alive = true;
    if (!current?.id || typeof api.taskNotes !== "function") {
      setNotes([]);
      return;
    }
    void api
      .taskNotes(current.id)
      .then((list) => {
        if (alive) setNotes(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (alive) setNotes([]);
      });
    return () => {
      alive = false;
    };
  }, [current?.id, current?.updatedAt]);

  // Escape key closes drawer. It listens from the moment the drawer shows: an ordinary effect can run
  // after that, and the page under an open drawer leaves the press to it, so a quick one was lost.
  useLayoutEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("dialog:modal")) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, onClose]);

  const linkedChat = useMemo(() => {
    if (!current) return undefined;
    const cid = current.chatId ?? current.orchestrationChatId ?? current.reviewChatId;
    return cid ? state.chats.find((c) => c.id === cid) : undefined;
  }, [current, state.chats]);

  const recentMessages = usePanelRows(linkedChat, "recent");
  const prUrl = useMemo(() => (current ? extractPrUrl(current) : null), [current]);
  const parentEpic = current?.parentId ? epicMap.get(current.parentId) : undefined;
  const revState = useMemo(() => (current ? reviewProgress(current, parentEpic) : null), [current, parentEpic]);
  const children = useMemo(
    () => (current?.kind === "epic" ? (state.tasks ?? []).filter((t) => t.kind !== "epic" && t.status !== "archived" && t.parentId === current.id) : []),
    [current, state.tasks],
  );

  const selectedProject = useMemo(() => (projectId ? projects.find((p) => p.id === projectId) : undefined), [projectId, projects]);
  const draftEpic = editing?.parentId ? epicMap.get(editing.parentId) : undefined;
  const reviewers = chosenReviewers ?? (kind === "epic" ? [] : draftReviewers(
    pipelineId || pipelineIdOf({ id: "new", status, projectId, parentId }, { tasks: state.tasks, projects }),
    orchestrator, selectedProject?.coordinator?.botId, draftEpic && effectiveOrchestrator(draftEpic),
  ));
  const currentProject = useMemo(() => (current?.projectId ? projects.find((p) => p.id === current.projectId) : undefined), [current?.projectId, projects]);
  const showShipMergeRules = useMemo(() => {
    if (kind === "epic") return false;
    if (shipBypass !== "inherit") return true;
    if (selectedProject && (selectedProject.folder || selectedProject.folders?.length || selectedProject.defaultPipelineId || selectedProject.shipBypassRules)) return true;
    const effPipe = pipelineId || pipelineIdOf({ id: current?.id ?? "new", status: current?.status ?? "later", parentId: parentId || undefined, projectId: projectId || undefined, pipelineId: current?.pipelineId }, { tasks: state.tasks ?? [], projects });
    return Boolean(effPipe || current?.branch || current?.prUrl || typeof current?.shipBypassRules === "boolean");
  }, [kind, shipBypass, selectedProject, pipelineId, current, parentId, projectId, state.tasks, projects]);

  if (!editing) return null;

  async function runAction(fn: () => Promise<unknown>, closeAfter = false) {
    try {
      await fn();
      if (closeAfter) onClose();
    } catch (e) {
      fail(e);
    }
  }

  async function enableBypassAndRetry(t: BotTask) {
    if (retryingBypass) return;
    setRetryingBypass(true);
    try {
      await api.saveTask({
        id: t.id,
        title: t.title,
        body: t.body ?? "",
        priority: t.priority,
        botId: t.botId,
        ...(t.assignee !== undefined && { assignee: t.assignee }),
        shipBypassRules: true,
      });
      setShipBypass("bypass");
      await api.moveTask(t.id, "ready");
      onClose();
    } catch (e) {
      fail(e);
    } finally {
      setRetryingBypass(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim() || saving) return;
    setSaving(true);
    try {
      const isEpic = kind === "epic";
      const hasBotReviewer = reviewers.some((r) => r.kind !== "person");
      const hasPersonReviewer = reviewers.some((r) => r.kind === "person");
      const derivedReview: TaskReviewMode = !reviewers.length
        ? "auto"
        : hasBotReviewer && !hasPersonReviewer
          ? "bot"
          : "person";
      const nextShipBypass = shipBypass === "bypass" ? true : shipBypass === "require" ? false : null;
      const prevShipBypass = typeof current?.shipBypassRules === "boolean" ? current.shipBypassRules : null;
      await api.saveTask({
        id: current?.id,
        kind,
        title: title.trim(),
        body,
        assignee: isEpic ? null : assignee,
        botId: isEpic ? null : (assignee?.kind === "bot" ? assignee.id : null),
        orchestrator,
        orchestratorBotId: orchestrator?.kind === "bot" ? orchestrator.id : null,
        reviewers: isEpic ? [] : reviewers,
        reviewRule: isEpic ? null : reviewRule,
        review: isEpic ? undefined : derivedReview,
        targetDate: targetDate.trim() || null,
        projectId: projectId || null,
        parentId: isEpic ? null : (parentId || null),
        priority,
        attachments,
        ...(!isEpic && nextShipBypass !== prevShipBypass ? { shipBypassRules: nextShipBypass } : {}),
        // An Epic binds its pipeline here; a new task may pick one (else it follows its Epic or project).
        ...(api.setTaskPipeline && (isEpic || isNew) && (pipelineId || current?.pipelineId) && pipelineId !== (current?.pipelineId ?? "") ? { pipelineId: pipelineId || null } : {}),
        ...(isNew ? { status: isEpic ? "later" : (status === "ready" ? "ready" : "later") } : {}),
      });
      onClose();
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  }

  const addReviewer = (encoded: string) => {
    const actor = decodeActor(encoded);
    if (!actor) return;
    if (!reviewers.some((r) => sameActor(r, actor))) setReviewers([...reviewers, actor]);
    setReviewerPicker("");
  };

  const reviewerName = (r: TaskActor) => r.kind === "external"
    ? external.find(a => a.id === r.id)?.name ?? `${actorDisplayName(r, state.bots, people)} (unavailable)`
    : actorDisplayName(r, state.bots, people);
  const removeReviewer = async (target: TaskActor) => {
    if (!await dialogs.ask({
      title: `Remove ${reviewerName(target)} as a reviewer?`, confirm: "Remove reviewer", danger: true,
      body: reviewers.length === 1 ? "Saving will turn on auto-accept for this task." : "The change takes effect when you save.",
    })) return;
    setReviewers(reviewers.filter((r) => !sameActor(r, target)));
  };

  async function sendUpdate() {
    if (!current || !api.interjectTask || !updateText.trim() || sendingUpdate) return;
    setSendingUpdate(true);
    setUpdateFeedback(null);
    try {
      const res = await api.interjectTask(current.id, updateText.trim(), { kind: updateKind });
      setUpdateText("");
      setUpdateFeedback(
        res?.deliveryNote
          ? res.deliveryNote
          : res?.delivery === "steered"
            ? "Sent. The bot has it now."
            : "Sent. The bot reads it at its next turn.",
      );
    } catch (err) {
      fail(err);
    } finally {
      setSendingUpdate(false);
    }
  }


  // The fields that change place: in sight when the task was started from them, under More otherwise.
  const placed = isNew && "status" in editing && !!((editing as TaskDraft).projectId || (editing as TaskDraft).parentId);
  const startProject = projects.find((p) => p.id === (current?.projectId ?? editing.projectId ?? draftEpic?.projectId));
  const startsBypassed = isOwner && (current?.shipBypassRules ?? !!startProject?.shipBypassRules);
  // Access stays in sight: said outside the fold for whatever is chosen now.
  const allowsBypass = isOwner && kind !== "epic" && (shipBypass === "bypass" || (shipBypass === "inherit" && !!selectedProject?.shipBypassRules));
  const startedWithFiles = !!current?.attachments?.length;
  const projectField = (
    <label>
      Project
      <select value={projectId} disabled={currentRunning} onChange={(e) => setProjectId(e.target.value)}>
        <option value="">No project</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  );
  const epicField = (
    <label>
      Epic
      <select
        value={parentId}
        disabled={currentRunning}
        onChange={(e) => {
          const nextId = e.target.value;
          setParentId(nextId);
          const picked = epicMap.get(nextId);
          if (picked) {
            if (!projectId && picked.projectId) setProjectId(picked.projectId);
            if (!orchestrator) {
              const epOrch = effectiveOrchestrator(picked);
              if (epOrch) setOrchestrator(epOrch);
            }
          }
        }}
      >
        <option value="">Standalone task</option>
        {epics
          .filter((ep) => ep.id !== current?.id && (ep.status !== "done" || ep.id === parentId))
          .map((ep) => (
            <option key={ep.id} value={ep.id}>
              {ep.title + (ep.status === "done" ? " (Done)" : "")}
            </option>
          ))}
      </select>
    </label>
  );
  const attachmentsBox = (
    <div className="task-attachments-box">
      <div className="task-attachments-head">
        <small>Attachments{attachments.length ? ` (${attachments.length})` : ""}</small>
        <button
          type="button"
          className="btn soft small"
          disabled={attachments.length >= 10}
          onClick={() =>
            void api
              .chooseFiles()
              .then((picked) => {
                if (!picked?.length) return;
                setAttachments((prev) => {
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
      </div>
      {attachments.length > 0 && (
        <ul className="task-attachments-list">
          {attachments.map((file) => (
            <li key={file.path} className="task-attachment-chip">
              <FileText size={13} aria-hidden="true" />
              <span title={file.path}>{file.name}</span>
              <button
                type="button"
                aria-label={"Remove " + file.name}
                onClick={() => setAttachments((prev) => prev.filter((item) => item.path !== file.path))}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  return (
    <div className="task-drawer-backdrop" onClick={onClose}>
      <aside
        className="task-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={current ? `${current.kind === "epic" ? "Epic" : "Task"}: ${current.title}` : kind === "epic" ? "New epic" : "New task"}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="task-drawer-head">
          <div className="task-drawer-head-title">
            {current && <span className="task-key-badge">{taskShortKey(current)}</span>}
            <h2>{current ? (kind === "epic" ? "Epic" : "Task") : kind === "epic" ? "New epic" : "New task"}</h2>
            {current && <span className={"task-status-pill status-" + current.status}>{statusLabel(current.status)}</span>}
          </div>
          <button type="button" className="btn quiet small" aria-label="Close drawer" onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        <form className="task-drawer-body" onSubmit={(e) => void handleSubmit(e)}>
          {/* Banners for blocked / review state */}
          {current?.status === "blocked" && (
            <div className="task-drawer-alert" role="alert">
              <p>Blocked: {current.problem || "Needs attention"}</p>
              {isOwner && canOfferEnableBypassAndRetry(current, currentProject) && (
                <div className="task-drawer-alert-actions">
                  <button
                    type="button"
                    className="btn primary small"
                    disabled={retryingBypass}
                    onClick={() => void enableBypassAndRetry(current)}
                  >
                    <RotateCcw size={13} aria-hidden="true" /> {retryingBypass ? "Retrying…" : "Bypass rules and retry"}
                  </button>
                  <button
                    type="button"
                    className="btn soft small"
                    disabled={retryingBypass}
                    onClick={() => void runAction(() => api.moveTask(current.id, "ready"), true)}
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>
          )}
          {current && current.kind !== "epic" && current.stageId && findPipeline(state.workflows, current.pipelineId) && (
            <TaskPipelinePanel task={current} pipeline={findPipeline(state.workflows, current.pipelineId)!} state={state} people={people} openChat={openChat} fail={fail} onApproved={onClose} />
          )}
          {current?.status === "review" && revState && !current.gate && (
            <FrostCard title={current.title} key={current.runId || current.id} autoOpen={initialAskChanges}>
            <div className="task-review-summary">
              <A2uiSurface chatId={current.chatId ?? ""} readOnly surface={statusSurface({
                id: `review-${current.id}`, title: current.title, summary: current.result,
                caption: `Review (${revState.rule === "any" ? "any reviewer" : "all reviewers"} · ${revState.approved.length}/${revState.reviewers.length} approved)`,
              })} />
              <div className="task-review-summary-head">
                <div className="task-review-summary-actions">
                  <button
                    type="button"
                    className="btn primary small"
                    onClick={() => void runAction(() => (api.reviewTask ? api.reviewTask(current.id, "approved") : api.moveTask(current.id, "done")), true)}
                  >
                    <Check size={14} aria-hidden="true" /> Approve
                  </button>
                  <button type="button" className="btn soft small" onClick={() => setChanging((v) => !v)}>
                    <RotateCcw size={14} aria-hidden="true" /> Request changes
                  </button>
                </div>
              </div>
              {revState.reviewers.length > 0 && (
                <div className="task-reviewer-decisions">
                  {revState.reviewers.map((r) => {
                    const dec = current.reviewDecisions?.[actorKey(r)];
                    return (
                      <span
                        key={actorKey(r)}
                        className={"task-decision-pill " + (dec?.decision ?? "pending")}
                      >
                        {actorDisplayName(r, state.bots, people)} · {dec ? (dec.decision === "approved" ? "Approved" : "Changes") : "Pending"}
                      </span>
                    );
                  })}
                </div>
              )}
              {changing && (
                <div className="task-change-box">
                  <label>
                    Changes requested
                    <textarea
                      rows={3}
                      maxLength={4000}
                      autoFocus
                      placeholder="Explain what to fix. Bot assignees continue in the same chat."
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
                      onClick={() =>
                        void runAction(
                          () =>
                            api.reviewTask
                              ? api.reviewTask(current.id, "changes_requested", changeNote.trim())
                              : api.moveTask(current.id, "ready", { note: changeNote.trim() }),
                          true,
                        )
                      }
                    >
                      <Send size={14} aria-hidden="true" /> Send back to Ready
                    </button>
                  </div>
                </div>
              )}
            </div>
            </FrostCard>
          )}

          {/* Core fields */}
          <label>
            Title
            <input
              name="title"
              required
              maxLength={160}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              autoFocus={isNew}
            />
          </label>

          {/* What the task came to: its result, pull request, chat and notes */}
          {current?.result && current.status !== "working" && (
            <div className="task-result panel-prose">
              <small>Latest result</small>
              <RichText text={current.result} />
            </div>
          )}

          {/* PR summary */}
          {prUrl && (
            <div className="task-drawer-card">
              <div className="task-drawer-card-head">
                <span>
                  <GitPullRequest size={14} aria-hidden="true" /> Pull request
                </span>
                <button type="button" className="btn quiet small" onClick={() => void api.openLink(prUrl)}>
                  <ExternalLink size={13} aria-hidden="true" /> Open
                </button>
              </div>
              <small className="task-drawer-pr-url">{prUrl}</small>
            </div>
          )}

          {/* The chat: its last messages, and the way in */}
          {linkedChat && (
            <div className="task-drawer-card">
              <div className="task-drawer-card-head">
                <span>
                  <MessageCircle size={14} aria-hidden="true" /> Chat · {linkedChat.title}
                </span>
                {current?.status === "working" && current.chatId === linkedChat.id && <StopExternalTask chat={linkedChat} state={state} fail={fail} />}
                <button type="button" className="btn soft small" onClick={() => openChat(linkedChat.id)}>
                  Open chat
                </button>
              </div>
              {recentMessages.length > 0 ? (
                <ul className="task-thread-preview">
                  {recentMessages.map((msg, idx) => (
                    <li key={idx} className={"role-" + msg.role}>
                      <strong>{msg.role === "user" ? "Prompt" : "Reply"}</strong>
                      <p>{msg.text.slice(0, 240)}{msg.text.length > 240 ? "…" : ""}</p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="epic-children-empty">No messages yet.</p>
              )}
            </div>
          )}

          {/* Working notes, once there are any */}
          {current && notes.length > 0 && (
            <div className="task-drawer-card">
              <div className="task-drawer-card-head">
                <span>
                  <StickyNote size={14} aria-hidden="true" /> Working notes ({notes.length})
                </span>
              </div>
              <ul className="task-notes-list">
                {notes.map((n) => (
                  <li key={n.id} className={"note-kind-" + n.kind}>
                    <span className="note-badge">{n.kind}</span>
                    <span>{n.text}</span>
                    <small>{n.by}</small>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <label>
            Description
            <textarea
              name="body"
              rows={5}
              maxLength={100000}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Acceptance criteria, context, links, or specs"
            />
          </label>

          <div className="task-drawer-grid">
            {kind !== "epic" && (
              <label>
                Assignee
                <select value={encodeActor(assignee)} disabled={currentRunning} onChange={(e) => setAssignee(decodeActor(e.target.value))}>
                  <option value="">Unassigned</option>
                  {assignee?.kind === "external" && !external.some(a => a.id === assignee.id) && (
                    <option value={encodeActor(assignee)} disabled>{actorDisplayName(assignee, state.bots, people)} (unavailable)</option>
                  )}
                  {directory.error && <option disabled>{directory.error}</option>}
                  {externalOptions}
                  <optgroup label="Bots">
                    {state.bots.map((b) => (
                      <option key={"bot:" + b.id} value={"bot:" + b.id}>
                        {b.name}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="People">
                    {people.map((p) => (
                      <option key={"person:" + p.id} value={"person:" + p.id}>
                        {p.name}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </label>
            )}
            {isNew && kind !== "epic" ? (
              <label>
                Start
                <select value={status === "ready" ? "ready" : "later"} onChange={(e) => setStatus(e.target.value as TaskStatus)}>
                  <option value="ready">Ready</option>
                  <option value="later">Later</option>
                </select>
              </label>
            ) : current && !currentRunning && current.stageId && findPipeline(state.workflows, current.pipelineId) ? (
              <label>
                Stage
                <select
                  value={current.status === "done" ? "done" : current.stageId}
                  onChange={(e) => api.moveTaskStage && void runAction(() => api.moveTaskStage!(current.id, e.target.value))}
                >
                  {findPipeline(state.workflows, current.pipelineId)!.stages.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.name}
                    </option>
                  ))}
                  <option value="done">Done</option>
                </select>
              </label>
            ) : current && !currentRunning ? (
              <label>
                Stage
                <select
                  value={current.status === "archived" ? "later" : current.status}
                  onChange={(e) => void runAction(() => api.moveTask(current.id, e.target.value as TaskStatus))}
                >
                  {statusOptions.map((st) => (
                    <option key={st} value={st}>
                      {st[0].toUpperCase() + st.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {!isNew && (
              <label>
                Priority
                <select value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)}>
                  {priorities.map((p) => (
                    <option key={p} value={p}>
                      {p[0].toUpperCase() + p.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {kind === "epic" && isNew && projectField}
            {kind === "epic" && (
              <label>
                Target date
                <input
                  type="date"
                  value={targetDate}
                  onChange={(e) => setTargetDate(e.target.value)}
                />
              </label>
            )}
          </div>

          {/* Where a new task goes, when it was started from a project or an epic */}
          {placed && kind !== "epic" && <div className="task-drawer-grid two">{projectField}{epicField}</div>}
          {startedWithFiles && attachmentsBox}

          {/* Epic child tasks */}
          {current?.kind === "epic" && (
            <div className="epic-children-box">
              <div className="epic-children-head">
                <small>
                  <Layers size={12} aria-hidden="true" /> Tasks ({children.length})
                </small>
                <button
                  type="button"
                  className="btn soft small"
                  onClick={() => onOpenNew({ status: "ready", kind: "task", parentId: current.id, projectId: current.projectId })}
                >
                  <Plus size={13} /> Add task
                </button>
              </div>
              {children.length > 0 ? (
                <ul className="epic-children-list">
                  {children.map((child) => (
                    <li key={child.id}>
                      <button type="button" className="epic-child-row" onClick={() => onOpenTask(child)}>
                        <span className={"epic-child-dot status-" + child.status} aria-hidden="true" />
                        <span className="epic-child-title">{child.title}</span>
                        <small>
                          {actorDisplayName(effectiveAssignee(child), state.bots, people)} · {statusLabel(child.status)}
                        </small>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="epic-children-empty">No tasks in this epic yet.</p>
              )}
            </div>
          )}

          {/* Live updates / Add an update box */}
          {current && api.interjectTask && (
            <div className="task-updates-card">
              <div className="task-drawer-card-head">
                <span>
                  <Send size={14} aria-hidden="true" /> Add an update
                  {current.updates?.length ? ` (${current.updates.length})` : ""}
                </span>
                <div className="segmented" role="group" aria-label="Update kind">
                  <button
                    type="button"
                    aria-pressed={updateKind === "update"}
                    onClick={() => setUpdateKind("update")}
                  >
                    Update
                  </button>
                  <button
                    type="button"
                    aria-pressed={updateKind === "correction"}
                    onClick={() => setUpdateKind("correction")}
                  >
                    Correction
                  </button>
                </div>
              </div>
              <div className="task-update-compose">
                <textarea
                  rows={2}
                  maxLength={4000}
                  aria-label="Add an update"
                  placeholder="Tell the bot what changed"
                  value={updateText}
                  onChange={(e) => setUpdateText(e.target.value)}
                />
                <div className="task-update-compose-foot">
                  <small className="task-update-hint">
                    {updateFeedback ?? (currentRunning ? "Some bots read it now, others at their next turn." : "The bot reads it at its next turn.")}
                  </small>
                  <button
                    type="button"
                    className="btn soft small"
                    disabled={sendingUpdate || !updateText.trim()}
                    onClick={() => void sendUpdate()}
                  >
                    <Send size={13} aria-hidden="true" /> {sendingUpdate ? "Sending…" : "Send"}
                  </button>
                </div>
              </div>
              {!!current.updates?.length && (
                <ul className="task-updates-list">
                  {current.updates.slice(-8).reverse().map((u) => (
                    <li key={u.id} className="task-update-item">
                      <div className="task-update-meta">
                        <strong>{u.byName}</strong>
                        <span className="task-update-kind-tag">{u.kind.replace("_", " ")}</span>
                        <span className={"task-update-delivery delivery-" + (u.delivery ?? "queued")}>
                          {u.deliveryNote || (u.delivery === "steered" ? "Read now" : "Next turn")}
                        </span>
                      </div>
                      <p>{u.text}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {allowsBypass && <small className="task-ship-bypass-note" role="status">Ship can merge past branch rules once required checks pass.</small>}

          {/* Everything else a task can have. Open from the start when Ship may merge past branch rules. */}
          <More key={"more-" + editKey} label={current ? "More" : "More options"} open={startsBypassed}>
            {!startedWithFiles && attachmentsBox}
            <div className="task-drawer-grid two">
              {!(kind === "epic" ? isNew : placed) && projectField}
              {!placed && kind !== "epic" && epicField}
              {isNew && (
                <label>
                  Priority
                  <select value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)}>
                    {priorities.map((p) => (
                      <option key={p} value={p}>
                        {p[0].toUpperCase() + p.slice(1)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                Type
                <select
                  value={kind}
                  disabled={currentRunning}
                  onChange={(e) => {
                    const next = e.target.value as TaskKind;
                    setKind(next);
                    if (next === "epic") {
                      setParentId("");
                      setAssignee(null);
                    }
                  }}
                >
                  <option value="task">Task</option>
                  <option value="epic">Epic</option>
                </select>
              </label>
              <label>
                Orchestrator
                <select value={encodeActor(orchestrator)} onChange={(e) => setOrchestrator(decodeActor(e.target.value))}>
                  <option value="">None (inherit from epic)</option>
                  <optgroup label="Bots">
                    {state.bots.map((b) => (
                      <option key={"bot:" + b.id} value={"bot:" + b.id}>
                        {b.name}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="People">
                    {people.map((p) => (
                      <option key={"person:" + p.id} value={"person:" + p.id}>
                        {p.name}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </label>
            </div>
            {kind !== "epic" && (
              <div className="task-reviewers-editor">
                <div className="task-reviewers-head">
                  <span>Reviewers</span>
                  <select
                    aria-label="Review rule"
                    value={reviewRule}
                    onChange={(e) => setReviewRule(e.target.value as TaskReviewRule)}
                    className="task-review-rule-select"
                  >
                    <option value="all">All must approve</option>
                    <option value="any">Any one approves</option>
                  </select>
                </div>
                <div className="task-reviewers-chips">
                  {reviewers.length === 0 ? (
                    <span className="task-actor-chip empty">Auto-accept (no reviewers)</span>
                  ) : (
                    reviewers.map((r) => (
                      <span key={actorKey(r)} className={"task-actor-chip kind-" + r.kind}>
                        {r.kind === "bot" ? <BotIcon size={12} aria-hidden="true" /> : <User size={12} aria-hidden="true" />}
                        <span>{reviewerName(r)}</span>
                        <button
                          type="button"
                          className="task-chip-remove"
                          aria-label={"Remove reviewer " + reviewerName(r)}
                          onClick={() => void removeReviewer(r)}
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      </span>
                    ))
                  )}
                </div>
                <select
                  aria-label="Add reviewer"
                  value={reviewerPicker}
                  onChange={(e) => addReviewer(e.target.value)}
                >
                  <option value="">+ Add reviewer</option>
                  {externalOptions}
                  <optgroup label="People">
                    {people.map((p) => (
                      <option key={"person:" + p.id} value={"person:" + p.id}>
                        {p.name}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="Bots">
                    {state.bots.map((b) => (
                      <option key={"bot:" + b.id} value={"bot:" + b.id}>
                        {b.name}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </div>
            )}
            {api.setTaskPipeline && (kind === "epic" || isNew || !current?.stageId) && (
              <PipelinePicker
                state={state}
                projectId={projectId || null}
                value={pipelineId}
                disabled={currentRunning}
                label={kind === "epic" ? "Pipeline for its tasks" : "Pipeline"}
                noneLabel={
                  kind === "epic"
                    ? "None (plain lanes)"
                    : (() => {
                        const inherited = findPipeline(
                          state.workflows,
                          pipelineIdOf({ id: "new", status: "later", parentId: parentId || undefined, projectId: projectId || undefined }, { tasks: state.tasks ?? [], projects }),
                        );
                        return inherited ? "From its " + (parentId && epicMap.get(parentId)?.pipelineId ? "epic" : "project") + ": " + inherited.name : "None (plain lanes)";
                      })()
                }
                onChange={(id) => {
                  setPipelineId(id);
                  // A task already on the board enters or leaves the pipeline at once.
                  if (current && current.kind !== "epic" && api.setTaskPipeline) void runAction(() => api.setTaskPipeline!(current.id, id || null));
                }}
              />
            )}

            {showShipMergeRules && isOwner && (
              <div className="task-ship-bypass">
                <span className="task-ship-bypass-label">Ship merge rules</span>
                <div className="segmented" role="group" aria-label="Ship merge rules">
                  {(
                    [
                      ["inherit", `Inherit (${selectedProject?.shipBypassRules ? "On" : "Off"})`],
                      ["bypass", "Bypass rules"],
                      ["require", "Require rules"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={shipBypass === value}
                      disabled={saving}
                      onClick={() => setShipBypass(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* History */}
            {!!current?.history?.length && (
              <div className="task-history">
                <small>History</small>
                <ul>
                  {current.history.slice(-10).reverse().map((h, idx) => (
                    <li key={h.at + "-" + idx}>
                      <span>
                        <strong>{h.byName ?? h.by}</strong> {statusLabel(h.from)} → {statusLabel(h.to)}
                      </span>
                      {h.note && <p>{h.note}</p>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

          </More>
          {dialogs.node}

          {/* Delete confirmation pop-up inline bar (Colt's rule: every delete confirms before running) */}
          {confirmDelete && current && (
            <div className="task-delete-confirm" role="alertdialog" aria-label="Confirm delete">
              <span>Delete “{current.title}”? This cannot be undone.</span>
              <div className="actionrow">
                <button type="button" className="btn soft small" onClick={() => setConfirmDelete(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn danger small"
                  onClick={() => void runAction(() => api.deleteTask(current.id), true)}
                >
                  {current.kind === "epic" ? "Delete epic" : "Delete task"}
                </button>
              </div>
            </div>
          )}

          {/* Footer actions */}
          <footer className="task-drawer-foot">
            <div className="task-drawer-foot-left">
              {current && current.kind !== "epic" && ["later", "ready", "blocked"].includes(current.status) && current.botId && (
                <button type="button" className="btn soft small" onClick={() => void runAction(() => api.startTask(current.id), true)}>
                  <Play size={14} aria-hidden="true" /> Start now
                </button>
              )}
              {current?.orchestrationChatId && current.orchestrationChatId !== linkedChat?.id && (
                <button type="button" className="btn soft small" onClick={() => openChat(current.orchestrationChatId!)}>
                  <MessageCircle size={14} aria-hidden="true" /> Open orchestration chat
                </button>
              )}
              {current && !currentRunning && !confirmDelete && (
                <Button variant="glass" destructive className="lg-compact" icon={<Trash2 size={14} />} onClick={() => setConfirmDelete(true)}>
                  Delete
                </Button>
              )}
            </div>
            <Button type="submit" variant="filled" className="lg-compact" disabled={saving || !title.trim()}>
              {current ? "Save" : kind === "epic" ? "Add epic" : "Add task"}
            </Button>
          </footer>
        </form>
      </aside>
    </div>
  );
}
