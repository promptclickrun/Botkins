// Settings › General › Botkins Router ("model-router-v1", desktop/desktop/router.mjs): the toggle, the Decision model it
// pairs with, plan-first on ties, and the pool grouped by provider with each model's role. Off until turned on.
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import ProviderIcon from "./ProviderIcon";
import { EmptyRow, Group, SwitchRow } from "./SettingsRows";
import { SettingsLink } from "./SettingsNavigation";
import type { SectionId } from "./settingsLayout";
import { settingsComputer } from "./IntelligenceDetail";
import { ThinkingSlider } from "./ThinkingSlider";
import { LoadingGrid } from "./LoadingGrid";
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

/** The Router page in a word, for the row that opens it. */
export function routerSummary(state: State) {
  const router = state.settings.router;
  const models = router?.enabled ? router.pool?.length ?? 0 : 0;
  return models ? models + (models === 1 ? " model" : " models") : "Off";
}

type SettingsProps = { state: State; open: (page: SectionId) => void; fail: (message: string) => void };

type RouterProps = SettingsProps & { poolOnly?: boolean };

export function RouterSettings({ state, open, fail, poolOnly }: RouterProps) {
  const host = settingsComputer(state);
  if (host && host.state !== "online") return <p role="status">{host.name} is offline.</p>;
  if (!hasModelRouter(state)) return <p role="status">Botkins Router is unavailable on this computer.</p>;
  return <RouterPage key={host?.id} state={state} open={open} fail={fail} poolOnly={poolOnly} />;
}

/** The last status read from each computer, so going between Router and its pool shows it at once. The computer still checks every edit. */
const lastStatus = new Map<string, RouterStatus>();

function RouterPage({ state, open, fail, poolOnly }: RouterProps) {
  const hostId = settingsComputer(state)?.id ?? "local";
  const [status, setStatus] = useState(() => lastStatus.get(hostId));
  useEffect(() => {
    if (status) lastStatus.set(hostId, status);
  }, [hostId, status]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState<string>();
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
  if (poolOnly) return <div className="set-stack intelligence"><ModelPool status={status} busy={busy} editPool={editPool} open={open} /></div>;
  return (
    <div className="set-stack intelligence">
      <Group>
        <SwitchRow
          label="Use Botkins Router"
          help={status.pool.length ? "Picks a model for each turn from your pool." : "Add a model to the pool first."}
          checked={status.enabled}
          disabled={busy || (!status.enabled && !status.pool.length)}
          onChange={(enabled) => void save({ enabled })}
        />
        <SwitchRow
          label="Prefer plan models"
          help="When two models tie."
          checked={status.preferPlan}
          disabled={busy}
          onChange={(preferPlan) => void save({ preferPlan })}
        />
      </Group>
      <Group footer={status.pool.length ? note : undefined}>
        <SettingsLink page="pool" value={modelCountLabel(status.pool.length)} open={open} />
        {allowed(state, "decision-routing-v1") && <SettingsLink page="decision" value={state.settings.decisionModel?.model ?? "Off"} open={open} />}
      </Group>
      {/* The effort counts once Router runs. A default that points at a Router that is off still shows, to say why. */}
      {(status.enabled || selected) && (
        <Group title="New chats" footer="Bots and chats with their own model keep it.">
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
              <small aria-live="polite">{LEVEL_TEXT[level].about}</small>
            </div>
          ) : (
            <p className="set-foot">Effort levels unavailable.</p>
          )}
          {selected ? (
            <button className="set-row set-row-link" type="button" onClick={() => open("general")}>
              <span className="set-label"><span>Default model</span></span>
              <span className="set-value">Botkins Router</span>
              <ChevronRight size={16} aria-hidden="true" className="set-chevron" />
            </button>
          ) : (
            <div className="set-actions">
              <button className="set-button" type="button" disabled={!level || busy || !status.ready} onClick={() => void saveDefault(level)}>
                Use for new chats
              </button>
            </div>
          )}
        </Group>
      )}
    </div>
  );
}

const BILLING: Record<string, string> = { plan: "Plan", local: "Local", credits: "Credits" };
const billing = (m: RouterModel) => BILLING[m.billing] ?? "API";

function ModelPool({ status, busy, editPool, open }: { status: RouterStatus; busy: boolean; editPool: (model: RouterModel, change: PoolChange) => Promise<void>; open: SettingsProps["open"] }) {
  const toggleRoleOf = (m: RouterModel, role: RouterTier) => void editPool(m, { roles: toggleRole(entryRoles(m), role) });
  const groups = poolGroups(status.models);
  // Providers with a model in the pool start open, and all of them while the pool is empty. One never closes by itself.
  const opened = useRef(new Set<string>());
  const empty = !status.models.some((m) => m.inPool);
  for (const g of groups) if (empty || g.models.some((m) => m.inPool)) opened.current.add(g.provider);
  return (
    <Group footer={status.models.length ? "Router skips unavailable models. A reviewer never checks its own draft." : undefined}>
      {groups.map((g) => {
        const bills = new Set(g.models.map(billing));
        return (
          <details key={g.provider} className="router-provider" aria-label={g.name} open={opened.current.has(g.provider)}>
            <summary className="router-provider-head">
              <ProviderIcon provider={g.provider} name={g.name} size={14} />
              <span>{g.name}</span>
              <small>
                {[bills.size === 1 && [...bills][0], g.models.filter((m) => m.inPool).length + " of " + g.models.length].filter(Boolean).join(" · ")}
              </small>
              <ChevronRight size={16} aria-hidden="true" className="set-chevron" />
            </summary>
            {g.models.map((m) => {
              const words = [bills.size > 1 && billing(m), !m.available && "Unavailable", m.held && "On hold"].filter(Boolean).join(" · ");
              return (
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
                      {words && <small>{words}</small>}
                    </span>
                  </label>
                  {m.inPool && (
                    <div className="chip-row router-roles" role="group" aria-label={"Roles of " + m.name}>
                      {ROUTER_TIERS.map((t) => (
                        <button
                          key={t}
                          type="button"
                          className="chip"
                          aria-pressed={entryRoles(m).includes(t)}
                          disabled={busy}
                          title={TIER_TEXT[t].about + (t === m.suggestedTier ? " Suggested for this model." : "")}
                          onClick={() => toggleRoleOf(m, t)}
                        >
                          {ROLE_CHIP[t]}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </details>
        );
      })}
      {!status.models.length && <EmptyRow action={<button type="button" className="set-link" onClick={() => open("account")}>Model providers</button>}>No provider is connected.</EmptyRow>}
    </Group>
  );
}

export function DecisionModelPage({ state, open, fail }: SettingsProps) {
  const host = settingsComputer(state);
  if (host && host.state !== "online") return <p role="status">{host.name} is offline.</p>;
  if (!api.decisionModels || !allowed(state, "decision-routing-v1")) return <p role="status">Decision models are unavailable on this computer.</p>;
  return <DecisionChoices key={host?.id} state={state} open={open} fail={fail} />;
}

function DecisionChoices({ state, open, fail }: SettingsProps) {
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
      <Group footer={models.length ? "Judges the work for Router and project coordinators. Off keeps each turn on one model." : <>
        Needs OpenRouter, Azure Foundry or an OpenAI endpoint. Set one up in <button type="button" className="set-link" onClick={() => open("account")}>Model providers</button>.
      </>}>
        <button className="set-row set-row-link" type="button" aria-pressed={!current} disabled={busy} onClick={() => void save(api.setModel("decision", null, null))}>
          Off{!current && <Check size={17} aria-hidden="true" />}
        </button>
        {current && !models.some(matches) && <p className="set-foot">{current.model} · Unavailable</p>}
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
