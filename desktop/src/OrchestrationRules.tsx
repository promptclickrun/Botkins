// Settings › Model defaults › Orchestration rules ("orchestration-rules-v1"): the owner's lasting guidance
// for the model and thinking of delegated work, for every bot and provider. The list, the editor sheet
// and the computer's own preview. The words and checks are src/shared/orchestrationRules.ts, which the
// phone shares.
import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Plus } from "lucide-react";
import { EmptyRow, Group, Row, Sheet, errorText } from "./SettingsRows";
import { UpdateHost } from "./UpdateHost";
import {
  canDelegate, cleanRule, editorProblem, effortOptions, effortWord, matchedModels, newRuleId, previewLine, removeRule, ROLE_LABELS, RULE_ROLES, ruleAuthor,
  ruleScope, rulePreference, rulesProblem, upsertRule,
  type OrchestrationPreview, type OrchestrationRule, type RuleRole,
} from "./shared/orchestrationRules";
import type { Bot, ModelInfo } from "./types";

type Props = {
  rules: OrchestrationRule[];
  models: ModelInfo[];
  bots: Bot[];
  /** False on a computer without "orchestration-rules-v1". */
  supported: boolean;
  hostName?: string;
  hostId?: string;
  save: (rules: OrchestrationRule[]) => Promise<void>;
};

const api = window.botkins;
type Draft = Partial<OrchestrationRule> & { id: string; target: "any" | "model" | "family" };

const draftOf = (rule?: OrchestrationRule): Draft =>
  rule ? { ...rule, target: rule.model ? "model" : rule.family ? "family" : "any" } : { id: newRuleId(), target: "any" };

const ruleOf = (draft: Draft) => {
  const { target, ...fields } = draft;
  return cleanRule({ ...fields, model: target === "model" ? fields.model : undefined, family: target === "family" ? fields.family : undefined });
};

export function OrchestrationRules({ rules, models, bots, supported, hostName, hostId, save }: Props) {
  const [editing, setEditing] = useState<Draft>();
  const names = { models, bots };
  const footer = "For delegated work only: subagents, teammate asks, tasks and pipeline stages.";
  const add = <button type="button" className="set-link" onClick={() => setEditing(draftOf())}><Plus size={14} aria-hidden="true" /> Add rule</button>;
  if (!supported) return <Group title="Orchestration rules">
    <UpdateHost name={hostName ?? "this computer"} what="set orchestration rules" hostId={hostId} />
  </Group>;
  // The name stays with an empty list too, so Settings' search can open More and find it.
  return <div role="group" aria-label="Orchestration rules">
    <Group title={rules.length ? "Orchestration rules" : undefined} footer={footer} aside={add}>
      {!rules.length && <EmptyRow action={add}>No orchestration rules</EmptyRow>}
      {rules.map((rule) => {
        const author = ruleAuthor(rule);
        return <button type="button" key={rule.id} className="set-row set-row-link" aria-label={"Edit rule: " + ruleScope(rule, names)} onClick={() => setEditing(draftOf(rule))}>
          <span className="set-label">
            <span>{ruleScope(rule, names)}</span>
            <small>{[...rulePreference(rule, names), rule.enabled === false ? "Off" : ""].filter(Boolean).join(" · ")}</small>
          </span>
          {author && <span className="set-pill">{author}</span>}
          <ChevronRight size={16} className="set-chevron" aria-hidden="true" />
        </button>;
      })}
    </Group>
    {editing && <RuleSheet key={editing.id} draft={editing} rules={rules} models={models} bots={bots} save={save} close={() => setEditing(undefined)} />}
  </div>;
}

function RuleSheet({ draft: initial, rules, models, bots, save, close }: {
  draft: Draft; rules: OrchestrationRule[]; models: ModelInfo[]; bots: Bot[];
  save: (rules: OrchestrationRule[]) => Promise<void>; close: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [preview, setPreview] = useState<{ line: string; error?: boolean }>();
  const existing = rules.some((rule) => rule.id === draft.id);
  const set = (patch: Partial<Draft>) => { setDraft((d) => ({ ...d, ...patch })); setProblem(""); };
  const rule = ruleOf(draft);
  const next = upsertRule(rules, rule);
  const names = { models, bots };
  const providers = useMemo(() => [...new Map(models.filter((m) => m.provider).map((m) => [m.provider!, m.providerName ?? m.provider!])).entries()], [models]);
  const targetModels = models.filter((m) => canDelegate(m) && (!draft.provider || m.provider === draft.provider));
  const invalid = editorProblem(draft.target, rule) ?? rulesProblem(next);
  const levels = effortOptions(rule, models);
  const allowed = draft.allowedEfforts ?? [];
  // The computer's preview of this draft, for the model it covers at its default level.
  const sample = rule.model ?? (rule.family ? matchedModels({ family: rule.family }, targetModels)[0]?.id : undefined);
  const key = JSON.stringify(next);
  useEffect(() => {
    setPreview(undefined);
    if (invalid) return;
    let live = true;
    const t = setTimeout(() => {
      void api.previewOrchestration({ rules: next, botId: rule.botId, role: rule.role, workType: rule.workType, provider: rule.provider, model: sample })
        .then((p: OrchestrationPreview) => live && setPreview({ line: previewLine(p, names) }), (e: unknown) => live && setPreview({ line: errorText(e), error: true }));
    }, 250);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, sample, invalid]);
  async function submit(list: OrchestrationRule[], after?: () => void) {
    const why = list === next ? invalid : null;
    if (why) return setProblem(why);
    setBusy(true);
    try {
      await save(list);
      (after ?? close)();
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const remove = () => {
    if (!window.confirm("Remove this rule? Delegated work stops following it.")) return;
    void submit(removeRule(rules, draft.id));
  };
  return <Sheet title={existing ? "Edit rule" : "New rule"} close={close} submit={() => void submit(next)} footer={<>
    {existing && <button type="button" className="set-button danger int-foot-left" disabled={busy} onClick={remove}>Remove rule</button>}
    {problem && <span role="alert" className="int-sheet-error">{problem}</span>}
    <button type="button" className="set-button" disabled={busy} onClick={close}>Cancel</button>
    <button type="submit" className="set-button primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
  </>}>
    <fieldset className="orch-fields" aria-label="Applies to">
      <legend className="int-field-label">Applies to</legend>
      <Row label="Work">{(id) => <select id={id} value={draft.role ?? ""} onChange={(e) => set({ role: (e.target.value || undefined) as RuleRole | undefined })}>
        <option value="">All delegated work</option>
        {RULE_ROLES.map((role) => <option key={role} value={role}>{ROLE_LABELS[role]}</option>)}
      </select>}</Row>
      <Row label="Bot">{(id) => <select id={id} value={draft.botId ?? ""} onChange={(e) => set({ botId: e.target.value || undefined })}>
        <option value="">Any bot</option>
        {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
        {draft.botId && !bots.some((b) => b.id === draft.botId) && <option value={draft.botId}>{draft.botId}</option>}
      </select>}</Row>
      <Row label="Provider">{(id) => <select id={id} value={draft.provider ?? ""} onChange={(e) => set({ provider: e.target.value || undefined, model: undefined })}>
        <option value="">Any provider</option>
        {providers.map(([pid, name]) => <option key={pid} value={pid}>{name}</option>)}
        {draft.provider && !providers.some(([pid]) => pid === draft.provider) && <option value={draft.provider}>{draft.provider}</option>}
      </select>}</Row>
      <Row label="Model" help={draft.target === "family" ? "Match an ID or a prefix ending before a separator." : undefined}>{(id, d) => <div className="orch-inline">
        <select aria-label="Model match" value={draft.target} onChange={(e) => set({ target: e.target.value as Draft["target"] })}>
          <option value="any">Any model</option><option value="model">Exactly</option><option value="family">Family</option>
        </select>
        {draft.target === "model" && <select id={id} aria-describedby={d} value={draft.model ?? ""} onChange={(e) => set({ model: e.target.value || undefined })}>
          <option value="">Choose a model</option>
          {targetModels.map((m) => <option key={m.provider + "/" + m.id} value={m.id}>{m.name}</option>)}
          {draft.model && !targetModels.some((m) => m.id === draft.model) && <option value={draft.model}>{draft.model}</option>}
        </select>}
        {draft.target === "family" && <input id={id} aria-describedby={d} spellCheck={false} value={draft.family ?? ""} onChange={(e) => set({ family: e.target.value })} />}
      </div>}</Row>
      <Row label="Work type" help="A work type or stage ID. Leave blank for all.">{(id, d) =>
        <input id={id} aria-describedby={d} spellCheck={false} value={draft.workType ?? ""} onChange={(e) => set({ workType: e.target.value })} />}</Row>
    </fieldset>
    <fieldset className="orch-fields" aria-label="Prefers">
      <legend className="int-field-label">Prefers</legend>
      <Row label="Run on">{(id) => <select id={id} value={draft.preferredModel ?? ""} onChange={(e) => set({ preferredModel: e.target.value || undefined, defaultEffort: undefined, allowedEfforts: undefined })}>
        <option value="">The model it asks for</option>
        {models.filter((m) => m.provider && canDelegate(m)).map((m) => <option key={m.provider + "/" + m.id} value={m.provider + "/" + m.id}>{(m.providerName ?? m.provider) + " · " + m.name}</option>)}
        {draft.preferredModel && !models.some((m) => m.provider + "/" + m.id === draft.preferredModel) && <option value={draft.preferredModel}>{draft.preferredModel}</option>}
      </select>}</Row>
      <Row label="Default thinking" help="When the work names no level.">{(id, d) => <select id={id} aria-describedby={d} value={draft.defaultEffort ?? ""} disabled={!levels.length} onChange={(e) => set({ defaultEffort: e.target.value || undefined })}>
        <option value="">{levels.length ? "No default" : "The provider manages thinking"}</option>
        {levels.map((level) => <option key={level} value={level}>{effortWord(level)}</option>)}
      </select>}</Row>
      {levels.length > 0 && <div className="set-row stacked">
        <div className="set-label"><span>Allowed thinking</span><small>{allowed.length ? "Others fall back to the default." : "Every level is allowed."}</small></div>
        <div className="orch-chips" role="group" aria-label="Allowed thinking">
          {levels.map((level) => <label key={level} className="orch-chip">
            <input type="checkbox" checked={allowed.includes(level)} onChange={(e) => set({ allowedEfforts: e.target.checked ? [...allowed, level] : allowed.filter((l) => l !== level) })} />
            {effortWord(level)}
          </label>)}
        </div>
      </div>}
      <label className="orch-check"><input type="checkbox" checked={draft.enabled !== false} onChange={(e) => set({ enabled: e.target.checked ? undefined : false })} /> Rule is on</label>
    </fieldset>
    <p className="orch-preview" role="status" aria-live="polite">
      <strong>Preview</strong> {preview ? <span className={preview.error ? "error-text" : undefined}>{preview.line}</span> : <span>{invalid ?? "Checking…"}</span>}
    </p>
  </Sheet>;
}
