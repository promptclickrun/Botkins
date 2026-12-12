// Settings › General › Botkins Router ("model-router-v1", desktop/desktop/router.mjs): the toggle, the Decision model it
// pairs with, plan-first on ties, and the pool grouped by provider with each model's role. Off until turned on.
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import ProviderIcon from "./ProviderIcon";
import { Group, SwitchRow } from "./SettingsRows";
import { DetailBack, DetailRow, settingsComputer, useDetail } from "./IntelligenceDetail";
import { ThinkingSlider } from "./ThinkingSlider";
import { LoadingGrid } from "./LoadingGrid";
import ModelPicker from "./ModelPicker";
import { memberTeam } from "./teamAccess";
import {
  LEVEL_TEXT,
  ROUTER_OFF_NOTE,
  ROUTER_TIERS,
  TIER_TEXT,
  applyPoolEdit,
  entryRoles,
  poolGroups,
  removeQuestion,
  routerDefault,
  routerSetupNote,
  toggleRole,
  type PoolChange,
  type RouterModel,
  type RouterModelEdit,
  type RouterSetting,
  type RouterStatus,
  type RouterTier,
} from "./shared/modelRouter";
import { type DecisionModel, type DecisionModelEntry, SENSITIVITY_OPTIONS } from "./shared/projectCoordinator";
import { modelCountLabel } from "./shared/providerSummary";
import type { State } from "./types";

const api = window.botkins;
/** The short word on each role chip; the long label and what it does are its tooltip. */
const ROLE_CHIP: Record<RouterTier, string> = { fast: "Fast", balanced: "Balanced", frontier: "Frontier", reviewer: "Reviewer" };

function allowed(state: State, capability: string) {
  const host = settingsComputer(state);
  if (memberTeam(state) || host?.member || host === undefined) return false;
  return !host || !!host.capabilities?.includes(capability);
}

/** Whether this computer (or the one being used) can show the router. */
export const hasModelRouter = (state: State) => !!api.routerStatus && !!api.setRouter && allowed(state, "model-router-v1");

/** The row on General that opens the Router page, with its state in a word. */
export function RouterRow({ state, open }: { state: State; open: () => void }) {
  const r = state.settings.router;
  const on = !!r?.enabled && (r.pool?.length ?? 0) > 0;
  return (
    <button type="button" className="set-row set-row-link" onClick={open}>
      <span className="set-label">
        <span className="set-name">Botkins Router</span>
        <small>{on ? "On · " + r!.pool.length + (r!.pool.length === 1 ? " model" : " models") + " in the pool" : "Off · picks the cheapest model for each turn"}</small>
      </span>
      <ChevronRight size={16} aria-hidden="true" className="set-chevron" />
    </button>
  );
}

type SettingsProps = { state: State; fail: (message: string) => void };

type RouterProps = SettingsProps & { poolOnly?: boolean };

export function RouterSettings({ state, fail, poolOnly }: RouterProps) {
  const host = settingsComputer(state);
  if (host && host.state !== "online") return <p role="status">{host.name} is offline.</p>;
  if (!hasModelRouter(state)) return <p role="status">Botkins Router is unavailable on this computer.</p>;
  return <RouterPage key={host?.id} state={state} fail={fail} poolOnly={poolOnly} />;
}

function RouterPage({ state, fail, poolOnly }: RouterProps) {
  const [status, setStatus] = useState<RouterStatus>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState<string>();
  const detail = useDetail();
  const request = useRef(0);
  const load = useCallback(async () => {
    const id = ++request.current;
    setFailed(false);
    try {
      const next = await api.routerStatus!();
      if (id === request.current) setStatus(next);
    } catch {
      if (id === request.current) setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
    return () => {
      request.current++;
    };
  }, [load, state.settings.router, state.settings.decisionModel, state.providers?.revision]);
  async function send(patch: Partial<RouterSetting> | { edit: RouterModelEdit }) {
    try {
      return await api.setRouter!(patch);
    } catch {
      fail("Couldn't save Botkins Router. Check the current pool and try again.");
      return undefined;
    }
  }
  async function save(patch: Partial<RouterSetting>) {
    if (patch.enabled === false && !window.confirm(ROUTER_OFF_NOTE)) return;
    setBusy(true);
    const id = ++request.current;
    const next = await send(patch);
    if (next && id === request.current) setStatus(next);
    setBusy(false);
  }
  if (failed)
    return (
      <p role="alert">
        Couldn't load Botkins Router.{" "}
        <button className="set-link" onClick={() => void load()}>
          Retry
        </button>
      </p>
    );
  if (!status) return <LoadingGrid label="Loading Botkins Router" />;
  const note = routerSetupNote(status);
  const { selected, levels, level, choice } = routerDefault(status, state.settings.model, draft);
  async function saveDefault(value: string) {
    const next = choice(value);
    if (!next || busy) return;
    setBusy(true);
    try {
      const target = state.remote?.unified ? { hostId: state.remote.settingsHost ?? "local" } : null;
      await api.setModel("global", target, next);
      setDraft(undefined);
    } catch {
      fail("Couldn't change the default model. Check the connection and try again.");
    } finally {
      setBusy(false);
    }
  }
  /** Every pool change: unticking a model and turning off its last role take the same confirmed removal path. */
  const editPool = async (m: RouterModel, change: PoolChange) => {
    const shown = status;
    setBusy(true);
    try {
      // The chips change on the frame they're pressed. The computer refuses an edit to what changed since it was
      // shown; then the page loads its status again, never an older copy.
      const id = ++request.current;
      await applyPoolEdit({
        shown,
        model: m,
        change,
        send: async (patch) => (id === request.current ? send(patch) : undefined),
        show: (next) => {
          if (id === request.current) setStatus(next);
        },
        refresh: () => {
          if (id === request.current) void load();
        },
        latest: () => api.routerStatus!(),
        confirmRemove: (x) => window.confirm(removeQuestion(x, shown)),
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="set-stack intelligence" {...detail.pane}>
      {detail.page && <DetailBack to="Botkins Router" back={detail.back} />}
      {poolOnly ? (
        <ModelPool status={status} busy={busy} editPool={editPool} />
      ) : detail.page === "decision" ? (
        <DecisionModelPage state={state} fail={fail} />
      ) : detail.page === "pool" ? (
        <ModelPool status={status} busy={busy} editPool={editPool} />
      ) : (
        <>
          <Group title="Botkins Router" footer={note}>
            <SwitchRow
              label="Use Botkins Router"
              help="Choose a model for each turn from your pool."
              checked={status.enabled}
              disabled={busy || (!status.enabled && !status.pool.length)}
              onChange={(enabled) => void save({ enabled })}
            />
            {allowed(state, "decision-routing-v1") && <DetailRow id="decision" title="Decision model" detail={state.settings.decisionModel?.model ?? "Off"} open={detail.open} />}
            <DetailRow id="pool" title="Model pool" detail={modelCountLabel(status.pool.length)} open={detail.open} />
            <SwitchRow
              label="Prefer plan models"
              help="When two models tie"
              checked={status.preferPlan}
              disabled={busy}
              onChange={(preferPlan) => void save({ preferPlan })}
            />
          </Group>
          <Group title="New chats" footer="Bot and chat overrides stay as they are.">
            {level ? (
              <div className="set-row stacked">
                <ThinkingSlider
                  label="Router effort"
                  levels={levels}
                  value={level}
                  defaultEffort="balanced"
                  disabled={busy}
                  onChange={(next) => (selected ? void saveDefault(next) : setDraft(next))}
                />
                <small aria-live="polite">
                  {LEVEL_TEXT[level].label} · {LEVEL_TEXT[level].about}
                </small>
              </div>
            ) : (
              <p className="set-foot">Effort levels unavailable.</p>
            )}
            {selected ? (
              <div className="set-row stacked set-picker">
                <span className="set-name">Default model for new chats</span>
                <ModelPicker scope="global" id={null} value={state.settings.model} />
              </div>
            ) : (
              <button className="set-row set-row-link" type="button" disabled={!level || busy || !status.ready} onClick={() => void saveDefault(level)}>
                Use for new chats
              </button>
            )}
          </Group>
        </>
      )}
    </div>
  );
}

function ModelPool({ status, busy, editPool }: { status: RouterStatus; busy: boolean; editPool: (model: RouterModel, change: PoolChange) => Promise<void> }) {
  const toggleRoleOf = (m: RouterModel, role: RouterTier) => void editPool(m, { roles: m.inPool ? toggleRole(entryRoles(m), role) : [role] });
  return (
    <Group
      title="Model pool"
      footer="Only the models you tick are used. Give a model one or more roles: a model that is Balanced and Frontier works at either level, and a Reviewer never checks its own draft. Roles are guessed from each model's name; change any. Held or unavailable models are skipped until they are back."
    >
      {poolGroups(status.models).map((g) => (
        <section key={g.provider} className="router-provider" aria-label={g.name}>
          <h4 className="router-provider-head">
            <ProviderIcon provider={g.provider} name={g.name} size={14} />
            <span>{g.name}</span>
            <small>
              {g.models.filter((m) => m.inPool).length} of {g.models.length}
            </small>
          </h4>
          {g.models.map((m) => (
            <div key={m.provider + "/" + m.model} className={"set-row router-model" + (m.available ? "" : " off")}>
              <label className="router-pick">
                <input
                  type="checkbox"
                  checked={m.inPool}
                  disabled={busy || (!m.available && !m.inPool)}
                  onChange={(e) => void editPool(m, { inPool: e.target.checked })}
                />
                <span className="set-label">
                  <span className="set-name">{m.name}</span>
                  <small>
                    {[
                      m.billing === "plan" ? "Plan" : m.billing === "local" ? "Local" : m.billing === "credits" ? "Credits" : "API",
                      !m.available && "Unavailable",
                      m.held && "On hold",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                </span>
              </label>
              <div className="chip-row router-roles" role="group" aria-label={"Roles of " + m.name}>
                {ROUTER_TIERS.map((t) => {
                  const on = m.inPool && entryRoles(m).includes(t);
                  return (
                    <button
                      key={t}
                      type="button"
                      className="chip"
                      aria-pressed={on}
                      disabled={busy || (!m.available && !m.inPool)}
                      title={TIER_TEXT[t].about + (t === m.suggestedTier ? " Suggested for this model." : "")}
                      onClick={() => toggleRoleOf(m, t)}
                    >
                      {ROLE_CHIP[t]}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </section>
      ))}
      {!status.models.length && <p className="set-foot">No models yet. Connect a provider under Model providers.</p>}
    </Group>
  );
}

export function DecisionModelPage({ state, fail }: SettingsProps) {
  const host = settingsComputer(state);
  if (host && host.state !== "online") return <p role="status">{host.name} is offline.</p>;
  if (!api.decisionModels || !allowed(state, "decision-routing-v1")) return <p role="status">Decision models are unavailable on this computer.</p>;
  return <DecisionChoices key={host?.id} state={state} fail={fail} />;
}

function DecisionChoices({ state, fail }: SettingsProps) {
  const [models, setModels] = useState<DecisionModelEntry[]>();
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const { decisionModel: current, decisionSensitivity = "conservative" } = state.settings;
  useEffect(() => {
    let live = true;
    setFailed(false);
    void api.decisionModels!().then(
      (list) => live && setModels(list),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [retry, state.providers?.revision]);
  async function save(request: Promise<unknown>) {
    setBusy(true);
    try {
      await request;
    } catch {
      fail("Couldn't save the decision model settings. Try again.");
    } finally {
      setBusy(false);
    }
  }
  const matches = (m: DecisionModel) => current?.provider === m.provider && current.model === m.model;
  if (failed)
    return (
      <p role="alert">
        Couldn't load decision models.{" "}
        <button className="set-link" onClick={() => setRetry(retry + 1)}>
          Retry
        </button>
      </p>
    );
  if (!models) return <LoadingGrid label="Loading decision models" />;
  return (
    <div className="set-stack intelligence">
      <Group title="Decision model" footer="Router and project coordinators use this model to judge the work. With it off, Router uses one model per turn.">
        <button className="set-row set-row-link" type="button" aria-pressed={!current} disabled={busy} onClick={() => void save(api.setModel("decision", null, null))}>
          Off{!current && <Check size={17} aria-hidden="true" />}
        </button>
        {current && !models.some(matches) && <p className="set-foot">{current.model} · Unavailable</p>}
        {!models.length && <p className="set-foot">Set up OpenRouter, Azure Foundry or an OpenAI endpoint in Model providers.</p>}
        {models.map((m) => (
          <button
            type="button"
            className="set-row set-row-link"
            key={m.provider + "/" + m.model}
            disabled={busy}
            aria-pressed={matches(m)}
            onClick={() => void save(api.setModel("decision", null, { provider: m.provider, model: m.model }))}
          >
            <ProviderIcon provider={m.provider} name={m.providerName} size={20} />
            <span className="set-label">
              <span className="set-name">{m.name}</span>
              <small>{m.providerName}</small>
            </span>
            {matches(m) && <Check size={17} aria-hidden="true" />}
          </button>
        ))}
      </Group>
      {current && (
        <Group title="Sensitivity">
          {SENSITIVITY_OPTIONS.map((s) => (
            <button
              type="button"
              className="set-row set-row-link"
              key={s.id}
              disabled={busy}
              aria-pressed={s.id === decisionSensitivity}
              onClick={() => void save(api.setPreferences({ decisionSensitivity: s.id }))}
            >
              <span className="set-label">
                <span className="set-name">{s.label}</span>
                <small>{s.detail}</small>
              </span>
              {s.id === decisionSensitivity && <Check size={17} aria-hidden="true" />}
            </button>
          ))}
        </Group>
      )}
    </div>
  );
}
