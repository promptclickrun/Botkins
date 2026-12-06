// Decision-model routing ("decision-routing-v1", desktop/decisions.mjs): the Decision model picker in Settings, the
// routing section of Project › Coordinator, and its Test routing box. Off until the person picks a decision model.
import { useEffect, useState } from "react";
import {
  decisionModelName,
  routingReason,
  routingSummary,
  SENSITIVITY_OPTIONS,
  type CoordinatorRouting,
  type CoordinatorSetting,
  type DecisionModel,
  type DecisionModelEntry,
  type DecisionSensitivity,
  type RoutingTest,
} from "./shared/projectCoordinator";
import type { Project, State } from "./types";

const api = window.botkins;
const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const key = (m: DecisionModel) => m.provider + "\u0000" + m.model;

/** Whether the computer in use has decision routing (a remote computer says so in its capabilities). */
export const hasDecisionRouting = (state: State) => !!api.decisionModels && (!state.remote?.using || !!state.remote.using.capabilities?.includes("decision-routing-v1"));

/** The decision models the switched-on keyed providers offer, loaded once per mount. */
function useDecisionModels() {
  const [list, setList] = useState<DecisionModelEntry[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    api.decisionModels?.().then((l) => live && setList(l), (e) => live && (setError(clean(e)), setList([])));
    return () => {
      live = false;
    };
  }, []);
  return { list, error };
}

/** A select of decision models, with the current one kept even when its provider no longer lists it. */
function DecisionSelect({ value, list, busy, onChange, extra, label }: { value: string; list: DecisionModelEntry[] | null; busy: boolean; onChange: (v: string) => void; extra: { value: string; label: string }[]; label: string }) {
  const known = new Set((list ?? []).map((m) => key(m)));
  const groups = new Map<string, DecisionModelEntry[]>();
  for (const m of list ?? []) groups.set(m.providerName, [...(groups.get(m.providerName) ?? []), m]);
  return (
    <select className="record-select" aria-label={label} value={value} disabled={busy || list === null} onChange={(e) => onChange(e.target.value)}>
      {extra.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
      {value.includes("\u0000") && !known.has(value) && <option value={value}>{decisionModelName(value.split("\u0000")[1])}</option>}
      {[...groups].map(([provider, models]) => (
        <optgroup key={provider} label={provider}>
          {models.map((m) => (
            <option key={key(m)} value={key(m)}>
              {m.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
const parse = (v: string): DecisionModel | null => {
  const [provider, model] = v.split("\u0000");
  return model ? ({ provider, model } as DecisionModel) : null;
};

/** Settings › Models › Decision model: off by default. */
export function DecisionModelSetting({ state, fail }: { state: State; fail: (message: string) => void }) {
  const settings = state.settings;
  const { list, error } = useDecisionModels();
  const [busy, setBusy] = useState(false);
  async function run(task: () => Promise<unknown>) {
    setBusy(true);
    try {
      await task();
    } catch (e) {
      fail(clean(e));
    } finally {
      setBusy(false);
    }
  }
  const current = settings.decisionModel ? key(settings.decisionModel) : "";
  return (
    <>
      <div className="set-row stacked set-picker">
        <DecisionSelect label="Decision model" value={current} list={list} busy={busy} extra={[{ value: "", label: "Off" }]} onChange={(v) => void run(() => api.setModel("decision", null, parse(v)))} />
        {list && !list.length && <small className="pw-muted">{error || "No decision models yet. Switch on OpenRouter, Azure Foundry or an OpenAI endpoint in Model providers."}</small>}
      </div>
      {settings.decisionModel && (
        <div className="set-row">
          <span className="set-label">
            <span className="set-name">Sensitivity</span>
            <small>{SENSITIVITY_OPTIONS.find((o) => o.id === (settings.decisionSensitivity ?? "conservative"))?.detail}</small>
          </span>
          <select className="record-select" aria-label="Sensitivity" value={settings.decisionSensitivity ?? "conservative"} disabled={busy} onChange={(e) => void run(() => api.setPreferences({ decisionSensitivity: e.target.value as DecisionSensitivity }))}>
            {SENSITIVITY_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
      )}
    </>
  );
}

/** Project › Coordinator › Routing: inherit, a model of its own, or off; sensitivity; wake gating; Test routing. */
export function CoordinatorRoutingSettings({ state, project, current, save, busy }: { state: State; project: Project; current: CoordinatorSetting; save: (next: CoordinatorSetting) => Promise<void>; busy: boolean }) {
  const { list } = useDecisionModels();
  const routing = current.routing ?? {};
  const update = (patch: Partial<CoordinatorRouting>) => {
    const next: CoordinatorRouting = { ...routing, ...patch };
    for (const k of Object.keys(next) as (keyof CoordinatorRouting)[]) if (next[k] === undefined || next[k] === false) delete next[k];
    const { routing: _old, ...rest } = current;
    return save({ ...rest, ...(Object.keys(next).length && { routing: next }) });
  };
  const value = routing.model === "off" ? "off" : routing.model ? key(routing.model) : "";
  const global = state.settings.decisionModel;
  const on = routing.model !== "off" && !!(routing.model ?? global);
  return (
    <div className="coordinator-routing">
      <h4 className="pw-subhead">Routing</h4>
      <p className="pw-text" aria-live="polite">
        {routingSummary(routing, global)}
      </p>
      <div className="field-grid">
        <label className="field">
          Decision model
          <DecisionSelect
            label="Decision model"
            value={value}
            list={list}
            busy={busy}
            extra={[
              { value: "", label: global ? "From Settings (" + decisionModelName(global.model) + ")" : "From Settings (off)" },
              { value: "off", label: "Off for this project" },
            ]}
            onChange={(v) => void update({ model: v === "off" ? "off" : parse(v) ?? undefined })}
          />
        </label>
        {on && (
          <label className="field">
            Sensitivity
            <select className="record-select" value={routing.sensitivity ?? state.settings.decisionSensitivity ?? "conservative"} disabled={busy} onChange={(e) => void update({ sensitivity: e.target.value as DecisionSensitivity })}>
              {SENSITIVITY_OPTIONS.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {on && (
        <label className="check-row">
          <input type="checkbox" checked={!!routing.gateWakes} disabled={busy} onChange={(e) => void update({ gateWakes: e.target.checked })} />
          <span>
            Skip waking the coordinator for result cards that need nothing
            <small className="pw-muted"> Failures, blockers and gates waiting on you always wake it.</small>
          </span>
        </label>
      )}
      {on && <TestRouting project={project} />}
    </div>
  );
}

/** Test routing: a sample message, and each bot's probability. Sends nothing. */
function TestRouting({ project }: { project: Project }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<RoutingTest | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function test() {
    setBusy(true);
    setError("");
    try {
      setResult(await api.testProjectRouting!(project.id, text));
    } catch (e) {
      setResult(null);
      setError(clean(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="routing-test">
      <div className="routing-test-row">
        <input className="record-input" aria-label="Sample message" placeholder="Try a message, like: review PR 412 for security issues" value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && text.trim() && !busy && void test()} />
        <button type="button" className="secondary" disabled={busy || !text.trim()} onClick={() => void test()}>
          {busy ? "Testing…" : "Test routing"}
        </button>
      </div>
      {result && (
        <div className="routing-result" aria-live="polite">
          <p className="pw-text">
            <strong>{result.specialist ? "Routed to " + result.bot : "Kept with " + result.bot}</strong>
            {!result.specialist && " · " + routingReason(result.reason)} · {decisionModelName(result.model)} · {result.latencyMs} ms
          </p>
          <ul className="routing-bars">
            {result.options.map((o) => (
              <li key={o.botId} className={o.botId === result.botId ? "chosen" : undefined}>
                <span className="routing-name">
                  {o.name}
                  {o.coordinator ? " (coordinator)" : ""}
                </span>
                <span className="routing-bar" aria-hidden="true">
                  <span style={{ width: o.percent + "%" }} />
                </span>
                <span className="routing-pct">{o.percent}%</span>
              </li>
            ))}
          </ul>
          <small className="pw-muted">
            Needs planning: {Math.round(result.planning * 100)}% · threshold {Math.round(result.threshold * 100)}%
          </small>
        </div>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
