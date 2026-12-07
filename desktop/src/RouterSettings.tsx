// Settings › General › Botkins Router ("model-router-v1", desktop/desktop/router.mjs): the toggle, the Decision model it
// pairs with, plan-first on ties, and the pool grouped by provider with each model's role. Off until turned on.
import { useCallback, useEffect, useState } from "react";
import { Switch } from "glisse";
import { ChevronRight } from "lucide-react";
import ProviderIcon from "./ProviderIcon";
import { Group } from "./SettingsRows";
import { LEVEL_TEXT, ROUTER_LEVELS, ROUTER_TIERS, TIER_TEXT, changePool, poolGroups, routerSetupNote, type RouterModel, type RouterSetting, type RouterStatus, type RouterTier } from "./shared/modelRouter";
import type { State } from "./types";

const api = window.botkins;
const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

/** Whether this computer (or the one being used) can show the router. */
export const hasModelRouter = (state: State) => !!api.routerStatus && (!state.remote?.using || !!state.remote.using.capabilities?.includes("model-router-v1"));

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

export function RouterSettings({ state, fail, openDecision }: { state: State; fail: (message: string) => void; openDecision: () => void }) {
  const [status, setStatus] = useState<RouterStatus>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.routerStatus!().then(setStatus).catch((e) => fail(clean(e))), [fail]);
  useEffect(() => void load(), [load, state.settings.router, state.settings.decisionModel]);
  async function save(patch: Partial<RouterSetting>) {
    setBusy(true);
    try {
      setStatus(await api.setRouter!(patch));
    } catch (e) {
      fail(clean(e));
    } finally {
      setBusy(false);
    }
  }
  if (!status) return <p className="pw-muted">Loading Botkins Router…</p>;
  const note = routerSetupNote(status);
  const togglePool = (m: RouterModel, change: { inPool?: boolean; tier?: RouterTier }) => {
    const pool = changePool(status.pool, m, change);
    // The last model out turns the router off with it.
    void save({ pool, ...(status.enabled && !pool.length && { enabled: false }) });
  };
  return (
    <>
      <Group
        title="Botkins Router"
        footer="A virtual model you can choose for any chat, bot or default. For each turn, your Decision model scores the work and Botkins picks the cheapest pattern and model from your pool. A chat stays on one model so its prompt cache stays warm; harder work goes to a stronger model in the background (Cascade), and large, risky work gets a draft checked by two other models (Critique): Lite asks the most of the work before it does that, Ultra the least. Subagents, teammates and tasks the reply starts follow the same level. You get one reply. Attachments, tools and files work as with any model."
      >
        <div className="switch-row">
          <label htmlFor="router-on">
            <strong>Use Botkins Router</strong>
            <small>Off by default. When on, “Botkins Router” appears in model pickers with Lite, Balanced and Ultra.</small>
          </label>
          <Switch id="router-on" aria-label="Use Botkins Router" checked={status.enabled} disabled={busy || (!status.enabled && !status.pool.length)} onCheckedChange={(on) => void save({ enabled: on })} />
        </div>
        <div className="set-row">
          <span className="set-label">
            <span className="set-name">Decision model</span>
            <small>{status.decisionModel ? status.decisionModel.model : "None set. Without one, routed chats stay on one model and skip Cascade and Critique."}</small>
          </span>
          <button type="button" className="btn ghost" onClick={openDecision}>
            {status.decisionModel ? "Change" : "Set up"}
          </button>
        </div>
        <div className="switch-row">
          <label htmlFor="router-plan">
            <strong>Prefer plan models on a tie</strong>
            <small>When two models fit equally, use one your subscription or a local runtime includes before a metered API key.</small>
          </label>
          <Switch id="router-plan" aria-label="Prefer plan models on a tie" checked={status.preferPlan} disabled={busy} onCheckedChange={(on) => void save({ preferPlan: on })} />
        </div>
        {note && <p className="set-foot" role="status">{note}</p>}
      </Group>
      <Group title="Levels">
        {ROUTER_LEVELS.map((level) => (
          <div key={level} className="set-row">
            <span className="set-label">
              <span className="set-name">{LEVEL_TEXT[level].label}</span>
              <small>{LEVEL_TEXT[level].about}</small>
            </span>
          </div>
        ))}
      </Group>
      <Group title="Model pool" footer="Only the models you tick are used. Roles are guessed from each model's name; change any. Held or unavailable models are skipped until they are back.">
        {poolGroups(status.models).map((g) => (
          <section key={g.provider} className="router-provider" aria-label={g.name}>
            <h4 className="router-provider-head">
              <ProviderIcon provider={g.provider} name={g.name} size={14} />
              <span>{g.name}</span>
              <small>{g.models.filter((m) => m.inPool).length} of {g.models.length}</small>
            </h4>
            {g.models.map((m) => (
              <div key={m.provider + "/" + m.model} className={"set-row router-model" + (m.available ? "" : " off")}>
                <label className="router-pick">
                  <input type="checkbox" checked={m.inPool} disabled={busy || (!m.available && !m.inPool)} onChange={(e) => togglePool(m, { inPool: e.target.checked })} />
                  <span className="set-label">
                    <span className="set-name">{m.name}</span>
                    <small>
                      {[m.billing === "plan" ? "Plan" : m.billing === "local" ? "Local" : m.billing === "credits" ? "Credits" : "API", !m.available && "Unavailable", m.held && "On hold"].filter(Boolean).join(" · ")}
                    </small>
                  </span>
                </label>
                <select className="record-select" aria-label={"Role of " + m.name} value={m.tier} disabled={busy || !m.inPool} onChange={(e) => togglePool(m, { tier: e.target.value as RouterTier })}>
                  {ROUTER_TIERS.map((t) => (
                    <option key={t} value={t}>
                      {TIER_TEXT[t].label}
                      {t === m.suggestedTier ? " (suggested)" : ""}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </section>
        ))}
        {!status.models.length && <p className="set-foot">No models yet. Connect a provider under Model providers.</p>}
      </Group>
    </>
  );
}
