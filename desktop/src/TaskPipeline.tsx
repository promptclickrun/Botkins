// A task's pipeline in the window ("task-pipelines-v1"): the stage strip and stage history in the Task Drawer, the
// gate's approve / send back controls, and the pipeline picker used by the drawer, the project's settings and Epics.
// The plain logic is shared with the phone in src/shared/taskPipelines.ts.
import { useId, useState } from "react";
import { FrostCard } from "./FrostSheet";
import A2uiSurface from "./A2uiSurface";
import { statusSurface } from "./shared/statusSurface";
import { Check, CircleDot, GitMerge, RotateCcw, Send, Workflow } from "lucide-react";
import { Switch } from "glisse";
const api = window.botkins;
import type { BotTask, State } from "./types";
import {
  ACTION_CHOICES,
  GATE_CHOICES,
  MAX_STAGES,
  SOFTWARE_AUTONOMOUS_PIPELINE,
  SOFTWARE_AUTONOMOUS_PIPELINE_ID,
  SOFTWARE_PIPELINE_ID,
  STAGE_STATUSES,
  actionChoice,
  blankStage,
  gateActions,
  gateLabel,
  outcomeLabel,
  pipelinesFor,
  shortDuration,
  stageProgress,
  type PipelineStage,
  type TaskPipeline,
} from "./shared/taskPipelines";
import { actorDisplayName, type PersonOption } from "./shared/taskViews";
import "./tasks.css";

/** The pipeline picker: none, the built-in Software pipeline, and the computer's own (a project's own only for it). */
export function PipelinePicker({
  state,
  projectId,
  value,
  onChange,
  label = "Pipeline",
  noneLabel = "None (plain lanes)",
  disabled,
}: {
  state: State;
  projectId?: string | null;
  value: string;
  onChange: (id: string) => void;
  label?: string;
  noneLabel?: string;
  disabled?: boolean;
}) {
  const list = pipelinesFor(state.workflows, projectId ?? null);
  return (
    <label className="task-pipeline-picker">
      {label}
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        <option value="">{noneLabel}</option>
        {list.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
            {p.builtin ? " (built in)" : ""} · {p.stages.map((s) => s.name).join(" → ")}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The stage strip, the open gate's controls, and the stage history of a task in a pipeline. */
export function TaskPipelinePanel({
  task,
  pipeline,
  state,
  people,
  openChat,
  fail,
  onApproved,
}: {
  task: BotTask;
  pipeline: TaskPipeline;
  state: State;
  people: readonly PersonOption[];
  openChat: (chatId: string) => void;
  fail: (e: unknown) => void;
  onApproved: () => void;
}) {
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  const strip = stageProgress(task, pipeline);
  const words = gateActions(task);
  const thread = task.threadChatId ? state.chats.find((c) => c.id === task.threadChatId) : undefined;
  const decide = async (decision: "approve" | "send_back") => {
    if (!api.taskStageGate || busy) return;
    setBusy(true);
    try {
      await api.taskStageGate(task.id, decision, note.trim());
      setNote("");
      setSending(false);
      if (decision === "approve") onApproved();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const history = [...(task.stageHistory ?? [])].reverse().slice(0, 12);
  return (
    <section className="task-pipeline-panel" aria-label={"Pipeline: " + pipeline.name}>
      <header className="task-pipeline-head">
        <Workflow size={14} aria-hidden="true" />
        <strong>{pipeline.name}</strong>
        {task.branch && (
          <button type="button" className="task-branch-chip" title="Open the worktree thread" onClick={() => thread && openChat(thread.id)} disabled={!thread}>
            <GitMerge size={12} aria-hidden="true" />
            {task.branch}
          </button>
        )}
      </header>
      <ol className="task-stage-strip" aria-label="Stages">
        {strip.map((s) => (
          <li key={s.id} className={"task-stage-step " + s.state} title={s.gateLabel}>
            <span className="task-stage-dot" aria-hidden="true">
              {s.state === "done" ? <Check size={11} /> : s.state === "upcoming" ? null : <CircleDot size={11} />}
            </span>
            <span className="task-stage-name">{s.name}</span>
            <small>{s.state === "waiting" ? "Waiting" : s.state === "current" && s.forMs !== undefined ? shortDuration(s.forMs) : s.state === "done" ? "" : gateLabel(s.gate)}</small>
          </li>
        ))}
      </ol>
      {task.gate && words && (
        <FrostCard title={words.prompt} key={`${task.id}:${task.stageId}`}>
        <div className="task-gate-box" role="group" aria-label="Stage gate">
          <A2uiSurface chatId="" surface={statusSurface({
            id: `gate-${task.id}-${task.stageId}`, title: task.title,
            caption: task.gate.waitingOn.length ? `Waiting on ${task.gate.waitingOn.map((a) => actorDisplayName(a, state.bots, people)).join(", ")}.` : undefined,
            summary: words.prompt,
          })} />
          {sending ? (
            <div className="task-change-box">
              <label>
                Note
                <textarea rows={3} maxLength={4000} autoFocus placeholder="What should change? Its bot continues in the same chat or worktree." value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              <div className="actionrow">
                <button type="button" className="btn soft small" onClick={() => setSending(false)}>
                  Cancel
                </button>
                <button type="button" className="btn primary small" disabled={busy || !note.trim()} onClick={() => void decide("send_back")}>
                  <Send size={14} aria-hidden="true" /> {words.sendBack}
                </button>
              </div>
            </div>
          ) : (
            <div className="actionrow">
              {words.sendBack && (
                <button type="button" className="btn soft small" disabled={busy} onClick={() => setSending(true)}>
                  <RotateCcw size={14} aria-hidden="true" /> {words.sendBack}
                </button>
              )}
              <button type="button" className="btn primary small" disabled={busy || !api.taskStageGate} onClick={() => void decide("approve")}>
                {task.gate.reason === "bring_in" ? <GitMerge size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />} {words.approve}
              </button>
            </div>
          )}
        </div>
        </FrostCard>
      )}
      {history.length > 0 && (
        <details className="task-stage-history">
          <summary>Stage history ({task.stageHistory?.length ?? 0})</summary>
          <ul>
            {history.map((h, i) => (
              <li key={h.stageId + ":" + h.enteredAt + ":" + i}>
                <strong>{h.name}</strong>
                <span className={"task-stage-outcome " + (h.outcome ?? "now")}>{outcomeLabel(h.outcome)}</span>
                <small>
                  {new Date(h.enteredAt).toLocaleString()}
                  {h.exitedAt ? " · " + shortDuration(h.exitedAt - h.enteredAt) : ""}
                  {h.byName ? " · " + h.byName : ""}
                </small>
                {h.note && <p>{h.note}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** Whether this computer (or the remote one in use) runs task pipelines. */
export const hasPipelines = (state: State) => !!api.setProjectPipeline && (!state.remote?.using || !!state.remote.using.capabilities?.includes("task-pipelines-v1"));

/**
 * A project's default pipeline (its settings' Pipeline card): pick one, use the built-in Software pipeline in one
 * click, or make and edit the project's own pipeline of stages.
 */
export function ProjectPipelineSettings({ state, project, fail }: { state: State; project: { id: string; name: string; defaultPipelineId?: string; shipBypassRules?: boolean }; fail: (e: unknown) => void }) {
  const bypassId = useId();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<TaskPipeline | null>(null);
  const isOwner = state.remote?.using?.member !== true && !(state.team && "me" in state.team);
  const current = project.defaultPipelineId ? pipelinesFor(state.workflows, project.id).find((p) => p.id === project.defaultPipelineId) : undefined;
  const set = async (id: string | null) => {
    setBusy(true);
    try {
      await api.setProjectPipeline!(project.id, id);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const setBypass = async (enabled: boolean) => {
    setBusy(true);
    try {
      if (api.setProjectShipBypassRules) await api.setProjectShipBypassRules(project.id, enabled);
      else await api.updateProject(project.id, { shipBypassRules: enabled });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pipeline-settings">
      <p className="pw-text" aria-live="polite">
        {current ? "New tasks in " + project.name + " move through " + current.name + ": " + current.stages.map((s) => s.name).join(" → ") + "." : "New tasks use the plain lanes: Later, Ready, Working, Review, Blocked, Done."}
      </p>
      <div className="actionrow">
        <PipelinePicker state={state} projectId={project.id} value={project.defaultPipelineId ?? ""} disabled={busy} label="Default pipeline" onChange={(id) => void set(id || null)} />
        {!current && (
          <>
            <button type="button" className="btn primary small" disabled={busy} onClick={() => void set(SOFTWARE_PIPELINE_ID)}>
              Use Software pipeline
            </button>
            <button type="button" className="btn soft small" disabled={busy} onClick={() => void set(SOFTWARE_AUTONOMOUS_PIPELINE_ID)}>
              Use Software (Autonomous)
            </button>
          </>
        )}
        {current && !current.builtin && (
          <button type="button" className="btn soft small" disabled={busy} onClick={() => setEditing(current)}>
            Edit stages
          </button>
        )}
        {current?.builtin && (
          <button type="button" className="btn soft small" disabled={busy} onClick={() => setEditing({ ...current, id: "", builtin: false, name: project.name + " pipeline", projectId: project.id })}>
            Customize copy…
          </button>
        )}
        <button type="button" className="btn soft small" disabled={busy} onClick={() => setEditing({ ...(current ?? SOFTWARE_AUTONOMOUS_PIPELINE), id: "", builtin: false, name: project.name + " pipeline", projectId: project.id })}>
          New pipeline…
        </button>
      </div>
      {isOwner && (
        <div className="pipeline-bypass-row">
          <label htmlFor={bypassId}>
            <strong>Bypass branch rules on Ship</strong>
            <small>When required checks pass, Ship merges even if branch rules ask for another review.</small>
          </label>
          <Switch
            id={bypassId}
            aria-label="Bypass branch rules on Ship"
            checked={Boolean(project.shipBypassRules)}
            disabled={busy}
            onCheckedChange={(on) => void setBypass(on)}
          />
        </div>
      )}
      {editing && (
        <PipelineEditor
          initial={editing}
          onCancel={() => setEditing(null)}
          onSave={async (p) => {
            try {
              const saved = await api.saveTaskPipeline!({ ...(p.id && { id: p.id }), name: p.name, description: p.description ?? "", projectId: project.id, stages: p.stages });
              if (!project.defaultPipelineId || project.defaultPipelineId === p.id || !p.id) await api.setProjectPipeline!(project.id, saved.id);
              setEditing(null);
            } catch (e) {
              fail(e);
            }
          }}
          onDelete={
            editing.id && !editing.builtin && api.deleteTaskPipeline
              ? async () => {
                  try {
                    await api.deleteTaskPipeline!(editing.id);
                    setEditing(null);
                  } catch (e) {
                    fail(e);
                  }
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

/** The stage editor: per-pipeline stage names, each stage's lane, entry action and gate. */
export function PipelineEditor({ initial, onSave, onCancel, onDelete }: { initial: TaskPipeline; onSave: (p: TaskPipeline) => Promise<void>; onCancel: () => void; onDelete?: () => Promise<void> }) {
  const [name, setName] = useState(initial.name);
  const [stages, setStages] = useState<PipelineStage[]>(() => initial.stages.map((s) => ({ ...s, entryAction: { ...s.entryAction }, exitGate: { ...s.exitGate } })));
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const patch = (i: number, next: Partial<PipelineStage>) => setStages((list) => list.map((s, j) => (j === i ? { ...s, ...next } : s)));
  const move = (i: number, by: number) =>
    setStages((list) => {
      const to = i + by;
      if (to < 0 || to >= list.length) return list;
      const next = [...list];
      [next[i], next[to]] = [next[to], next[i]];
      return next;
    });
  return (
    <div className="pipeline-editor" role="group" aria-label="Pipeline stages">
      <label className="field">
        Name
        <input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      </label>
      <ol className="pipeline-editor-stages">
        {stages.map((stage, i) => (
          <li key={i} className="pipeline-editor-stage">
            <span className="pipeline-editor-index" aria-hidden="true">{i + 1}</span>
            <label className="field">
              Stage name
              <input value={stage.name} maxLength={40} onChange={(e) => patch(i, { name: e.target.value })} />
            </label>
            <label className="field">
              When a task enters
              <select value={actionChoice(stage.entryAction)} onChange={(e) => patch(i, { entryAction: { ...(ACTION_CHOICES.find((c) => c.value === e.target.value)?.action ?? { kind: "none" }), ...(stage.entryAction.prompt && { prompt: stage.entryAction.prompt }) } })}>
                {ACTION_CHOICES.map((c) => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
            </label>
            <label className="field">
              Gate to move on
              <select value={stage.exitGate.kind} onChange={(e) => patch(i, { exitGate: { ...stage.exitGate, kind: e.target.value as PipelineStage["exitGate"]["kind"] } })}>
                {GATE_CHOICES.map((c) => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
            </label>
            <label className="field">
              Lane on older apps
              <select value={stage.mappedStatus} onChange={(e) => patch(i, { mappedStatus: e.target.value as PipelineStage["mappedStatus"] })}>
                {STAGE_STATUSES.map((st) => (
                  <option key={st} value={st}>{st[0].toUpperCase() + st.slice(1)}</option>
                ))}
              </select>
            </label>
            {(stage.entryAction.kind === "run" || (stage.entryAction.kind === "ship" && stage.entryAction.mode === "pr")) && (
              <label className="field wide">
                Instructions for this stage
                <textarea rows={2} maxLength={8000} value={stage.entryAction.prompt ?? ""} onChange={(e) => patch(i, { entryAction: { ...stage.entryAction, prompt: e.target.value } })} />
              </label>
            )}
            <div className="pipeline-editor-move">
              <button type="button" className="btn quiet small" aria-label={"Move " + stage.name + " up"} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
              <button type="button" className="btn quiet small" aria-label={"Move " + stage.name + " down"} disabled={i === stages.length - 1} onClick={() => move(i, 1)}>↓</button>
              <button type="button" className="btn quiet small" aria-label={"Remove " + stage.name} disabled={stages.length <= 1} onClick={() => setStages((list) => list.filter((_, j) => j !== i))}>Remove</button>
            </div>
          </li>
        ))}
      </ol>
      <div className="actionrow">
        <button type="button" className="btn soft small" disabled={stages.length >= MAX_STAGES} onClick={() => setStages((list) => [...list, blankStage(list.length)])}>
          Add stage
        </button>
        <span className="spacer" />
        {onDelete &&
          (confirmDelete ? (
            <>
              <span className="pw-text">Delete this pipeline? Its tasks move to the plain lanes.</span>
              <button type="button" className="btn soft small" onClick={() => setConfirmDelete(false)}>Keep it</button>
              <button type="button" className="btn danger small" onClick={() => void onDelete()}>Delete</button>
            </>
          ) : (
            <button type="button" className="btn quiet small" onClick={() => setConfirmDelete(true)}>Delete pipeline…</button>
          ))}
        <button type="button" className="btn soft small" onClick={onCancel}>Cancel</button>
        <button
          type="button"
          className="btn primary small"
          disabled={saving || !name.trim() || stages.some((s) => !s.name.trim())}
          onClick={async () => {
            setSaving(true);
            try {
              await onSave({ ...initial, name: name.trim(), stages: stages.map((s) => ({ ...s, id: s.id && !/^stage-\d+$/.test(s.id) ? s.id : s.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || s.id })) });
            } finally {
              setSaving(false);
            }
          }}
        >
          Save pipeline
        </button>
      </div>
    </div>
  );
}
