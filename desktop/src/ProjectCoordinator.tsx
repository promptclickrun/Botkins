// A project's Coordinator setting and its Brief ("project-coordinator-v1", desktop/coordinator.mjs).
// CoordinatorSettings picks the bot that wears the role, and optionally its model and thinking level.
// BriefCard is the right rail's living Brief: it reads as text, and the person edits it in place.
import { useEffect, useState } from "react";
import { FileText, Pencil } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { canUseProject } from "./access";
import { listHost, useModelCatalog } from "./providers";
import { RichText } from "./RichText";
import { CoordinatorRoutingSettings, hasDecisionRouting } from "./DecisionRouting";
import { briefByline, coordinatorSummary, THINKING_LEVELS, thinkingLabel, type CoordinatorSetting } from "./shared/projectCoordinator";
import type { Project, State } from "./types";
import "./jobs.css";
import "./project-workspace.css";

const api = window.botkins;
const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

/** Whether the computer in use has the coordinator (a remote computer says so in its capabilities). */
export const hasCoordinator = (state: State) => !!api.setProjectCoordinator && (!state.remote?.using || !!state.remote.using.capabilities?.includes("project-coordinator-v1"));

export function CoordinatorSettings({ state, project }: { state: State; project: Project }) {
  const bots = state.bots.filter((b) => !b.hidden && canUseProject(state, b, project));
  // The project's own computer runs its coordinator, with that computer's models.
  const { models } = useModelCatalog(listHost(state, (project as Project & { hostId?: string }).hostId));
  const current = project.coordinator;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function save(next: CoordinatorSetting | null) {
    setBusy(true);
    setError("");
    try {
      await api.setProjectCoordinator!(project.id, next);
    } catch (e) {
      setError(clean(e));
    } finally {
      setBusy(false);
    }
  }
  const model = current?.model ? models.find((m) => m.id === current.model!.model && (!current.model!.provider || m.provider === current.model!.provider)) : undefined;
  const efforts = (model?.efforts?.length ? model.efforts : THINKING_LEVELS) as readonly string[];
  return (
    <div className="coordinator-settings">
      <p className="pw-text" aria-live="polite">
        {coordinatorSummary(current, (id) => state.bots.find((b) => b.id === id)?.name, (id) => models.find((m) => m.id === id)?.name ?? id)}
      </p>
      <div className="coordinator-bots" role="radiogroup" aria-label="Coordinator">
        <button type="button" role="radio" aria-checked={!current} className="job-bot" disabled={busy} onClick={() => void save(null)}>
          None
        </button>
        {bots.map((b) => (
          <button key={b.id} type="button" role="radio" aria-checked={current?.botId === b.id} className="job-bot" disabled={busy} onClick={() => void save({ botId: b.id, ...(current?.routing && { routing: current.routing }) })}>
            <BotAvatar bot={b} size={20} badge={false} />
            {b.name}
          </button>
        ))}
      </div>
      {current && (
        <div className="field-grid">
          <label className="field">
            Model
            <select
              className="record-select"
              value={current.model ? current.model.provider + "\u0000" + current.model.model : ""}
              disabled={busy}
              onChange={(e) => {
                const [provider, id] = e.target.value.split("\u0000");
                const picked = models.find((m) => m.id === id && m.provider === provider);
                void save({ ...current, model: picked ? { model: picked.id, ...(picked.provider && { provider: picked.provider }), ...(picked.source && { source: picked.source }) } : undefined, thinking: picked && current.thinking && !(picked.efforts ?? []).includes(current.thinking) ? undefined : current.thinking });
              }}
            >
              <option value="">The bot's own model</option>
              {models
                .filter((m) => m.available)
                .map((m) => (
                  <option key={m.provider + ":" + m.id} value={m.provider + "\u0000" + m.id}>
                    {m.name}
                  </option>
                ))}
            </select>
          </label>
          <label className="field">
            Thinking
            <select className="record-select" value={current.thinking ?? ""} disabled={busy} onChange={(e) => void save({ ...current, thinking: (e.target.value || undefined) as CoordinatorSetting["thinking"] })}>
              <option value="">Default</option>
              {efforts
                .filter((level) => (THINKING_LEVELS as readonly string[]).includes(level))
                .map((level) => (
                  <option key={level} value={level}>
                    {thinkingLabel(level)}
                  </option>
                ))}
            </select>
          </label>
        </div>
      )}
      {current && hasDecisionRouting(state) && <CoordinatorRoutingSettings state={state} project={project} current={current} save={save} busy={busy} />}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The project's Brief in the right rail: Markdown to read, a text box to edit, saved by the person. */
export function BriefCard({ state, project }: { state: State; project: Project }) {
  const brief = project.brief;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(brief?.text ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // A coordinator's brief_update shows at once, unless the person is editing.
  useEffect(() => {
    if (!editing) setDraft(brief?.text ?? "");
  }, [brief?.text, brief?.updatedAt]);
  async function save() {
    setBusy(true);
    setError("");
    try {
      await api.setProjectBrief!(project.id, draft);
      setEditing(false);
    } catch (e) {
      setError(clean(e));
    } finally {
      setBusy(false);
    }
  }
  const coordinator = project.coordinator && state.bots.find((b) => b.id === project.coordinator!.botId);
  const byline = briefByline(brief, (id) => state.bots.find((b) => b.id === id)?.name);
  return (
    <section className="pw-card pw-brief" aria-labelledby={"brief-" + project.id}>
      <div className="pw-card-head as-row">
        <span className="pw-card-icon" aria-hidden="true">
          <FileText size={16} strokeWidth={2.2} />
        </span>
        <h3 id={"brief-" + project.id} className="pw-card-title">
          Brief
        </h3>
        {!editing && (
          <button type="button" className="pw-icon small" aria-label="Edit the brief" title="Edit the brief" onClick={() => setEditing(true)}>
            <Pencil size={14} strokeWidth={2.2} />
          </button>
        )}
      </div>
      {editing ? (
        <>
          <textarea
            className="pw-brief-edit"
            aria-label="Brief"
            rows={10}
            maxLength={20000}
            value={draft}
            autoFocus
            placeholder={"# Goals\n\n# Decisions\n\n# Conventions"}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setEditing(false);
                setDraft(brief?.text ?? "");
              } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void save();
              }
            }}
          />
          <div className="pw-brief-actions">
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setEditing(false);
                setDraft(brief?.text ?? "");
              }}
            >
              Cancel
            </button>
            <button type="button" className="primary" disabled={busy || draft.trim() === (brief?.text ?? "")} onClick={() => void save()}>
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </>
      ) : brief?.text ? (
        <div className="pw-brief-text">
          <RichText text={brief.text} />
        </div>
      ) : (
        <p className="pw-text pw-muted">{coordinator ? coordinator.name + " keeps the goals, decisions and conventions here as the work goes." : "Write down the goals, decisions and conventions every agent should know."}</p>
      )}
      {byline && !editing && <p className="pw-byline">{byline}</p>}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
