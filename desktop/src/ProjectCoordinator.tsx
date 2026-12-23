// Who leads a channel's shared work, and with which model ("project-coordinator-v1", desktop/coordinator.mjs).
// CoordinatorSettings picks the bot that wears the role, and optionally its model and thinking level.
import { useState } from "react";
import { BotAvatar } from "./Avatar";
import { canUseProject } from "./access";
import { listHost, useModelCatalog } from "./providers";
import { CoordinatorRoutingSettings, hasDecisionRouting } from "./DecisionRouting";
import { coordinatorSummary, THINKING_LEVELS, thinkingLabel, type CoordinatorSetting } from "./shared/projectCoordinator";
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
      {/* With a Lead set, the marked bot and the choices under it say which. */}
      <p className="pw-text" aria-live="polite">{current ? "Answers when nobody else is asked, starts threads, files tasks and keeps the Brief." : coordinatorSummary(null, () => undefined)}</p>
      <div className="coordinator-bots" role="radiogroup" aria-label="Lead">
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
